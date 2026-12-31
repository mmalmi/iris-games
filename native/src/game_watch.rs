//! Live kind-32267 subscriptions for running store games and visited item pages.
//!
//! Keeps lightweight relay WebSocket subscriptions open for a single `(author, name)`
//! coordinate so:
//! - Running store games (`Player`) detect newly published playable releases in real
//!   time without polling or extra FFI handles.
//! - Visited store item pages stay fresh instead of displaying stale cached versions.
use crate::{
    address::Address,
    catalog::{Listing, is_deleted_listing_event, is_newer_addressable},
    store::relays,
};
use anyhow::{Context, Result, ensure};
use futures_util::{SinkExt, StreamExt};
use nostr::{Event, Kind, PublicKey, Timestamp, nips::nip19::ToBech32};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cmp::Ordering,
    collections::HashMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use tokio::{
    sync::watch,
    time::{sleep, sleep_until, timeout},
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

const SUB_ID: &str = "iris-watch";
const MAX_FRAME: usize = 48 * 1024;
const MAX_INSTALLED_META_BYTES: u64 = 8 * 1024;
const MAX_PUBLIC_RELEASE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_CACHED_HEADS: usize = 64;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const PING_IDLE: Duration = Duration::from_secs(45);
const PONG_TIMEOUT: Duration = Duration::from_secs(15);
const INITIAL_BACKOFF: Duration = Duration::from_secs(2);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
const VERIFY_BUDGET_MAX: usize = 64;
const VERIFY_BUDGET_WINDOW: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseMeta {
    pub author: String,
    pub name: String,
    pub version: String,
    pub release_id: String,
    pub payload: String,
    pub head_id: String,
    pub updated_at: u64,
}

impl ReleaseMeta {
    pub fn release_key(&self) -> String {
        format!("{}:{}:{}", self.version, self.release_id, self.payload)
    }
}

/// Information about a newer playable release detected for a running store game.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GameUpdateInfo {
    pub version: String,
    pub label: String,
    pub release_key: String,
    pub link: String,
    pub path: String,
    pub title: String,
    pub objective: String,
    pub updated_at: u64,
}

/// Fresh kind-32267 listing metadata streamed for a visited item page.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ListingUpdate {
    pub images: Option<Vec<String>>,
    pub path: String,
    pub removed: bool,
    pub title: String,
    pub objective: String,
    pub version: String,
    pub updated_at: u64,
    pub head_id: String,
    pub release_id: String,
    pub payload: String,
}

// Process-wide cache of already-verified live kind-32267 heads so applying an
// update or revisiting an item page via `catalog::resolve` can never regress to
// a lagging relay's older copy.
static VERIFIED_HEADS: OnceLock<Mutex<HashMap<(PublicKey, String), Event>>> = OnceLock::new();

fn verified_heads() -> &'static Mutex<HashMap<(PublicKey, String), Event>> {
    VERIFIED_HEADS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn record_verified_head(author: PublicKey, name: &str, event: Event) {
    let mut map = verified_heads()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let key = (author, name.to_owned());
    if map
        .get(&key)
        .is_some_and(|prev| !is_newer_addressable(&event, prev))
    {
        return;
    }
    if map.len() >= MAX_CACHED_HEADS
        && !map.contains_key(&key)
        && let Some(oldest_key) = map
            .iter()
            .min_by_key(|(_, ev)| ev.created_at)
            .map(|(k, _)| k.clone())
    {
        map.remove(&oldest_key);
    }
    map.insert(key, event);
}

pub(crate) fn cached_verified_heads(author: Option<PublicKey>, name: Option<&str>) -> Vec<Event> {
    let map = verified_heads()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.iter()
        .filter(|((pk, d), _)| {
            author.is_none_or(|want| *pk == want) && name.is_none_or(|want| d == want)
        })
        .map(|(_, ev)| ev.clone())
        .collect()
}

fn valid_package_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn installed_meta_path(root: &Path, id: &str) -> PathBuf {
    root.join("Discovery")
        .join("Installed")
        .join(format!("{id}.json"))
}

fn public_release_path(root: &Path, id: &str) -> PathBuf {
    root.join("Discovery").join("Releases").join(id)
}

pub(crate) fn save_installed_release(library: &Path, id: &str, meta: &ReleaseMeta) -> Result<()> {
    ensure!(valid_package_id(id), "Invalid package id");
    let Some(root) = library.parent() else {
        return Ok(());
    };
    let path = installed_meta_path(root, id);
    let folder = path.parent().context("Missing installed metadata folder")?;
    std::fs::create_dir_all(folder)?;
    let mut file = tempfile::NamedTempFile::new_in(folder)?;
    file.write_all(&serde_json::to_vec(meta)?)?;
    file.persist(path)?;
    Ok(())
}

#[derive(Deserialize)]
struct StoredPublicRelease {
    head: Event,
}

fn load_installed_release_any(root: &Path, id: &str) -> Option<(PublicKey, String, ReleaseMeta)> {
    if !valid_package_id(id) {
        return None;
    }
    let meta_path = installed_meta_path(root, id);
    if meta_path.is_file()
        && let Ok(file) = std::fs::File::open(&meta_path)
        && file
            .metadata()
            .is_ok_and(|m| m.len() <= MAX_INSTALLED_META_BYTES)
    {
        let mut bytes = Vec::new();
        if file
            .take(MAX_INSTALLED_META_BYTES)
            .read_to_end(&mut bytes)
            .is_ok()
            && let Ok(meta) = serde_json::from_slice::<ReleaseMeta>(&bytes)
            && let Ok(author) = PublicKey::from_hex(&meta.author)
            && crate::package::valid_name(&meta.name)
            && !meta.version.is_empty()
            && meta.release_id.len() == 64
        {
            return Some((author, meta.name.clone(), meta));
        }
    }
    // Fallback for store games installed before Discovery/Installed existed.
    let rel_path = public_release_path(root, id);
    if rel_path.is_file()
        && let Ok(file) = std::fs::File::open(&rel_path)
        && file
            .metadata()
            .is_ok_and(|m| m.len() <= MAX_PUBLIC_RELEASE_BYTES)
    {
        let mut bytes = Vec::new();
        if file
            .take(MAX_PUBLIC_RELEASE_BYTES)
            .read_to_end(&mut bytes)
            .is_ok()
            && let Ok(stored) = serde_json::from_slice::<StoredPublicRelease>(&bytes)
            && stored.head.kind == Kind::from(32267)
            && stored.head.verify().is_ok()
            && let Some(name) = single_d_tag(&stored.head).map(str::to_owned)
            && crate::package::valid_name(&name)
            && let Some(listing) = Listing::select(stored.head, name.clone(), None)
        {
            let author = listing.event.pubkey;
            return Some((author, name, listing.release_meta()));
        }
    }
    None
}

pub(crate) fn load_installed_release(
    root: &Path,
    id: &str,
    expected_author: PublicKey,
    expected_name: &str,
) -> Option<ReleaseMeta> {
    let (author, name, meta) = load_installed_release_any(root, id)?;
    (author == expected_author && name == expected_name).then_some(meta)
}

/// Two installations with the same normalized Store link share one Library
/// shortcut. Prefer the newer verified release even if an old build was
/// downloaded again later. Legacy installs may only have a file timestamp.
pub fn prefer_install(library: &Path, link: &str, candidate: &str, current: &str) -> bool {
    if !valid_package_id(candidate) || !valid_package_id(current) {
        return false;
    }
    let meta = |id| {
        let address = Address::parse(link).ok()?;
        load_installed_release(library.parent()?, id, address.author?, &address.name?)
    };
    match (meta(candidate), meta(current)) {
        (Some(a), Some(b)) => is_newer_listing(&a, &b),
        (Some(_), None) => true,
        (None, Some(_)) => false,
        _ => {
            let installed = |id: &str| {
                library
                    .join(id)
                    .join("game.json")
                    .metadata()
                    .ok()?
                    .modified()
                    .ok()
            };
            installed(candidate) > installed(current)
        }
    }
}

/// An update may continue the solo world of the same published game. Keep
/// the slot and its world data together without copying or moving any files.
/// A title, import, content pin or guest-supplied link is never sufficient.
pub(crate) fn prior_solo_slot(
    root: &Path,
    saves: &Path,
    id: &str,
    link: &str,
    format: &str,
) -> Option<String> {
    let address = Address::parse(&crate::address::library_game_link(link)?).ok()?;
    let (author, name) = (address.author?, address.name?);
    let current = load_installed_release(root, id, author, &name)?;
    if saves.join(id).exists() {
        return None;
    }
    // The Swift and SDL shells use different capitalization.
    let library = ["Library", "library"]
        .map(|name| root.join(name))
        .into_iter()
        .find(|dir| dir.join(id).is_dir())?;
    // Older players used each build's content ID. Only consider earlier
    // releases and prefer the most recently played one.
    std::fs::read_dir(saves)
        .ok()?
        .take(512)
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let other = entry.file_name().into_string().ok()?;
            if !valid_package_id(&other) || !entry.file_type().ok()?.is_file() {
                return None;
            }
            let prior = load_installed_release(root, &other, author, &name)?;
            if !is_newer_listing(&current, &prior) {
                return None;
            }
            let manifest =
                crate::package::Package::installed_manifest(&library.join(&other)).ok()?;
            (manifest.save_format.as_deref() == Some(format))
                .then_some((entry.metadata().ok()?.modified().ok()?, other))
        })
        .max()
        .map(|(_, slot)| slot)
}

pub fn compare_versions(a: &str, b: &str) -> Ordering {
    match (semver::Version::parse(a), semver::Version::parse(b)) {
        (Ok(va), Ok(vb)) => va.cmp_precedence(&vb),
        _ => a.cmp(b),
    }
}

pub fn is_newer_listing(candidate: &ReleaseMeta, current: &ReleaseMeta) -> bool {
    if candidate.updated_at != current.updated_at {
        return candidate.updated_at > current.updated_at;
    }
    let ver = compare_versions(&candidate.version, &current.version);
    if !ver.is_eq() {
        return ver.is_gt();
    }
    if !candidate.head_id.is_empty()
        && !current.head_id.is_empty()
        && candidate.head_id != current.head_id
    {
        return candidate.head_id < current.head_id;
    }
    false
}

pub fn is_newer_playable_release(candidate: &ReleaseMeta, current: &ReleaseMeta) -> bool {
    if !is_newer_listing(candidate, current) {
        return false;
    }
    candidate.release_id != current.release_id
        || candidate.payload != current.payload
        || compare_versions(&candidate.version, &current.version).is_gt()
}

fn format_update_label(candidate_version: &str, current_version: Option<&str>) -> String {
    if !candidate_version.is_empty() && current_version != Some(candidate_version) {
        format!("Update v{candidate_version}")
    } else {
        "New update".into()
    }
}

fn parse_watch_target(input: &str) -> Option<(PublicKey, String, String)> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    let addr = Address::parse(trimmed).ok()?;
    if addr.pin.is_some() || addr.version.is_some() {
        return None;
    }
    let author = addr.author?;
    let name = addr.name?;
    let path = format!("{}/{name}", author.to_bech32().ok()?);
    Some((author, name, path))
}

fn single_d_tag(event: &Event) -> Option<&str> {
    let mut tags = event
        .tags
        .iter()
        .filter(|t| t.as_slice().first().is_some_and(|k| k == "d"));
    let value = tags.next()?.content()?;
    tags.next().is_none().then_some(value)
}

fn verify_matching_head(event: &Event, author: PublicKey, name: &str) -> bool {
    let now = Timestamp::now().as_secs();
    event.kind == Kind::from(32267)
        && event.pubkey == author
        && single_d_tag(event) == Some(name)
        && event.content.len() <= 16_384
        && event.tags.len() <= 100
        && event.created_at.as_secs() <= now + 60
        && event.verify().is_ok()
}

enum StreamEvent {
    Event(Box<Event>),
    Eose,
}

struct SubscriptionGuard {
    shutdown: watch::Sender<bool>,
}

impl Drop for SubscriptionGuard {
    fn drop(&mut self) {
        let _ = self.shutdown.send(true);
    }
}

fn spawn_listing_stream<F>(
    author: PublicKey,
    name: String,
    relay_urls: Vec<String>,
    on_event: F,
) -> Option<SubscriptionGuard>
where
    F: Fn(StreamEvent) + Send + Sync + 'static,
{
    if relay_urls.is_empty() {
        return None;
    }
    let (shutdown, rx) = watch::channel(false);
    let callback = Arc::new(on_event);
    let spawned = std::thread::Builder::new()
        .name("games-watch".into())
        .spawn(move || {
            let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            else {
                return;
            };
            rt.block_on(async move {
                let mut handles = Vec::with_capacity(relay_urls.len());
                for url in relay_urls {
                    let rx = rx.clone();
                    let name = name.clone();
                    let cb = callback.clone();
                    handles.push(tokio::spawn(async move {
                        run_relay_subscription(url, author, name, rx, cb).await;
                    }));
                }
                for h in handles {
                    let _ = h.await;
                }
            });
        })
        .ok();
    spawned.map(|_| SubscriptionGuard { shutdown })
}

async fn run_relay_subscription<F>(
    url: String,
    author: PublicKey,
    name: String,
    mut shutdown: watch::Receiver<bool>,
    on_event: Arc<F>,
) where
    F: Fn(StreamEvent) + Send + Sync + 'static,
{
    let author_hex = author.to_hex();
    let req = json!([
        "REQ",
        SUB_ID,
        {
            "kinds": [32267],
            "authors": [author_hex],
            "#d": [name],
            "limit": 1
        }
    ])
    .to_string();
    let close_msg = json!(["CLOSE", SUB_ID]).to_string();
    let mut backoff = INITIAL_BACKOFF;

    loop {
        if *shutdown.borrow() {
            return;
        }
        let cfg = WebSocketConfig::default()
            .max_message_size(Some(MAX_FRAME))
            .max_frame_size(Some(MAX_FRAME));
        let connect = timeout(
            CONNECT_TIMEOUT,
            connect_async_with_config(&url, Some(cfg), false),
        );
        let connected = tokio::select! {
            _ = shutdown.changed() => return,
            res = connect => res,
        };
        let Ok(Ok((mut ws, _))) = connected else {
            tokio::select! {
                _ = shutdown.changed() => return,
                _ = sleep(backoff) => {}
            }
            backoff = (backoff * 2).min(MAX_BACKOFF);
            continue;
        };

        let send_req = timeout(
            Duration::from_secs(5),
            ws.send(Message::Text(req.clone().into())),
        );
        let sent = tokio::select! {
            _ = shutdown.changed() => return,
            res = send_req => res,
        };
        if !matches!(sent, Ok(Ok(()))) {
            tokio::select! {
                _ = shutdown.changed() => return,
                _ = sleep(backoff) => {}
            }
            backoff = (backoff * 2).min(MAX_BACKOFF);
            continue;
        }

        let connected_at = Instant::now();
        let mut last_activity = tokio::time::Instant::now();
        let mut awaiting_pong: Option<tokio::time::Instant> = None;
        let mut budget_reset = Instant::now();
        let mut verify_budget = VERIFY_BUDGET_MAX;
        let mut saw_eose = false;

        loop {
            let next_deadline = awaiting_pong.unwrap_or_else(|| last_activity + PING_IDLE);
            tokio::select! {
                _ = shutdown.changed() => {
                    let _ = timeout(
                        Duration::from_millis(300),
                        ws.send(Message::Text(close_msg.clone().into())),
                    )
                    .await;
                    let _ = timeout(Duration::from_millis(300), ws.close(None)).await;
                    return;
                }
                _ = sleep_until(next_deadline) => {
                    if awaiting_pong.is_some() {
                        break;
                    }
                    if ws.send(Message::Ping(Vec::new().into())).await.is_err() {
                        break;
                    }
                    awaiting_pong = Some(tokio::time::Instant::now() + PONG_TIMEOUT);
                }
                incoming = ws.next() => {
                    let Some(Ok(msg)) = incoming else {
                        break;
                    };
                    last_activity = tokio::time::Instant::now();
                    awaiting_pong = None;
                    match msg {
                        Message::Text(text) => {
                            let Ok(mut row) = serde_json::from_str::<Value>(&text) else {
                                continue;
                            };
                            if row.get(1).and_then(Value::as_str) != Some(SUB_ID) {
                                continue;
                            }
                            match row.get(0).and_then(Value::as_str) {
                                Some("EOSE") => {
                                    if !saw_eose {
                                        saw_eose = true;
                                        backoff = INITIAL_BACKOFF;
                                        on_event(StreamEvent::Eose);
                                    }
                                }
                                Some("CLOSED") => break,
                                Some("EVENT") => {
                                    if budget_reset.elapsed() >= VERIFY_BUDGET_WINDOW {
                                        budget_reset = Instant::now();
                                        verify_budget = VERIFY_BUDGET_MAX;
                                    }
                                    if verify_budget == 0 {
                                        continue;
                                    }
                                    let Some(obj) = row.get_mut(2) else {
                                        continue;
                                    };
                                    if obj.get("kind").and_then(Value::as_u64) != Some(32267)
                                        || obj.get("pubkey").and_then(Value::as_str)
                                            != Some(author_hex.as_str())
                                    {
                                        continue;
                                    }
                                    verify_budget -= 1;
                                    if let Ok(event) = serde_json::from_value::<Event>(obj.take())
                                        && verify_matching_head(&event, author, &name)
                                    {
                                        on_event(StreamEvent::Event(Box::new(event)));
                                    }
                                }
                                _ => {}
                            }
                        }
                        Message::Ping(payload) => {
                            if ws.send(Message::Pong(payload)).await.is_err() {
                                break;
                            }
                        }
                        Message::Pong(_) => {}
                        Message::Close(_) => break,
                        _ => {}
                    }
                }
            }
        }

        if connected_at.elapsed() >= Duration::from_secs(30) {
            backoff = INITIAL_BACKOFF;
        }
        tokio::select! {
            _ = shutdown.changed() => return,
            _ = sleep(backoff) => {}
        }
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
}

struct RunningState {
    baseline: Option<ReleaseMeta>,
    latest_event: Option<Event>,
    available_meta: Option<ReleaseMeta>,
    available_info: Option<GameUpdateInfo>,
}

struct RunningInner {
    author: PublicKey,
    path: String,
    link: String,
    name: String,
    state: Mutex<RunningState>,
}

/// Live kind-32267 watcher owned by `Player` for the duration of a running store game.
pub(crate) struct GameUpdateWatcher {
    inner: Arc<RunningInner>,
    _sub: Option<SubscriptionGuard>,
}

impl GameUpdateWatcher {
    /// Start watching a running installed game using its recorded `Discovery/Installed`
    /// (or `Discovery/Releases`) metadata, falling back to `canonical_link` if needed.
    pub(crate) fn start_for_installed(
        root: Option<&Path>,
        package_id: &str,
        canonical_link: Option<&str>,
    ) -> Option<Self> {
        #[cfg(test)]
        if std::env::var_os("IRIS_GAMES_TEST_LAN").is_some() {
            return None;
        }
        if std::env::var_os("IRIS_GAMES_TEST_HOME").is_some() {
            return None;
        }
        let target = if let Some(link) = canonical_link.filter(|s| !s.is_empty()) {
            let (author, name, path) = parse_watch_target(link)?;
            let baseline = root.and_then(|r| load_installed_release(r, package_id, author, &name));
            (author, name, path, baseline)
        } else {
            let root = root?;
            let (author, name, meta) = load_installed_release_any(root, package_id)?;
            let path = format!("{}/{name}", author.to_bech32().ok()?);
            (author, name, path, Some(meta))
        };
        let relay_urls: Vec<String> = relays(false).map(str::to_owned).collect();
        Self::start_with_relays(target.0, target.1, target.2, target.3, relay_urls)
    }

    pub(crate) fn start_with_relays(
        author: PublicKey,
        name: String,
        path: String,
        baseline: Option<ReleaseMeta>,
        relay_urls: Vec<String>,
    ) -> Option<Self> {
        let link = format!("https://games.iris.to/{path}/play");
        let inner = Arc::new(RunningInner {
            author,
            path,
            link,
            name: name.clone(),
            state: Mutex::new(RunningState {
                baseline,
                latest_event: None,
                available_meta: None,
                available_info: None,
            }),
        });
        let worker_inner = inner.clone();
        let sub = spawn_listing_stream(author, name, relay_urls, move |ev| {
            if let StreamEvent::Event(event) = ev {
                worker_inner.handle_event(*event);
            }
        });
        Some(Self { inner, _sub: sub })
    }

    pub(crate) fn available(&self) -> Option<GameUpdateInfo> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .available_info
            .clone()
    }
}

impl RunningInner {
    fn handle_event(&self, event: Event) {
        record_verified_head(self.author, &self.name, event.clone());
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state
            .latest_event
            .as_ref()
            .is_some_and(|prev| !is_newer_addressable(&event, prev))
        {
            return;
        }
        state.latest_event = Some(event.clone());

        if is_deleted_listing_event(&event) {
            let removed_at = event.created_at.as_secs();
            let clears = state
                .baseline
                .as_ref()
                .is_none_or(|base| removed_at >= base.updated_at);
            if clears {
                state.available_meta = None;
                state.available_info = None;
            }
            return;
        }

        let Some(listing) = Listing::select(event, self.name.clone(), None) else {
            return;
        };
        let meta = listing.release_meta();
        if state.baseline.is_none() {
            state.baseline = Some(meta);
            return;
        }

        let baseline = state.baseline.as_ref().unwrap();
        if is_newer_playable_release(&meta, baseline) {
            let supersedes = state
                .available_meta
                .as_ref()
                .is_none_or(|prev| is_newer_listing(&meta, prev));
            if supersedes {
                let label = format_update_label(&meta.version, Some(baseline.version.as_str()));
                let release_key = meta.release_key();
                let info = GameUpdateInfo {
                    version: meta.version.clone(),
                    label,
                    release_key,
                    link: self.link.clone(),
                    path: self.path.clone(),
                    title: listing.title().to_owned(),
                    objective: listing.description(),
                    updated_at: meta.updated_at,
                };
                state.available_meta = Some(meta);
                state.available_info = Some(info);
            }
        }
    }
}

struct ListingState {
    initial_updated_at: u64,
    initial_version: String,
    latest_event: Option<Event>,
    latest: Option<ListingUpdate>,
    revision: u64,
    last_reported_revision: u64,
}

struct ListingInner {
    author: PublicKey,
    path: String,
    name: String,
    state: Mutex<ListingState>,
}

/// Live kind-32267 watcher for a visited item page in the Rust desktop shell.
pub struct ListingWatcher {
    inner: Arc<ListingInner>,
    _sub: Option<SubscriptionGuard>,
}

impl ListingWatcher {
    pub fn start(
        path: &str,
        initial_updated_at: u64,
        initial_version: &str,
        isolated: bool,
    ) -> Option<Self> {
        if isolated {
            return None;
        }
        let (author, name, canonical_path) = parse_watch_target(path)?;
        let relay_urls: Vec<String> = relays(false).map(str::to_owned).collect();
        Self::start_with_relays(
            author,
            name,
            canonical_path,
            initial_updated_at,
            initial_version,
            relay_urls,
        )
    }

    pub fn start_with_relays(
        author: PublicKey,
        name: String,
        path: String,
        initial_updated_at: u64,
        initial_version: &str,
        relay_urls: Vec<String>,
    ) -> Option<Self> {
        let inner = Arc::new(ListingInner {
            author,
            path,
            name: name.clone(),
            state: Mutex::new(ListingState {
                initial_updated_at,
                initial_version: initial_version.to_owned(),
                latest_event: None,
                latest: None,
                revision: 0,
                last_reported_revision: 0,
            }),
        });
        let worker_inner = inner.clone();
        let sub = spawn_listing_stream(author, name, relay_urls, move |ev| {
            if let StreamEvent::Event(event) = ev {
                worker_inner.handle_event(*event);
            }
        });
        Some(Self { inner, _sub: sub })
    }

    pub fn path(&self) -> &str {
        &self.inner.path
    }

    pub fn poll(&self) -> Option<ListingUpdate> {
        let mut state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.revision == state.last_reported_revision {
            return None;
        }
        state.last_reported_revision = state.revision;
        state.latest.clone()
    }
}

impl ListingInner {
    fn handle_event(&self, event: Event) {
        record_verified_head(self.author, &self.name, event.clone());
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state
            .latest_event
            .as_ref()
            .is_some_and(|prev| !is_newer_addressable(&event, prev))
        {
            return;
        }
        state.latest_event = Some(event.clone());
        let created_at = event.created_at.as_secs();

        if is_deleted_listing_event(&event) {
            if state.initial_updated_at == 0 || created_at >= state.initial_updated_at {
                let next = ListingUpdate {
                    images: None,
                    path: self.path.clone(),
                    removed: true,
                    title: String::new(),
                    objective: String::new(),
                    version: String::new(),
                    updated_at: created_at,
                    head_id: event.id.to_hex(),
                    release_id: String::new(),
                    payload: String::new(),
                };
                if state.latest.as_ref() != Some(&next) {
                    state.latest = Some(next);
                    state.revision = state.revision.wrapping_add(1);
                }
            }
            return;
        }

        let Some(listing) = Listing::select(event, self.name.clone(), None) else {
            return;
        };
        let meta = listing.release_meta();
        if state.initial_updated_at > 0 {
            if meta.updated_at < state.initial_updated_at {
                return;
            }
            if meta.updated_at == state.initial_updated_at
                && !state.initial_version.is_empty()
                && compare_versions(&meta.version, &state.initial_version).is_lt()
            {
                return;
            }
        }
        let next = ListingUpdate {
            images: Some(listing.image_urls()),
            path: self.path.clone(),
            removed: false,
            title: listing.title().to_owned(),
            objective: listing.description(),
            version: meta.version,
            updated_at: meta.updated_at,
            head_id: meta.head_id,
            release_id: meta.release_id,
            payload: meta.payload,
        };
        if state.latest.as_ref() != Some(&next) {
            state.latest = Some(next);
            state.revision = state.revision.wrapping_add(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::{EventBuilder, Keys, Tag};
    use tokio::net::TcpListener;

    #[allow(clippy::too_many_arguments)]
    fn head_event(
        keys: &Keys,
        name: &str,
        title: &str,
        description: &str,
        version: &str,
        release_id: &str,
        payload: &str,
        created_at: u64,
    ) -> Event {
        let body = json!({
            "schema": "haps.package-head.v1",
            "description": description,
            "payload": payload,
            "releases": [{
                "version": version,
                "id": release_id,
                "cid": "bb".repeat(32),
                "target": "iris-game-v1",
            }]
        });
        EventBuilder::new(Kind::from(32267), body.to_string())
            .tags([
                Tag::parse(["d", name]).unwrap(),
                Tag::parse(["name", title]).unwrap(),
                Tag::parse(["haps_head", "1"]).unwrap(),
                Tag::parse(["t", "iris-game"]).unwrap(),
            ])
            .custom_created_at(Timestamp::from(created_at))
            .sign_with_keys(keys)
            .unwrap()
    }

    fn tombstone_event(keys: &Keys, name: &str, created_at: u64) -> Event {
        EventBuilder::new(Kind::from(32267), "")
            .tags([Tag::parse(["d", name]).unwrap()])
            .custom_created_at(Timestamp::from(created_at))
            .sign_with_keys(keys)
            .unwrap()
    }

    #[test]
    fn installed_release_meta_round_trips_and_falls_back_to_public_release() {
        let dir = tempfile::tempdir().unwrap();
        let library = dir.path().join("Library");
        std::fs::create_dir_all(&library).unwrap();
        let keys = Keys::generate();
        let id = "ab".repeat(32);
        let head = head_event(
            &keys,
            "star-catch",
            "Star Catch",
            "Catch stars.",
            "1.0.0",
            &"11".repeat(32),
            "htree://nhash1abc",
            1_797_000_000,
        );
        let listing = Listing::select(head.clone(), "star-catch".into(), None).unwrap();
        let meta = listing.release_meta();

        let rel_dir = dir.path().join("Discovery").join("Releases");
        std::fs::create_dir_all(&rel_dir).unwrap();
        std::fs::write(
            rel_dir.join(&id),
            serde_json::to_vec(&json!({"head": head, "blocks": []})).unwrap(),
        )
        .unwrap();
        assert_eq!(
            load_installed_release(dir.path(), &id, keys.public_key(), "star-catch"),
            Some(meta.clone())
        );

        let newer = ReleaseMeta {
            version: "1.1.0".into(),
            updated_at: 1_797_000_500,
            ..meta
        };
        save_installed_release(&library, &id, &newer).unwrap();
        assert_eq!(
            load_installed_release(dir.path(), &id, keys.public_key(), "star-catch"),
            Some(newer)
        );
        assert_eq!(
            load_installed_release(dir.path(), &id, keys.public_key(), "other-game"),
            None
        );
    }

    #[test]
    fn library_tracks_the_publisher_and_game_across_releases() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let library = root.join("Library");
        let saves = root.join("Saves");
        std::fs::create_dir_all(&saves).unwrap();
        let author = Keys::generate().public_key();
        let link = format!(
            "https://games.iris.to/{}/trek/play",
            author.to_bech32().unwrap()
        );
        let old = "aa".repeat(32);
        let new = "bb".repeat(32);
        let first = ReleaseMeta {
            author: author.to_hex(),
            name: "trek".into(),
            version: "1.0.0".into(),
            release_id: "11".repeat(32),
            payload: "first".into(),
            head_id: "22".repeat(32),
            updated_at: 10,
        };
        let next = ReleaseMeta {
            version: "2.0.0".into(),
            release_id: "33".repeat(32),
            updated_at: 20,
            ..first.clone()
        };
        save_installed_release(&library, &new, &next).unwrap();
        std::fs::create_dir_all(library.join(&old)).unwrap();
        std::fs::create_dir_all(library.join(&new)).unwrap();
        std::fs::write(
            library.join(&old).join("game.json"),
            br#"{"engine":"wasm-v1","title":"Trek","objective":"Go","saveFormat":"trek/v1"}"#,
        )
        .unwrap();
        std::fs::write(saves.join(&old), b"solo").unwrap();
        let prior = || prior_solo_slot(root, &saves, &new, &link, "trek/v1");
        assert_eq!(prior(), None, "local import");
        for other in [
            ReleaseMeta {
                author: Keys::generate().public_key().to_hex(),
                ..first.clone()
            },
            ReleaseMeta {
                name: "elsewhere".into(),
                ..first.clone()
            },
            ReleaseMeta {
                updated_at: 30,
                ..first.clone()
            },
        ] {
            save_installed_release(&library, &old, &other).unwrap();
            assert_eq!(prior(), None);
        }
        save_installed_release(&library, &old, &first).unwrap();
        assert!(prefer_install(&library, &link, &new, &old));
        assert!(!prefer_install(&library, &link, &old, &new));
        assert_eq!(prior(), Some(old.clone()));
        assert_eq!(prior_solo_slot(root, &saves, &new, &link, "trek/v2"), None);
        assert_eq!(
            prior_solo_slot(
                root,
                &saves,
                &new,
                &format!("{link}?version=2.0.0"),
                "trek/v1"
            ),
            None
        );
        std::fs::write(saves.join(&new), b"newer progress").unwrap();
        assert_eq!(prior(), None, "existing save wins");
        assert_eq!(std::fs::read(saves.join(&old)).unwrap(), b"solo");
    }

    #[test]
    fn version_comparison_matches_web_rules() {
        let base = ReleaseMeta {
            author: "aa".repeat(32),
            name: "quake".into(),
            version: "1.0.0".into(),
            release_id: "11".repeat(32),
            payload: "htree://nhash1aaa".into(),
            head_id: "ff".repeat(32),
            updated_at: 1000,
        };
        let metadata_only = ReleaseMeta {
            updated_at: 1100,
            head_id: "ee".repeat(32),
            ..base.clone()
        };
        assert!(is_newer_listing(&metadata_only, &base));
        assert!(!is_newer_playable_release(&metadata_only, &base));

        let new_version = ReleaseMeta {
            version: "1.0.1".into(),
            updated_at: 1100,
            ..base.clone()
        };
        assert!(is_newer_playable_release(&new_version, &base));

        let same_version_new_release = ReleaseMeta {
            release_id: "22".repeat(32),
            updated_at: 1100,
            ..base.clone()
        };
        assert!(is_newer_playable_release(&same_version_new_release, &base));

        let older = ReleaseMeta {
            version: "2.0.0".into(),
            release_id: "33".repeat(32),
            updated_at: 900,
            ..base.clone()
        };
        assert!(!is_newer_playable_release(&older, &base));
    }

    #[tokio::test]
    async fn running_game_watcher_streams_updates_and_handles_tombstone() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let keys = Keys::generate();
        let other_keys = Keys::generate();
        let now = Timestamp::now().as_secs();

        let v1 = head_event(
            &keys,
            "nebula",
            "Nebula",
            "v1",
            "1.0.0",
            &"11".repeat(32),
            "htree://nhash1v1",
            now - 100,
        );
        let v1_meta_only = head_event(
            &keys,
            "nebula",
            "Nebula Updated Desc",
            "better description",
            "1.0.0",
            &"11".repeat(32),
            "htree://nhash1v1",
            now - 50,
        );
        let mut forged = head_event(
            &keys,
            "nebula",
            "Nebula",
            "tampered",
            "9.9.9",
            &"99".repeat(32),
            "htree://nhash1v9",
            now - 10,
        );
        forged.content = forged.content.replace("9.9.9", "9.9.8");
        let wrong_author = head_event(
            &other_keys,
            "nebula",
            "Spoof",
            "spoof",
            "2.0.0",
            &"88".repeat(32),
            "htree://nhash1spoof",
            now - 10,
        );
        let v2 = head_event(
            &keys,
            "nebula",
            "Nebula",
            "v2",
            "1.1.0",
            &"22".repeat(32),
            "htree://nhash1v2",
            now - 5,
        );
        let v3 = head_event(
            &keys,
            "nebula",
            "Nebula",
            "v3",
            "1.2.0",
            &"33".repeat(32),
            "htree://nhash1v3",
            now - 2,
        );
        let deleted = tombstone_event(&keys, "nebula", now);

        let (push_tx, mut push_rx) = tokio::sync::mpsc::unbounded_channel::<Event>();
        let server = tokio::spawn(async move {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                return;
            };
            let Some(Ok(Message::Text(req))) = ws.next().await else {
                return;
            };
            let req_val: Value = serde_json::from_str(&req).unwrap();
            assert_eq!(req_val[0], "REQ");
            assert_eq!(req_val[1], SUB_ID);
            let eose = json!(["EOSE", SUB_ID]).to_string();
            let _ = ws.send(Message::Text(eose.into())).await;
            while let Some(ev) = push_rx.recv().await {
                let frame = json!(["EVENT", SUB_ID, ev]).to_string();
                if ws.send(Message::Text(frame.into())).await.is_err() {
                    break;
                }
            }
        });

        let baseline = Listing::select(v1.clone(), "nebula".into(), None)
            .unwrap()
            .release_meta();
        let path = format!("{}/nebula", keys.public_key().to_bech32().unwrap());
        let watcher = GameUpdateWatcher::start_with_relays(
            keys.public_key(),
            "nebula".into(),
            path,
            Some(baseline),
            vec![url],
        )
        .unwrap();

        push_tx.send(v1_meta_only).unwrap();
        push_tx.send(forged).unwrap();
        push_tx.send(wrong_author).unwrap();
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(watcher.available().is_none());

        push_tx.send(v2.clone()).unwrap();
        let mut seen_v2 = None;
        for _ in 0..40 {
            if let Some(info) = watcher.available()
                && info.version == "1.1.0"
            {
                seen_v2 = Some(info);
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let info = seen_v2.expect("expected v1.1.0 update");
        assert_eq!(info.label, "Update v1.1.0");
        assert!(cached_verified_heads(Some(keys.public_key()), Some("nebula")).contains(&v2));

        push_tx.send(v3).unwrap();
        let mut seen_v3 = false;
        for _ in 0..40 {
            if let Some(info) = watcher.available()
                && info.version == "1.2.0"
            {
                assert_eq!(info.label, "Update v1.2.0");
                seen_v3 = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(seen_v3, "expected v1.2.0 update");

        push_tx.send(deleted).unwrap();
        let mut cleared = false;
        for _ in 0..40 {
            if watcher.available().is_none() {
                cleared = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(cleared, "expected tombstone to clear update");

        drop(watcher);
        drop(push_tx);
        let _ = timeout(Duration::from_secs(2), server).await;
    }

    #[tokio::test]
    async fn visited_listing_watcher_refreshes_stale_version_and_streams_live_updates() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let keys = Keys::generate();
        let now = Timestamp::now().as_secs();

        let stale = head_event(
            &keys,
            "astro",
            "Astro Old",
            "Old desc",
            "0.9.0",
            &"00".repeat(32),
            "htree://nhash1old",
            now - 500,
        );
        let fresh = head_event(
            &keys,
            "astro",
            "Astro",
            "Fresh desc",
            "1.0.1",
            &"11".repeat(32),
            "htree://nhash1fresh",
            now - 20,
        );
        let live = head_event(
            &keys,
            "astro",
            "Astro Live",
            "Live desc",
            "1.0.2",
            &"22".repeat(32),
            "htree://nhash1live",
            now - 5,
        );

        let (push_tx, mut push_rx) = tokio::sync::mpsc::unbounded_channel::<Event>();
        let stale_initial = stale.clone();
        let fresh_initial = fresh.clone();
        let server = tokio::spawn(async move {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                return;
            };
            let _ = ws.next().await;
            let _ = ws
                .send(Message::Text(
                    json!(["EVENT", SUB_ID, stale_initial]).to_string().into(),
                ))
                .await;
            let _ = ws
                .send(Message::Text(
                    json!(["EVENT", SUB_ID, fresh_initial]).to_string().into(),
                ))
                .await;
            let _ = ws
                .send(Message::Text(json!(["EOSE", SUB_ID]).to_string().into()))
                .await;
            while let Some(ev) = push_rx.recv().await {
                if ws
                    .send(Message::Text(
                        json!(["EVENT", SUB_ID, ev]).to_string().into(),
                    ))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        });

        let path = format!("{}/astro", keys.public_key().to_bech32().unwrap());
        let watcher = ListingWatcher::start_with_relays(
            keys.public_key(),
            "astro".into(),
            path.clone(),
            now - 100,
            "1.0.0",
            vec![url],
        )
        .unwrap();

        let mut got_fresh = None;
        for _ in 0..40 {
            if let Some(update) = watcher.poll() {
                assert_ne!(
                    update.version, "0.9.0",
                    "stale event must never overwrite newer cached listing"
                );
                if update.version == "1.0.1" {
                    got_fresh = Some(update);
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let got_fresh = got_fresh.expect("expected fresh v1.0.1 listing");
        assert_eq!(got_fresh.path, path);
        assert_eq!(got_fresh.title, "Astro");
        assert_eq!(got_fresh.objective, "Fresh desc");
        assert!(!got_fresh.removed);

        push_tx.send(live).unwrap();
        let mut got_live = None;
        for _ in 0..40 {
            if let Some(update) = watcher.poll()
                && update.version == "1.0.2"
            {
                got_live = Some(update);
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let got_live = got_live.expect("expected live v1.0.2 update");
        assert_eq!(got_live.title, "Astro Live");

        drop(watcher);
        drop(push_tx);
        let _ = timeout(Duration::from_secs(2), server).await;
    }

    #[tokio::test]
    async fn watcher_reconnects_after_relay_drop() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let keys = Keys::generate();
        let now = Timestamp::now().as_secs();
        let v1 = head_event(
            &keys,
            "drift",
            "Drift",
            "v1",
            "1.0.0",
            &"11".repeat(32),
            "htree://nhash1v1",
            now - 50,
        );
        let v2 = head_event(
            &keys,
            "drift",
            "Drift",
            "v2",
            "1.0.1",
            &"22".repeat(32),
            "htree://nhash1v2",
            now - 5,
        );
        let v2_copy = v2.clone();
        let server = tokio::spawn(async move {
            if let Ok((stream, _)) = listener.accept().await
                && let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await
            {
                let _ = ws.next().await;
                let _ = ws
                    .send(Message::Text(json!(["EOSE", SUB_ID]).to_string().into()))
                    .await;
                let _ = ws.close(None).await;
            }
            if let Ok((stream, _)) = listener.accept().await
                && let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await
            {
                let _ = ws.next().await;
                let _ = ws
                    .send(Message::Text(
                        json!(["EVENT", SUB_ID, v2_copy]).to_string().into(),
                    ))
                    .await;
                let _ = ws
                    .send(Message::Text(json!(["EOSE", SUB_ID]).to_string().into()))
                    .await;
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });

        let baseline = Listing::select(v1, "drift".into(), None)
            .unwrap()
            .release_meta();
        let path = format!("{}/drift", keys.public_key().to_bech32().unwrap());
        let watcher = GameUpdateWatcher::start_with_relays(
            keys.public_key(),
            "drift".into(),
            path,
            Some(baseline),
            vec![url],
        )
        .unwrap();

        let mut reconnected_v2 = false;
        for _ in 0..80 {
            if let Some(info) = watcher.available()
                && info.version == "1.0.1"
            {
                reconnected_v2 = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(reconnected_v2, "expected reconnect to deliver v1.0.1");
        drop(watcher);
        let _ = timeout(Duration::from_secs(2), server).await;
    }
}
