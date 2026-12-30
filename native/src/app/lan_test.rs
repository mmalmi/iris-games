//! Two native players with separate storage. They share only a test DNS-SD
//! scope. Only the host starts with a game, publisher key or cached data.
use super::*;
use crate::{address::parse_invite, runtime::tests::guest_with_max};
use std::process::Command;

fn wait_for(what: &str, mut ready: impl FnMut() -> bool) {
    let start = Instant::now();
    while !ready() {
        assert!(
            start.elapsed() < Duration::from_secs(45),
            "waiting for {what}"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn received(player: &Player, text: &str) -> bool {
    player
        .chat_messages()
        .1
        .iter()
        .any(|m| !m.mine && m.text == text)
}

fn test_pack() -> Vec<u8> {
    // Distinct blocks ensure the peer must supply each chunk.
    let mut bytes = vec![7; 2 * 1024 * 1024];
    if std::env::var_os("IRIS_GAMES_TEST_LARGE_PACK").is_some() {
        for value in 8..20 {
            bytes.extend(std::iter::repeat_n(value, 2 * 1024 * 1024));
        }
    }
    bytes
}

// A guest input sends a five-byte datagram. The host game reads it and
// replies with a reliable 2601-byte message that needs fragmentation.
// Expose the role and the last received payload word in the scene.
fn arena() -> Vec<u8> {
    guest_with_max(
        r#"
          (i32.store (i32.const 56) (i32.const 512))
          (i32.store (i32.const 60) (i32.const 4096))
          (i32.store (i32.const 68) (i32.const 4608))
          (i32.store (i32.const 72) (i32.const 4096))
        "#,
        r#"
          (local $end i32)
          (i32.store (i32.const 256) (i32.load (i32.const 192)))
          (if (i32.load8_u (i32.const 128))
            (then (call $send (i32.const 0) (i32.const 5) (i32.const 42))))
          (if (i32.ge_u (i32.load (i32.const 64)) (i32.const 16))
            (then
              (local.set $end (i32.add (i32.const 512) (i32.load (i32.const 64))))
              (i32.store (i32.const 260) (i32.load (i32.sub (local.get $end) (i32.const 8))))
              (if (i32.eq (i32.load (i32.const 260)) (i32.const 0x2a2a2a2a))
                (then (call $send (i32.const 65537) (i32.const 2601) (i32.const 77))))))
        "#,
        r#"
          (func $send (param $peer_and_reliable i32) (param $size i32) (param $byte i32)
            (i32.store (i32.const 4608) (i32.or (local.get $peer_and_reliable) (i32.const 0x25000000)))
            (i32.store (i32.const 4612) (local.get $size))
            (memory.fill (i32.const 4616) (local.get $byte) (local.get $size))
            (i32.store (i32.const 76) (i32.add (i32.const 8) (local.get $size))))
          (func (export "alloc_asset") (param i32) (result i32)
            (drop (memory.grow (i32.shr_u (local.get 0) (i32.const 16)))) i32.const 65536)
          (func (export "load_asset") (param i32 i32 i32) (result i32)
            (i32.eq (i32.load8_u (local.get 1)) (i32.const 7)))
        "#,
        417,
    )
}

async fn seed_host(root: &Path) -> Result<String> {
    use hashtree_core::{HashTree, HashTreeConfig, MemoryStore};
    use nostr::{EventBuilder, Keys, Kind, Tag, nips::nip19::ToBech32};
    use serde_json::json;
    use std::sync::Arc;
    let keys = Keys::generate();
    let storage = Arc::new(MemoryStore::new());
    let tree = HashTree::new(HashTreeConfig::new(storage.clone()).public());
    let mut files = vec![];
    for (path, data) in [
        ("game.json", br#"{"engine":"wasm-v1","title":"LAN Arena","objective":"Play","multiplayer":true,"maxPlayers":32,"assets":["assets/arena.pak"]}"#.to_vec()),
        ("game.wasm", arena()),
        ("assets/arena.pak", test_pack()),
    ] {
        let (cid, size) = tree.put_file(&data).await?;
        files.push(json!({"path":path,"size":size,"executable":false,"cid":cid.to_string()}));
    }
    let manifest = json!({"schema":"haps.files.v1","files":files});
    let (cid, _) = tree.put_file(&serde_json::to_vec(&manifest)?).await?;
    let release = EventBuilder::new(
        Kind::from(30078),
        json!({
            "schema":"haps.release.v1","manifest":cid.to_string(),
            "package":{"name":"arena","version":"1.0.0","target":"iris-game-v1"}
        })
        .to_string(),
    )
    .sign_with_keys(&keys)?;
    let (release_cid, _) = tree.put_file(&serde_json::to_vec(&release)?).await?;
    let payload = crate::haps::tests::wrap_public_catalog(&storage).await?;
    let head = EventBuilder::new(Kind::from(32267), json!({
        "schema":"haps.package-head.v1","payload":payload,
        "releases":[{"id":release.id.to_hex(),"cid":release_cid.to_string(),"target":"iris-game-v1","version":"1.0.0"}]
    }).to_string()).tags([Tag::parse(["d","arena"])?,Tag::parse(["t","iris-game"])?,Tag::parse(["haps_head","1"])?]).sign_with_keys(&keys)?;
    let reader = Reader::open(&root.join("Discovery"), false).await?;
    reader.seed_public_game(head, &storage).await?;
    reader.close().await;
    Ok(format!(
        "https://games.iris.to/{}/arena/play",
        keys.public_key().to_bech32()?
    ))
}

#[test]
#[ignore = "requires multicast on a LAN interface"]
fn offline_lan() -> Result<()> {
    // The roles can also run in separate network namespaces on an isolated LAN.
    if std::env::var_os("IRIS_GAMES_TEST_LAN").is_none() {
        let scope = format!("lan-test-{:016x}", rand::random::<u64>());
        let start = |role: &str| -> Result<_> {
            Ok(Command::new(std::env::current_exe()?)
                .args([
                    "--exact",
                    "app::lan_test::offline_lan",
                    "--ignored",
                    "--nocapture",
                ])
                .env("IRIS_GAMES_TEST_LAN", &scope)
                .env("IRIS_GAMES_TEST_ROLE", role)
                .spawn()?)
        };
        let mut host = start("host")?;
        let guest = start("guest")?.wait()?;
        if !guest.success() {
            let _ = host.kill();
        }
        let host = host.wait()?;
        ensure!(
            guest.success() && host.success(),
            "guest {guest}, host {host}"
        );
        return Ok(());
    }

    let root = tempfile::tempdir()?;
    let saves = root.path().join("Saves");
    let library = root.path().join("Library");
    let role = std::env::var("IRIS_GAMES_TEST_ROLE")?;
    if role == "host" {
        let link = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(seed_host(root.path()))?;
        let mut settings = crate::settings::Settings::open(root.path(), true)?;
        settings.apply("peers")?;
        let installed = resolve(&link, &library)?;
        settings.apply("peers")?;
        let package = Package::open_installed(&library.join(installed["id"].as_str().unwrap()))?;
        let mut host = Player::new(package, &saves, "")?;
        host.host_live_with(HostOptions {
            access: Access::Open,
            game_link: Some(link),
            title: "LAN Arena".into(),
            max_players: 4,
            ..Default::default()
        })?;
        wait_for("host", || host.status().unwrap().connected);
        wait_for("host engine ready", || {
            host.step(&[0; 128], 16.).unwrap().scene[0] == 1
        });
        // A late subscription must replay the update, not the initial limit.
        std::thread::sleep(Duration::from_secs(1));
        host.set_max_players(3)?;
        wait_for("game input and fragmented reply", || {
            let frame = host.step(&[0; 128], 16.).unwrap();
            frame.scene[1] == u32::from_le_bytes([42; 4]) && frame.net.len() == 2612
        });
        wait_for("guest message", || received(&host, "ping"));
        host.send_chat("pong", None).unwrap();
        wait_for("guest acknowledgement", || received(&host, "done"));
        host.stop_host()?;
    } else {
        assert_eq!(role, "guest");
        // Join after FIPS' initial five-second multicast scan has ended.
        std::thread::sleep(Duration::from_secs(6));
        assert!(!library.exists());
        let mut settings = crate::settings::Settings::open(root.path(), true)?;
        settings.apply("peers")?;
        assert_eq!(
            resolve("#/activity", &library)?["activity"],
            serde_json::json!([])
        );
        settings.apply("peers")?;
        let start = Instant::now();
        let page = resolve("#/activity", &library)?;
        let rows = page["activity"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "expected the Open sessions listing");
        eprintln!("Cold LAN discovery took {:?}", start.elapsed());
        let row = &rows[0];
        assert_eq!(row["kind"], "session");
        assert_eq!(row["title"], "LAN Arena");
        assert_eq!(row["access"], "Open");
        assert_eq!(row["players"], 1);
        assert_eq!(row["maxPlayers"], 3);
        let url = row["url"].as_str().unwrap();
        let installed = resolve(url, &library)?;
        assert!(installed["peerBlocks"].as_u64().unwrap() >= 4);
        eprintln!(
            "Downloaded {} verified blocks over FIPS",
            installed["peerBlocks"]
        );
        let package = Package::open_installed(&library.join(installed["id"].as_str().unwrap()))?;
        assert_eq!(package.manifest.title, "LAN Arena");
        assert_eq!(package.assets()?.0[0].1, test_pack());
        let invite = parse_invite(url, installed["link"].as_str())?;
        assert_eq!(installed["session"], invite.token);
        assert!(invite.same_game);
        let mut player = Player::new(package, &saves, &invite.token)?;
        wait_for("direct UDP game connection", || {
            let status = player.status().unwrap();
            assert_eq!(status.error, None);
            status.connected && status.direct == Some(true) && status.peer_count == 1
        });
        wait_for("guest engine ready", || {
            player.step(&[0; 128], 16.).unwrap().scene[0] == 2
        });
        let mut input = [0; 128];
        input[0] = 1;
        let frame = player.step(&input, 16.)?;
        assert_eq!(frame.scene[0], 2);
        assert_eq!(frame.net.len(), 16);
        wait_for("game response", || {
            player.step(&[0; 128], 16.).unwrap().scene[1] == u32::from_le_bytes([77; 4])
        });
        player.send_chat("ping", None).unwrap();
        wait_for("host reply", || received(&player, "pong"));
        player.send_chat("done", None).unwrap();
        wait_for("host departure", || !player.status().unwrap().connected);
    }
    Ok(())
}
