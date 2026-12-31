//! Package identity and limits match src/game-import.ts and src/sandbox/spec.ts.
//! The caller supplies the directory. Guest bytes never select a host path.
use crate::{
    frame::Texture,
    runtime::{DEFAULT_MEMORY_MIB, check_memory_mib},
};
use anyhow::{Context, Result, bail, ensure};
use cap_std::{ambient_authority, fs::Dir};
use hashtree_core::{Cid, nhash_decode, nhash_encode_full};
use image::ImageReader;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    io::{Cursor, Read},
    path::{Path, PathBuf},
};

const MB: usize = 1024 * 1024;
pub(crate) const MAX_TOTAL: u64 = 4096 * MB as u64;
pub(crate) const MAX_PACK: usize = 1024 * MB;
pub(crate) const MAX_IMAGE: usize = 64 * MB;
pub(crate) const MAX_MODULE: usize = 64 * MB;
pub const MAX_MANIFEST: usize = 256 * 1024;
pub(crate) const MAX_ASSETS: usize = 256;
pub(crate) const MAX_LAZY_ASSETS: usize = 1024;

pub(crate) fn file_limit(path: &str) -> usize {
    match path {
        "game.json" => MAX_MANIFEST,
        "game.wasm" => MAX_MODULE,
        name if valid_asset(name) => {
            if name.ends_with(".pak") {
                MAX_PACK
            } else {
                MAX_IMAGE
            }
        }
        _ => 0,
    }
}

pub type Assets<'a> = (Vec<(u32, &'a [u8])>, Vec<Texture>);
type Files = BTreeMap<String, Vec<u8>>;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AssetSource {
    pub url: String,
    pub size: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Control {
    pub action: String,
    pub key: String,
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
    #[serde(default, deserialize_with = "max_players")]
    pub max_players: Option<u16>,
    #[serde(default = "none")]
    touch_controls: String,
    #[serde(default)]
    pub save_format: Option<String>,
    #[serde(default)]
    pub controls: Vec<Control>,
    #[serde(default)]
    pub(crate) assets: Vec<String>,
    #[serde(default)]
    pub lazy_assets: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub asset_sources: BTreeMap<String, AssetSource>,
}
impl Manifest {
    pub(crate) fn asset_limit(&self, path: &str, lazy: bool) -> usize {
        let limit = file_limit(path);
        if path.ends_with(".pak") && !lazy {
            limit.min(usize::from(self.memory_mib) * MB)
        } else {
            limit
        }
    }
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

fn max_players<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u16>, D::Error> {
    let Some(value) = Option::<f64>::deserialize(d)? else {
        return Ok(None);
    };
    let count = value as u16;
    if value != f64::from(count) || !(2..=64).contains(&count) {
        return Err(serde::de::Error::custom(
            "Expected integer maxPlayers from 2 to 64",
        ));
    }
    Ok(Some(count))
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
    lazy: Option<LazyManifest>,
    pub(crate) library_root: Option<PathBuf>,
}

// Native installation metadata only. Never read this file from a user
// import, or interpret a guest-supplied path or URL as a delivery source.
const LAZY_INDEX: &str = ".iris-lazy.json";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct LazyManifest {
    files: BTreeMap<String, (String, usize)>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    external: BTreeSet<String>,
    payload: Option<String>,
    author: Option<String>,
}

pub(crate) enum LazyAsset {
    Local(Vec<u8>),
    Haps {
        cid: String,
        size: usize,
        external: bool,
    },
}

#[derive(Default)]
pub(crate) struct LazyAssets {
    pub slots: BTreeMap<u32, LazyAsset>,
    pub images: HashSet<u32>,
    pub payload: Option<String>,
    pub author: Option<nostr::PublicKey>,
    pub root: Option<PathBuf>,
}

pub(crate) fn decode_image(id: u32, data: &[u8]) -> Result<Texture> {
    ensure!((1..1024).contains(&id), "Invalid texture slot");
    let mut reader = ImageReader::new(Cursor::new(data)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(256 * MB as u64);
    reader.limits(limits);
    let image = reader.decode()?.into_rgba8();
    let (width, height) = (image.width(), image.height());
    let rgba = image.into_raw();
    let mips = crate::renderer::image::build_mip_chain(&rgba, width, height);
    Ok(Texture {
        id,
        width,
        height,
        flags: 7,
        rgba,
        mips,
    })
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
    path.len() <= 256
        && path
            .strip_prefix("assets/")
            .and_then(|s| s.rsplit_once('.'))
            .is_some_and(|(body, ext)| {
                matches!(ext, "png" | "webp" | "pak") && body.split('/').all(valid_name)
            })
}

pub fn valid_save_format(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.as_bytes()
            .first()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && !s.ends_with('/')
        && !s.ends_with('.')
        && !s.contains("//")
        && !s.contains("..")
        && s.bytes().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'_' | b'/' | b'-')
        })
}

/// Validate a content-addressed CHK Hashtree asset source (`htree://nhash1…`).
pub(crate) fn parse_asset_source_cid(url: &str) -> Result<Cid> {
    let value = url
        .strip_prefix("htree://")
        .context("Invalid asset source URL")?;
    ensure!(
        value.len() <= 132 && value.starts_with("nhash1"),
        "Invalid asset source URL"
    );
    let decoded = nhash_decode(value).context("Invalid asset source URL")?;
    let key = decoded
        .decrypt_key
        .context("Asset source must use CHK encryption")?;
    ensure!(
        !key.mode().is_randomized() && nhash_encode_full(&decoded)? == value,
        "Invalid asset source URL"
    );
    Ok(Cid::encrypted(decoded.hash, key))
}

pub fn manifest(bytes: &[u8]) -> Result<Manifest> {
    ensure!(bytes.len() <= MAX_MANIFEST, "Oversized game.json");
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
    ensure!(
        info.save_format.as_deref().is_none_or(valid_save_format),
        "Invalid saveFormat identifier"
    );
    let mut seen = HashSet::new();
    ensure!(
        info.assets.len() <= MAX_ASSETS
            && info
                .assets
                .iter()
                .all(|s| valid_asset(s) && seen.insert(s.as_str())),
        "Invalid or duplicate asset"
    );
    let mut lazy_set = HashSet::new();
    ensure!(
        info.lazy_assets.len() <= MAX_LAZY_ASSETS
            && info
                .lazy_assets
                .iter()
                .all(|s| valid_asset(s) && seen.insert(s.as_str()) && lazy_set.insert(s.as_str())),
        "Invalid or duplicate lazy asset"
    );
    let mut total_ref_bytes: u64 = 0;
    for (path, source) in &info.asset_sources {
        ensure!(
            seen.contains(path.as_str()),
            "Asset source must match a declared asset"
        );
        parse_asset_source_cid(&source.url)?;
        let limit = info.asset_limit(path, lazy_set.contains(path.as_str()));
        ensure!(
            (1..=limit).contains(&source.size),
            "Invalid asset source size"
        );
        total_ref_bytes = total_ref_bytes
            .checked_add(source.size as u64)
            .context("Game package exceeds size limit")?;
        ensure!(
            total_ref_bytes <= MAX_TOTAL,
            "Game package exceeds size limit"
        );
    }
    seen.clear();
    ensure!(
        info.controls.len() <= 256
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
        Self::build(files, None)
    }

    #[cfg(test)]
    pub(crate) fn from_haps(
        files: Files,
        lazy: BTreeMap<String, (String, usize)>,
        payload: Option<String>,
        author: Option<String>,
    ) -> Result<Self> {
        Self::from_haps_with_external(files, lazy, BTreeSet::new(), payload, author)
    }

    pub(crate) fn from_haps_with_external(
        files: Files,
        lazy: BTreeMap<String, (String, usize)>,
        external: BTreeSet<String>,
        payload: Option<String>,
        author: Option<String>,
    ) -> Result<Self> {
        if lazy.is_empty() {
            ensure!(external.is_empty(), "Invalid lazy index");
            return Self::from_files(files);
        }
        Self::build(
            files,
            Some(LazyManifest {
                files: lazy,
                external,
                payload,
                author,
            }),
        )
    }

    fn build(files: Files, lazy: Option<LazyManifest>) -> Result<Self> {
        let spec = manifest(files.get("game.json").context("Missing game.json")?)?;
        let deferred = lazy.as_ref().map_or(0, |l| l.files.len());
        ensure!(
            (files.len() == 1 && lazy.is_none())
                || (files.len() + deferred == spec.assets.len() + spec.lazy_assets.len() + 2
                    && files.contains_key("game.wasm")
                    && spec.assets.iter().all(|s| files.contains_key(s))
                    && spec.lazy_assets.iter().all(|s| {
                        let local = files.contains_key(s);
                        let remote = lazy.as_ref().is_some_and(|i| i.files.contains_key(s));
                        local ^ remote
                    })),
            "Game files differ from the manifest"
        );
        // The signed package identity matches web's sandboxGameId. Hash
        // the literal CID for unloaded files, the bytes for local imports.
        let mut parts = BTreeMap::new();
        let mut remaining = MAX_TOTAL;
        let lazy_paths: HashSet<&str> = spec.lazy_assets.iter().map(String::as_str).collect();
        if let Some(index) = &lazy {
            ensure!(
                deferred > 0 && deferred <= spec.lazy_assets.len(),
                "Invalid lazy index"
            );
            if let Some(payload) = &index.payload {
                crate::address::pin(
                    payload
                        .strip_prefix("htree://")
                        .context("Invalid catalog")?,
                )?;
            }
            if let Some(author) = &index.author {
                nostr::PublicKey::from_hex(author)?;
            }
            for ext_name in &index.external {
                let (cid, size) = index
                    .files
                    .get(ext_name)
                    .context("Invalid external lazy asset")?;
                let src = spec
                    .asset_sources
                    .get(ext_name)
                    .context("External lazy asset missing from assetSources")?;
                ensure!(
                    *size == src.size && parse_asset_source_cid(&src.url)?.to_string() == *cid,
                    "External lazy asset differs from assetSources"
                );
            }
            for (name, (cid, size)) in &index.files {
                ensure!(lazy_paths.contains(name.as_str()), "Invalid lazy index");
                crate::haps::cid(cid)?;
                let cap = (spec.asset_limit(name, true) as u64).min(remaining);
                ensure!(
                    (1..=cap).contains(&(*size as u64)),
                    "Invalid lazy asset size"
                );
                remaining -= *size as u64;
                parts.insert(name, Sha256::digest(cid.as_bytes()));
            }
        }
        for (name, data) in &files {
            let cap =
                (spec.asset_limit(name, lazy_paths.contains(name.as_str())) as u64).min(remaining);
            ensure!(
                (1..=cap).contains(&(data.len() as u64)),
                "Empty or oversized game file"
            );
            remaining -= data.len() as u64;
            parts.insert(name, Sha256::digest(data));
        }
        let mut digest = Sha256::new();
        for (name, hash) in parts {
            digest.update(name.as_bytes());
            digest.update([0]);
            digest.update(hash);
        }
        Ok(Self {
            id: hex::encode(digest.finalize()),
            manifest: spec,
            files,
            lazy,
            library_root: None,
        })
    }

    pub fn open(root: &Path) -> Result<Self> {
        Self::open_dir_with_progress(root, false, None)
    }

    pub fn open_installed(root: &Path) -> Result<Self> {
        Self::open_dir_with_progress(root, true, None)
    }

    pub fn open_installed_with_progress(
        root: &Path,
        control: Option<&crate::app::LoadControl>,
    ) -> Result<Self> {
        Self::open_dir_with_progress(root, true, control)
    }

    /// Open a local game folder, fetching any missing eager `assetSources` from
    /// content-addressed Hashtree storage via `reader`. Local files take precedence.
    pub async fn open_with_reader(root: &Path, reader: &crate::store::Reader) -> Result<Self> {
        Self::open_with_reader_progress(root, reader, None).await
    }

    pub async fn open_with_reader_progress(
        root: &Path,
        reader: &crate::store::Reader,
        control: Option<&crate::app::LoadControl>,
    ) -> Result<Self> {
        let dir =
            Dir::open_ambient_dir(root, ambient_authority()).context("Select a game folder")?;
        let read_local = |path: &str, max: usize| -> Result<Vec<u8>> {
            Self::read_dir_file(&dir, path, max, control)
        };
        let json = read_local("game.json", MAX_MANIFEST)
            .context("Choose a folder containing game.json")?;
        let spec = manifest(&json)?;
        let wasm = read_local("game.wasm", MAX_MODULE).context("Missing or oversized game.wasm")?;
        let mut remaining = MAX_TOTAL - json.len() as u64 - wasm.len() as u64;
        let mut files = BTreeMap::from([("game.json".into(), json), ("game.wasm".into(), wasm)]);
        let mut missing_eager = Vec::new();
        for path in &spec.assets {
            let cap = remaining.min(spec.asset_limit(path, false) as u64) as usize;
            if dir.try_exists(path)? {
                let bytes = read_local(path, cap).context("Could not read the declared assets")?;
                remaining -= bytes.len() as u64;
                files.insert(path.clone(), bytes);
            } else if let Some(src) = spec.asset_sources.get(path) {
                ensure!(src.size <= cap, "Oversized asset source");
                remaining -= src.size as u64;
                let cid = parse_asset_source_cid(&src.url)?.to_string();
                missing_eager.push((path.clone(), cid, src.size));
            } else {
                bail!("Could not read the declared assets");
            }
        }
        let mut deferred = BTreeMap::new();
        let mut external = BTreeSet::new();
        for path in &spec.lazy_assets {
            let cap = remaining.min(spec.asset_limit(path, true) as u64) as usize;
            if dir.try_exists(path)? {
                let bytes = read_local(path, cap).context("Could not read the declared assets")?;
                remaining -= bytes.len() as u64;
                files.insert(path.clone(), bytes);
            } else if let Some(src) = spec.asset_sources.get(path) {
                ensure!(src.size <= cap, "Oversized asset source");
                remaining -= src.size as u64;
                let cid = parse_asset_source_cid(&src.url)?.to_string();
                deferred.insert(path.clone(), (cid, src.size));
                external.insert(path.clone());
            } else {
                bail!("Could not read the declared assets");
            }
        }
        if !missing_eager.is_empty() {
            if let Some(c) = control {
                let total_bytes: u64 = missing_eager.iter().map(|(_, _, s)| *s as u64).sum();
                c.set_byte_totals("Downloading game assets…", total_bytes, missing_eager.len());
            }
            let ctrl = control.cloned();
            let catalog = crate::haps::Catalog::new(
                move |h, limit| {
                    let ctrl = ctrl.clone();
                    async move {
                        if ctrl
                            .as_ref()
                            .is_some_and(crate::app::LoadControl::is_cancelled)
                        {
                            bail!("Cancelled");
                        }
                        let data = reader.get(h, limit).await?;
                        if let Some(c) = ctrl.as_ref() {
                            c.add_bytes(data.len() as u64);
                        }
                        Ok(data)
                    }
                },
                None,
            )?;
            for (path, cid, size) in missing_eager {
                if control.is_some_and(crate::app::LoadControl::is_cancelled) {
                    bail!("Cancelled");
                }
                let bytes = catalog.direct_file(&cid, size, 0..size).await?;
                if let Some(c) = control {
                    c.inc_files_done();
                }
                files.insert(path, bytes);
            }
        }
        Self::from_haps_with_external(files, deferred, external, None, None)
    }

    /// Open a local game folder for a library, fetching missing eager `assetSources`
    /// through the library's Hashtree reader only when needed and preserving the
    /// library root so deferred external `lazyAssets` load on demand.
    pub fn open_for_library(root: &Path, library: &Path) -> Result<Self> {
        Self::open_for_library_with_progress(root, library, None)
    }

    pub fn open_for_library_with_progress(
        root: &Path,
        library: &Path,
        control: Option<&crate::app::LoadControl>,
    ) -> Result<Self> {
        let app_root = library.parent().map(Path::to_owned);
        match Self::open_dir_with_progress(root, false, control) {
            Ok(mut pkg) => {
                if pkg.lazy.is_some() {
                    pkg.library_root = app_root;
                }
                Ok(pkg)
            }
            Err(err) => {
                if control.is_some_and(crate::app::LoadControl::is_cancelled) {
                    return Err(err);
                }
                let needs_network = Self::has_missing_eager_asset_sources(root).unwrap_or(false);
                if !needs_network {
                    return Err(err);
                }
                let cache_root = app_root.clone().unwrap_or_else(|| library.to_path_buf());
                if let Some(c) = control {
                    c.set_fraction(
                        "Downloading game assets…",
                        "Connecting to relays & peers",
                        0.05,
                    );
                }
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()?;
                let mut pkg = rt.block_on(async {
                    let prefs = crate::settings::Preferences::load(&cache_root)?;
                    let reader = crate::store::Reader::open(
                        &cache_root.join("Discovery"),
                        !prefs.disable_peers,
                    )
                    .await?;
                    let res = Self::open_with_reader_progress(root, &reader, control).await;
                    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), reader.close())
                        .await;
                    res
                })?;
                if pkg.lazy.is_some() {
                    pkg.library_root = app_root;
                }
                Ok(pkg)
            }
        }
    }

    fn has_missing_eager_asset_sources(root: &Path) -> Result<bool> {
        let dir = Dir::open_ambient_dir(root, ambient_authority())?;
        let meta = dir.symlink_metadata("game.json")?;
        if !meta.is_file() || meta.len() as usize > MAX_MANIFEST {
            return Ok(false);
        }
        let mut json = Vec::new();
        dir.open("game.json")?
            .take((MAX_MANIFEST + 1) as u64)
            .read_to_end(&mut json)?;
        let spec = manifest(&json)?;
        for path in &spec.assets {
            if !dir.try_exists(path)? && spec.asset_sources.contains_key(path) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Read just the bounded manifest for an installed game's Library entry.
    pub fn installed_manifest(root: &Path) -> Result<Manifest> {
        let dir = Dir::open_ambient_dir(root, ambient_authority())?;
        manifest(&Self::read_dir_file(&dir, "game.json", MAX_MANIFEST, None)?)
    }

    fn read_dir_file(
        dir: &Dir,
        path: &str,
        max: usize,
        control: Option<&crate::app::LoadControl>,
    ) -> Result<Vec<u8>> {
        if control.is_some_and(crate::app::LoadControl::is_cancelled) {
            bail!("Cancelled");
        }
        let meta = dir.symlink_metadata(path)?;
        ensure!(meta.is_file(), "Expected a regular file");
        let size = usize::try_from(meta.len())?;
        ensure!((1..=max).contains(&size), "Empty or oversized file");
        let mut data = Vec::with_capacity(size + 1);
        let mut reader = dir.open(path)?.take((size + 1) as u64);
        if let Some(c) = control {
            // Read into the final buffer. Keep large chunks off the worker stack.
            while data.len() < size {
                ensure!(!c.is_cancelled(), "Cancelled");
                let start = data.len();
                let end = (start + 256 * 1024).min(size);
                data.resize(end, 0);
                reader.read_exact(&mut data[start..])?;
                c.add_bytes((end - start) as u64);
            }
            ensure!(
                reader.read(&mut [0])? == 0,
                "Game file changed while loading"
            );
        } else {
            reader.read_to_end(&mut data)?;
        }
        ensure!(data.len() == size, "Game file changed while loading");
        Ok(data)
    }

    fn open_dir_with_progress(
        root: &Path,
        installed: bool,
        control: Option<&crate::app::LoadControl>,
    ) -> Result<Self> {
        let dir =
            Dir::open_ambient_dir(root, ambient_authority()).context("Select a game folder")?;
        let read = |path: &str,
                    max: usize,
                    track: Option<&crate::app::LoadControl>|
         -> Result<Vec<u8>> { Self::read_dir_file(&dir, path, max, track) };
        let json = read("game.json", MAX_MANIFEST, None)
            .context("Choose a folder containing game.json")?;
        let spec = manifest(&json)?;
        let mut lazy = if installed && !spec.lazy_assets.is_empty() && dir.try_exists(LAZY_INDEX)? {
            Some(serde_json::from_slice::<LazyManifest>(&read(
                LAZY_INDEX,
                256 * 1024,
                None,
            )?)?)
        } else {
            None
        };
        if let Some(c) = control {
            let mut total_bytes = dir
                .symlink_metadata("game.wasm")
                .map(|m| m.len())
                .unwrap_or(0);
            let mut files_total = 1usize;
            for path in &spec.assets {
                if let Ok(m) = dir.symlink_metadata(path) {
                    total_bytes = total_bytes.saturating_add(m.len());
                    files_total += 1;
                }
            }
            for path in &spec.lazy_assets {
                if lazy
                    .as_ref()
                    .is_some_and(|index| index.files.contains_key(path))
                {
                    continue;
                }
                if let Ok(m) = dir.symlink_metadata(path) {
                    total_bytes = total_bytes.saturating_add(m.len());
                    files_total += 1;
                }
            }
            if total_bytes > 0 {
                c.set_byte_totals(format!("Reading {}…", spec.title), total_bytes, files_total);
            }
        }
        let wasm =
            read("game.wasm", MAX_MODULE, control).context("Missing or oversized game.wasm")?;
        if let Some(c) = control {
            c.inc_files_done();
        }
        let mut remaining = MAX_TOTAL - json.len() as u64 - wasm.len() as u64;
        let mut files = BTreeMap::from([("game.json".into(), json), ("game.wasm".into(), wasm)]);
        for path in &spec.assets {
            let cap = remaining.min(spec.asset_limit(path, false) as u64) as usize;
            let bytes = read(path, cap, control).context("Could not read the declared assets")?;
            if let Some(c) = control {
                c.inc_files_done();
            }
            remaining -= bytes.len() as u64;
            files.insert(path.clone(), bytes);
        }
        if let Some(index) = &lazy {
            for path in &spec.lazy_assets {
                if index.files.contains_key(path) {
                    continue;
                }
                let cap = remaining.min(spec.asset_limit(path, true) as u64) as usize;
                let bytes =
                    read(path, cap, control).context("Could not read the declared assets")?;
                if let Some(c) = control {
                    c.inc_files_done();
                }
                remaining -= bytes.len() as u64;
                files.insert(path.clone(), bytes);
            }
        } else {
            let mut deferred = BTreeMap::new();
            let mut external = BTreeSet::new();
            for path in &spec.lazy_assets {
                let cap = remaining.min(spec.asset_limit(path, true) as u64) as usize;
                if dir.try_exists(path)? {
                    let bytes =
                        read(path, cap, control).context("Could not read the declared assets")?;
                    if let Some(c) = control {
                        c.inc_files_done();
                    }
                    remaining -= bytes.len() as u64;
                    files.insert(path.clone(), bytes);
                } else if !installed && let Some(src) = spec.asset_sources.get(path) {
                    ensure!(src.size <= cap, "Oversized asset source");
                    remaining -= src.size as u64;
                    let cid = parse_asset_source_cid(&src.url)?.to_string();
                    deferred.insert(path.clone(), (cid, src.size));
                    external.insert(path.clone());
                } else {
                    bail!("Could not read the declared assets");
                }
            }
            if !deferred.is_empty() {
                lazy = Some(LazyManifest {
                    files: deferred,
                    external,
                    payload: None,
                    author: None,
                });
            }
        }
        if let Some(c) = control {
            ensure!(!c.is_cancelled(), "Cancelled");
            c.set_fraction(
                format!("Verifying {}…", spec.title),
                "Checking package integrity",
                0.95,
            );
        }
        let mut package = Self::build(files, lazy)?;
        if installed && package.lazy.is_some() {
            ensure!(
                root.file_name().and_then(|s| s.to_str()) == Some(&package.id),
                "Installed game content has changed"
            );
        }
        if installed {
            package.library_root = root.parent().and_then(Path::parent).map(Path::to_owned);
        }
        Ok(package)
    }

    pub fn source(&self) -> &[u8] {
        &self.files["game.wasm"]
    }

    pub(crate) fn lazy_slot(&self, slot: u32) -> Option<&str> {
        let base = self.manifest.assets.len() as u32 + 1;
        self.manifest
            .lazy_assets
            .get(slot.checked_sub(base)? as usize)
            .map(String::as_str)
    }

    pub(crate) fn into_lazy_assets(mut self) -> LazyAssets {
        let mut out = LazyAssets::default();
        let mut lazy = self.lazy.take();
        out.root = self.library_root.take();
        if let Some(index) = &mut lazy {
            out.payload = index.payload.take();
            out.author = index
                .author
                .as_deref()
                .and_then(|s| nostr::PublicKey::from_hex(s).ok());
        }
        for slot in 1..=(self.manifest.assets.len() + self.manifest.lazy_assets.len()) as u32 {
            let Some(name) = self.lazy_slot(slot).map(String::from) else {
                continue;
            };
            let is_image = name.ends_with(".png") || name.ends_with(".webp");
            let is_external = lazy
                .as_ref()
                .is_some_and(|index| index.external.contains(&name));
            if let Some((cid, size)) = lazy.as_mut().and_then(|index| index.files.remove(&name)) {
                out.slots.insert(
                    slot,
                    LazyAsset::Haps {
                        cid,
                        size,
                        external: is_external,
                    },
                );
                if is_image {
                    out.images.insert(slot);
                }
            } else if let Some(bytes) = self.files.remove(&name) {
                out.slots.insert(slot, LazyAsset::Local(bytes));
                if is_image {
                    out.images.insert(slot);
                }
            }
        }
        out
    }

    pub fn assets(&self) -> Result<Assets<'_>> {
        self.assets_with_progress(None)
    }

    pub fn assets_with_progress(
        &self,
        on_image: Option<&(dyn Fn(usize, usize) + Sync)>,
    ) -> Result<Assets<'_>> {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let mut pak = Vec::new();
        let mut raw_images = Vec::new();
        for (index, path) in self.manifest.assets.iter().enumerate() {
            let id = index as u32 + 1;
            let data = &self.files[path];
            if path.ends_with(".pak") {
                pak.push((id, data.as_slice()));
                continue;
            }
            raw_images.push((id, data.as_slice()));
        }
        let total_images = raw_images.len();
        if let Some(cb) = on_image
            && total_images > 0
        {
            cb(0, total_images);
        }
        let images = if raw_images.len() <= 1 {
            let mut out = Vec::with_capacity(raw_images.len());
            for (id, data) in raw_images {
                out.push(decode_image(id, data)?);
                if let Some(cb) = on_image {
                    cb(out.len(), total_images);
                }
            }
            out
        } else {
            let decoded = AtomicUsize::new(0);
            let workers = std::thread::available_parallelism()
                .map_or(2, usize::from)
                .clamp(2, 8)
                .min(raw_images.len());
            let chunk_size = raw_images.len().div_ceil(workers);
            std::thread::scope(|scope| -> Result<Vec<Texture>> {
                let handles: Vec<_> = raw_images
                    .chunks(chunk_size)
                    .map(|chunk| {
                        let decoded_ref = &decoded;
                        scope.spawn(move || {
                            let mut part = Vec::with_capacity(chunk.len());
                            for &(id, data) in chunk {
                                part.push(decode_image(id, data)?);
                                let done = decoded_ref.fetch_add(1, Ordering::Relaxed) + 1;
                                if let Some(cb) = on_image {
                                    cb(done, total_images);
                                }
                            }
                            Ok::<_, anyhow::Error>(part)
                        })
                    })
                    .collect();
                let mut out = Vec::with_capacity(raw_images.len());
                for handle in handles {
                    let part = handle
                        .join()
                        .map_err(|_| anyhow::anyhow!("Asset image decoder failed"))??;
                    out.extend(part);
                }
                Ok(out)
            })?
        };
        let mut size = 0usize;
        for tex in &images {
            size += tex.rgba.len();
            ensure!(size <= 256 * MB, "Image budget exceeded");
        }
        Ok((pak, images))
    }

    // Only the files declared and validated above are installed, never directory metadata.
    pub fn install(&self, library: &Path) -> Result<()> {
        self.install_with_progress(library, None)
    }

    pub fn install_with_progress(
        &self,
        library: &Path,
        control: Option<&crate::app::LoadControl>,
    ) -> Result<()> {
        if let Some(c) = control {
            ensure!(!c.is_cancelled(), "Cancelled");
            c.set_fraction(
                format!("Installing {}…", self.manifest.title),
                "Checking WebAssembly sandbox",
                0.05,
            );
        }
        crate::runtime::policy::check(self.source(), self.manifest.memory_mib)?;
        std::fs::create_dir_all(library)?;
        let dest = library.join(&self.id);
        let index = self.lazy.as_ref().map(serde_json::to_vec).transpose()?;
        let total_bytes: u64 = self.files.values().map(|v| v.len() as u64).sum();
        if let Some(c) = control
            && total_bytes > 0
        {
            c.set_byte_totals(
                format!("Installing {}…", self.manifest.title),
                total_bytes,
                self.files.len(),
            );
        }
        if dest.exists() {
            // Compare an existing installation without allocating a second package.
            let dir = Dir::open_ambient_dir(&dest, ambient_authority())?;
            let mut buf = vec![0; 64 * 1024];
            for (name, expected) in &self.files {
                if let Some(c) = control {
                    ensure!(!c.is_cancelled(), "Cancelled");
                }
                let meta = dir.symlink_metadata(name)?;
                ensure!(
                    meta.is_file() && meta.len() == expected.len() as u64,
                    "The installed game was modified"
                );
                let mut file = dir.open(name)?;
                for chunk in expected.chunks(buf.len()) {
                    ensure!(
                        !control.is_some_and(crate::app::LoadControl::is_cancelled),
                        "Cancelled"
                    );
                    file.read_exact(&mut buf[..chunk.len()])?;
                    ensure!(
                        &buf[..chunk.len()] == chunk,
                        "The installed game was modified"
                    );
                    if let Some(c) = control {
                        c.add_bytes(chunk.len() as u64);
                    }
                }
                if let Some(c) = control {
                    c.inc_files_done();
                }
            }
            if let Some(index) = index {
                // A republished catalog may wrap the same immutable game.
                // Refresh routing metadata only after checking eager files.
                let mut file = tempfile::NamedTempFile::new_in(&dest)?;
                std::io::Write::write_all(&mut file, &index)?;
                file.persist(dest.join(LAZY_INDEX))?;
            }
            return Ok(());
        }
        let staging = tempfile::tempdir_in(library)?;
        for (path, data) in &self.files {
            if let Some(c) = control {
                ensure!(!c.is_cancelled(), "Cancelled");
            }
            let file = staging.path().join(path);
            std::fs::create_dir_all(file.parent().unwrap())?;
            if let Some(c) = control {
                use std::io::Write;
                let mut out = std::fs::File::create(&file)?;
                for chunk in data.chunks(256 * 1024) {
                    ensure!(!c.is_cancelled(), "Cancelled");
                    out.write_all(chunk)?;
                    c.add_bytes(chunk.len() as u64);
                }
                c.inc_files_done();
            } else {
                std::fs::write(file, data)?;
            }
        }
        if let Some(index) = index {
            std::fs::write(staging.path().join(LAZY_INDEX), index)?;
        }
        ensure!(
            !control.is_some_and(crate::app::LoadControl::is_cancelled),
            "Cancelled"
        );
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
        for (value, limit) in [
            ("1", 1),
            ("1.0", 1),
            ("192", 192),
            ("256", 256),
            ("512", 512),
            ("2048", 2048),
        ] {
            let info = parse(&format!(r#","memoryMiB":{value}"#)).unwrap();
            assert_eq!(info.memory_mib, limit);
            assert_eq!(serde_json::to_value(info).unwrap()["memoryMiB"], limit);
        }
        for value in [
            "-1", "0", "1.5", "2049", "65536", r#""256""#, "false", "null",
        ] {
            assert!(
                parse(&format!(r#","memoryMiB":{value}"#)).is_err(),
                "{value}"
            );
        }
        assert!(parse(r#","memoryMib":256"#).is_err());
    }

    #[test]
    fn lazy_pak_size_is_decoupled_from_memory_mib() {
        let spec = manifest(
            br#"{"engine":"wasm-v1","title":"A","objective":"B","memoryMiB":1,"assets":["assets/base.pak"],"lazyAssets":["assets/hd.pak"]}"#,
        )
        .unwrap();
        assert_eq!(spec.asset_limit("assets/base.pak", false), MB);
        assert_eq!(spec.asset_limit("assets/hd.pak", true), MAX_PACK);
        let two_mb = vec![7u8; 2 * MB];
        let files = BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"A","objective":"B","memoryMiB":1,"lazyAssets":["assets/hd.pak"]}"#
                    .to_vec(),
            ),
            ("game.wasm".into(), vec![1]),
            ("assets/hd.pak".into(), two_mb.clone()),
        ]);
        assert!(Package::from_files(files).is_ok());
        let eager_too_big = BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"A","objective":"B","memoryMiB":1,"assets":["assets/base.pak"]}"#
                    .to_vec(),
            ),
            ("game.wasm".into(), vec![1]),
            ("assets/base.pak".into(), two_mb),
        ]);
        assert!(Package::from_files(eager_too_big).is_err());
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

    #[test]
    fn save_format_is_optional_and_validated() {
        let ok = manifest(
            br#"{"engine":"wasm-v1","title":"A","objective":"B","saveFormat":"iris-worlds/v1"}"#,
        )
        .unwrap();
        assert_eq!(ok.save_format.as_deref(), Some("iris-worlds/v1"));
        let too_long = "a".repeat(65);
        for bad in [
            "",
            "UPPER/v1",
            "../escape",
            "iris-worlds//v1",
            "iris-worlds/",
            "iris-worlds.",
            too_long.as_str(),
        ] {
            let json = format!(
                r#"{{"engine":"wasm-v1","title":"A","objective":"B","saveFormat":"{bad}"}}"#
            );
            assert!(manifest(json.as_bytes()).is_err(), "{bad}");
        }
    }

    #[test]
    fn controls_limit_allows_256_and_rejects_257() {
        let make = |n: usize| {
            let controls: Vec<_> = (0..n)
                .map(|i| serde_json::json!({ "action": format!("Action {i}"), "key": format!("Key{i}") }))
                .collect();
            serde_json::to_vec(&serde_json::json!({
                "engine": "wasm-v1",
                "title": "A",
                "objective": "B",
                "controls": controls,
            }))
            .unwrap()
        };
        assert_eq!(manifest(&make(256)).unwrap().controls.len(), 256);
        assert!(manifest(&make(257)).is_err());
    }

    #[tokio::test]
    async fn asset_sources_validate_and_open_without_local_lazy_files() -> Result<()> {
        use hashtree_core::{HashTree, HashTreeConfig, MemoryStore};
        use std::sync::Arc;

        let store = Arc::new(MemoryStore::new());
        let tree = HashTree::new(HashTreeConfig::new(store.clone()).with_chunk_size(2 * MB));
        let lazy_bytes = vec![42u8; 64];
        let (lazy_cid, _) = tree.put_file(&lazy_bytes).await?;
        let lazy_url = format!(
            "htree://{}",
            nhash_encode_full(&hashtree_core::NHashData {
                hash: lazy_cid.hash,
                decrypt_key: lazy_cid.key,
            })?
        );
        let pub_tree = HashTree::new(HashTreeConfig::new(store.clone()).public());
        let (pub_cid, _) = pub_tree.put_file(&lazy_bytes).await?;
        let pub_url = format!(
            "htree://{}",
            nhash_encode_full(&hashtree_core::NHashData {
                hash: pub_cid.hash,
                decrypt_key: None,
            })?
        );

        let good_json = serde_json::to_vec(&serde_json::json!({
            "engine": "wasm-v1",
            "title": "Cloud",
            "objective": "Stream",
            "memoryMiB": 1,
            "assets": ["assets/core.pak"],
            "lazyAssets": ["assets/hd.pak"],
            "assetSources": {
                "assets/hd.pak": { "url": lazy_url, "size": lazy_bytes.len() }
            }
        }))?;
        assert!(manifest(&good_json).is_ok());

        // Rejects undeclared asset, unencrypted URL, trailing path, unknown field, and oversized eager pak.
        for bad in [
            serde_json::json!({
                "engine": "wasm-v1", "title": "A", "objective": "B",
                "assetSources": { "assets/unknown.pak": { "url": lazy_url, "size": 64 } }
            }),
            serde_json::json!({
                "engine": "wasm-v1", "title": "A", "objective": "B",
                "lazyAssets": ["assets/hd.pak"],
                "assetSources": { "assets/hd.pak": { "url": pub_url, "size": 64 } }
            }),
            serde_json::json!({
                "engine": "wasm-v1", "title": "A", "objective": "B",
                "lazyAssets": ["assets/hd.pak"],
                "assetSources": { "assets/hd.pak": { "url": format!("{lazy_url}/hd.pak"), "size": 64 } }
            }),
            serde_json::json!({
                "engine": "wasm-v1", "title": "A", "objective": "B",
                "memoryMiB": 1,
                "assets": ["assets/core.pak"],
                "assetSources": { "assets/core.pak": { "url": lazy_url, "size": 2 * MB } }
            }),
            serde_json::json!({
                "engine": "wasm-v1", "title": "A", "objective": "B",
                "lazyAssets": ["assets/hd.pak"],
                "assetSources": { "assets/hd.pak": { "url": lazy_url, "size": 64, "relay": "wss://bad" } }
            }),
        ] {
            assert!(manifest(&serde_json::to_vec(&bad)?).is_err(), "{bad}");
        }

        // Open a local folder containing only game.json + game.wasm + local eager asset (no local lazy file).
        let folder = tempfile::tempdir()?;
        let game = folder.path().join("game");
        std::fs::create_dir_all(game.join("assets"))?;
        std::fs::write(game.join("game.json"), &good_json)?;
        std::fs::write(
            game.join("game.wasm"),
            crate::runtime::tests::guest("", "", ""),
        )?;
        std::fs::write(game.join("assets/core.pak"), b"core")?;

        let pkg = Package::open(&game)?;
        let library = folder.path().join("Library");
        pkg.install(&library)?;
        let restored = Package::open_installed(&library.join(&pkg.id))?;
        assert!(restored.id == pkg.id);
        let lazy = restored.into_lazy_assets();
        match lazy.slots.get(&2) {
            Some(LazyAsset::Haps {
                cid,
                size,
                external: true,
            }) => {
                assert_eq!(cid, &lazy_cid.to_string());
                assert_eq!(*size, lazy_bytes.len());
            }
            _ => bail!("expected external lazy asset in slot 2"),
        }
        Ok(())
    }

    #[test]
    fn install_and_open_installed_report_determinate_progress() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let game = dir.path().join("game");
        std::fs::create_dir(&game)?;
        std::fs::write(
            game.join("game.json"),
            br#"{"engine":"wasm-v1","title":"Prog","objective":"Test"}"#,
        )?;
        let wasm = crate::runtime::tests::guest("", "", "");
        std::fs::write(game.join("game.wasm"), &wasm)?;

        let open_ctrl = crate::app::LoadControl::new("Opening…", "");
        let pkg = Package::open_for_library_with_progress(
            &game,
            &dir.path().join("lib"),
            Some(&open_ctrl),
        )?;
        assert!(open_ctrl.snapshot().fraction().is_some_and(|f| f >= 0.9));

        let install_ctrl = crate::app::LoadControl::new("Installing…", "");
        let library = dir.path().join("lib");
        let cancelled = crate::app::LoadControl::default();
        cancelled.cancel();
        assert!(
            pkg.install_with_progress(&library, Some(&cancelled))
                .is_err()
        );
        assert!(!library.join(&pkg.id).exists());
        pkg.install_with_progress(&library, Some(&install_ctrl))?;
        let snap = install_ctrl.snapshot();
        assert_eq!(snap.fraction(), Some(1.0));
        assert_eq!(snap.files_done, snap.files_total);
        assert!(snap.total_bytes.is_some_and(|b| b >= wasm.len() as u64));

        let reopen_ctrl = crate::app::LoadControl::new("Opening…", "");
        let restored =
            Package::open_installed_with_progress(&library.join(&pkg.id), Some(&reopen_ctrl))?;
        assert_eq!(restored.id, pkg.id);
        assert!(reopen_ctrl.snapshot().fraction().is_some_and(|f| f >= 0.9));
        Ok(())
    }
}
