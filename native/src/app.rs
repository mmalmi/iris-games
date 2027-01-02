//! Shared player lifecycle. Platform shells own windows, inputs and audio devices.
use crate::{
    address::Address,
    audio::{Mixer, PcmResampler},
    catalog,
    frame::{Frame, Texture},
    net::{
        Access, ChatMessage, HostOptions, JoinOptions, Session, Status, VoicePacket,
        host_session::{self, HOST_SESSION_TTL_MS, HostLease, StoredHostSession},
    },
    package::{LazyAsset, LazyAssets, Package},
    runtime::{CancelToken, Runtime},
    store::Reader,
};
use anyhow::{Context, Result, bail, ensure};
use nostr::{PublicKey, nips::nip19::FromBech32};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

#[derive(Clone, Debug, Default)]
pub struct LoadProgress {
    pub stage: String,
    pub detail: String,
    pub loaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub files_done: usize,
    pub files_total: usize,
    pub fraction_override: Option<f32>,
}

impl LoadProgress {
    pub fn fraction(&self) -> Option<f32> {
        if let Some(frac) = self.fraction_override {
            return Some(frac.clamp(0.0, 1.0));
        }
        if let Some(total) = self.total_bytes
            && total > 0
        {
            return Some((self.loaded_bytes as f64 / total as f64).clamp(0.0, 1.0) as f32);
        }
        if self.files_total > 0 {
            return Some((self.files_done as f64 / self.files_total as f64).clamp(0.0, 1.0) as f32);
        }
        None
    }

    pub fn summary(&self) -> String {
        if let Some(total) = self.total_bytes
            && total > 0
        {
            let loaded = self.loaded_bytes.min(total);
            let mb = |b: u64| b as f64 / (1024.0 * 1024.0);
            let size = if total >= 1024 * 1024 {
                format!("{:.1} / {:.1} MiB", mb(loaded), mb(total))
            } else {
                format!(
                    "{} / {} KiB",
                    loaded.div_ceil(1024),
                    total.div_ceil(1024).max(1)
                )
            };
            if self.files_total > 1 {
                format!("{size}  ·  {}/{} files", self.files_done, self.files_total)
            } else {
                size
            }
        } else {
            self.detail.clone()
        }
    }
}

#[derive(Clone, Default)]
pub struct LoadControl {
    progress: Arc<Mutex<LoadProgress>>,
    cancel: Arc<AtomicBool>,
}

impl LoadControl {
    pub fn new(stage: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            progress: Arc::new(Mutex::new(LoadProgress {
                stage: stage.into(),
                detail: detail.into(),
                ..Default::default()
            })),
            cancel: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::Release);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }

    pub fn set_stage(&self, stage: impl Into<String>, detail: impl Into<String>) {
        if let Ok(mut p) = self.progress.lock() {
            p.stage = stage.into();
            p.detail = detail.into();
            p.loaded_bytes = 0;
            p.total_bytes = None;
            p.files_done = 0;
            p.files_total = 0;
            p.fraction_override = None;
        }
    }

    pub fn set_fraction(&self, stage: impl Into<String>, detail: impl Into<String>, fraction: f32) {
        if let Ok(mut p) = self.progress.lock() {
            p.stage = stage.into();
            p.detail = detail.into();
            p.loaded_bytes = 0;
            p.total_bytes = None;
            p.files_done = 0;
            p.files_total = 0;
            p.fraction_override = Some(fraction.clamp(0.0, 1.0));
        }
    }

    pub fn set_byte_totals(&self, stage: impl Into<String>, total_bytes: u64, files_total: usize) {
        if let Ok(mut p) = self.progress.lock() {
            p.stage = stage.into();
            p.detail.clear();
            p.loaded_bytes = 0;
            p.total_bytes = Some(total_bytes);
            p.files_done = 0;
            p.files_total = files_total;
            p.fraction_override = None;
        }
    }

    pub fn set_download_totals(&self, total_bytes: u64, files_total: usize) {
        self.set_byte_totals("Downloading game…", total_bytes, files_total);
    }

    pub fn add_bytes(&self, bytes: u64) {
        if let Ok(mut p) = self.progress.lock()
            && p.total_bytes.is_some()
        {
            p.loaded_bytes = p.loaded_bytes.saturating_add(bytes);
        }
    }

    pub fn inc_files_done(&self) {
        if let Ok(mut p) = self.progress.lock() {
            p.files_done = (p.files_done + 1).min(p.files_total);
        }
    }

    pub fn snapshot(&self) -> LoadProgress {
        self.progress.lock().map(|p| p.clone()).unwrap_or_default()
    }
}
mod external_storage;
#[cfg(test)]
mod lan_test;
mod lazy;
mod profiles;
mod roots;
mod world_tree;
use world_tree::{
    INPUT_WORLD_TREE, IO_OP_WORLD_DELETE, IO_OP_WORLD_LIST, IO_OP_WORLD_READ, IO_OP_WORLD_WRITE,
    WorldTreeStore,
};

const IO_OP_PKG_LOAD: u16 = 1;
const IO_OP_PKG_READ: u16 = 2;
const IO_OP_STORAGE_READ: u16 = 3;
const IO_OP_STORAGE_WRITE: u16 = 4;
const IO_OP_STATUS: u16 = 5;
const IO_OP_RETAIN: u16 = 6;
const IO_OP_RELEASE: u16 = 7;
const IO_OP_RESOLVE: u16 = 8;
const IO_OP_SOCIAL_GRAPH: u16 = 9;
const IO_OP_NOSTR_PROFILES: u16 = 11;
const IO_OP_UPLOAD_FILE: u16 = 12;
const IO_OP_SETTINGS_READ: u16 = 19;
const IO_OP_SETTINGS_WRITE: u16 = 20;
const MAX_GAME_SETTINGS: usize = 4096;

const IO_STATUS_OK: u16 = 0;
const IO_STATUS_NOT_FOUND: u16 = 1;
const IO_STATUS_DENIED: u16 = 2;
const IO_STATUS_INVALID: u16 = 3;
const IO_STATUS_QUOTA: u16 = 4;
const IO_STATUS_ERROR: u16 = 5;

const DEFAULT_EXTRA_QUOTA_BYTES: usize = 32 * 1024 * 1024;
const DEFAULT_EXTRA_QUOTA_KIB: u32 = (DEFAULT_EXTRA_QUOTA_BYTES / 1024) as u32;
const INPUT_HUD_PEER_TOKENS: u32 = 1 << 6;
const INPUT_TEX_INDEXED: u32 = 1 << 7;
pub const INPUT_SKIP_RENDER: u32 = 1 << 8;
const INPUT_HUD_CLIP: u32 = 1 << 12;
const INPUT_TEXT_INPUT: u32 = 1 << 13;
const INPUT_MESH_TANGENT: u32 = 1 << 21;

#[derive(Clone, Copy, Debug)]
pub struct GamePermissions {
    pub networking: bool,
    pub storage_read: bool,
    pub storage_write: bool,
}

impl Default for GamePermissions {
    fn default() -> Self {
        Self {
            networking: false,
            storage_read: true,
            storage_write: false,
        }
    }
}

impl GamePermissions {
    fn mask(self) -> u32 {
        (u32::from(self.networking))
            | (u32::from(self.storage_read) << 1)
            | (u32::from(self.storage_write) << 2)
    }
}

fn external_storage_root(lazy_root: Option<&Path>, saves_dir: &Path) -> PathBuf {
    if let Some(root) = lazy_root {
        return root.to_path_buf();
    }
    if saves_dir
        .file_name()
        .is_some_and(|n| n.eq_ignore_ascii_case("saves"))
        && let Some(parent) = saves_dir.parent()
    {
        return parent.to_path_buf();
    }
    saves_dir.to_path_buf()
}

fn push_io_response(
    out: &mut Vec<u8>,
    cap: usize,
    req_id: u32,
    status: u16,
    op: u16,
    payload: &[u8],
) {
    if cap < 12 {
        return;
    }
    let total = (12 + payload.len()).next_multiple_of(4);
    if total > cap {
        // Single reply exceeds the guest's io_in buffer: emit a 12-byte QUOTA header instead
        // of silently dropping the request and deadlocking the guest.
        out.extend_from_slice(&req_id.to_le_bytes());
        out.extend_from_slice(&IO_STATUS_QUOTA.to_le_bytes());
        out.extend_from_slice(&op.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        return;
    }
    out.extend_from_slice(&req_id.to_le_bytes());
    out.extend_from_slice(&status.to_le_bytes());
    out.extend_from_slice(&op.to_le_bytes());
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    out.resize(out.len() + (total - 12 - payload.len()), 0);
}

fn copy_dir_files(src: &Path, dst: &Path) -> Result<()> {
    if !src.is_dir() {
        return Ok(());
    }
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        let target = dst.join(entry.file_name());
        if ft.is_dir() {
            copy_dir_files(&entry.path(), &target)?;
        } else if ft.is_file() {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

fn settings_request(path: &Path, op: u16, flags: &[u8], payload: &[u8]) -> (u16, Vec<u8>) {
    let read = op == IO_OP_SETTINGS_READ;
    if flags != [0, 0] || payload.len() > MAX_GAME_SETTINGS || read != payload.is_empty() {
        return (IO_STATUS_INVALID, Vec::new());
    }
    if !read {
        let written = Player::write_save_file(path, payload).is_ok();
        return (
            if written {
                IO_STATUS_OK
            } else {
                IO_STATUS_ERROR
            },
            Vec::new(),
        );
    }
    match Player::read_save_file(path) {
        Ok(Some(kept)) if kept.len() <= MAX_GAME_SETTINGS => (IO_STATUS_OK, kept),
        _ => (IO_STATUS_NOT_FOUND, Vec::new()),
    }
}

fn package_reply(
    engine: &mut Runtime,
    pending: &mut Vec<Texture>,
    is_image: bool,
    out: &mut Vec<u8>,
    cap: usize,
    id: u32,
    op: u16,
    slot: u32,
    bytes: Option<&[u8]>,
) -> Result<()> {
    match bytes {
        Some(data) if op == IO_OP_PKG_READ => {
            push_io_response(out, cap, id, IO_STATUS_OK, op, data)
        }
        Some(data) if is_image => match crate::package::decode_image(slot, data) {
            Ok(tex) => {
                pending.push(tex);
                push_io_response(
                    out,
                    cap,
                    id,
                    IO_STATUS_OK,
                    op,
                    &(data.len() as u32).to_le_bytes(),
                );
            }
            Err(_) => push_io_response(out, cap, id, IO_STATUS_ERROR, op, &[]),
        },
        Some(data) if engine.deliver_asset(slot, data)? => push_io_response(
            out,
            cap,
            id,
            IO_STATUS_OK,
            op,
            &(data.len() as u32).to_le_bytes(),
        ),
        _ => push_io_response(out, cap, id, IO_STATUS_ERROR, op, &[]),
    }
    Ok(())
}

pub fn resolve(input: &str, library: &Path) -> Result<Value> {
    resolve_with_progress(input, library, None)
}

/// Resolve a Store, publisher, or listing view solely from local verified
/// Nostr + Hashtree caches so native launchers open straight to cached content
/// with zero network wait. Returns `Ok(None)` when no cached listings exist.
pub fn resolve_cached(input: &str, library: &Path) -> Result<Option<Value>> {
    if input == "#/activity" {
        return Ok(None);
    }
    let address = Address::parse(input)?;
    if address.play || address.pin.is_some() {
        return Ok(None);
    }
    let root = library.parent().context("Missing data folder")?;
    let prefs = crate::settings::Preferences::load(root)?;
    let discovery = root.join("Discovery");
    let viewer = prefs
        .account()
        .and_then(|profile| PublicKey::from_bech32(&profile.npub).ok());
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    rt.block_on(async {
        let r = Reader::open_cached(&discovery).await?;
        let response = catalog::resolve_cached(&r, address, viewer, &discovery).await;
        r.close().await;
        response
    })
}

pub fn resolve_with_progress(
    input: &str,
    library: &Path,
    control: Option<LoadControl>,
) -> Result<Value> {
    resolve_request(input, library, control, None)
}

/// A Library shortcut follows a Store game. The existing installation is
/// the offline fallback, not a second catalog or a second download cache.
pub fn library_update(
    library: &Path,
    id: &str,
    link: &str,
    control: Option<LoadControl>,
) -> Result<Option<Value>> {
    let cancelled = || control.as_ref().is_some_and(LoadControl::is_cancelled);
    ensure!(!cancelled(), "Cancelled");
    let Some(link) = crate::address::library_game_link(link) else {
        return Ok(None);
    };
    let result = resolve_request(&link, library, control.clone(), Some(id));
    ensure!(!cancelled(), "Cancelled");
    // The local package still has to pass the usual content-id check when
    // opened. A failed refresh must never replace it with a partial install.
    Ok(result
        .ok()
        .filter(|data| data["id"].as_str().is_some_and(|new| new != id)))
}

fn resolve_request(
    input: &str,
    library: &Path,
    control: Option<LoadControl>,
    installed: Option<&str>,
) -> Result<Value> {
    let address = if input == "#/activity" {
        None
    } else {
        Some(Address::parse(input)?)
    };
    let root = library.parent().context("Missing data folder")?;
    let prefs = crate::settings::Preferences::load(root)?;
    let discovery = root.join("Discovery");
    if let Some(c) = control.as_ref() {
        ensure!(!c.is_cancelled(), "Cancelled");
        if input == "#/activity" {
            c.set_fraction("Loading activity…", "Connecting to relays & peers", 0.08);
        } else if address.as_ref().is_some_and(|a| a.play) {
            c.set_fraction("Finding game…", "Connecting to relays & peers", 0.05);
        } else if input.is_empty() {
            c.set_fraction("Loading store…", "Connecting to relays & peers", 0.08);
        } else {
            c.set_fraction("Opening link…", "Connecting to relays & peers", 0.08);
        }
    }
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    rt.block_on(async {
        if !prefs.disable_peers
            && let Some(token) = address.as_ref().and_then(|a| a.session.as_deref())
            && let Some(peer) = crate::net::parse_invite_peer(token)
        {
            crate::store::routed::observe_session_peer(peer);
        }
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
            if let Some(c) = control.as_ref() {
                ensure!(!c.is_cancelled(), "Cancelled");
            }
            if let Some(address) = address {
                catalog::resolve(
                    &r,
                    address,
                    library,
                    viewer,
                    &discovery,
                    control.as_ref(),
                    installed,
                )
                .await
            } else {
                if let Some(c) = control.as_ref() {
                    c.set_fraction(
                        "Loading activity…",
                        "Checking open sessions & live streams",
                        0.22,
                    );
                }
                crate::activity::load_with_progress(&r, viewer, control.as_ref()).await
            }
        })
        .await;
        let _ = tokio::time::timeout(Duration::from_secs(2), r.close()).await;
        response.context("The game request timed out")?
    })
}

struct StartedRuntime {
    engine: Runtime,
    lazy_assets: LazyAssets,
    pending: Vec<Texture>,
}

pub struct Player {
    package: Option<Package>,
    shaders: Option<crate::runtime::lighting::GameShaders>,
    package_id: String,
    saves_dir: PathBuf,
    lazy_assets: LazyAssets,
    loader: lazy::Loader,
    external_storage: external_storage::ExternalStorage,
    image_decoder: lazy::ImageDecoder,
    extra_storage: BTreeMap<[u8; 32], Vec<u8>>,
    extra_storage_bytes: usize,
    retained: roots::Bucket,
    world_tree: WorldTreeStore,
    ephemeral_world_tree: Option<tempfile::TempDir>,
    storage_write_sink: Option<std::sync::mpsc::SyncSender<Vec<u8>>>,
    permissions: GamePermissions,
    pub social_graph_requested: bool,
    social_graph_enabled: bool,
    social_graph_account: Option<String>,
    social_graph: Option<crate::social::GameSocialSnapshot>,
    profiles: profiles::Profiles,
    cancel: CancelToken,
    engine: Option<Runtime>,
    starting: Option<std::sync::mpsc::Receiver<Result<StartedRuntime>>>,
    solo_id: String,
    network: Option<Session>,
    host_lease: Option<HostLease>,
    host_record: Option<StoredHostSession>,
    resumed_host_save: bool,
    host_config: Option<Vec<u8>>,
    seed: u32,
    multiplayer: bool,
    max_players: u16,
    pending: Vec<Texture>,
    last_save: Instant,
    dirty: bool,
    game_update: Option<crate::game_watch::GameUpdateWatcher>,
    _activity_guard: crate::store::bandwidth::ActiveGameGuard,
    resampler: PcmResampler,
    resampled_pcm: Vec<[f32; 2]>,
    pub mixer: std::sync::Arc<std::sync::Mutex<Mixer>>,
}

fn build_host_record(
    session: &Session,
    access: Access,
    max_players: u16,
    seed: u32,
    game_link: Option<String>,
) -> Option<StoredHostSession> {
    let creds = session.host_credentials.as_ref()?;
    let now = host_session::now_ms().max(1);
    Some(StoredHostSession {
        fips_secret_key: creds.fips_secret_key.clone(),
        room_secret: creds.room_secret.clone(),
        access: access.as_str().to_owned(),
        max_players: max_players.clamp(2, 64),
        seed,
        anon_publisher_secret: creds.anon_publisher_secret.clone(),
        game_link,
        autostart: true,
        started_at: creds.started_at,
        updated_at: now,
        expires_at: now.saturating_add(HOST_SESSION_TTL_MS),
    })
}

impl Player {
    pub fn new(package: Package, saves: &Path, mode: &str) -> Result<Self> {
        Self::new_with(package, saves, mode, JoinOptions::default())
    }
    pub fn new_with(package: Package, saves: &Path, mode: &str, join: JoinOptions) -> Result<Self> {
        Self::new_with_cancel(package, saves, mode, join, CancelToken::new())
    }
    pub fn new_with_cancel(
        package: Package,
        saves: &Path,
        mode: &str,
        join: JoinOptions,
        cancel: CancelToken,
    ) -> Result<Self> {
        Self::new_with_progress(package, saves, mode, join, cancel, None)
    }

    pub fn new_with_progress(
        package: Package,
        saves: &Path,
        mode: &str,
        mut join: JoinOptions,
        cancel: CancelToken,
        on_stage: Option<&(dyn Fn(&str, f32) + Sync)>,
    ) -> Result<Self> {
        let host_config = join.host_config.take();
        let watch_link = join.game_link.clone();
        let mut seed = rand::random();
        let shaders = crate::runtime::lighting::game_shaders(package.source());
        let package_id = package.id.clone();
        let info = &package.manifest;
        let multiplayer = info.multiplayer;
        let net_mode = info.net_mode.clone();
        let ceiling = if net_mode == "mesh" { 9 } else { 64 };
        let max_players = info
            .max_players
            .unwrap_or(ceiling)
            .min(ceiling)
            .clamp(2, 64);
        let mut host_lease = None;
        let mut host_record = None;
        let mut resumed_host_save = false;
        // An explicit solo launch must not resume an older host session.
        let network = if mode == "solo" {
            None
        } else if mode.is_empty() {
            if multiplayer
                && let Some(saved) = host_session::load(saves, &package_id, host_session::now_ms())
                && let Some(access) = saved.parsed_access()
                && (!access.requires_auth() || join.keys.is_some())
                && let Some(lease) = HostLease::try_acquire(saves, &package_id)
            {
                seed = saved.seed;
                let resumed_max = saved.max_players.clamp(2, max_players);
                let link = join.game_link.clone().or_else(|| saved.game_link.clone());
                let session = Session::host_installed(
                    seed,
                    HostOptions {
                        access,
                        max_players: resumed_max,
                        title: info.title.clone(),
                        game_link: link.clone(),
                        keys: join.keys,
                        resume: saved.to_resume_credentials(),
                        preserve_on_drop: true,
                        voice_enabled: join.voice_enabled,
                    },
                    package.library_root.as_deref(),
                    &package_id,
                )?;
                if let Some(rec) = build_host_record(&session, access, resumed_max, seed, link) {
                    let _ = host_session::save(saves, &package_id, &rec);
                    host_record = Some(rec);
                }
                host_lease = Some(lease);
                resumed_host_save = true;
                Some(session)
            } else {
                None
            }
        } else {
            ensure!(multiplayer, "This game is single player");
            let elected = net_mode != "mesh";
            Some(if mode == "world" {
                host_session::set_autostart(saves, &package_id, false);
                Session::world_with(None, elected, join)?
            } else if mode.starts_with("#world=") {
                host_session::set_autostart(saves, &package_id, false);
                Session::world_with(Some(mode), elected, join)?
            } else if mode.starts_with("#join=") {
                host_session::set_autostart(saves, &package_id, false);
                Session::join_with(mode, join)?
            } else if mode == "host" || mode == "host-open" {
                let lease = HostLease::try_acquire(saves, &package_id);
                let saved = lease
                    .as_ref()
                    .and_then(|_| host_session::load(saves, &package_id, host_session::now_ms()));
                if let Some(ref s) = saved {
                    seed = s.seed;
                    resumed_host_save = true;
                } else if lease.is_some() {
                    let host_slot = format!("{package_id}-host");
                    let _ = std::fs::remove_dir_all(saves.join("world-trees").join(&host_slot));
                    let _ = std::fs::remove_dir_all(saves.join("extra").join(&host_slot));
                }
                let access = if mode == "host-open" {
                    Access::Open
                } else {
                    saved
                        .as_ref()
                        .and_then(StoredHostSession::parsed_access)
                        .filter(|a| !a.requires_auth() || join.keys.is_some())
                        .unwrap_or(Access::Link)
                };
                let effective_max = saved
                    .as_ref()
                    .map_or(max_players, |s| s.max_players.clamp(2, max_players));
                let link = join
                    .game_link
                    .clone()
                    .or_else(|| saved.as_ref().and_then(|s| s.game_link.clone()));
                let session = Session::host_installed(
                    seed,
                    HostOptions {
                        access,
                        max_players: effective_max,
                        title: info.title.clone(),
                        game_link: link.clone(),
                        keys: join.keys,
                        resume: saved
                            .as_ref()
                            .and_then(StoredHostSession::to_resume_credentials),
                        preserve_on_drop: lease.is_some(),
                        voice_enabled: join.voice_enabled,
                    },
                    package.library_root.as_deref(),
                    &package_id,
                )?;
                if lease.is_some()
                    && let Some(rec) =
                        build_host_record(&session, access, effective_max, seed, link)
                {
                    let _ = host_session::save(saves, &package_id, &rec);
                    host_record = Some(rec);
                }
                host_lease = lease;
                session
            } else {
                host_session::set_autostart(saves, &package_id, false);
                Session::join_with(mode, join)?
            })
        };
        let solo_id = package
            .library_root
            .as_deref()
            .zip(watch_link.as_deref())
            .and_then(|(root, link)| {
                crate::game_watch::prior_solo_slot(
                    root,
                    saves,
                    &package_id,
                    link,
                    package.manifest.save_format.as_deref()?,
                )
            })
            .unwrap_or_else(|| package_id.clone());
        let game_update = crate::game_watch::GameUpdateWatcher::start_for_installed(
            package.library_root.as_deref(),
            &package_id,
            watch_link.as_deref(),
        );
        let permissions = GamePermissions {
            networking: network.is_some(),
            ..GamePermissions::default()
        };
        let mut player = Self {
            package: Some(package),
            shaders,
            package_id,
            saves_dir: saves.to_path_buf(),
            lazy_assets: LazyAssets::default(),
            loader: lazy::Loader::default(),
            external_storage: external_storage::ExternalStorage::default(),
            image_decoder: lazy::ImageDecoder::default(),
            extra_storage: BTreeMap::new(),
            extra_storage_bytes: 0,
            retained: roots::Bucket::default(),
            world_tree: WorldTreeStore::default(),
            ephemeral_world_tree: None,
            storage_write_sink: None,
            social_graph_requested: false,
            social_graph_enabled: true,
            social_graph_account: None,
            social_graph: None,
            profiles: profiles::Profiles::default(),
            permissions,
            cancel,
            engine: None,
            starting: None,
            solo_id,
            network,
            host_lease,
            host_record,
            resumed_host_save,
            host_config,
            seed,
            multiplayer,
            max_players,
            pending: vec![],
            last_save: Instant::now(),
            dirty: false,
            game_update,
            _activity_guard: crate::store::bandwidth::ActiveGameGuard::enter(),
            resampler: PcmResampler::default(),
            resampled_pcm: Vec::new(),
            mixer: Default::default(),
        };
        if player.network.is_none() {
            player.start_with_progress(seed, 0, on_stage)?
        }
        Ok(player)
    }
    pub fn shaders(&self) -> Option<&crate::runtime::lighting::GameShaders> {
        self.shaders.as_ref()
    }
    pub fn game_update(&self) -> Option<crate::game_watch::GameUpdateInfo> {
        self.game_update
            .as_ref()
            .and_then(crate::game_watch::GameUpdateWatcher::available)
    }
    pub fn host_live(&mut self) -> Result<()> {
        self.host_live_with(HostOptions {
            max_players: self.max_players,
            ..HostOptions::default()
        })
    }
    pub fn host_live_with(&mut self, mut options: HostOptions) -> Result<()> {
        ensure!(self.multiplayer, "This game is single player");
        ensure!(self.network.is_none(), "Multiplayer is already active");
        options.max_players = options.max_players.clamp(2, self.max_players);
        self.save()?;
        let lease = HostLease::try_acquire(&self.saves_dir, &self.package_id);
        if lease.is_some()
            && options.resume.is_none()
            && let Some(saved) =
                host_session::load(&self.saves_dir, &self.package_id, host_session::now_ms())
        {
            options.resume = saved.to_resume_credentials();
        }
        options.preserve_on_drop = lease.is_some();
        let access = options.access;
        let max_players = options.max_players;
        let game_link = options.game_link.clone();
        let session = Session::host_installed(
            self.seed,
            options,
            self.lazy_assets.root.as_deref(),
            &self.package_id,
        )?;
        if lease.is_some()
            && let Some(rec) =
                build_host_record(&session, access, max_players, self.seed, game_link)
        {
            let _ = host_session::save(&self.saves_dir, &self.package_id, &rec);
            self.host_record = Some(rec);
            self.resumed_host_save = true;
        }
        self.host_lease = lease;
        // Carry the live solo World Tree into the hosted slot so promoting a solo session
        // to live hosting keeps existing world files readable instead of seeing an empty tree.
        let host_slot = format!("{}-host", self.package_id);
        let solo_wt = self.saves_dir.join("world-trees").join(&self.solo_id);
        let host_wt = self.saves_dir.join("world-trees").join(&host_slot);
        if solo_wt.is_dir() {
            let _ = std::fs::remove_dir_all(&host_wt);
            let _ = copy_dir_files(&solo_wt, &host_wt);
            self.world_tree = WorldTreeStore::default();
        }
        self.permissions.networking = true;
        self.network = Some(session);
        let _ = self.save();
        Ok(())
    }
    pub fn set_max_players(&mut self, limit: u16) -> Result<()> {
        let clamped = limit.clamp(2, self.max_players);
        let net = self.network.as_ref().context("Multiplayer is not active")?;
        net.set_max_players(clamped);
        if let Some(rec) = self.host_record.as_mut() {
            let now = host_session::now_ms().max(1);
            rec.max_players = clamped;
            rec.updated_at = now;
            rec.expires_at = now.saturating_add(HOST_SESSION_TTL_MS);
            let _ = host_session::save(&self.saves_dir, &self.package_id, rec);
        }
        Ok(())
    }
    pub fn kick_peer(&self, peer_id: u16) -> Result<()> {
        let net = self.network.as_ref().context("Multiplayer is not active")?;
        net.kick_peer(peer_id)
    }
    /// Clears the autostart flag when the user explicitly leaves the game back
    /// to the library (without stopping hosting). The session key remains saved
    /// for manual resume, while app restart will not auto-open this game.
    pub fn deactivate_host_autostart(&mut self) {
        if let Some(rec) = self.host_record.as_mut()
            && rec.autostart
        {
            rec.autostart = false;
            let _ = host_session::save(&self.saves_dir, &self.package_id, rec);
        }
    }
    fn clear_host_persistence(&mut self) {
        if self.host_lease.is_some() || self.host_record.is_some() {
            host_session::clear(&self.saves_dir, &self.package_id);
            let host_slot = format!("{}-host", self.package_id);
            let _ = std::fs::remove_dir_all(self.saves_dir.join("world-trees").join(&host_slot));
            let _ = std::fs::remove_dir_all(self.saves_dir.join("extra").join(&host_slot));
            self.world_tree = WorldTreeStore::default();
            self.retained.reset();
            self.extra_storage.clear();
            self.extra_storage_bytes = 0;
            self.host_record = None;
            self.host_lease = None;
            self.resumed_host_save = false;
        }
    }
    /// End the room before replacing this player. Keep the network attached
    /// until drop so a final save cannot write host data to the private slot.
    pub fn prepare_solo_restart(&mut self) {
        if let Some(net) = &self.network {
            net.stop_explicit();
        }
        self.clear_host_persistence();
    }
    pub fn stop_host(&mut self) -> Result<()> {
        let Some(status) = self.status() else {
            return Ok(());
        };
        ensure!(
            !status.world && status.role == 1,
            "Only a host session can return to solo directly"
        );
        self.prepare_solo_restart();
        self.network = None;
        Ok(())
    }
    fn read_save_file(path: &Path) -> Result<Option<Vec<u8>>> {
        if !path.try_exists()? {
            return Ok(None);
        }
        let file = std::fs::File::open(path)?;
        let mut data = vec![];
        use std::io::Read;
        file.take(4 * 1024 * 1024 + 1).read_to_end(&mut data)?;
        ensure!(data.len() <= 4 * 1024 * 1024, "Oversized save");
        Ok(Some(data))
    }
    #[allow(clippy::too_many_arguments)]
    fn build_runtime(
        package: Package,
        save_path: &Path,
        saves_dir: &Path,
        package_id: &str,
        host_config: Option<Vec<u8>>,
        resumed_host_save: bool,
        seed: u32,
        role: u32,
        cancel: CancelToken,
        on_stage: Option<&(dyn Fn(&str, f32) + Sync)>,
    ) -> Result<StartedRuntime> {
        // A shared room must not receive the player's local single-player save.
        // Only a solo game reads the private save; a resumed host session reads
        // its own isolated `.host.save` file.
        let save = if role == 0 {
            Self::read_save_file(save_path)?
        } else if role == 1 {
            if let Some(cfg) = host_config {
                Some(cfg)
            } else if resumed_host_save {
                Self::read_save_file(&host_session::host_save_path(saves_dir, package_id))?
            } else {
                None
            }
        } else {
            None
        };
        let source = package.source();
        let asset_cb = |done: usize, total: usize| {
            if let Some(cb) = on_stage
                && total > 0
            {
                let frac = 0.04 + 0.16 * (done as f32 / total as f32);
                cb(&format!("Decoding textures ({done}/{total})…"), frac);
            }
        };
        let (assets, pending) = package.assets_with_progress(
            on_stage
                .is_some()
                .then_some(&asset_cb as &(dyn Fn(usize, usize) + Sync)),
        )?;
        let cache_dir = saves_dir
            .parent()
            .map(|root| root.join("Cache").join("wasm"));
        let runtime_cb = |label: &str, frac: f32| {
            if let Some(cb) = on_stage {
                cb(label, 0.20 + frac.clamp(0.0, 1.0) * 0.80);
            }
        };
        let engine = Runtime::with_progress(
            source,
            seed,
            &assets,
            save.as_deref(),
            role,
            package.manifest.memory_mib,
            cache_dir.as_deref(),
            cancel,
            on_stage.map(|_| &runtime_cb as &(dyn Fn(&str, f32) + Sync)),
        )?;
        // The guest owns the loaded packs now. Keep only lazy assets and the running instance.
        let lazy_assets = package.into_lazy_assets();
        Ok(StartedRuntime {
            engine,
            lazy_assets,
            pending,
        })
    }
    fn start_with_progress(
        &mut self,
        seed: u32,
        role: u32,
        on_stage: Option<&(dyn Fn(&str, f32) + Sync)>,
    ) -> Result<()> {
        let package = self.package.take().context("Game already started")?;
        if self.engine.take().is_some() {
            self.cancel = CancelToken::new();
        }
        let started = Self::build_runtime(
            package,
            &self.saves_dir.join(&self.solo_id),
            &self.saves_dir,
            &self.package_id,
            self.host_config.clone(),
            self.resumed_host_save,
            seed,
            role,
            self.cancel.clone(),
            on_stage,
        )?;
        self.pending = started.pending;
        self.engine = Some(started.engine);
        self.lazy_assets = started.lazy_assets;
        Ok(())
    }
    /// Compile/load and initialize the multiplayer WASM runtime off the UI thread
    /// once the network session connects, so large `.cwasm` loads or cold compiles
    /// never freeze the desktop/mobile event loop.
    fn poll_or_begin_start(&mut self, seed: u32, role: u32) -> Result<bool> {
        if let Some(rx) = &self.starting {
            match rx.try_recv() {
                Ok(Ok(started)) => {
                    self.starting = None;
                    self.pending = started.pending;
                    self.engine = Some(started.engine);
                    self.lazy_assets = started.lazy_assets;
                    return Ok(true);
                }
                Ok(Err(err)) => {
                    self.starting = None;
                    return Err(err);
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => return Ok(false),
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    self.starting = None;
                    bail!("Game startup interrupted");
                }
            }
        }
        let package = self.package.take().context("Game already started")?;
        let save_path = self.saves_dir.join(&self.solo_id);
        let saves_dir = self.saves_dir.clone();
        let package_id = self.package_id.clone();
        let host_config = self.host_config.clone();
        let resumed_host_save = self.resumed_host_save;
        let cancel = self.cancel.clone();
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("iris-sim-start".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let res = Self::build_runtime(
                    package,
                    &save_path,
                    &saves_dir,
                    &package_id,
                    host_config,
                    resumed_host_save,
                    seed,
                    role,
                    cancel,
                    None,
                );
                let _ = tx.send(res);
            })
            .context("Failed to start game initialization thread")?;
        self.starting = Some(rx);
        Ok(false)
    }

    pub fn set_permissions(&mut self, permissions: GamePermissions) {
        self.permissions = permissions;
        if !permissions.networking {
            if let Some(net) = &self.network {
                net.stop_explicit();
            }
            self.network = None;
            self.clear_host_persistence();
        }
    }

    /// Attach a non-blocking background sink for `IO_OP_STORAGE_WRITE` blobs (e.g.
    /// opt-in server gameplay trajectory recording). Enables `storage_write` permission
    /// and forwards chunks via `try_send` so host ticks never stall and RAM stays bounded.
    pub fn enable_storage_write_sink(&mut self, tx: std::sync::mpsc::SyncSender<Vec<u8>>) {
        self.permissions.storage_write = true;
        self.storage_write_sink = Some(tx);
    }

    pub fn social_graph_allowed(&self) -> bool {
        self.social_graph_enabled
    }

    pub fn set_social_graph_account(&mut self, account: Option<&str>) {
        let next = account.map(str::to_string);
        if self.social_graph_account != next {
            self.social_graph_account = next;
            self.social_graph = None;
            self.profiles = profiles::Profiles::default();
        }
    }

    pub fn toggle_social_graph(&mut self, account: Option<&str>) -> bool {
        self.profiles = profiles::Profiles::default();
        self.social_graph_account = account.map(str::to_string);
        if self.social_graph_enabled {
            self.social_graph_enabled = false;
            self.social_graph = None;
        } else {
            self.social_graph = crate::social::game_social_snapshot(account);
            self.social_graph_enabled = self.social_graph.is_some();
        }
        self.social_graph_allowed()
    }

    fn handle_io_out(&mut self, io_out: &[u8]) -> Result<()> {
        let Some(engine) = self.engine.as_mut() else {
            return Ok(());
        };
        let cap = engine.io_in_cap();
        let mut responses = Vec::new();
        while let Some((request, reply)) = self.loader.poll() {
            match reply {
                Some(lazy::ReplyData::Image { raw_len, texture }) => {
                    self.pending.push(texture);
                    push_io_response(
                        &mut responses,
                        cap,
                        request.id,
                        IO_STATUS_OK,
                        request.op,
                        &(raw_len as u32).to_le_bytes(),
                    );
                }
                Some(lazy::ReplyData::Raw(bytes)) => {
                    let is_image = self.lazy_assets.images.contains(&request.slot);
                    package_reply(
                        engine,
                        &mut self.pending,
                        is_image,
                        &mut responses,
                        cap,
                        request.id,
                        request.op,
                        request.slot,
                        Some(&bytes),
                    )?;
                }
                None => push_io_response(
                    &mut responses,
                    cap,
                    request.id,
                    IO_STATUS_ERROR,
                    request.op,
                    &[],
                ),
            }
        }
        while let Some(reply) = self.external_storage.poll() {
            push_io_response(
                &mut responses,
                cap,
                reply.id,
                reply.status,
                reply.op,
                &reply.data,
            );
        }
        while let Some(done) = self.image_decoder.poll() {
            match done.texture {
                Ok(tex) => {
                    self.pending.push(tex);
                    push_io_response(
                        &mut responses,
                        cap,
                        done.id,
                        IO_STATUS_OK,
                        done.op,
                        &(done.raw_len as u32).to_le_bytes(),
                    );
                }
                Err(_) => {
                    push_io_response(&mut responses, cap, done.id, IO_STATUS_ERROR, done.op, &[])
                }
            }
        }
        let mut pending_local_images: Vec<(u32, u16, u32, std::ops::Range<usize>)> = Vec::new();
        let mut off = 0;
        while off + 12 <= io_out.len() {
            let req_id = u32::from_le_bytes(io_out[off..off + 4].try_into().unwrap());
            let op = u16::from_le_bytes(io_out[off + 4..off + 6].try_into().unwrap());
            let len = u32::from_le_bytes(io_out[off + 8..off + 12].try_into().unwrap()) as usize;
            if off + 12 + len > io_out.len() {
                break;
            }
            let flags = &io_out[off + 6..off + 8];
            let payload = &io_out[off + 12..off + 12 + len];
            off += (12 + len).next_multiple_of(4);
            let net_status = self.network.as_ref().map(Session::status);
            let role = net_status.as_ref().map_or(0, |s| s.role);
            let is_world = net_status.as_ref().is_some_and(|s| s.world);
            // Only solo (role 0) and dedicated hosted rooms (role 1, !world) use persistent
            // on-disk extra storage; guests (role 2) and elected #world= sessions stay isolated.
            let persistent_storage_path = if role == 0 {
                Some(self.saves_dir.join("extra").join(&self.solo_id))
            } else if role == 1 && !is_world {
                Some(
                    self.saves_dir
                        .join("extra")
                        .join(format!("{}-host", self.package_id)),
                )
            } else {
                None
            };
            let permitted = match op {
                IO_OP_STORAGE_READ | IO_OP_RESOLVE => self.permissions.storage_read,
                IO_OP_STORAGE_WRITE | IO_OP_RETAIN | IO_OP_RELEASE => {
                    self.permissions.storage_write
                }
                IO_OP_STATUS => self.permissions.storage_read || self.permissions.storage_write,
                _ => false,
            };
            if permitted
                && self.storage_write_sink.is_none()
                && let Some(storage_path) = persistent_storage_path.as_deref()
                && self
                    .retained
                    .load(
                        storage_path,
                        &mut self.extra_storage,
                        &mut self.extra_storage_bytes,
                    )
                    .is_err()
            {
                push_io_response(&mut responses, cap, req_id, IO_STATUS_ERROR, op, &[]);
                continue;
            }
            match op {
                // The game's own settings, one small record for all its worlds and roles.
                IO_OP_SETTINGS_READ | IO_OP_SETTINGS_WRITE => {
                    let path = self.saves_dir.join(format!("{}.settings", self.solo_id));
                    let (status, kept) = settings_request(&path, op, flags, payload);
                    push_io_response(&mut responses, cap, req_id, status, op, &kept);
                }
                IO_OP_UPLOAD_FILE => {
                    push_io_response(&mut responses, cap, req_id, IO_STATUS_DENIED, op, &[]);
                }
                IO_OP_NOSTR_PROFILES => {
                    let (status, data) =
                        if flags != [0, 0] || !(32..=512).contains(&len) || len % 32 != 0 {
                            (IO_STATUS_INVALID, Vec::new())
                        } else if !self.social_graph_enabled {
                            (IO_STATUS_DENIED, Vec::new())
                        } else if let Some(snapshot) = &self.social_graph {
                            let keys: Vec<_> = payload
                                .chunks_exact(32)
                                .map(|k| PublicKey::from_byte_array(k.try_into().unwrap()))
                                .collect();
                            if keys.iter().all(|k| snapshot.members.contains(k)) {
                                let bytes =
                                    self.profiles.read(self.lazy_assets.root.as_deref(), &keys);
                                if (12 + bytes.len()).next_multiple_of(4) <= cap {
                                    (IO_STATUS_OK, bytes)
                                } else {
                                    (IO_STATUS_QUOTA, Vec::new())
                                }
                            } else {
                                (IO_STATUS_NOT_FOUND, Vec::new())
                            }
                        } else {
                            (IO_STATUS_NOT_FOUND, Vec::new())
                        };
                    push_io_response(&mut responses, cap, req_id, status, op, &data);
                }
                IO_OP_SOCIAL_GRAPH => {
                    const PAGE: usize = 240 * 1024;
                    let offset = if len == 4 {
                        u32::from_le_bytes(payload.try_into().unwrap()) as usize
                    } else {
                        0
                    };
                    let (status, data) =
                        if !matches!(len, 0 | 4) || flags != [0, 0] || offset % PAGE != 0 {
                            (IO_STATUS_INVALID, &[][..])
                        } else {
                            self.social_graph_requested = true;
                            if !self.social_graph_enabled {
                                (IO_STATUS_DENIED, &[][..])
                            } else {
                                if self.social_graph.is_none() {
                                    self.social_graph = crate::social::game_social_snapshot(
                                        self.social_graph_account.as_deref(),
                                    );
                                }
                                match &self.social_graph {
                                    Some(snapshot) => {
                                        let bytes = if len == 0 {
                                            &snapshot.legacy
                                        } else {
                                            &snapshot.graph
                                        };
                                        let end = bytes.len().min(offset.saturating_add(PAGE));
                                        if offset >= end {
                                            (IO_STATUS_INVALID, &[][..])
                                        } else if (12 + (end - offset)).next_multiple_of(4) > cap {
                                            (IO_STATUS_QUOTA, &[][..])
                                        } else {
                                            (IO_STATUS_OK, &bytes[offset..end])
                                        }
                                    }
                                    None => (IO_STATUS_NOT_FOUND, &[][..]),
                                }
                            }
                        };
                    push_io_response(&mut responses, cap, req_id, status, op, data);
                }
                IO_OP_STATUS => {
                    let mut body = [0u8; 12];
                    body[0..4].copy_from_slice(
                        &(self.permissions.mask() | (u32::from(self.social_graph_enabled) << 3))
                            .to_le_bytes(),
                    );
                    let used_kib = self.extra_storage_bytes.div_ceil(1024) as u32;
                    body[4..8].copy_from_slice(&used_kib.to_le_bytes());
                    body[8..12].copy_from_slice(&DEFAULT_EXTRA_QUOTA_KIB.to_le_bytes());
                    push_io_response(&mut responses, cap, req_id, IO_STATUS_OK, op, &body);
                }
                IO_OP_PKG_LOAD | IO_OP_PKG_READ => {
                    let load = op == IO_OP_PKG_LOAD;
                    if payload.len() != if load { 4 } else { 12 } {
                        push_io_response(&mut responses, cap, req_id, IO_STATUS_INVALID, op, &[]);
                        continue;
                    }
                    let slot = u32::from_le_bytes(payload[0..4].try_into().unwrap());
                    let Some(asset) = self.lazy_assets.slots.get(&slot) else {
                        push_io_response(&mut responses, cap, req_id, IO_STATUS_NOT_FOUND, op, &[]);
                        continue;
                    };
                    let size = match asset {
                        LazyAsset::Local(data) => data.len(),
                        LazyAsset::Haps { size, .. } => *size,
                    };
                    let range = if load {
                        0..size
                    } else {
                        let start = u32::from_le_bytes(payload[4..8].try_into().unwrap()) as usize;
                        let len = u32::from_le_bytes(payload[8..12].try_into().unwrap()) as usize;
                        if len > 240 * 1024
                            || start > size
                            || len > size - start
                            || (12 + len).next_multiple_of(4) > cap
                        {
                            push_io_response(
                                &mut responses,
                                cap,
                                req_id,
                                IO_STATUS_INVALID,
                                op,
                                &[],
                            );
                            continue;
                        }
                        start..start + len
                    };
                    let is_image = self.lazy_assets.images.contains(&slot);
                    match asset {
                        LazyAsset::Local(bytes) => {
                            if op == IO_OP_PKG_LOAD && is_image {
                                pending_local_images.push((req_id, op, slot, range));
                            } else {
                                package_reply(
                                    engine,
                                    &mut self.pending,
                                    is_image,
                                    &mut responses,
                                    cap,
                                    req_id,
                                    op,
                                    slot,
                                    Some(&bytes[range]),
                                )?;
                            }
                        }
                        LazyAsset::Haps { cid, external, .. } => {
                            let request = lazy::Request {
                                id: req_id,
                                op,
                                slot,
                                is_image,
                                cid: cid.clone(),
                                size,
                                external: *external,
                                range,
                            };
                            if !self.loader.request(&self.lazy_assets, request) {
                                push_io_response(
                                    &mut responses,
                                    cap,
                                    req_id,
                                    IO_STATUS_ERROR,
                                    op,
                                    &[],
                                );
                            }
                        }
                    }
                }
                IO_OP_RETAIN | IO_OP_RELEASE | IO_OP_RESOLVE => {
                    let (status, hash) = if !permitted || self.storage_write_sink.is_some() {
                        (IO_STATUS_DENIED, None)
                    } else if let Some(storage_path) = persistent_storage_path.as_deref() {
                        self.retained
                            .request(
                                storage_path,
                                &mut self.extra_storage,
                                &mut self.extra_storage_bytes,
                                op,
                                payload,
                            )
                            .unwrap_or((IO_STATUS_ERROR, None))
                    } else {
                        (IO_STATUS_DENIED, None)
                    };
                    push_io_response(
                        &mut responses,
                        cap,
                        req_id,
                        status,
                        op,
                        hash.as_ref().map_or(&[][..], |v| v.as_slice()),
                    );
                }
                IO_OP_STORAGE_READ => {
                    let is_u64 = payload.len() == 76 || payload.len() == 77;
                    if payload.len() != 72 && payload.len() != 73 && !is_u64 {
                        push_io_response(&mut responses, cap, req_id, IO_STATUS_INVALID, op, &[]);
                        continue;
                    }
                    let key_len = payload.len() - if is_u64 { 44 } else { 40 };
                    let hash: [u8; 32] = payload[0..32].try_into().unwrap();
                    let key = &payload[32..32 + key_len];
                    let (start_u64, read_len) = if is_u64 {
                        let tail = payload.len() - 12;
                        (
                            u64::from_le_bytes(payload[tail..tail + 8].try_into().unwrap()),
                            u32::from_le_bytes(payload[tail + 8..tail + 12].try_into().unwrap())
                                as usize,
                        )
                    } else {
                        let tail = payload.len() - 8;
                        (
                            u32::from_le_bytes(payload[tail..tail + 4].try_into().unwrap()) as u64,
                            u32::from_le_bytes(payload[tail + 4..tail + 8].try_into().unwrap())
                                as usize,
                        )
                    };
                    if read_len == 0
                        || read_len > 240 * 1024
                        || (key_len == 33
                            && !key.iter().all(|&b| b == 0)
                            && !(1..=4).contains(&key[0]))
                    {
                        push_io_response(&mut responses, cap, req_id, IO_STATUS_INVALID, op, &[]);
                        continue;
                    }
                    if !self.permissions.storage_read {
                        push_io_response(&mut responses, cap, req_id, IO_STATUS_DENIED, op, &[]);
                        continue;
                    }
                    if let Some(bytes) = self.extra_storage.get(&hash) {
                        let slice = match usize::try_from(start_u64) {
                            Ok(start) if start < bytes.len() => {
                                &bytes[start..bytes.len().min(start.saturating_add(read_len))]
                            }
                            _ => &[],
                        };
                        push_io_response(&mut responses, cap, req_id, IO_STATUS_OK, op, slice);
                        continue;
                    }
                    let root =
                        external_storage_root(self.lazy_assets.root.as_deref(), &self.saves_dir);
                    let queued = self.external_storage.request(
                        root,
                        self.lazy_assets.author,
                        external_storage::Request {
                            id: req_id,
                            op,
                            hash,
                            key: key.to_vec(),
                            offset: start_u64,
                            len: read_len,
                        },
                    );
                    if !queued {
                        push_io_response(&mut responses, cap, req_id, IO_STATUS_ERROR, op, &[]);
                    }
                }
                IO_OP_STORAGE_WRITE => {
                    if payload.is_empty() || payload.len() > 240 * 1024 {
                        push_io_response(&mut responses, cap, req_id, IO_STATUS_INVALID, op, &[]);
                        continue;
                    }
                    if !self.permissions.storage_write {
                        push_io_response(&mut responses, cap, req_id, IO_STATUS_DENIED, op, &[]);
                        continue;
                    }
                    use sha2::{Digest, Sha256};
                    let hash: [u8; 32] = Sha256::digest(payload).into();
                    if let Some(sink) = &self.storage_write_sink {
                        let _ = sink.try_send(payload.to_vec());
                        push_io_response(&mut responses, cap, req_id, IO_STATUS_OK, op, &hash);
                        continue;
                    }
                    if !self.extra_storage.contains_key(&hash) {
                        if self.extra_storage_bytes + payload.len() > DEFAULT_EXTRA_QUOTA_BYTES {
                            push_io_response(&mut responses, cap, req_id, IO_STATUS_QUOTA, op, &[]);
                            continue;
                        }
                        self.extra_storage_bytes += payload.len();
                        self.extra_storage.insert(hash, payload.to_vec());
                    }
                    push_io_response(&mut responses, cap, req_id, IO_STATUS_OK, op, &hash);
                }
                IO_OP_WORLD_LIST | IO_OP_WORLD_READ | IO_OP_WORLD_WRITE | IO_OP_WORLD_DELETE => {
                    let dir = if role == 0 {
                        Some(self.saves_dir.join("world-trees").join(&self.solo_id))
                    } else if role == 1 && !is_world {
                        Some(
                            self.saves_dir
                                .join("world-trees")
                                .join(format!("{}-host", self.package_id)),
                        )
                    } else {
                        if self.ephemeral_world_tree.is_none() {
                            self.ephemeral_world_tree = tempfile::tempdir().ok();
                        }
                        self.ephemeral_world_tree
                            .as_ref()
                            .map(|d| d.path().to_path_buf())
                    };
                    let writable = role != 2;
                    let max_reply = cap.saturating_sub(12);
                    let (status, data) = match dir {
                        Some(path) => self
                            .world_tree
                            .handle(&path, writable, op, flags, payload, max_reply)
                            .unwrap_or((IO_STATUS_ERROR, Vec::new())),
                        None => (IO_STATUS_ERROR, Vec::new()),
                    };
                    push_io_response(&mut responses, cap, req_id, status, op, &data);
                }
                _ => {
                    push_io_response(&mut responses, cap, req_id, IO_STATUS_INVALID, op, &[]);
                }
            }
        }
        for (req_id, op, slot, range) in pending_local_images {
            let bytes = match self.lazy_assets.slots.get(&slot) {
                Some(LazyAsset::Local(data)) => Some(data[range].to_vec()),
                _ => None,
            };
            let queued =
                bytes.is_some_and(|data| self.image_decoder.request(req_id, op, slot, data));
            if !queued {
                push_io_response(&mut responses, cap, req_id, IO_STATUS_ERROR, op, &[]);
            }
        }
        if !responses.is_empty() {
            engine.queue_io_in(responses);
        }
        Ok(())
    }
    pub fn is_starting(&self) -> bool {
        self.starting.is_some()
    }
    pub fn is_stepping(&self) -> bool {
        self.starting.is_some() || self.engine.as_ref().is_some_and(Runtime::is_stepping)
    }
    pub fn busy_elapsed(&self) -> Option<Duration> {
        self.engine.as_ref().and_then(Runtime::busy_elapsed)
    }
    pub fn set_paused(&self, paused: bool) {
        self.cancel.set_paused(paused);
        if let Some(engine) = &self.engine {
            engine.set_paused(paused);
        }
    }
    pub fn cancel(&self) {
        self.cancel.cancel();
        if let Some(engine) = &self.engine {
            engine.cancel();
        }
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
    pub fn apply_local_profile(
        &self,
        event: nostr::Event,
        avatar: Option<std::sync::Arc<crate::net::roster::Avatar>>,
    ) {
        if let Some(net) = &self.network {
            net.roster.apply_local_profile(event, avatar);
        }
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
        let mut flags = u32::from_le_bytes(bytes[12..16].try_into().unwrap())
            | INPUT_HUD_PEER_TOKENS
            | INPUT_TEX_INDEXED
            | INPUT_HUD_CLIP
            | INPUT_TEXT_INPUT
            | INPUT_WORLD_TREE
            | INPUT_MESH_TANGENT;
        if !self.multiplayer {
            flags &= !(1 << 4);
        }
        bytes[12..16].copy_from_slice(&flags.to_le_bytes());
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
                if self.engine.is_none() && !self.poll_or_begin_start(status.seed, status.role)? {
                    frame.clear();
                    return Ok(());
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
            dt.clamp(0., 160.)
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
        // Dispatch audio BEFORE save/net/IO work and resample outside the audio mutex so
        // real-time callbacks never stall or contend with frame-thread work.
        if !frame.cues.is_empty() || !frame.pcm.is_empty() {
            self.resampler
                .resample_into(&frame.pcm, frame.rate, &mut self.resampled_pcm);
            self.mixer
                .lock()
                .unwrap()
                .push_ready(&frame.cues, &self.resampled_pcm);
        }
        if let Some(save_res) = self.engine.as_mut().and_then(Runtime::take_completed_save) {
            self.persist_save_bytes(save_res?)?;
        }
        if let Some(net) = &mut self.network {
            net.send(&frame.net)?;
            net.resolve_hud(&mut frame.hud);
        } else {
            crate::net::roster::strip_hud_peer_tokens(&mut frame.hud);
        }
        // Startup eager asset textures (if any) belong before this step's guest texture ops.
        if !self.pending.is_empty() {
            self.pending.append(&mut frame.textures);
            frame.textures = std::mem::take(&mut self.pending);
        }
        if !self.is_stepping()
            && (!frame.io_out.is_empty()
                || self.loader.busy()
                || self.external_storage.busy()
                || self.image_decoder.busy())
        {
            let io_out = std::mem::take(&mut frame.io_out);
            self.handle_io_out(&io_out)?;
        }
        // Lazy images decoded after this step (whose OK replies arrive on the next step)
        // must upload after this step's guest texture ops so an eviction in this step
        // cannot clobber a newly loaded image before the guest observes its OK reply.
        if !self.pending.is_empty() {
            frame.textures.append(&mut self.pending);
        }
        self.dirty |= frame.flags & 4 != 0;
        if self.dirty
            && !self.is_stepping()
            && self.last_save.elapsed() >= Duration::from_secs(3)
            && (self.network.is_none() || self.host_record.is_some())
            && let Some(engine) = self.engine.as_mut()
        {
            engine.begin_save();
        }
        Ok(())
    }
    fn write_save_file(path: &Path, bytes: &[u8]) -> Result<()> {
        let dir = path.parent().context("Missing save folder")?;
        std::fs::create_dir_all(dir)?;
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        file.write_all(bytes)?;
        file.persist(path)?;
        Ok(())
    }
    fn persist_save_bytes(&mut self, data: Option<Vec<u8>>) -> Result<()> {
        if self.network.is_some() {
            if let Some(rec) = self.host_record.as_mut() {
                let now = host_session::now_ms().max(1);
                rec.updated_at = now;
                rec.expires_at = now.saturating_add(HOST_SESSION_TTL_MS);
                let _ = host_session::save(&self.saves_dir, &self.package_id, rec);
                if let Some(bytes) = data {
                    let target = host_session::host_save_path(&self.saves_dir, &self.package_id);
                    Self::write_save_file(&target, &bytes)?;
                }
                self.last_save = Instant::now();
                self.dirty = false;
            }
            return Ok(());
        }
        if let Some(bytes) = data {
            Self::write_save_file(&self.saves_dir.join(&self.solo_id), &bytes)?;
        }
        self.last_save = Instant::now();
        self.dirty = false;
        Ok(())
    }
    pub fn save(&mut self) -> Result<()> {
        if let Some(save_res) = self.engine.as_mut().and_then(Runtime::take_completed_save) {
            self.persist_save_bytes(save_res?)?;
            return Ok(());
        }
        if self.is_stepping() || self.cancel.is_cancelled() {
            return Ok(());
        }
        if self.network.is_some() && self.host_record.is_none() {
            return Ok(());
        }
        let data = match &mut self.engine {
            Some(w) => w.save()?,
            None => None,
        };
        self.persist_save_bytes(data)
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::tests::guest;
    use std::collections::BTreeMap;

    #[test]
    fn library_refresh_skips_pins_and_honors_cancel() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let library = tmp.path().join("Library");
        let id = "11".repeat(32);
        let link = "https://games.iris.to/npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/iris-worlds/play";
        assert!(library_update(&library, &id, &format!("{link}?version=1.0.0"), None)?.is_none());
        let control = LoadControl::new("Checking", "");
        control.cancel();
        assert!(library_update(&library, &id, link, Some(control)).is_err());
        assert_eq!(tmp.path().read_dir()?.count(), 0);
        Ok(())
    }

    #[test]
    fn a_game_keeps_its_own_settings_for_all_its_worlds() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("game.settings");
        let ask = |op, payload: &[u8]| settings_request(&path, op, &[0, 0], payload);
        assert_eq!(ask(IO_OP_SETTINGS_READ, &[]).0, IO_STATUS_NOT_FOUND);
        assert_eq!(ask(IO_OP_SETTINGS_WRITE, &[1, 200, 0]).0, IO_STATUS_OK);
        assert_eq!(ask(IO_OP_SETTINGS_WRITE, &[]).0, IO_STATUS_INVALID);
        assert_eq!(
            ask(IO_OP_SETTINGS_WRITE, &[0; MAX_GAME_SETTINGS + 1]).0,
            IO_STATUS_INVALID
        );
        assert_eq!(
            ask(IO_OP_SETTINGS_READ, &[]),
            (IO_STATUS_OK, vec![1, 200, 0])
        );
        Ok(())
    }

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
            player.start_with_progress(42, role, None)?;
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

    #[test]
    fn installed_lazy_assets_reach_the_guest_from_verified_cache() -> Result<()> {
        let module = guest(
            r#"(i32.store (i32.const 100) (i32.const 2048))
               (i32.store (i32.const 104) (i32.const 256))"#,
            r#"(if (i32.load (i32.const 108)) (then
                (memory.copy (i32.const 256) (i32.const 2048) (i32.const 16))))"#,
            r#"(func (export "alloc_asset") (param i32) (result i32) i32.const 4096)
               (func (export "load_asset") (param i32 i32 i32) (result i32)
                 (i32.store (i32.const 272) (local.get 0))
                 (i32.store (i32.const 276) (i32.load (local.get 1)))
                 i32.const 1)"#,
        );
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let library = root.join("Library");
        std::fs::write(root.join("settings.json"), r#"{"disable_peers":true}"#)?;
        let bytes = b"ABCD1234";
        let cid = hex::encode(hashtree_core::sha256(bytes));
        let package = Package::from_haps(
            BTreeMap::from([
                ("game.json".into(), br#"{"engine":"wasm-v1","title":"A","objective":"B","lazyAssets":["assets/map.pak"]}"#.to_vec()),
                ("game.wasm".into(), module),
            ]),
            BTreeMap::from([("assets/map.pak".into(), (cid.clone(),bytes.len()))]),
            None,
            None,
        )?;
        package.install(&library)?;
        let pkg = Package::open_installed(&library.join(&package.id))?;
        let mut player = Player::new(pkg, &root.join("Saves"), "")?;
        let input = [0; 128];
        player.step(&input, 16.)?;
        assert!(!player.loader.busy());
        let bucket = root.join("Blocks").join(&cid[..2]);
        std::fs::create_dir_all(&bucket)?;
        std::fs::write(bucket.join(&cid), bytes)?;
        // Submit both ops, then run ordinary frames with no other I/O.
        let words: [u32; 10] = [7, 2, 12, 1, 4, 4, 8, 1, 4, 1];
        player.handle_io_out(bytemuck::cast_slice(&words))?;
        let mut replies = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let frame = player.step(&input, 16.)?;
            if frame.scene[0] != 0 && replies.last() != Some(&frame.scene[0]) {
                replies.push(frame.scene[0]);
                assert_eq!(frame.scene[1] & 0xffff, IO_STATUS_OK as u32);
                if frame.scene[0] == 7 {
                    assert_eq!(frame.scene[3].to_le_bytes(), *b"1234");
                } else {
                    assert_eq!(frame.scene[3], 8);
                    assert_eq!(frame.scene[4], 1);
                    assert_eq!(frame.scene[5].to_le_bytes(), *b"ABCD");
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        assert_eq!(replies, [7, 8]);
        Ok(())
    }

    #[test]
    fn host_io_allows_package_lazy_reads_and_gates_extra_storage_writes() -> Result<()> {
        // Configure io_in at 2048 (cap 256) and io_out at 2560 (cap 256).
        // Step 1: send IO_OP_PKG_READ (op=2, slot=1, offset=5, len=4).
        // Step 2: copy io_in response header+payload word to scene[0..3], then send IO_OP_STORAGE_WRITE (op=4, len=4).
        // Step 3+: copy io_in response status/len to scene[0..2].
        let module = guest(
            r#"(i32.store (i32.const 100) (i32.const 2048))
               (i32.store (i32.const 104) (i32.const 256))
               (i32.store (i32.const 112) (i32.const 2560))
               (i32.store (i32.const 116) (i32.const 256))"#,
            r#"(local $n i32)
               (local.set $n (i32.add (i32.load (i32.const 1024)) (i32.const 1)))
               (i32.store (i32.const 1024) (local.get $n))
               ;; Mirror first 4 words of io_in (at 2048) to scene[0..4] (at 256)
               (i32.store (i32.const 256) (i32.load (i32.const 2048)))
               (i32.store (i32.const 260) (i32.load (i32.const 2052)))
               (i32.store (i32.const 264) (i32.load (i32.const 2056)))
               (i32.store (i32.const 268) (i32.load (i32.const 2060)))
               (if (i32.eq (local.get $n) (i32.const 1))
                 (then
                   ;; IO_OP_PKG_READ reqId=7, op=2, len=12, payload={slot=1, offset=5, len=4}
                   (i32.store (i32.const 2560) (i32.const 7))
                   (i32.store (i32.const 2564) (i32.const 2))
                   (i32.store (i32.const 2568) (i32.const 12))
                   (i32.store (i32.const 2572) (i32.const 1))
                   (i32.store (i32.const 2576) (i32.const 5))
                   (i32.store (i32.const 2580) (i32.const 4))
                   (i32.store (i32.const 120) (i32.const 24))))
               (if (i32.or (i32.eq (local.get $n) (i32.const 2)) (i32.eq (local.get $n) (i32.const 3)))
                 (then
                   ;; IO_OP_STORAGE_WRITE reqId=8+n, op=4, len=4, payload=0x44434241
                   (i32.store (i32.const 2560) (i32.add (i32.const 8) (local.get $n)))
                   (i32.store (i32.const 2564) (i32.const 4))
                   (i32.store (i32.const 2568) (i32.const 4))
                   (i32.store (i32.const 2572) (i32.const 0x44434241))
                   (i32.store (i32.const 120) (i32.const 16))))"#,
            "",
        );
        let saves = tempfile::tempdir()?;
        let pkg = Package::from_files(BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"Lazy","objective":"Test","lazyAssets":["assets/part.pak"]}"#.to_vec(),
            ),
            ("game.wasm".into(), module),
            ("assets/part.pak".into(), b"HELLOQUAKWORLD".to_vec()),
        ]))?;
        let mut player = Player::new(pkg, saves.path(), "")?;
        let input = [0u8; 128];

        // Step 1 submits IO_OP_PKG_READ -> processed after step 1.
        player.step(&input, 16.0)?;
        // Step 2 reads IO_OP_PKG_READ response ("QUAK") and submits IO_OP_STORAGE_WRITE while disabled.
        let f2 = player.step(&input, 16.0)?;
        assert_eq!(f2.scene[0], 7); // reqId
        assert_eq!(f2.scene[1] & 0xffff, IO_STATUS_OK as u32);
        assert_eq!(f2.scene[2], 4); // payload len
        assert_eq!(f2.scene[3].to_le_bytes(), *b"QUAK");

        // Step 3 observes IO_STATUS_DENIED for storage write when disabled, then enables permission.
        player.set_permissions(GamePermissions {
            storage_write: true,
            ..GamePermissions::default()
        });
        let f3 = player.step(&input, 16.0)?;
        assert_eq!(f3.scene[0], 10);
        assert_eq!(f3.scene[1] & 0xffff, IO_STATUS_DENIED as u32);

        // Step 4 observes IO_STATUS_OK + 32-byte SHA-256 hash after storage_write is granted.
        let f4 = player.step(&input, 16.0)?;
        assert_eq!(f4.scene[0], 11);
        assert_eq!(f4.scene[1] & 0xffff, IO_STATUS_OK as u32);
        assert_eq!(f4.scene[2], 32);
        Ok(())
    }

    #[test]
    fn host_io_reads_external_encrypted_hashtree_blocks() -> Result<()> {
        let dir_node = hashtree_core::TreeNode::dir(vec![
            hashtree_core::Link::new(hashtree_core::sha256(b"child"))
                .with_name("p:helsinki:8689032:place:1")
                .with_link_type(hashtree_core::LinkType::Blob),
        ]);
        let (dir_plain, _) = hashtree_core::encode_and_hash(&dir_node)?;
        let (dir_cipher, legacy_key) =
            hashtree_core::encrypt_object(&dir_plain, hashtree_core::EncryptionMode::LegacyChk)?;
        let dir_hash = hashtree_core::sha256(&dir_cipher);

        let mut req_payload = Vec::with_capacity(72);
        req_payload.extend_from_slice(&dir_hash);
        req_payload.extend_from_slice(legacy_key.as_bytes());
        req_payload.extend_from_slice(&0u32.to_le_bytes());
        req_payload.extend_from_slice(&(dir_plain.len() as u32).to_le_bytes());
        let escaped: String = req_payload.iter().map(|b| format!("\\{b:02x}")).collect();

        let module = guest(
            r#"(i32.store (i32.const 100) (i32.const 2048))
               (i32.store (i32.const 104) (i32.const 512))
               (i32.store (i32.const 112) (i32.const 2560))
               (i32.store (i32.const 116) (i32.const 512))"#,
            r#"(local $n i32)
               (local.set $n (i32.add (i32.load (i32.const 1024)) (i32.const 1)))
               (i32.store (i32.const 1024) (local.get $n))
               (i32.store (i32.const 256) (i32.load (i32.const 2048)))
               (i32.store (i32.const 260) (i32.load (i32.const 2052)))
               (i32.store (i32.const 264) (i32.load (i32.const 2056)))
               (i32.store (i32.const 268) (i32.load (i32.const 2060)))
               (if (i32.eq (local.get $n) (i32.const 1))
                 (then
                   ;; IO_OP_STORAGE_READ reqId=42, op=3, len=72, payload at 2572 (pre-populated)
                   (i32.store (i32.const 2560) (i32.const 42))
                   (i32.store (i32.const 2564) (i32.const 3))
                   (i32.store (i32.const 2568) (i32.const 72))
                   (i32.store (i32.const 120) (i32.const 84))))"#,
            &format!(r#"(data (i32.const 2572) "{escaped}")"#),
        );

        let root = tempfile::tempdir()?;
        let saves = root.path().join("Saves");
        std::fs::create_dir_all(&saves)?;
        // Seed the encrypted block into Blocks/ so the test runs offline.
        crate::store::write_cached_block_to(&root.path().join("Blocks"), dir_hash, &dir_cipher);
        std::fs::write(
            root.path().join("settings.json"),
            r#"{"disable_peers":true}"#,
        )?;

        let pkg = Package::from_files(BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"ExtRead","objective":"Test"}"#.to_vec(),
            ),
            ("game.wasm".into(), module),
        ]))?;
        let mut player = Player::new(pkg, &saves, "")?;
        let input = [0u8; 128];

        let mut frame = player.step(&input, 16.0)?;
        for _ in 0..400 {
            if frame.scene[0] == 42 {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
            frame = player.step(&input, 16.0)?;
        }
        assert_eq!(frame.scene[0], 42);
        assert_eq!(frame.scene[1] & 0xffff, IO_STATUS_OK as u32);
        assert_eq!(frame.scene[2], dir_plain.len() as u32);
        assert_eq!(frame.scene[3].to_le_bytes(), dir_plain[..4]);
        Ok(())
    }

    #[test]
    fn lazy_image_pkg_load_decodes_directly_to_texture() -> Result<()> {
        let mut png = Vec::new();
        let img = image::RgbaImage::from_pixel(2, 2, image::Rgba([0x12, 0x34, 0x56, 0xff]));
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)?;
        let module = guest(
            r#"(i32.store (i32.const 100) (i32.const 2048))
               (i32.store (i32.const 104) (i32.const 256))
               (i32.store (i32.const 112) (i32.const 2560))
               (i32.store (i32.const 116) (i32.const 256))"#,
            r#"(local $n i32)
               (local.set $n (i32.add (i32.load (i32.const 1024)) (i32.const 1)))
               (i32.store (i32.const 1024) (local.get $n))
               (i32.store (i32.const 256) (i32.load (i32.const 2048)))
               (i32.store (i32.const 260) (i32.load (i32.const 2052)))
               (i32.store (i32.const 264) (i32.load (i32.const 2056)))
               (i32.store (i32.const 268) (i32.load (i32.const 2060)))
               (if (i32.eq (local.get $n) (i32.const 1))
                 (then
                   ;; IO_OP_PKG_LOAD reqId=5, op=1, len=4, payload={slot=1}
                   (i32.store (i32.const 2560) (i32.const 5))
                   (i32.store (i32.const 2564) (i32.const 1))
                   (i32.store (i32.const 2568) (i32.const 4))
                   (i32.store (i32.const 2572) (i32.const 1))
                   (i32.store (i32.const 120) (i32.const 16))))"#,
            "",
        );
        let saves = tempfile::tempdir()?;
        let pkg = Package::from_files(BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"LazyTex","objective":"Test","lazyAssets":["assets/hi.png"]}"#.to_vec(),
            ),
            ("game.wasm".into(), module),
            ("assets/hi.png".into(), png.clone()),
        ]))?;
        let mut player = Player::new(pkg, saves.path(), "")?;
        let input = [0u8; 128];

        let mut f1 = player.step(&input, 16.0)?;
        for _ in 0..200 {
            if !f1.textures.is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(2));
            f1 = player.step(&input, 16.0)?;
        }
        assert_eq!(f1.textures.len(), 1);
        assert_eq!(f1.textures[0].id, 1);
        assert_eq!((f1.textures[0].width, f1.textures[0].height), (2, 2));
        assert_eq!(f1.textures[0].flags, 7);
        assert_eq!(&f1.textures[0].rgba[0..4], &[0x12, 0x34, 0x56, 0xff]);
        assert_eq!(f1.textures[0].mips.len(), 1);

        let f2 = player.step(&input, 16.0)?;
        assert_eq!(f2.scene[0], 5);
        assert_eq!(f2.scene[1] & 0xffff, IO_STATUS_OK as u32);
        assert_eq!(f2.scene[2], 4);
        assert_eq!(f2.scene[3], png.len() as u32);
        Ok(())
    }

    #[test]
    fn host_session_persists_key_seed_and_save_across_restart_and_clears_on_stop() -> Result<()> {
        // Save buffer at 768 (4 bytes). On step, when role == 1 and save word is 0, write "HOST".
        // Expose save word in scene[0] and init seed in scene[1].
        let module = guest(
            r#"(i32.store (i32.const 80) (i32.const 768))
               (i32.store (i32.const 84) (i32.const 4))
               (i32.store (i32.const 260) (local.get 0))"#,
            r#"(if (i32.and (i32.eq (i32.load (i32.const 192)) (i32.const 1))
                            (i32.eqz (i32.load (i32.const 768))))
                 (then (i32.store (i32.const 768) (i32.const 0x54534f48))))
               (i32.store (i32.const 256) (i32.load (i32.const 768)))"#,
            r#"(func (export "load_save") (param i32) (result i32) i32.const 1)
               (func (export "write_save") (result i32) i32.const 4)"#,
        );
        let files = BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"KeepHost","objective":"Test","multiplayer":true}"#
                    .to_vec(),
            ),
            ("game.wasm".into(), module),
        ]);
        let saves = tempfile::tempdir()?;
        let pkg1 = Package::from_files(files.clone())?;
        let pkg_id = pkg1.id.clone();
        let solo_save = saves.path().join(&pkg_id);
        std::fs::write(&solo_save, b"solo")?;

        let input = [0u8; 128];
        let mut p1 = Player::new(pkg1, saves.path(), "")?;
        p1.host_live()?;
        let invite1 = p1.status().expect("hosting").invite;
        let seed1 = p1.status().expect("hosting").seed;
        p1.set_max_players(10)?;
        p1.step(&input, 16.0)?;
        p1.save()?;
        // Solo save stays untouched; isolated host save & session files exist.
        assert_eq!(std::fs::read(&solo_save)?, b"solo");
        assert!(host_session::host_session_path(saves.path(), &pkg_id).exists());
        assert_eq!(
            std::fs::read(host_session::host_save_path(saves.path(), &pkg_id))?,
            b"solo"
        );

        // App restart: drop p1 WITHOUT calling stop_host() or deactivate_host_autostart().
        drop(p1);
        assert!(host_session::has_saved(saves.path(), &pkg_id));
        // Startup scan picks up the active host game and flips autostart=false to prevent crash loops.
        let picked = host_session::take_autostart_matching(
            saves.path(),
            host_session::now_ms(),
            |id| id == pkg_id,
            || false,
        );
        assert_eq!(picked.as_deref(), Some(pkg_id.as_str()));
        assert_eq!(
            host_session::take_autostart_matching(
                saves.path(),
                host_session::now_ms(),
                |id| id == pkg_id,
                || false,
            ),
            None,
            "second startup scan without successful launch must not crash-loop"
        );

        // Reopen game normally (mode == "") -> automatically resumes hosting with same invite, seed, cap,
        // and re-arms autostart=true.
        let pkg2 = Package::from_files(files.clone())?;
        let mut p2 = Player::new(pkg2, saves.path(), "")?;
        let st2 = p2.status().expect("auto-resumed host");
        assert_eq!(st2.role, 1);
        assert_eq!(st2.invite, invite1);
        assert_eq!(st2.seed, seed1);
        assert_eq!(st2.max_players, 10);
        // Active lease blocks a concurrent startup scan from picking this game.
        assert_eq!(
            host_session::take_autostart_matching(
                saves.path(),
                host_session::now_ms(),
                |id| id == pkg_id,
                || false,
            ),
            None,
            "active host lease must block concurrent autostart"
        );

        // Concurrent second instance on the same saves dir cannot steal the active host lease.
        let pkg_concurrent = Package::from_files(files.clone())?;
        let p_concurrent = Player::new(pkg_concurrent, saves.path(), "")?;
        assert!(
            p_concurrent.status().is_none(),
            "concurrent instance must not steal an active host lease"
        );
        drop(p_concurrent);

        // Explicit exit back to Library clears autostart while preserving the saved session key.
        p2.deactivate_host_autostart();
        p2.save()?;
        drop(p2);
        assert!(host_session::has_saved(saves.path(), &pkg_id));
        assert_eq!(
            host_session::take_autostart_matching(
                saves.path(),
                host_session::now_ms(),
                |id| id == pkg_id,
                || false,
            ),
            None,
            "explicitly leaving game to library must not autostart on next app launch"
        );

        // Manually reopening the game still resumes hosting on the same key and re-enables autostart.
        let explicit = Player::new(Package::from_files(files.clone())?, saves.path(), "solo")?;
        assert!(explicit.status().is_none());
        assert!(host_session::has_saved(saves.path(), &pkg_id));
        drop(explicit);

        let pkg2b = Package::from_files(files.clone())?;
        let mut p2b = Player::new(pkg2b, saves.path(), "")?;
        assert_eq!(p2b.status().expect("manual resume").invite, invite1);

        // Explicit Stop hosting clears persisted host session and host save, keeping solo save intact.
        p2b.stop_host()?;
        assert!(!host_session::has_saved(saves.path(), &pkg_id));
        assert!(!host_session::host_save_path(saves.path(), &pkg_id).exists());
        assert_eq!(std::fs::read(&solo_save)?, b"solo");
        drop(p2b);

        // Reopening after Stop hosting boots in solo mode, and hosting again creates a fresh invite.
        let pkg3 = Package::from_files(files)?;
        let mut p3 = Player::new(pkg3, saves.path(), "")?;
        assert!(p3.status().is_none());
        p3.host_live()?;
        let invite3 = p3.status().expect("fresh host").invite;
        assert_ne!(invite3, invite1);
        std::fs::write(&solo_save, b"private")?;
        p3.prepare_solo_restart();
        p3.save()?;
        drop(p3);
        assert_eq!(std::fs::read(&solo_save)?, b"private");
        assert!(!host_session::has_saved(saves.path(), &pkg_id));
        Ok(())
    }

    #[test]
    fn storage_write_sink_forwards_nonblocking_without_growing_memory() -> Result<()> {
        let saves = tempfile::tempdir()?;
        let module = guest(
            r#"(i32.store (i32.const 112) (i32.const 2560))
               (i32.store (i32.const 116) (i32.const 256))"#,
            "",
            "",
        );
        let pkg = Package::from_files(BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"SinkTest","objective":"Test"}"#.to_vec(),
            ),
            ("game.wasm".into(), module),
        ]))?;
        let mut player = Player::new(pkg, saves.path(), "")?;
        let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(2);
        player.enable_storage_write_sink(tx);

        // Build one IO_OP_STORAGE_WRITE frame carrying "QTRJ1234"
        let payload = b"QTRJ1234";
        let mut frame = Vec::new();
        frame.extend_from_slice(&1u32.to_le_bytes());
        frame.extend_from_slice(&IO_OP_STORAGE_WRITE.to_le_bytes());
        frame.extend_from_slice(&0u16.to_le_bytes());
        frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        frame.extend_from_slice(payload);

        // Send 4 frames into a channel of capacity 2: must NEVER block and must NOT grow extra_storage!
        for _ in 0..4 {
            player.handle_io_out(&frame)?;
        }
        assert_eq!(player.extra_storage_bytes, 0);
        assert_eq!(rx.try_recv().unwrap(), payload);
        assert_eq!(rx.try_recv().unwrap(), payload);
        assert!(rx.try_recv().is_err());
        Ok(())
    }

    #[test]
    fn post_connect_start_runs_off_thread_and_cancels_on_drop() -> Result<()> {
        let saves = tempfile::tempdir()?;
        let module = guest("", r#"(i32.store (i32.const 256) (i32.const 77))"#, "");
        let files = BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"AsyncStart","objective":"Test","multiplayer":true}"#
                    .to_vec(),
            ),
            ("game.wasm".into(), module),
        ]);
        let pkg = Package::from_files(files.clone())?;
        let mut player = Player::new(pkg, saves.path(), "")?;
        // Simulate a multiplayer session whose runtime starts after connect.
        player.engine = None;
        player.cancel = CancelToken::new();
        player.package = Some(Package::from_files(files.clone())?);
        assert!(!player.is_starting());
        assert!(!player.poll_or_begin_start(99, 2)?);
        assert!(player.is_starting());
        assert!(player.is_stepping());

        let deadline = Instant::now() + Duration::from_secs(10);
        let mut ready = false;
        while Instant::now() < deadline {
            if player.poll_or_begin_start(99, 2)? {
                ready = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(ready, "background post-connect start should finish");
        assert!(!player.is_starting());
        let frame = player.step(&[0u8; 128], 16.0)?;
        assert_eq!(frame.scene[0], 77);

        // Dropping a Player cancels its shared CancelToken for any in-flight start.
        let token = player.cancel.clone();
        assert!(!token.is_cancelled());
        drop(player);
        assert!(token.is_cancelled());
        Ok(())
    }

    #[test]
    fn paused_solo_game_saves_and_quits_cleanly() -> Result<()> {
        let saves = tempfile::tempdir()?;
        let module = guest(
            r#"(i32.store (i32.const 80) (i32.const 768))
               (i32.store (i32.const 84) (i32.const 4))
               (i32.store (i32.const 768) (i32.const 0x56415321))"#,
            "",
            r#"(func (export "write_save") (result i32) i32.const 4)"#,
        );
        let files = BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"PausedQuit","objective":"Test"}"#.to_vec(),
            ),
            ("game.wasm".into(), module),
        ]);
        let pkg = Package::from_files(files)?;
        let id = pkg.id.clone();
        let mut player = Player::new(pkg, saves.path(), "")?;
        let _ = player.step(&[0u8; 128], 16.0)?;
        // Opening the Shift+Tab overlay pauses solo simulation before Quit calls save().
        player.set_paused(true);
        let started = Instant::now();
        player.save()?;
        drop(player);
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "paused quit took {:?}",
            started.elapsed()
        );
        assert_eq!(std::fs::read(saves.path().join(&id))?, b"!SAV");
        Ok(())
    }

    #[test]
    fn io_in_replies_survive_begin_save_and_cap_overflow_without_being_overwritten() -> Result<()> {
        let saves = tempfile::tempdir()?;
        // io_in at 2048 (cap 32 = two 16-byte PKG_LOAD replies), io_out at 2560, save at 768.
        // Mirror io_in_len into scene[0] and first two 16-byte frames' reqIds into scene[1..=2].
        let module = guest(
            r#"(i32.store (i32.const 80) (i32.const 768))
               (i32.store (i32.const 84) (i32.const 4))
               (i32.store (i32.const 100) (i32.const 2048))
               (i32.store (i32.const 104) (i32.const 32))
               (i32.store (i32.const 112) (i32.const 2560))
               (i32.store (i32.const 116) (i32.const 256))"#,
            r#"(i32.store (i32.const 256) (i32.load (i32.const 108)))
               (i32.store (i32.const 260) (i32.load (i32.const 2048)))
               (i32.store (i32.const 264) (i32.load (i32.const 2064)))
               (i32.store (i32.const 2048) (i32.const 0))
               (i32.store (i32.const 2064) (i32.const 0))"#,
            r#"(func (export "write_save") (result i32) i32.const 4)"#,
        );
        let pkg = Package::from_files(BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"SaveIo","objective":"Test"}"#.to_vec(),
            ),
            ("game.wasm".into(), module),
        ]))?;
        let mut player = Player::new(pkg, saves.path(), "")?;
        let input = [0u8; 128];
        let _ = player.step(&input, 16.0)?;

        // Queue reply #1 (16 B), then start an async save so the next step finishes the save
        // without consuming pending_io_in, and queue replies #2 and #3 before the next WASM step.
        let mut r1 = Vec::new();
        push_io_response(
            &mut r1,
            32,
            101,
            IO_STATUS_OK,
            IO_OP_PKG_LOAD,
            &4u32.to_le_bytes(),
        );
        let mut r23 = Vec::new();
        push_io_response(
            &mut r23,
            32,
            102,
            IO_STATUS_OK,
            IO_OP_PKG_LOAD,
            &4u32.to_le_bytes(),
        );
        push_io_response(
            &mut r23,
            32,
            103,
            IO_STATUS_OK,
            IO_OP_PKG_LOAD,
            &4u32.to_le_bytes(),
        );

        let engine = player.engine.as_mut().unwrap();
        engine.queue_io_in(r1);
        assert!(engine.begin_save());
        // Complete the save step (returns non-render empty frame and leaves pending_io_in intact).
        let save_frame = player.step(&input, 16.0)?;
        assert_eq!(save_frame.flags & 1, 0);
        // Second IO arrival before the next WASM step must append, never overwrite reply #1.
        player.engine.as_mut().unwrap().queue_io_in(r23);

        // Step A receives replies #1 and #2 (32 B fills io_in_cap); reply #3 stays queued.
        let fa = player.step(&input, 16.0)?;
        assert_eq!(fa.scene[0], 32);
        assert_eq!(fa.scene[1], 101);
        assert_eq!(fa.scene[2], 102);

        // Step B receives reply #3 (16 B) without loss.
        let fb = player.step(&input, 16.0)?;
        assert_eq!(fb.scene[0], 16);
        assert_eq!(fb.scene[1], 103);
        Ok(())
    }

    #[test]
    fn lazy_image_uploads_after_same_step_guest_texture_eviction() -> Result<()> {
        let mut png = Vec::new();
        let img = image::RgbaImage::from_pixel(2, 2, image::Rgba([0xaa, 0xbb, 0xcc, 0xff]));
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)?;
        // Step 1 requests lazy image slot 1; every step also emits a 1x1 eviction on slot 1.
        let module = guest(
            r#"(i32.store (i32.const 100) (i32.const 2048))
               (i32.store (i32.const 104) (i32.const 256))
               (i32.store (i32.const 112) (i32.const 2560))
               (i32.store (i32.const 116) (i32.const 256))
               ;; 1x1 RGBA [0,0,0,0] at 3072; TEX_OP_UPLOAD descriptor at 3040
               (i32.store (i32.const 3040) (i32.const 65537)) ;; op=1 | (slot=1 << 16)
               (i32.store (i32.const 3044) (i32.const 65537)) ;; w=1 | (h=1 << 16)
               (i32.store (i32.const 3048) (i32.const 0))
               (i32.store (i32.const 3052) (i32.const 3072))"#,
            r#"(local $n i32)
               (local.set $n (i32.add (i32.load (i32.const 1024)) (i32.const 1)))
               (i32.store (i32.const 1024) (local.get $n))
               (i32.store (i32.const 24) (i32.const 3040))
               (i32.store (i32.const 28) (i32.const 16))
               (if (i32.eq (local.get $n) (i32.const 1))
                 (then
                   (i32.store (i32.const 2560) (i32.const 7))
                   (i32.store (i32.const 2564) (i32.const 1))
                   (i32.store (i32.const 2568) (i32.const 4))
                   (i32.store (i32.const 2572) (i32.const 1))
                   (i32.store (i32.const 120) (i32.const 16))))"#,
            "",
        );
        let saves = tempfile::tempdir()?;
        let pkg = Package::from_files(BTreeMap::from([
            (
                "game.json".into(),
                br#"{"engine":"wasm-v1","title":"TexOrder","objective":"Test","lazyAssets":["assets/hi.png"]}"#.to_vec(),
            ),
            ("game.wasm".into(), module),
            ("assets/hi.png".into(), png),
        ]))?;
        let mut player = Player::new(pkg, saves.path(), "")?;
        let input = [0u8; 128];
        let mut delivered = None;
        for _ in 0..200 {
            let f = player.step(&input, 16.0)?;
            if f.textures
                .iter()
                .any(|t| t.id == 1 && t.width == 2 && t.height == 2)
            {
                delivered = Some(f);
                break;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        let f = delivered.expect("decoded lazy texture arrived");
        assert!(f.textures.len() >= 2);
        let last = f.textures.last().unwrap();
        assert_eq!(
            (last.id, last.width, last.height),
            (1, 2, 2),
            "decoded lazy texture must upload after the same step's eviction"
        );
        Ok(())
    }

    #[test]
    fn elected_and_mesh_games_support_host_live_host_launch_world_and_resume() -> Result<()> {
        let module = guest(
            "",
            r#"(i32.store (i32.const 256) (i32.load (i32.const 192)))"#,
            "",
        );
        for (net_mode, expected_cap, expected_world_mode) in
            [("elected", 64u16, "elected"), ("mesh", 9u16, "mesh")]
        {
            let files = BTreeMap::from([
                (
                    "game.json".into(),
                    format!(
                        r#"{{"engine":"wasm-v1","title":"Planet B","objective":"Explore","multiplayer":true,"netMode":"{net_mode}","maxPlayers":64}}"#
                    )
                    .into_bytes(),
                ),
                ("game.wasm".into(), module.clone()),
            ]);
            let saves = tempfile::tempdir()?;

            // 1. Live solo -> host upgrade works in place with full options and resumes on restart.
            let mut live = Player::new(Package::from_files(files.clone())?, saves.path(), "")?;
            live.host_live_with(HostOptions {
                access: Access::Open,
                max_players: expected_cap,
                title: "Planet B".into(),
                ..HostOptions::default()
            })?;
            let st = live.status().expect("live host status");
            assert!(
                !st.world,
                "{net_mode} live host must not start a shared world"
            );
            assert_eq!(st.role, 1);
            assert_eq!(st.access, "open");
            assert_eq!(st.max_players, expected_cap);
            let invite = st.invite.clone();
            drop(live);

            // Reopening normally auto-resumes the saved host session for elected/mesh too.
            let mut resumed = Player::new(Package::from_files(files.clone())?, saves.path(), "")?;
            let st_resumed = resumed.status().expect("auto-resumed host");
            assert!(!st_resumed.world);
            assert_eq!(st_resumed.role, 1);
            assert_eq!(st_resumed.invite, invite);
            resumed.stop_host()?;
            drop(resumed);

            // 2. Explicit mode == "host" and "host-open" start a host session, not a shared world.
            let hosted = Player::new(
                Package::from_files(files.clone())?,
                saves.path(),
                "host-open",
            )?;
            let st_open = hosted.status().expect("host-open status");
            assert!(
                !st_open.world,
                "{net_mode} host-open must host instead of starting a world"
            );
            assert_eq!(st_open.role, 1);
            assert_eq!(st_open.access, "open");
            assert_eq!(st_open.max_players, expected_cap);
            drop(hosted);

            // 3. Explicit mode == "world" still starts a shared world with the right world_mode.
            let world = Player::new(Package::from_files(files)?, saves.path(), "world")?;
            let st_world = world.status().expect("world status");
            assert!(st_world.world);
            assert_eq!(st_world.world_mode, expected_world_mode);
        }
        Ok(())
    }
}
