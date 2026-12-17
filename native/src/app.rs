//! Shared player lifecycle. Platform shells own windows, inputs and audio devices.
use crate::{
    address::Address,
    audio::Mixer,
    catalog,
    frame::{Frame, Texture},
    net::{ChatMessage, HostOptions, JoinOptions, Session, Status, VoicePacket},
    package::Package,
    runtime::Runtime,
    store::Reader,
};
use anyhow::{Context, Result, bail, ensure};
use nostr::{PublicKey, nips::nip19::FromBech32};
use serde_json::Value;
use std::{
    io::Write,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

pub fn resolve(input: &str, library: &Path) -> Result<Value> {
    let address = if input == "#/activity" {
        None
    } else {
        Some(Address::parse(input)?)
    };
    let root = library.parent().context("Missing data folder")?;
    let prefs = crate::settings::Preferences::load(root)?;
    let discovery = root.join("Discovery");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    rt.block_on(async {
        let r = Reader::open(&discovery, !prefs.disable_peers).await?;
        // Game downloads can be hundreds of MiB. Keep discovery and individual
        // block timeouts short, even on the longer play path.
        let seconds = if address.as_ref().is_some_and(|a| a.play) {
            600
        } else {
            60
        };
        let viewer = prefs
            .account()
            .and_then(|profile| PublicKey::from_bech32(&profile.npub).ok());
        let response = tokio::time::timeout(Duration::from_secs(seconds), async {
            if let Some(address) = address {
                catalog::resolve(&r, address, library, viewer, &discovery).await
            } else {
                crate::activity::load(&r, viewer).await
            }
        })
        .await;
        let _ = tokio::time::timeout(Duration::from_secs(2), r.close()).await;
        response.context("The game request timed out")?
    })
}

pub struct Player {
    package: Option<Package>,
    engine: Option<Runtime>,
    save_path: PathBuf,
    network: Option<Session>,
    seed: u32,
    multiplayer: bool,
    net_mode: String,
    max_players: u16,
    pending: Vec<Texture>,
    last_save: Instant,
    dirty: bool,
    pub mixer: std::sync::Arc<std::sync::Mutex<Mixer>>,
}
impl Player {
    pub fn new(package: Package, saves: &Path, mode: &str) -> Result<Self> {
        Self::new_with(package, saves, mode, JoinOptions::default())
    }
    pub fn new_with(package: Package, saves: &Path, mode: &str, join: JoinOptions) -> Result<Self> {
        let seed = rand::random();
        let info = &package.manifest;
        let multiplayer = info.multiplayer;
        let net_mode = info.net_mode.clone();
        let ceiling = if net_mode == "mesh" { 9 } else { 64 };
        let max_players = info
            .max_players
            .unwrap_or(ceiling)
            .min(ceiling)
            .clamp(2, 64);
        let network = if mode.is_empty() {
            None
        } else {
            ensure!(multiplayer, "This game is single player");
            let elected = net_mode != "mesh";
            Some(if mode == "world" {
                Session::world_with(None, elected, join)?
            } else if mode.starts_with("#world=") {
                Session::world_with(Some(mode), elected, join)?
            } else if mode.starts_with("#join=") {
                Session::join_with(mode, join)?
            } else if net_mode != "host" {
                Session::world_with((mode != "host").then_some(mode), elected, join)?
            } else if mode == "host" || mode == "host-open" {
                Session::host_with(
                    seed,
                    HostOptions {
                        access: if mode == "host-open" {
                            crate::net::Access::Open
                        } else {
                            crate::net::Access::Link
                        },
                        max_players,
                        title: info.title.clone(),
                        game_link: join.game_link,
                        keys: join.keys,
                    },
                )?
            } else {
                Session::join_with(mode, join)?
            })
        };
        let save_path = saves.join(&package.id);
        let mut player = Self {
            package: Some(package),
            engine: None,
            save_path,
            network,
            seed,
            multiplayer,
            net_mode,
            max_players,
            pending: vec![],
            last_save: Instant::now(),
            dirty: false,
            mixer: Default::default(),
        };
        if player.network.is_none() {
            player.start(seed, 0)?
        }
        Ok(player)
    }
    pub fn host_live(&mut self) -> Result<()> {
        self.host_live_with(HostOptions {
            max_players: self.max_players,
            ..HostOptions::default()
        })
    }
    pub fn host_live_with(&mut self, mut options: HostOptions) -> Result<()> {
        ensure!(self.multiplayer, "This game is single player");
        ensure!(
            self.net_mode == "host",
            "Shared worlds restart in multiplayer mode"
        );
        ensure!(self.network.is_none(), "Multiplayer is already active");
        options.max_players = options.max_players.clamp(2, self.max_players);
        self.save()?;
        self.network = Some(Session::host_with(self.seed, options)?);
        Ok(())
    }
    pub fn set_max_players(&self, limit: u16) -> Result<()> {
        let net = self.network.as_ref().context("Multiplayer is not active")?;
        net.set_max_players(limit.clamp(2, self.max_players));
        Ok(())
    }
    pub fn stop_host(&mut self) -> Result<()> {
        let Some(status) = self.status() else {
            return Ok(());
        };
        ensure!(
            !status.world && status.role == 1,
            "Only a host session can return to solo directly"
        );
        self.network = None;
        Ok(())
    }
    fn start(&mut self, seed: u32, role: u32) -> Result<()> {
        // A shared room must not receive the player's local single-player save.
        let save = if role == 0 && self.save_path.try_exists()? {
            let file = std::fs::File::open(&self.save_path)?;
            let mut data = vec![];
            use std::io::Read;
            file.take(4 * 1024 * 1024 + 1).read_to_end(&mut data)?;
            ensure!(data.len() <= 4 * 1024 * 1024, "Oversized save");
            Some(data)
        } else {
            None
        };
        let package = self.package.as_ref().context("Game already started")?;
        let source = package.source();
        let (assets, textures) = package.assets()?;
        self.pending = textures;
        self.engine = Some(Runtime::with_memory_limit(
            source,
            seed,
            &assets,
            save.as_deref(),
            role,
            package.manifest.memory_mib,
        )?);
        // The guest owns the loaded packs now. Keep only the running instance.
        self.package = None;
        Ok(())
    }
    pub fn is_stepping(&self) -> bool {
        self.engine.as_ref().is_some_and(Runtime::is_stepping)
    }
    pub fn players(&self) -> Vec<crate::net::roster::PlayerRow> {
        self.network
            .as_ref()
            .map(|net| net.roster.rows(&net.status()))
            .unwrap_or_default()
    }
    pub fn hud_players(&self, max_peers: usize) -> Vec<crate::net::roster::PlayerRow> {
        self.network
            .as_ref()
            .map(|net| net.roster.rows_capped(&net.status(), max_peers))
            .unwrap_or_default()
    }
    pub fn status(&self) -> Option<Status> {
        self.network.as_ref().map(Session::status)
    }
    pub fn send_chat(&self, text: &str, display_name: Option<&str>) -> Option<ChatMessage> {
        self.network
            .as_ref()
            .and_then(|net| net.send_chat(text, display_name))
    }
    pub fn chat_messages(&self) -> (u64, Vec<ChatMessage>) {
        self.network
            .as_ref()
            .map(Session::chat_messages)
            .unwrap_or_default()
    }
    pub fn send_voice(&self, opus_bytes: &[u8], seq: u32, timestamp_ms: u32) {
        if let Some(net) = &self.network {
            net.send_voice(opus_bytes, seq, timestamp_ms);
        }
    }
    pub fn set_voice_listen(&self, enabled: bool) {
        if let Some(net) = &self.network {
            net.set_voice_listen(enabled);
        }
    }
    pub fn set_voice_speak_armed(&self, armed: bool) {
        if let Some(net) = &self.network {
            net.set_voice_speak_armed(armed);
        }
    }
    pub fn drain_voice(&self) -> Vec<VoicePacket> {
        self.network
            .as_ref()
            .map(Session::drain_voice)
            .unwrap_or_default()
    }
    pub fn step(&mut self, input: &[u8; 128], dt: f32) -> Result<Frame> {
        let mut frame = Frame::default();
        self.step_into(input, dt, &mut frame)?;
        Ok(frame)
    }
    pub fn step_into(&mut self, input: &[u8; 128], dt: f32, frame: &mut Frame) -> Result<()> {
        let mut bytes = *input;
        if !self.multiplayer {
            let flags = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) & !(1 << 4);
            bytes[12..16].copy_from_slice(&flags.to_le_bytes());
        }
        if let Some(status) = self.status() {
            if let Some(error) = status.error {
                bail!("{error}")
            }
            if !status.connected {
                if self.engine.is_none() {
                    frame.clear();
                    return Ok(());
                }
            } else {
                if self.engine.is_none() {
                    self.start(status.seed, status.role)?
                }
                for (slot, value) in [status.role, status.peer_id, status.peer_count, 1]
                    .into_iter()
                    .enumerate()
                {
                    bytes[64 + 4 * slot..68 + 4 * slot].copy_from_slice(&value.to_le_bytes());
                }
            }
        }
        let dt = if dt.is_finite() {
            dt.clamp(0., 100.)
        } else {
            16.
        };
        self.engine
            .as_mut()
            .context("Waiting for game")?
            .step_into(
                &bytes,
                dt,
                |cap| {
                    self.network
                        .as_mut()
                        .map_or_else(Vec::new, |net| net.receive(cap))
                },
                frame,
            )?;
        if let Some(net) = &mut self.network {
            net.send(&frame.net)?;
            net.resolve_hud(&mut frame.hud);
        }
        if !self.pending.is_empty() {
            self.pending.append(&mut frame.textures);
            frame.textures = std::mem::take(&mut self.pending);
        }
        if !frame.cues.is_empty() || !frame.pcm.is_empty() {
            self.mixer.lock().unwrap().push(frame);
        }
        self.dirty |= frame.flags & 4 != 0;
        if self.dirty && self.last_save.elapsed() >= Duration::from_secs(3) {
            self.save()?
        }
        Ok(())
    }
    pub fn save(&mut self) -> Result<()> {
        if self.network.is_some() || self.is_stepping() {
            return Ok(());
        }
        let data = match &mut self.engine {
            Some(w) => w.save()?,
            None => None,
        };
        if let Some(bytes) = data {
            let dir = self.save_path.parent().context("Missing save folder")?;
            std::fs::create_dir_all(dir)?;
            let mut file = tempfile::NamedTempFile::new_in(dir)?;
            file.write_all(&bytes)?;
            file.persist(&self.save_path)?;
        }
        self.last_save = Instant::now();
        self.dirty = false;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::tests::guest;
    use std::collections::BTreeMap;

    #[test]
    fn only_a_solo_game_receives_the_private_save() -> Result<()> {
        let module = guest(
            r#"(i32.store (i32.const 80) (i32.const 768))
               (i32.store (i32.const 84) (i32.const 4))"#,
            "",
            r#"(func (export "load_save") (param i32) (result i32) i32.const 1)
               (func (export "write_save") (result i32) i32.const 4)"#,
        );
        let files = BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"A","objective":"B","multiplayer":true}"#.to_vec(),
            ),
            ("game.wasm".into(), module),
        ]);
        let package = Package::from_files(files.clone())?;
        let saves = tempfile::tempdir()?;
        let file = saves.path().join(&package.id);
        std::fs::write(&file, b"solo")?;
        let mut player = Player::new(package, saves.path(), "")?;
        let read = |player: &mut Player| player.engine.as_mut().unwrap().save();
        assert_eq!(read(&mut player)?.unwrap(), b"solo");
        for role in [1, 2, 3] {
            assert!(player.package.is_none());
            player.package = Some(Package::from_files(files.clone())?);
            player.start(42, role)?;
            assert_eq!(read(&mut player)?.unwrap(), [0; 4]);
        }
        assert_eq!(std::fs::read(file)?, b"solo");
        Ok(())
    }

    #[test]
    fn multiplayer_menu_flag_is_scoped_to_multiplayer_games() -> Result<()> {
        // Mirror input flags bit 4 (16) into STEP_OPEN_MULTIPLAYER (8) when present.
        let module = guest(
            "",
            r#"(if (i32.and (i32.load (i32.const 140)) (i32.const 16))
                   (then (return (i32.const 9))))"#,
            "",
        );
        let saves = tempfile::tempdir()?;
        let mut input = [0u8; 128];
        input[12..16].copy_from_slice(&(4u32 | 16).to_le_bytes());
        input[24..28].copy_from_slice(&1u32.to_le_bytes());

        let solo_pkg = Package::from_files(BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"Solo","objective":"B"}"#.to_vec(),
            ),
            ("game.wasm".into(), module.clone()),
        ]))?;
        let mut solo = Player::new(solo_pkg, saves.path(), "")?;
        assert_eq!(solo.step(&input, 16.0)?.flags, 1);
        assert!(solo.host_live().is_err());

        let mp_pkg = Package::from_files(BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"MP","objective":"B","multiplayer":true}"#.to_vec(),
            ),
            ("game.wasm".into(), module),
        ]))?;
        let mut mp = Player::new(mp_pkg, saves.path(), "")?;
        assert_eq!(mp.step(&input, 16.0)?.flags, 9);
        Ok(())
    }

    #[test]
    fn live_host_upgrade_preserves_running_wasm_and_transitions_role() -> Result<()> {
        // Track step count in guest memory at 1024; write (step_count << 8) | net_role
        // into scene word 0 (offset 256) so we can verify state survives solo -> host -> solo.
        let module = guest(
            "",
            r#"(local $n i32)
               (local.set $n (i32.add (i32.load (i32.const 1024)) (i32.const 1)))
               (i32.store (i32.const 1024) (local.get $n))
               (i32.store (i32.const 256)
                 (i32.or (i32.shl (local.get $n) (i32.const 8))
                         (i32.load (i32.const 192))))"#,
            "",
        );
        let saves = tempfile::tempdir()?;
        let pkg = Package::from_files(BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"Quake","objective":"Arena","multiplayer":true,"maxPlayers":16}"#.to_vec(),
            ),
            ("game.wasm".into(), module),
        ]))?;
        let mut player = Player::new(pkg, saves.path(), "")?;
        let mut input = [0u8; 128];
        input[12..16].copy_from_slice(&(4u32 | 16).to_le_bytes());

        let f1 = player.step(&input, 16.0)?;
        assert_eq!(f1.scene[0], 1 << 8); // step 1, ROLE_SOLO

        player.host_live()?;
        assert_eq!(player.status().unwrap().max_players, 16);
        player.set_max_players(8)?;
        assert_eq!(player.status().unwrap().max_players, 8);

        let deadline = Instant::now() + Duration::from_secs(10);
        let mut hosted_word = 0u32;
        while Instant::now() < deadline {
            let f = player.step(&input, 16.0)?;
            if (f.scene[0] & 0xff) == 1 {
                hosted_word = f.scene[0];
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        assert_eq!(hosted_word & 0xff, 1, "expected live ROLE_HOST transition");
        assert!(
            (hosted_word >> 8) >= 2,
            "expected running WASM instance state to be preserved"
        );

        player.stop_host()?;
        let after = player.step(&input, 16.0)?;
        assert_eq!(
            after.scene[0] & 0xff,
            0,
            "expected live return to ROLE_SOLO"
        );
        assert_eq!(after.scene[0] >> 8, (hosted_word >> 8) + 1);
        Ok(())
    }
}
