//! Shared player lifecycle. Platform shells own windows, inputs and audio devices.
use crate::{
    address::Address,
    audio::Mixer,
    catalog,
    frame::{Frame, Texture},
    net::{Session, Status},
    package::Package,
    runtime::Runtime,
    store::Reader,
};
use anyhow::{Context, Result, bail, ensure};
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
        let response = tokio::time::timeout(Duration::from_secs(seconds), async {
            if let Some(address) = address {
                catalog::resolve(&r, address, library).await
            } else {
                crate::activity::load(&r).await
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
    pending: Vec<Texture>,
    last_save: Instant,
    dirty: bool,
    pub mixer: std::sync::Arc<std::sync::Mutex<Mixer>>,
}
impl Player {
    pub fn new(package: Package, saves: &Path, mode: &str) -> Result<Self> {
        let seed = rand::random();
        let info = &package.manifest;
        let network = if mode.is_empty() {
            None
        } else {
            ensure!(info.multiplayer, "This game is single player");
            Some(if info.net_mode != "host" {
                Session::world((mode != "host").then_some(mode), info.net_mode == "elected")?
            } else if mode == "host" {
                Session::host(seed)?
            } else {
                Session::join(mode)?
            })
        };
        let save_path = saves.join(&package.id);
        let mut player = Self {
            package: Some(package),
            engine: None,
            save_path,
            network,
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
    pub fn status(&self) -> Option<Status> {
        self.network.as_ref().map(Session::status)
    }
    pub fn step(&mut self, input: &[u8; 128], dt: f32) -> Result<Frame> {
        let mut frame = Frame::default();
        self.step_into(input, dt, &mut frame)?;
        Ok(frame)
    }
    pub fn step_into(&mut self, input: &[u8; 128], dt: f32, frame: &mut Frame) -> Result<()> {
        let mut bytes = *input;
        if let Some(status) = self.status() {
            if let Some(error) = status.error {
                bail!("{error}")
            }
            if !status.connected {
                frame.clear();
                return Ok(());
            }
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
            net.send(&frame.net)?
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
}
