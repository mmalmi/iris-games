use super::*;
use fips_core::config::PeerConfig;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const SEED: u32 = 0xfabc1234;

fn wait(mut ready: impl FnMut() -> bool) {
    let start = Instant::now();
    while !ready() {
        assert!(
            start.elapsed() < Duration::from_secs(26),
            "session did not become ready"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn joined(session: &Session) -> bool {
    let s = session.status();
    assert_eq!(s.error, None);
    s.connected && s.peer_count == 1
}

fn next(session: &mut Session) -> Vec<u8> {
    let mut bytes = Vec::new();
    wait(|| {
        assert_eq!(session.status().error, None);
        bytes = session.receive(MAX_FRAME);
        !bytes.is_empty()
    });
    bytes
}

fn payload(target: u16, reliable: bool, value: u8) -> Vec<u8> {
    let len: u16 = if reliable { 2601 } else { 5 };
    let mut bytes = vec![0; (8 + len as usize).next_multiple_of(4)];
    bytes[..2].copy_from_slice(&target.to_le_bytes());
    bytes[2] = reliable as u8;
    bytes[3] = 37;
    bytes[4..6].copy_from_slice(&len.to_le_bytes());
    bytes[8..8 + len as usize].fill(value);
    bytes
}

#[test]
fn fixed_transport_settings_validate_without_public_advertising_or_transit() {
    let config = game_config();
    config.validate().unwrap();
    assert!(config.node.strict_client_only);
    assert!(!config.node.discovery.nostr.advertise);
    assert!(config.node.discovery.nostr.advert_relays.is_empty());
    assert_eq!(
        config.node.discovery.nostr.peerfinding_source,
        NostrPeerfindingSource::External
    );
    assert_eq!(MAX_PEERS, 63);
    assert_eq!(MAX_MESH_PEERS, 8);
    assert!(config.node.limits.max_peers >= 64);
}

#[test]
fn unreliable_inbox_overflow_drops_gracefully_without_failing_session() {
    assert_eq!(HOST_SILENCE_RECONNECT_SECS, 10);
    let mut inbox = Inbox::default();
    let body = [7u8; 256];
    for _ in 0..MAX_INBOX_PACKETS + 64 {
        inbox.push_unreliable(1, 0, 0, &body);
    }
    assert!(inbox.packets.len() <= MAX_INBOX_PACKETS / 2);
    assert!(inbox.bytes <= 2 * MAX_FRAME);
    let drained = inbox.drain(MAX_FRAME);
    assert!(!drained.is_empty());
}

#[test]
fn unreliable_inbox_flood_never_evicts_or_errors_reliable_messages() {
    let mut inbox = Inbox::default();
    let reliable_map = [0xabu8; 1024];
    inbox.push(0, 0, 3, &reliable_map).unwrap();

    // Flood with thousands of unreliable snapshots exceeding the unreliable quota.
    let snap = [0x55u8; 512];
    for _ in 0..MAX_INBOX_PACKETS * 2 {
        inbox.push_unreliable(0, 0, 5, &snap);
    }

    // Subsequent reliable packets must still succeed even under full unreliable pressure.
    let reliable_precache = [0xcdu8; 4096];
    inbox.push(0, 0, 4, &reliable_precache).unwrap();

    let mut all = Vec::new();
    loop {
        let chunk = inbox.drain(MAX_FRAME);
        if chunk.is_empty() {
            break;
        }
        all.extend_from_slice(&chunk);
    }
    let mut off = 0usize;
    let mut seen_channels = Vec::new();
    while off + 8 <= all.len() {
        let chan = all[off + 3];
        let len = u16::from_le_bytes([all[off + 4], all[off + 5]]) as usize;
        seen_channels.push((chan, len));
        off += (8 + len).next_multiple_of(4);
    }
    assert!(seen_channels.contains(&(3, 1024)), "initial reliable MSG_MAP preserved");
    assert!(
        seen_channels.contains(&(4, 4096)),
        "subsequent reliable MSG_PRECACHES preserved under unreliable flood"
    );
}

#[test]
fn rejects_malformed_invites_without_connecting() {
    let peer = Identity::generate().pubkey_full().to_string();
    let token = crate::address::encode_join_token(&peer, &"aa".repeat(24)).unwrap();
    assert_eq!(token.len(), 76);
    let link = format!("#join={token}");
    assert!(parse_invite(&link).is_ok());
    assert!(Session::world(Some("#world=abc"), false).is_err());
    assert!(Session::world(Some(&format!("#world={}&relay=abc", "aa".repeat(32))), true).is_err());
    for malformed in [
        link.replace("#join=", "#launch="),
        format!("{link}&relay=abc"),
        format!("{link}!"),
        link[..60].to_owned(),
        format!("#join={peer}.{}", "aa".repeat(24)),
        format!("#join={}", "A".repeat(76)),
    ] {
        assert!(Session::join(&malformed).is_err());
    }
}

#[test]
fn shareable_invite_covers_connected_host_guest_and_world() {
    let base = Status {
        role: 2,
        peer_id: 1,
        peer_count: 1,
        max_players: 8,
        access: "link".into(),
        listed: false,
        world: false,
        world_mode: String::new(),
        connected: false,
        seed: 1337,
        invite: "#join=test-token".into(),
        detail: "Connecting…".into(),
        rtt_ms: None,
        direct: None,
        peers: Vec::new(),
        speaking_peers: Vec::new(),
        chat_seq: 0,
        error: None,
    };
    assert_eq!(base.shareable_invite(), None);

    let guest_connected = Status {
        connected: true,
        ..base.clone()
    };
    assert_eq!(guest_connected.shareable_invite(), Some("#join=test-token"));

    let host_connected = Status {
        role: 1,
        connected: true,
        ..base.clone()
    };
    assert_eq!(host_connected.shareable_invite(), Some("#join=test-token"));

    let world_connected = Status {
        role: 3,
        world: true,
        connected: true,
        invite: "#world=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
        ..base.clone()
    };
    assert_eq!(
        world_connected.shareable_invite(),
        Some("#world=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    );

    let empty_invite = Status {
        connected: true,
        invite: String::new(),
        ..base
    };
    assert_eq!(empty_invite.shareable_invite(), None);
}

#[test]
fn native_udp_round_trip() {
    fn loopback_udp(addr: &str) -> Config {
        let mut config = base_config();
        config.transports.udp = TransportInstances::Single(UdpConfig {
            bind_addr: Some(addr.to_owned()),
            public: Some(false),
            accept_connections: Some(true),
            advertise_on_nostr: Some(false),
            ..Default::default()
        });
        config
    }
    let addr = std::net::UdpSocket::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .to_string();
    let mut host = Session::start(SEED, None, loopback_udp(&addr)).unwrap();
    wait(|| host.status().connected || host.status().error.is_some());
    assert_eq!(host.status().error, None);
    let link = host.status().invite;
    let key = parse_invite(&link).unwrap().0;
    let mut config = loopback_udp("127.0.0.1:0");
    config
        .peers
        .push(PeerConfig::for_peer_with_address(key, "udp", addr));
    let mut client = Session::start(0, Some(&link), config).unwrap();
    wait(|| joined(&client) && joined(&host));
    assert_eq!(host.status().shareable_invite(), Some(link.as_str()));
    assert_eq!(client.status().shareable_invite(), Some(link.as_str()));
    assert_eq!(client.status().seed, SEED);
    assert_eq!(client.status().peer_id, 1);
    assert_eq!(next(&mut host), [1, 0, 1, 0, 0, 0, 0, 0]);
    assert_eq!(next(&mut client), [0, 0, 1, 0, 0, 0, 0, 0]);
    host.send(&payload(u16::MAX, true, 77)).unwrap();
    let mut expected = payload(0, true, 77);
    expected[2] = 0;
    assert_eq!(next(&mut client), expected);
    client.send(&payload(0, false, 42)).unwrap();
    assert_eq!(next(&mut host), payload(1, false, 42));
    wait(|| {
        let cs = client.status();
        let hs = host.status();
        cs.detail.contains("UDP")
            && cs.rtt_ms.is_some()
            && cs.direct == Some(true)
            && cs
                .peers
                .iter()
                .any(|p| p.is_host && p.rtt_ms.is_some() && p.direct == Some(true))
            && hs.rtt_ms.is_some()
            && hs.direct == Some(true)
            && hs
                .peers
                .iter()
                .any(|p| p.peer_id == 1 && p.rtt_ms.is_some() && p.direct == Some(true))
    });
    let client_rows = client.roster.rows(&client.status());
    assert!(
        client_rows
            .iter()
            .any(|r| r.is_host && r.rtt_ms.is_some() && r.direct == Some(true))
    );
    let host_rows = host.roster.rows(&host.status());
    assert!(
        host_rows
            .iter()
            .any(|r| !r.is_self && r.rtt_ms.is_some() && r.direct == Some(true))
    );
    drop(client);
    assert_eq!(next(&mut host), [1, 0, 2, 0, 0, 0, 0, 0]);
}

#[test]
fn host_can_kick_peer_over_udp_and_client_cannot_kick() {
    fn loopback_udp(addr: &str) -> Config {
        let mut config = base_config();
        config.transports.udp = TransportInstances::Single(UdpConfig {
            bind_addr: Some(addr.to_owned()),
            public: Some(false),
            accept_connections: Some(true),
            advertise_on_nostr: Some(false),
            ..Default::default()
        });
        config
    }
    let addr = std::net::UdpSocket::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .to_string();
    let mut host = Session::start(SEED, None, loopback_udp(&addr)).unwrap();
    wait(|| host.status().connected || host.status().error.is_some());
    assert_eq!(host.status().error, None);
    let link = host.status().invite;
    let key = parse_invite(&link).unwrap().0;
    let mut config = loopback_udp("127.0.0.1:0");
    config
        .peers
        .push(PeerConfig::for_peer_with_address(key, "udp", addr));
    let mut client = Session::start(0, Some(&link), config).unwrap();
    wait(|| joined(&client) && joined(&host));
    assert_eq!(next(&mut host), [1, 0, 1, 0, 0, 0, 0, 0]);
    assert_eq!(next(&mut client), [0, 0, 1, 0, 0, 0, 0, 0]);

    assert!(client.kick_peer(0).is_err());
    assert!(client.kick_peer(1).is_err());
    assert!(host.kick_peer(0).is_err());

    host.kick_peer(1).unwrap();
    assert_eq!(next(&mut host), [1, 0, 2, 0, 0, 0, 0, 0]);
    wait(|| host.status().peer_count == 0 && !client.status().connected);
    assert!(host.status().connected);
    assert_eq!(host.status().peer_count, 0);
    assert!(!client.status().connected);
    assert!(client.status().error.is_some());
}

#[test]
fn host_enforces_max_players_and_exchanges_peer_proofs() {
    fn loopback_udp(addr: &str) -> Config {
        let mut config = base_config();
        config.transports.udp = TransportInstances::Single(UdpConfig {
            bind_addr: Some(addr.to_owned()),
            public: Some(false),
            accept_connections: Some(true),
            advertise_on_nostr: Some(false),
            ..Default::default()
        });
        config
    }
    let addr = std::net::UdpSocket::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .to_string();
    let host_keys = nostr::Keys::generate();
    let guest1_keys = nostr::Keys::generate();
    let host = Session::start_host(
        SEED,
        HostOptions {
            access: Access::Link,
            max_players: 2,
            title: "Test".into(),
            game_link: None,
            keys: Some(host_keys.clone()),
            ..HostOptions::default()
        },
        loopback_udp(&addr),
    )
    .unwrap();
    wait(|| host.status().connected || host.status().error.is_some());
    assert_eq!(host.status().max_players, 2);
    let link = host.status().invite;
    let key = parse_invite(&link).unwrap().0;

    let mut cfg1 = loopback_udp("127.0.0.1:0");
    cfg1.peers
        .push(PeerConfig::for_peer_with_address(key, "udp", addr.clone()));
    let client1 = Session::start_join(
        &link,
        JoinOptions {
            keys: Some(guest1_keys.clone()),
            ..JoinOptions::default()
        },
        cfg1,
    )
    .unwrap();
    wait(|| joined(&client1) && joined(&host));
    wait(|| {
        host.status()
            .peers
            .iter()
            .any(|p| p.pubkey.as_deref() == Some(guest1_keys.public_key().to_hex().as_str()))
            && client1.status().peers.iter().any(|p| {
                p.is_host && p.pubkey.as_deref() == Some(host_keys.public_key().to_hex().as_str())
            })
    });

    // Second guest is rejected when max_players is 2.
    let mut cfg2 = loopback_udp("127.0.0.1:0");
    cfg2.peers
        .push(PeerConfig::for_peer_with_address(key, "udp", addr.clone()));
    let client2 = Session::start_join(&link, JoinOptions::default(), cfg2).unwrap();
    wait(|| client2.status().error.is_some());
    assert!(
        client2
            .status()
            .error
            .unwrap()
            .to_lowercase()
            .contains("full")
    );

    // Raising max_players live allows a second guest to join.
    host.set_max_players(3);
    wait(|| host.status().max_players == 3);
    let mut cfg3 = loopback_udp("127.0.0.1:0");
    cfg3.peers
        .push(PeerConfig::for_peer_with_address(key, "udp", addr));
    let client3 = Session::start_join(&link, JoinOptions::default(), cfg3).unwrap();
    wait(|| client3.status().connected && host.status().peer_count == 2);
    drop(client3);
    drop(client1);
}

#[test]
fn session_chat_and_voice_relay_without_wasm_leakage() {
    fn loopback_udp(addr: &str) -> Config {
        let mut config = base_config();
        config.transports.udp = TransportInstances::Single(UdpConfig {
            bind_addr: Some(addr.to_owned()),
            public: Some(false),
            accept_connections: Some(true),
            advertise_on_nostr: Some(false),
            ..Default::default()
        });
        config
    }
    let addr = std::net::UdpSocket::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .to_string();
    let mut host = Session::start_host(SEED, HostOptions::default(), loopback_udp(&addr)).unwrap();
    wait(|| host.status().connected || host.status().error.is_some());
    assert!(host.status().connected, "{:?}", host.status().error);
    let link = host.status().invite;
    let (key, _) = parse_invite(&link).unwrap();

    let mut cfg1 = loopback_udp("127.0.0.1:0");
    cfg1.peers
        .push(PeerConfig::for_peer_with_address(key, "udp", addr.clone()));
    let mut alice = Session::start_join(&link, JoinOptions::default(), cfg1).unwrap();

    let mut cfg2 = loopback_udp("127.0.0.1:0");
    cfg2.peers
        .push(PeerConfig::for_peer_with_address(key, "udp", addr));
    let mut bob = Session::start_join(&link, JoinOptions::default(), cfg2).unwrap();

    wait(|| alice.status().connected && bob.status().connected && host.status().peer_count == 2);
    // Drain join notifications from WASM inboxes before chat/voice traffic.
    let _ = host.receive(4096);
    let _ = alice.receive(4096);
    let _ = bob.receive(4096);

    // Alice sends chat -> Host and Bob receive with authoritative peer_id; Alice never gets duplicate.
    let sent = alice.send_chat("hello from alice", Some("Alice")).unwrap();
    assert!(sent.mine);
    wait(|| {
        host.chat_messages()
            .1
            .iter()
            .any(|m| m.text == "hello from alice")
            && bob
                .chat_messages()
                .1
                .iter()
                .any(|m| m.text == "hello from alice")
    });
    assert_eq!(alice.chat_messages().1.len(), 1);
    let bob_msg = bob.chat_messages().1.pop().unwrap();
    assert!(!bob_msg.mine);
    assert_eq!(bob_msg.peer_id, alice.status().peer_id as u16);

    // Host replies -> both Alice and Bob receive with peer_id 0 and is_host true.
    host.send_chat("welcome!", Some("Host")).unwrap();
    wait(|| {
        alice
            .chat_messages()
            .1
            .iter()
            .any(|m| m.text == "welcome!" && m.is_host)
            && bob
                .chat_messages()
                .1
                .iter()
                .any(|m| m.text == "welcome!" && m.is_host)
    });

    // Alice sends voice -> Host and Bob receive with authoritative peer_id + speaking badge.
    let opus = [0xf8u8, 10, 20, 30, 40];
    alice.send_voice(&opus, 1, 1000);
    let mut host_voice = Vec::new();
    let mut bob_voice = Vec::new();
    wait(|| {
        host_voice.extend(host.drain_voice());
        bob_voice.extend(bob.drain_voice());
        !host_voice.is_empty() && !bob_voice.is_empty()
    });
    assert_eq!(host_voice[0].peer_id, alice.status().peer_id as u16);
    assert_eq!(host_voice[0].bytes, opus);
    assert_eq!(bob_voice[0].peer_id, alice.status().peer_id as u16);
    assert_eq!(bob_voice[0].bytes, opus);
    assert!(
        host.status()
            .speaking_peers
            .contains(&(alice.status().peer_id as u16))
    );
    assert!(alice.drain_voice().is_empty());

    // Chat and voice never leak into the WASM game inbox.
    assert!(host.receive(4096).is_empty());
    assert!(alice.receive(4096).is_empty());
    assert!(bob.receive(4096).is_empty());
}

#[test]
#[ignore = "Requires frozen web dependencies and Playwright Chromium"]
fn browser_interop() {
    for mode in ["host", "guest", "mesh", "elected"] {
        eprintln!("Testing browser {mode}");
        let mut child = Command::new("node")
            .args(["--experimental-strip-types", "src/net/browser.mjs", mode])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
        let seed = stdout.next().unwrap().unwrap();
        assert!(seed.starts_with("ws://127.0.0.1:"));
        let relay = stdout.next().unwrap().unwrap();
        assert!(relay.starts_with("ws://127.0.0.1:"));
        let mut config = base_config();
        config.transports.websocket = TransportInstances::Single(WebSocketConfig {
            seed_urls: vec![seed],
            ..Default::default()
        });
        config.transports.webrtc = TransportInstances::Single(WebRtcConfig {
            auto_connect: Some(true),
            accept_connections: Some(true),
            ordered: Some(false),
            max_retransmits: Some(0),
            stun_servers: Some(vec![]),
            ..Default::default()
        });
        let mut expected_seed = SEED;
        let mut session = if matches!(mode, "mesh" | "elected") {
            let line = stdout.next().unwrap().unwrap();
            let (link, seed) = line.split_once(' ').unwrap();
            expected_seed = seed.parse().unwrap();
            let id = Identity::generate();
            let mut world =
                World::new(Some(link), mode == "elected", id.pubkey_full().to_string()).unwrap();
            world.relays = vec![relay];
            Session::start_world(id, world, JoinOptions::default(), config).unwrap()
        } else if mode == "host" {
            Session::start(0, Some(&stdout.next().unwrap().unwrap()), config).unwrap()
        } else {
            let host = Session::start(SEED, None, config).unwrap();
            writeln!(child.stdin.as_mut().unwrap(), "{}", host.status().invite).unwrap();
            host
        };
        let mut last_status = String::new();
        wait(|| {
            let current = session.status().detail;
            if last_status != current {
                eprintln!("{mode} {current}");
                last_status = current;
            }
            assert!(
                child.try_wait().unwrap().is_none(),
                "Browser stopped before joining"
            );
            joined(&session)
        });
        assert_eq!(session.status().seed, expected_seed);
        assert_eq!(
            session.status().role,
            match mode {
                "guest" => 1,
                "mesh" => 3,
                _ => 2,
            }
        );
        assert_eq!(next(&mut session)[2], 1);
        session.send(&payload(u16::MAX, true, 72)).unwrap();
        assert_eq!(
            next(&mut session),
            payload(matches!(mode, "guest" | "mesh") as u16, false, 41)
        );
        // An optional stricter test on machines with usable ICE interfaces
        // checks the native initiator upgrades beyond the shared seed.
        if mode == "host" && std::env::var_os("IRIS_TEST_DIRECT").is_some() {
            wait(|| session.status().detail.contains("WebRTC"));
        }
        // Exchange unsigned session chat and voice frames across Web <-> Native.
        session
            .send_chat("native-chat-ping", Some("Native"))
            .expect("send native chat");
        session.send_voice(&[0xf8, 0xaa, 0xbb, 0xcc], 1, 1000);
        let mut recv_voice = Vec::new();
        wait(|| {
            recv_voice.extend(session.drain_voice());
            session
                .chat_messages()
                .1
                .iter()
                .any(|m| !m.mine && m.text == "web-chat-pong")
                && recv_voice
                    .iter()
                    .any(|v| v.bytes.as_slice() == [0xf8, 0x11, 0x22, 0x33])
        });

        session.send(&payload(u16::MAX, false, 42)).unwrap();
        assert!(child.wait().unwrap().success());
        if mode == "elected" {
            wait(|| session.status().role == 1 && session.status().connected);
        }
    }
}

#[test]
fn restarted_host_keeps_invite_and_triggers_guest_rejoin_over_udp() {
        fn loopback_udp(addr: &str) -> Config {
            let mut config = base_config();
            config.transports.udp = TransportInstances::Single(UdpConfig {
                bind_addr: Some(addr.to_owned()),
                public: Some(false),
                accept_connections: Some(true),
                advertise_on_nostr: Some(false),
                ..Default::default()
            });
            config
        }
        let addr = std::net::UdpSocket::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .to_string();
        let mut host1 = Session::start_host(
            SEED,
            HostOptions {
                preserve_on_drop: true,
                ..HostOptions::default()
            },
            loopback_udp(&addr),
        )
        .unwrap();
        wait(|| host1.status().connected || host1.status().error.is_some());
        assert_eq!(host1.status().error, None);
        let link = host1.status().invite;
        let creds = host1.host_credentials.clone().expect("host credentials");
        let fips_secret: [u8; 32] = hex::decode(&creds.fips_secret_key)
            .unwrap()
            .try_into()
            .unwrap();
        let key = parse_invite(&link).unwrap().0;

        let mut cfg1 = loopback_udp("127.0.0.1:0");
        cfg1.peers
            .push(PeerConfig::for_peer_with_address(key, "udp", addr.clone()));
        let mut client1 = Session::start_join(&link, JoinOptions::default(), cfg1).unwrap();
        wait(|| joined(&client1) && joined(&host1));
        assert_eq!(next(&mut host1)[2], 1);
        assert_eq!(next(&mut client1)[2], 1);

        // Soft drop host1 (app restart): client1 must NOT receive LEAVE immediately.
        drop(host1);
        std::thread::sleep(Duration::from_millis(160));
        assert!(
            client1.status().connected && client1.status().error.is_none(),
            "soft host restart should not send TYPE_LEAVE"
        );

        // Host2 restarts with the exact same FIPS key and room secret.
        let mut host2 = Session::start_host(
            SEED,
            HostOptions {
                resume: Some(HostResumeCredentials {
                    fips_secret_key: fips_secret,
                    room_secret: creds.room_secret,
                    anon_publisher_secret: None,
                    started_at: creds.started_at,
                }),
                preserve_on_drop: true,
                ..HostOptions::default()
            },
            loopback_udp(&addr),
        )
        .unwrap();
        wait(|| host2.status().connected || host2.status().error.is_some());
        assert_eq!(host2.status().invite, link);

        // Existing client sends packets/pings -> restarted host replies with TYPE_REJOIN.
        let deadline = Instant::now() + Duration::from_secs(10);
        while client1.status().error.is_none() && Instant::now() < deadline {
            let _ = client1.send(&payload(0, false, 7));
            std::thread::sleep(Duration::from_millis(100));
        }
        assert_eq!(
            client1.status().error.as_deref(),
            Some(HOST_RESTARTED_MSG),
            "client should receive HOST_RESTARTED_MSG from restarted host"
        );
        drop(client1);

        // Client rejoins using the exact same invite link and exchanges game data.
        let mut cfg2 = loopback_udp("127.0.0.1:0");
        cfg2.peers
            .push(PeerConfig::for_peer_with_address(key, "udp", addr));
        let mut client2 = Session::start_join(&link, JoinOptions::default(), cfg2).unwrap();
        wait(|| joined(&client2) && joined(&host2));
        assert_eq!(next(&mut host2)[2], 1);
        assert_eq!(next(&mut client2)[2], 1);
        client2.send(&payload(0, false, 99)).unwrap();
        assert_eq!(next(&mut host2), payload(1, false, 99));

        // Explicit Stop hosting DOES send LEAVE and closes client2 promptly.
        host2.stop_explicit();
        drop(host2);
        wait(|| client2.status().error.is_some());
        assert!(
            client2
                .status()
                .error
                .as_deref()
                .is_some_and(|e| e.contains("Disconnected")),
        );
}

#[test]
#[ignore = "requires multicast and twenty native FIPS endpoints"]
fn hosted_lan() {
    if std::env::var_os("IRIS_GAMES_TEST_LAN").is_none() {
        let run = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "net::tests::hosted_lan",
                "--ignored",
                "--nocapture",
            ])
            .env(
                "IRIS_GAMES_TEST_LAN",
                format!("test-{}", rand::random::<u64>()),
            )
            .status()
            .unwrap();
        assert!(run.success());
        return;
    }
    // Five independent 20-player rooms exercise a 100-player LAN without
    // exceeding the per-room player limit. The smoke suite runs one room.
    let count = std::env::var("IRIS_GAMES_TEST_ROOMS").map_or(1, |s| s.parse::<usize>().unwrap());
    assert!((1..=5).contains(&count));
    let mut rooms = Vec::new();
    for _ in 0..count {
        let host = Session::host_with(
            SEED,
            HostOptions {
                max_players: 21,
                access: Access::Open,
                game_link: Some(
                    serde_json::from_str::<serde_json::Value>(include_str!(
                        "../../../tests/parity-vectors.json"
                    ))
                    .unwrap()["sessionWire"]["gameLink"]
                        .as_str()
                        .unwrap()
                        .into(),
                ),
                title: "LAN Arena".into(),
                voice_enabled: false,
                ..Default::default()
            },
        )
        .unwrap();
        wait(|| host.status().connected);
        let token = host.status().invite;
        let guests: Vec<_> = (0..19)
            .map(|_| {
                Session::join_with(
                    &token,
                    JoinOptions {
                        voice_enabled: false,
                        ..Default::default()
                    },
                )
                .unwrap()
            })
            .collect();
        rooms.push((host, guests));
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let links = |s: &Session| {
        let endpoint = s.endpoint.get().unwrap().upgrade().unwrap();
        runtime
            .block_on(endpoint.peers())
            .unwrap()
            .iter()
            .filter(|p| p.connected)
            .count()
    };
    let started = Instant::now();
    loop {
        if rooms.iter().all(|(host, guests)| {
            host.status().peer_count == 19 && guests.iter().all(|g| g.status().connected)
        }) {
            break;
        }
        if started.elapsed() > Duration::from_secs(20) {
            for (host, guests) in &rooms {
                eprintln!(
                    "{} host links, {} players, {} guest links, {} guests connected",
                    links(host),
                    host.status().peer_count,
                    guests.iter().map(&links).sum::<usize>(),
                    guests.iter().filter(|g| g.status().connected).count()
                );
            }
            panic!("rooms did not fill");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    for (host, guests) in &rooms {
        assert_eq!(links(host), 19);
        for guest in guests {
            assert_eq!(links(guest), 1);
            assert_eq!(guest.status().seed, SEED);
        }
    }
    eprintln!(
        "{} sessions, {} direct guest-to-host links",
        count * 20,
        count * 19
    );
    let dir = tempfile::tempdir().unwrap();
    let page = crate::app::resolve("#/activity", &dir.path().join("Library")).unwrap();
    let rows = page["activity"].as_array().unwrap();
    assert_eq!(rows.len(), count);
    assert!(rows.iter().all(|row| row["players"] == 20));
    for (mut host, mut guests) in rooms {
        let _ = host.receive(MAX_FRAME);
        host.send(&payload(u16::MAX, true, 77)).unwrap();
        let mut expected = payload(0, true, 77);
        expected[2] = 0;
        for guest in &mut guests {
            wait(|| {
                guest
                    .receive(MAX_FRAME)
                    .windows(expected.len())
                    .any(|p| p == expected)
            });
            guest.send(&payload(0, false, 42)).unwrap();
            assert_eq!(
                next(&mut host),
                payload(guest.status().peer_id as u16, false, 42)
            );
        }
    }
}
