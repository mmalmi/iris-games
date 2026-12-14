//! Package identity and limits match src/game-import.ts and src/sandbox/spec.ts.
//! The caller supplies the directory. Guest bytes never select a host path.
use crate::{
    frame::Texture,
    runtime::{DEFAULT_MEMORY_MIB, check_memory_mib},
};
use anyhow::{Context, Result, ensure};
use cap_std::{ambient_authority, fs::Dir};
use image::ImageReader;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    io::{Cursor, Read},
    path::Path,
};

const MB: usize = 1024 * 1024;
pub type Assets = (Vec<(u32, Vec<u8>)>, Vec<Texture>);
type Files = BTreeMap<String, Vec<u8>>;

#[derive(Debug, Deserialize, Serialize)]
pub struct Control {
    action: String,
    key: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Manifest {
    pub engine: String,
    pub title: String,
    pub objective: String,
    #[serde(
        rename = "memoryMiB",
        default = "default_memory_mib",
        deserialize_with = "memory_mib"
    )]
    pub memory_mib: u16,
    #[serde(default)]
    pub multiplayer: bool,
    #[serde(default)]
    pub pointer_lock: bool,
    #[serde(default = "host")]
    pub net_mode: String,
    #[serde(default = "none")]
    touch_controls: String,
    #[serde(default)]
    controls: Vec<Control>,
    #[serde(default)]
    assets: Vec<String>,
}
fn default_memory_mib() -> u16 {
    DEFAULT_MEMORY_MIB
}

// Accept JSON numbers with integral values, including 1.0, just like Number.isInteger.
fn memory_mib<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u16, D::Error> {
    let value = f64::deserialize(d)?;
    let mib = value as u16;
    if value != f64::from(mib) {
        return Err(serde::de::Error::custom("Expected integer memoryMiB"));
    }
    check_memory_mib(mib).map_err(serde::de::Error::custom)?;
    Ok(mib)
}

fn host() -> String {
    "host".into()
}
fn none() -> String {
    "none".into()
}

pub struct Package {
    pub id: String,
    pub manifest: Manifest,
    files: Files,
}

pub(crate) fn label(s: &str, limit: usize) -> bool {
    !s.trim().is_empty() && s.encode_utf16().count()<=limit &&
    !s.chars().any(|c| c.is_control() || matches!(c,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
}

pub fn valid_name(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'_')
}
pub fn valid_asset(path: &str) -> bool {
    path.len() <= 128
        && path
            .strip_prefix("assets/")
            .and_then(|s| s.rsplit_once('.'))
            .is_some_and(|(body, ext)| {
                matches!(ext, "png" | "webp" | "pak") && body.split('/').all(valid_name)
            })
}

pub fn manifest(bytes: &[u8]) -> Result<Manifest> {
    ensure!(bytes.len() <= 4096, "Oversized game.json");
    let info: Manifest = serde_json::from_slice(bytes).context("Expected a wasm-v1 game folder")?;
    ensure!(
        info.engine == "wasm-v1" && label(&info.title, 48) && label(&info.objective, 120),
        "Invalid wasm-v1 game details"
    );
    ensure!(
        matches!(info.net_mode.as_str(), "host" | "mesh" | "elected")
            && matches!(info.touch_controls.as_str(), "none" | "dpad" | "fps"),
        "Invalid controls or multiplayer mode"
    );
    let mut seen = HashSet::new();
    ensure!(
        info.assets.len() <= 32
            && info
                .assets
                .iter()
                .all(|s| valid_asset(s) && seen.insert(s.as_str())),
        "Invalid or duplicate asset"
    );
    seen.clear();
    ensure!(
        info.controls.len() <= 24
            && info.controls.iter().all(|c| label(&c.action, 32)
                && seen.insert(c.action.trim())
                && (1..=24).contains(&c.key.len())
                && c.key.bytes().all(|x| x.is_ascii_alphanumeric())),
        "Invalid control binding"
    );
    Ok(info)
}

impl Package {
    pub fn from_files(files: Files) -> Result<Self> {
        let spec = manifest(files.get("game.json").context("Missing game.json")?)?;
        ensure!(
            (files.len() == 1)
                || (spec.engine == "wasm-v1"
                    && files.len() == spec.assets.len() + 2
                    && files.contains_key("game.wasm")
                    && spec.assets.iter().all(|s| files.contains_key(s))),
            "Game files differ from the manifest"
        );
        let mut digest = Sha256::new();
        let mut total = 0;
        for (name, data) in &files {
            total += data.len();
            let limit = if name == "game.wasm" { 4 * MB } else { 32 * MB };
            ensure!(
                !data.is_empty() && data.len() <= limit && total <= 48 * MB,
                "Empty or oversized game file"
            );
            digest.update(name.as_bytes());
            digest.update([0]);
            digest.update(Sha256::digest(data));
        }
        Ok(Self {
            id: hex::encode(digest.finalize()),
            manifest: spec,
            files,
        })
    }

    pub fn open(root: &Path) -> Result<Self> {
        let dir =
            Dir::open_ambient_dir(root, ambient_authority()).context("Select a game folder")?;
        let read = |path: &str, max: usize| -> Result<Vec<u8>> {
            ensure!(
                dir.symlink_metadata(path)?.is_file(),
                "Expected a regular file"
            );
            let mut data = Vec::new();
            dir.open(path)?
                .take((max + 1) as u64)
                .read_to_end(&mut data)?;
            ensure!(
                !data.is_empty() && data.len() <= max,
                "Empty or oversized file"
            );
            Ok(data)
        };
        let json = read("game.json", 4096).context("Choose a folder containing game.json")?;
        let spec = manifest(&json)?;
        let wasm = read("game.wasm", 4 * MB).context("Missing or oversized game.wasm")?;
        let mut remaining = 48 * MB - json.len() - wasm.len();
        let mut files = BTreeMap::from([("game.json".into(), json), ("game.wasm".into(), wasm)]);
        for path in spec.assets {
            let bytes = read(&path, remaining.min(32 * MB))
                .context("Could not read the declared assets")?;
            remaining -= bytes.len();
            files.insert(path, bytes);
        }
        Self::from_files(files)
    }

    pub fn source(&self) -> &[u8] {
        &self.files["game.wasm"]
    }

    pub fn assets(&self) -> Result<Assets> {
        let mut pak = Vec::new();
        let mut images = Vec::new();
        let mut size = 0;
        for (index, path) in self.manifest.assets.iter().enumerate() {
            let id = index as u32 + 1;
            let data = &self.files[path];
            if path.ends_with(".pak") {
                pak.push((id, data.clone()));
                continue;
            }
            let mut reader = ImageReader::new(Cursor::new(data)).with_guessed_format()?;
            let mut limits = image::Limits::default();
            limits.max_image_width = Some(2048);
            limits.max_image_height = Some(2048);
            limits.max_alloc = Some(64 * MB as u64);
            reader.limits(limits);
            let image = reader.decode()?.into_rgba8();
            size += image.len();
            ensure!(size <= 64 * MB, "Image budget exceeded");
            images.push(Texture {
                id,
                width: image.width(),
                height: image.height(),
                flags: 7,
                rgba: image.into_raw(),
            });
        }
        Ok((pak, images))
    }

    // Only the files declared and validated above are installed, never directory metadata.
    pub fn install(&self, library: &Path) -> Result<()> {
        crate::runtime::policy::check(self.source(), self.manifest.memory_mib)?;
        std::fs::create_dir_all(library)?;
        let dest = library.join(&self.id);
        if dest.exists() {
            ensure!(
                Self::open(&dest)?.id == self.id,
                "The installed game was modified"
            );
            return Ok(());
        }
        let staging = tempfile::tempdir_in(library)?;
        for (path, data) in &self.files {
            let file = staging.path().join(path);
            std::fs::create_dir_all(file.parent().unwrap())?;
            std::fs::write(file, data)?;
        }
        std::fs::rename(staging.path(), dest)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn memory_mib_is_optional_and_bounded() {
        let parse = |extra: &str| {
            manifest(
                format!(r#"{{"engine":"wasm-v1","title":"A","objective":"B"{extra}}}"#).as_bytes(),
            )
        };
        assert_eq!(parse("").unwrap().memory_mib, 128);
        for (value, limit) in [("1", 1), ("1.0", 1), ("192", 192), ("256", 256)] {
            let info = parse(&format!(r#","memoryMiB":{value}"#)).unwrap();
            assert_eq!(info.memory_mib, limit);
            assert_eq!(serde_json::to_value(info).unwrap()["memoryMiB"], limit);
        }
        for value in [
            "-1", "0", "1.5", "257", "65536", r#""256""#, "false", "null",
        ] {
            assert!(
                parse(&format!(r#","memoryMiB":{value}"#)).is_err(),
                "{value}"
            );
        }
        assert!(parse(r#","memoryMib":256"#).is_err());
    }

    #[test]
    fn refuses_imports_before_install() {
        let files = BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"A","objective":"B"}"#.to_vec(),
            ),
            (
                "game.wasm".into(),
                wat::parse_str(r#"(module (import "host" "net" (func)))"#).unwrap(),
            ),
        ]);
        let library = tempfile::tempdir().unwrap();
        assert!(
            Package::from_files(files)
                .unwrap()
                .install(library.path())
                .is_err()
        );
        assert_eq!(library.path().read_dir().unwrap().count(), 0);
    }
    #[test]
    fn asset_boundary() {
        for name in [
            "assets/../file.png",
            "/assets/a.png",
            "assets/.pak",
            "assets/sub//a.png",
            "assets/a.PNG",
            "assets/a.js",
            "assets/x\\a.pak",
        ] {
            assert!(!valid_asset(name))
        }
        assert!(valid_asset("assets/level-1/sprite_1.webp"));
        let mut info: serde_json::Value =
            serde_json::from_str(include_str!("../../examples/star-catch/game.json")).unwrap();
        assert!(manifest(&serde_json::to_vec(&info).unwrap()).is_ok());
        info["relay"] = "wss://bad.invalid".into();
        assert!(manifest(&serde_json::to_vec(&info).unwrap()).is_err());
    }
    #[cfg(unix)]
    #[test]
    fn rejects_symlink_escape() {
        let folder = tempfile::tempdir().unwrap();
        let game = folder.path().join("game");
        std::fs::create_dir(&game).unwrap();
        std::fs::write(
            game.join("game.json"),
            br#"{"engine":"wasm-v1","title":"A","objective":"B","assets":["assets/file.pak"]}"#,
        )
        .unwrap();
        std::fs::write(game.join("game.wasm"), [1]).unwrap();
        std::fs::write(folder.path().join("file.pak"), [1]).unwrap();
        std::os::unix::fs::symlink("..", game.join("assets")).unwrap();
        assert!(Package::open(&game).is_err());
    }
}
