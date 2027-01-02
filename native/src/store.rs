//! One short-lived FIPS endpoint per explicit operation. Only scoped public
//! filters and hashes are queried. Replay is restricted to public game events.
pub mod bandwidth;
pub mod blobs;
mod events;
pub(crate) use events::{game_address, game_like_target};
pub(crate) mod release;
pub(crate) mod routed;
mod sharing;
use anyhow::{Context, Result, ensure};
use fips_core::FipsEndpoint;
use futures_util::{SinkExt, StreamExt, stream::FuturesUnordered};
use hashtree_core::{BlobRoute, MemoryStore};
use hashtree_fips_transport::TcpBlobTransport;
use hashtree_network::RoutedStore;
use nostr::{Event, Filter, Kind, PublicKey};
use nostr_pubsub::FileEventBus;
use nostr_pubsub_fips::{FipsPubsubClient, FipsPubsubClientOptions};
use routed::{DiskBlockStore, DynamicPeersRoute, FipsPeersRoute};
use sha2::{Digest, Sha256};
use sharing::SharedBlocks;
use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, OnceLock,
    atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
};
use tokio::sync::RwLock;
use tokio::time::{Duration, timeout};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::protocol::{Message, WebSocketConfig},
};
use url::Url;

pub(crate) const RELAYS: [&str; 3] = [
    "wss://vault.iris.to",
    "wss://relay.primal.net",
    "wss://relay.damus.io",
];
pub(crate) fn relays(live: bool) -> impl Iterator<Item = &'static str> {
    let extra = live.then_some("wss://temp.iris.to");
    #[cfg(test)]
    let offline = std::env::var_os("IRIS_GAMES_TEST_LAN").is_some();
    #[cfg(not(test))]
    let offline = false;
    RELAYS.into_iter().chain(extra).filter(move |_| !offline)
}

const MIRRORS: [&str; 2] = ["https://cdn.iris.to", "https://blossom.primal.net"];
const BLOSSOM_SERVER_LIST_KIND: u16 = 10063;
const MAX_AUTHOR_BLOSSOM_SERVERS: usize = 6;
const BLOCK_READ_TIMEOUT: Duration = Duration::from_secs(20);

fn is_private_or_reserved_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    a == 0
        || a == 10
        || a == 127
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224
}

fn is_public_global_unicast_ipv6(ip: Ipv6Addr) -> bool {
    let segs = ip.segments();
    let first = segs[0];
    if !(0x2000..=0x3fff).contains(&first) {
        return false;
    }
    if first == 0x2001 && segs[1] == 0x0db8 {
        return false;
    }
    true
}

/// Sanitize an untrusted BUD-03 kind 10063 Blossom server URL (public HTTPS only).
pub(crate) fn sanitize_blossom_server_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    let host = host.trim_end_matches('.');
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host == "local"
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.ends_with(".home.arpa")
    {
        return None;
    }
    if let Ok(v4) = host.parse::<Ipv4Addr>() {
        if is_private_or_reserved_ipv4(v4) {
            return None;
        }
    } else if let Ok(v6) = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .parse::<Ipv6Addr>()
    {
        if !is_public_global_unicast_ipv6(v6) {
            return None;
        }
    } else if !host.contains('.') || host.starts_with('.') || host.contains("..") {
        return None;
    }
    Some(parsed.as_str().trim_end_matches('/').to_string())
}

pub(crate) fn select_latest_blossom_servers(events: &[Event], author: PublicKey) -> Vec<String> {
    let mut latest: Option<&Event> = None;
    for ev in events {
        if ev.kind.as_u16() != BLOSSOM_SERVER_LIST_KIND || ev.pubkey != author {
            continue;
        }
        let newer = latest.is_none_or(|prev| {
            ev.created_at > prev.created_at || (ev.created_at == prev.created_at && ev.id < prev.id)
        });
        if newer && ev.verify().is_ok() {
            latest = Some(ev);
        }
    }
    let Some(event) = latest else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for tag in event.tags.iter() {
        let slice = tag.as_slice();
        if slice.len() >= 2
            && slice[0] == "server"
            && let Some(url) = sanitize_blossom_server_url(&slice[1])
            && seen.insert(url.clone())
        {
            out.push(url);
            if out.len() >= MAX_AUTHOR_BLOSSOM_SERVERS {
                break;
            }
        }
    }
    out
}

pub(crate) async fn public_feed(
    endpoint: Arc<FipsEndpoint>,
    max_replay_events: usize,
    max_connected_peers: usize,
) -> nostr_pubsub::Result<FipsPubsubClient> {
    let options = FipsPubsubClientOptions {
        max_replay_events,
        max_connected_peers,
        max_active_subscriptions: 12,
        fanout: 4,
        max_frame_bytes: events::MAX_FRAME,
        ..Default::default()
    };
    FipsPubsubClient::start_with_policy(endpoint, options, Arc::new(events::PublicGames)).await
}

struct Peers {
    endpoint: Arc<FipsEndpoint>,
    blobs: Arc<TcpBlobTransport>,
    shared: Arc<SharedBlocks>,
    pubsub: Option<FipsPubsubClient>,
    lan: tokio::sync::OnceCell<bool>,
}
impl Peers {
    async fn start(cache: Option<Arc<FileEventBus>>) -> Result<Self> {
        let endpoint = Arc::new(crate::net::store_endpoint().await?);
        Self::bind(endpoint, cache).await
    }

    async fn bind(endpoint: Arc<FipsEndpoint>, cache: Option<Arc<FileEventBus>>) -> Result<Self> {
        let shared = Arc::new(SharedBlocks::with_endpoint(&endpoint));
        let blobs = Arc::new(
            TcpBlobTransport::bind_advertised_route_with_config_and_policy(
                endpoint.clone(),
                Arc::new(MemoryStore::new()),
                shared.clone(),
                Default::default(),
                -10,
                // Per-request `PeerClassifier` inside `SharedBlocks` restricts serving to
                // verified same-machine and LAN transports (`PeerClass::LocalOrLan`).
                Arc::new(|_| true),
            )
            .await?,
        );
        let pubsub = public_feed(endpoint.clone(), 32, 8).await.ok();
        if let (Some(client), Some(cache)) = (&pubsub, cache) {
            client.set_replay_source(Some(cache))?;
        }
        Ok(Self {
            endpoint,
            blobs,
            shared,
            pubsub,
            lan: Default::default(),
        })
    }

    async fn connected_peers(&self) -> Vec<fips_core::PeerIdentity> {
        self.endpoint
            .peers()
            .await
            .ok()
            .into_iter()
            .flatten()
            .filter(|p| p.connected)
            .take(8)
            .map(|p| p.identity)
            .collect()
    }

    async fn shutdown(self) {
        if let Some(client) = self.pubsub {
            client.shutdown().await;
        }
        if let Ok(blobs) = Arc::try_unwrap(self.blobs) {
            let _ = blobs.shutdown().await;
        }
        let _ = self.endpoint.shutdown().await;
    }
}

const SHARED_LAN_BROWSE_TTL: Duration = Duration::from_secs(15);

/// Persistent per-app-root FIPS store runtime shared across `Reader`s, cover fetches,
/// lazy asset loads, external storage reads, profile picture reads, and updates so
/// peer connections stay warm instead of re-bootstrapping on every operation.
pub(crate) struct SharedStorePeers {
    runtime: tokio::runtime::Handle,
    endpoint: Arc<FipsEndpoint>,
    blobs: Arc<TcpBlobTransport>,
    shared: Arc<SharedBlocks>,
    pubsub: Option<Arc<FipsPubsubClient>>,
    lan_browsed: Arc<tokio::sync::Mutex<Option<std::time::Instant>>>,
    stop_tx: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
}

static SHARED_PEERS: OnceLock<std::sync::Mutex<HashMap<PathBuf, Arc<SharedStorePeers>>>> =
    OnceLock::new();

impl SharedStorePeers {
    fn seed_public_blobs(&self, app_root: &Path) {
        let dir = app_root.join("Blocks");
        let public_hashes = blobs::load_public_blobs(app_root);
        let mut disk_allowed = release::load_public_release_blocks(app_root);
        if !public_hashes.is_empty() {
            self.shared.enable();
            for hash in &public_hashes {
                if let Some(bytes) = cached_block(&dir, *hash, BLOCK_CACHE_MAX_ITEM) {
                    self.shared.insert_verified(*hash, &bytes);
                }
            }
            disk_allowed.extend(public_hashes);
        }
        if !disk_allowed.is_empty() {
            self.shared.allow_disk_blocks(dir, disk_allowed);
        }
    }

    pub(crate) fn allow_disk_blocks(
        &self,
        blocks_dir: PathBuf,
        hashes: impl IntoIterator<Item = hashtree_core::Hash>,
    ) {
        self.shared.allow_disk_blocks(blocks_dir, hashes);
    }

    pub(crate) fn peer_route(&self, hits: Option<Arc<AtomicUsize>>) -> Option<Arc<dyn BlobRoute>> {
        FipsPeersRoute::on_runtime(
            self.runtime.clone(),
            self.endpoint.clone(),
            self.blobs.clone(),
            hits,
            true,
        )
        .ok()
        .map(|route| Arc::new(route) as Arc<dyn BlobRoute>)
    }

    fn shutdown(&self) {
        if let Ok(mut guard) = self.stop_tx.lock()
            && let Some(tx) = guard.take()
        {
            let _ = tx.send(());
        }
    }

    async fn query_peers(
        &self,
        filter: Filter,
        relay_found: Arc<AtomicBool>,
        relay_done: Arc<tokio::sync::Notify>,
    ) -> Vec<Event> {
        let endpoint = self.endpoint.clone();
        let pubsub = self.pubsub.clone();
        let lan_browsed = self.lan_browsed.clone();
        self.runtime
            .spawn(async move {
                let mut received = Vec::new();
                let discovery = filter.kinds.as_ref().is_some_and(|k| {
                    k.iter().any(|kind| matches!(kind.as_u16(), 30078 | 32267))
                });
                let started = tokio::time::Instant::now();
                let has_connected = endpoint
                    .peers()
                    .await
                    .ok()
                    .into_iter()
                    .flatten()
                    .any(|p| p.connected);
                let should_browse = discovery && {
                    let guard = lan_browsed.lock().await;
                    !has_connected
                        || guard
                            .map(|at| at.elapsed() >= SHARED_LAN_BROWSE_TTL)
                            .unwrap_or(true)
                };
                let connecting = if should_browse {
                    let browse = async {
                        let found = crate::net::lan::browse(&endpoint, None).await;
                        *lan_browsed.lock().await = Some(std::time::Instant::now());
                        found
                    };
                    tokio::pin!(browse);
                    if relay_found.load(Ordering::Acquire) {
                        tokio::time::timeout(Duration::from_millis(250), browse)
                            .await
                            .unwrap_or(false)
                    } else {
                        let notified = relay_done.notified();
                        tokio::pin!(notified);
                        tokio::select! {
                            found_lan = &mut browse => found_lan,
                            _ = &mut notified => {
                                if relay_found.load(Ordering::Acquire) {
                                    tokio::time::timeout(Duration::from_millis(250), browse)
                                        .await
                                        .unwrap_or(false)
                                } else {
                                    browse.await
                                }
                            }
                        }
                    }
                } else {
                    false
                };
                if !connecting && !has_connected {
                    let still_empty = endpoint
                        .peers()
                        .await
                        .ok()
                        .into_iter()
                        .flatten()
                        .all(|p| !p.connected);
                    if still_empty {
                        return received;
                    }
                }
                let Some(client) = pubsub.as_ref() else {
                    return received;
                };
                let Ok(mut sub) = client.subscribe(vec![filter]).await else {
                    return received;
                };
                let mut deadline = if connecting {
                    started + Duration::from_secs(4)
                } else {
                    tokio::time::Instant::now() + Duration::from_millis(1200)
                };
                if relay_found.load(Ordering::Acquire) {
                    deadline =
                        deadline.min(tokio::time::Instant::now() + Duration::from_millis(250));
                }
                let mut relay_notified = relay_found.load(Ordering::Acquire);
                loop {
                    let notified = relay_done.notified();
                    tokio::pin!(notified);
                    tokio::select! {
                        _ = &mut notified, if !relay_notified => {
                            relay_notified = true;
                            if relay_found.load(Ordering::Acquire) {
                                deadline = deadline.min(
                                    tokio::time::Instant::now() + Duration::from_millis(250),
                                );
                            }
                        }
                        msg = tokio::time::timeout_at(deadline, sub.recv()) => {
                            let Ok(Some(delivery)) = msg else { break };
                            if connecting && received.is_empty() {
                                let grace = tokio::time::Instant::now() + Duration::from_millis(500);
                                deadline =
                                    deadline.min(grace.max(started + Duration::from_millis(2500)));
                            }
                            received.push(delivery.event.into_event());
                            if received.len() >= events::MAX_RESULTS {
                                break;
                            }
                        }
                    }
                }
                sub.close();
                received
            })
            .await
            .unwrap_or_default()
    }
}

pub(crate) fn shared_peers_if_running(app_root: &Path) -> Option<Arc<SharedStorePeers>> {
    SHARED_PEERS.get()?.lock().ok()?.get(app_root).cloned()
}

pub(crate) fn shared_peer_route_if_running(app_root: &Path) -> Option<Arc<dyn BlobRoute>> {
    shared_peers_if_running(app_root)?.peer_route(None)
}

pub(crate) fn shutdown_shared_peers(app_root: &Path) {
    let removed = SHARED_PEERS
        .get()
        .and_then(|map| map.lock().ok()?.remove(app_root));
    if let Some(shared) = removed {
        shared.shutdown();
    }
}

pub(crate) async fn get_or_start_shared_peers(
    app_root: &Path,
    cache: Option<Arc<FileEventBus>>,
) -> Option<Arc<SharedStorePeers>> {
    if let Some(existing) = shared_peers_if_running(app_root) {
        existing.seed_public_blobs(app_root);
        return Some(existing);
    }
    let key = app_root.to_path_buf();
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
    let spawn = std::thread::Builder::new()
        .name("iris-store-mesh".into())
        .spawn(move || {
            let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            else {
                let _ = ready_tx.send(None);
                return;
            };
            let handle = rt.handle().clone();
            rt.block_on(async move {
                let Ok(Ok(peers)) = timeout(Duration::from_millis(800), Peers::start(cache)).await
                else {
                    let _ = ready_tx.send(None);
                    return;
                };
                let Peers {
                    endpoint,
                    blobs,
                    shared,
                    pubsub,
                    ..
                } = peers;
                let pubsub = pubsub.map(Arc::new);
                let (stop_tx, stop_rx) = tokio::sync::oneshot::channel();
                let entry = Arc::new(SharedStorePeers {
                    runtime: handle,
                    endpoint: endpoint.clone(),
                    blobs: blobs.clone(),
                    shared,
                    pubsub: pubsub.clone(),
                    lan_browsed: Arc::new(tokio::sync::Mutex::new(None)),
                    stop_tx: std::sync::Mutex::new(Some(stop_tx)),
                });
                if ready_tx.send(Some(entry)).is_err() {
                    if let Some(client) = pubsub
                        && let Ok(owned) = Arc::try_unwrap(client)
                    {
                        owned.shutdown().await;
                    }
                    if let Ok(owned) = Arc::try_unwrap(blobs) {
                        let _ = owned.shutdown().await;
                    }
                    let _ = endpoint.shutdown().await;
                    return;
                }
                let _ = stop_rx.await;
                if let Some(client) = pubsub
                    && let Ok(owned) = Arc::try_unwrap(client)
                {
                    owned.shutdown().await;
                }
                if let Ok(owned) = Arc::try_unwrap(blobs) {
                    let _ = owned.shutdown().await;
                }
                let _ = endpoint.shutdown().await;
            });
        });
    if spawn.is_err() {
        return None;
    }
    let started = timeout(Duration::from_millis(1200), ready_rx)
        .await
        .ok()?
        .ok()??;
    started.seed_public_blobs(&key);
    let pool = SHARED_PEERS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let winner = {
        let mut guard = pool.lock().ok()?;
        if let Some(existing) = guard.get(&key) {
            started.shutdown();
            existing.clone()
        } else {
            guard.insert(key, started.clone());
            started
        }
    };
    Some(winner)
}

enum ReaderPeers {
    None,
    Owned(Peers),
    Shared(Arc<SharedStorePeers>),
}

impl ReaderPeers {
    fn shared_blocks(&self) -> Option<&Arc<SharedBlocks>> {
        match self {
            Self::None => None,
            Self::Owned(p) => Some(&p.shared),
            Self::Shared(s) => Some(&s.shared),
        }
    }
}

const BLOCK_CACHE_LIMIT: u64 = 2048 * 1024 * 1024;
pub(crate) const BLOCK_CACHE_MAX_ITEM: usize = 4 * 1024 * 1024;

pub(crate) fn cached_block(dir: &Path, hash: [u8; 32], limit: usize) -> Option<Vec<u8>> {
    let id = hex::encode(hash);
    let path = dir.join(&id[..2]).join(&id);
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let len = usize::try_from(meta.len()).ok()?;
    if len == 0 || len > limit {
        return None;
    }
    let mut bytes = Vec::with_capacity(len);
    use std::io::Read;
    std::fs::File::open(&path)
        .ok()?
        .take(len as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() == len && Sha256::digest(&bytes)[..] == hash {
        Some(bytes)
    } else {
        let _ = std::fs::remove_file(&path);
        None
    }
}

pub(crate) fn write_cached_block_to(dir: &Path, hash: [u8; 32], bytes: &[u8]) {
    if bytes.is_empty() || bytes.len() > BLOCK_CACHE_MAX_ITEM {
        return;
    }
    let id = hex::encode(hash);
    let bucket = dir.join(&id[..2]);
    let target = bucket.join(&id);
    if target.exists() {
        return;
    }
    if std::fs::create_dir_all(&bucket).is_err() {
        return;
    }
    if let Ok(mut tmp) = tempfile::NamedTempFile::new_in(&bucket)
        && std::io::Write::write_all(&mut tmp, bytes).is_ok()
    {
        let _ = tmp.persist(&target);
    }
}

pub struct Reader {
    peers: ReaderPeers,
    peer_route: Option<Arc<dyn BlobRoute>>,
    routed: Arc<RoutedStore<DiskBlockStore>>,
    use_network: bool,
    cache: Option<Arc<FileEventBus>>,
    public_blocks: std::sync::Mutex<Option<HashSet<[u8; 32]>>>,
    blocks_dir: Option<PathBuf>,
    wrote_block: Arc<AtomicBool>,
    author_mirrors: RwLock<Vec<String>>,
    budget: AtomicU64,
    pub hits: Arc<AtomicUsize>,
}
impl Reader {
    pub async fn new() -> Result<Self> {
        Self::start(None, None, true, true).await
    }

    pub async fn open(root: &Path, use_peers: bool) -> Result<Self> {
        // A locked or damaged optional cache must not break reading a game.
        let blocks_dir = root.parent().map(|parent| parent.join("Blocks"));
        Self::start(events::open(root).await.ok(), blocks_dir, use_peers, true).await
    }

    /// Open only the local verified Nostr event cache and Hashtree block store
    /// without starting FIPS peers or contacting any network endpoint.
    pub async fn open_cached(root: &Path) -> Result<Self> {
        let blocks_dir = root.parent().map(|parent| parent.join("Blocks"));
        Self::start(events::open(root).await.ok(), blocks_dir, false, false).await
    }

    async fn start(
        cache: Option<Arc<FileEventBus>>,
        blocks_dir: Option<PathBuf>,
        use_peers: bool,
        use_network: bool,
    ) -> Result<Self> {
        let peers = if use_peers {
            if let Some(app_root) = blocks_dir.as_deref().and_then(Path::parent) {
                match get_or_start_shared_peers(app_root, cache.clone()).await {
                    Some(shared) => ReaderPeers::Shared(shared),
                    None => ReaderPeers::None,
                }
            } else {
                match timeout(Duration::from_millis(800), Peers::start(cache.clone()))
                    .await
                    .ok()
                    .and_then(Result::ok)
                {
                    Some(owned) => ReaderPeers::Owned(owned),
                    None => ReaderPeers::None,
                }
            }
        } else {
            ReaderPeers::None
        };
        let wrote_block = Arc::new(AtomicBool::new(false));
        let hits = Arc::new(AtomicUsize::new(0));
        let store_peer_route: Option<Arc<dyn BlobRoute>> = match &peers {
            ReaderPeers::Owned(p) => {
                FipsPeersRoute::new(p.endpoint.clone(), p.blobs.clone(), Some(hits.clone()))
                    .ok()
                    .map(|r| Arc::new(r) as Arc<dyn BlobRoute>)
            }
            ReaderPeers::Shared(s) => s.peer_route(Some(hits.clone())),
            ReaderPeers::None => None,
        };
        let peer_route: Option<Arc<dyn BlobRoute>> = if use_peers {
            Some(DynamicPeersRoute::new(
                store_peer_route,
                true,
                Some(hits.clone()),
            ))
        } else {
            None
        };
        let primary = Arc::new(DiskBlockStore::new(
            blocks_dir.clone(),
            wrote_block.clone(),
            routed::read_cache_limit(),
            false,
            None,
        ));
        let hosts = if use_network {
            routed::default_blossom_read_hosts()
        } else {
            Vec::new()
        };
        let routed =
            routed::build_routed_store(primary, peer_route.clone(), &hosts, BLOCK_READ_TIMEOUT)?;
        Ok(Self {
            peers,
            peer_route,
            routed,
            use_network,
            cache,
            blocks_dir,
            wrote_block,
            public_blocks: Default::default(),
            author_mirrors: RwLock::new(Vec::new()),
            // One pinned read plus its catalog retry, including tree overhead.
            budget: AtomicU64::new(2 * (crate::package::MAX_TOTAL + 64 * 1024 * 1024)),
            hits,
        })
    }

    #[cfg(test)]
    pub(crate) async fn seed_public_game(&self, head: Event, storage: &MemoryStore) -> Result<()> {
        use hashtree_core::Store;
        let filter = Filter::new().kind(Kind::from(32267)).hashtag("iris-game");
        assert_eq!(
            events::merge(self.cache.as_deref(), filter, vec![head])
                .await
                .len(),
            1
        );
        for hash in storage.keys() {
            self.write_cached_block(hash, &storage.get(&hash).await?.unwrap());
        }
        Ok(())
    }

    pub(crate) fn covers_cache_dir(&self) -> Option<PathBuf> {
        self.blocks_dir
            .as_ref()?
            .parent()
            .map(|parent| parent.join("Discovery").join("Covers"))
    }

    pub(crate) fn get_cached(&self, hash: [u8; 32], limit: usize) -> Option<Vec<u8>> {
        if limit > 64 * 1024 * 1024 + 64 {
            return None;
        }
        self.read_cached_block(hash, limit)
    }

    pub async fn query_cached(&self, filter: Filter) -> Vec<Event> {
        if !events::allowed_filter(&filter) {
            return Vec::new();
        }
        events::query_cached(self.cache.as_deref(), filter).await
    }

    pub(crate) async fn cache_events(&self, filter: Filter, items: Vec<Event>) {
        if items.is_empty() || !events::allowed_filter(&filter) {
            return;
        }
        let _ = events::merge(self.cache.as_deref(), filter, items).await;
    }

    fn read_cached_block(&self, hash: [u8; 32], limit: usize) -> Option<Vec<u8>> {
        let dir = self.blocks_dir.as_ref()?;
        cached_block(dir, hash, limit)
    }

    #[cfg(test)]
    fn write_cached_block(&self, hash: [u8; 32], bytes: &[u8]) {
        if let Some(dir) = self.blocks_dir.as_ref() {
            write_cached_block_to(dir, hash, bytes);
            self.wrote_block.store(true, Ordering::Relaxed);
        }
    }

    fn prune_block_cache(dir: &Path) {
        let Ok(buckets) = std::fs::read_dir(dir) else {
            return;
        };
        let mut items: Vec<(std::time::SystemTime, u64, PathBuf)> = Vec::new();
        let mut total = 0u64;
        for bucket in buckets.flatten() {
            let Ok(files) = std::fs::read_dir(bucket.path()) else {
                continue;
            };
            for file in files.flatten() {
                if let Ok(meta) = file.metadata()
                    && meta.is_file()
                {
                    let len = meta.len();
                    let modified = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                    total = total.saturating_add(len);
                    items.push((modified, len, file.path()));
                }
            }
        }
        if total <= BLOCK_CACHE_LIMIT {
            return;
        }
        items.sort_by_key(|(modified, _, _)| *modified);
        for (_, len, path) in items {
            if total <= BLOCK_CACHE_LIMIT * 3 / 4 {
                break;
            }
            if std::fs::remove_file(path).is_ok() {
                total = total.saturating_sub(len);
            }
        }
    }

    pub async fn close(self) {
        let Self {
            peers,
            peer_route,
            routed,
            cache,
            blocks_dir,
            wrote_block,
            ..
        } = self;
        drop(routed);
        drop(peer_route);
        if wrote_block.load(Ordering::Relaxed)
            && let Some(dir) = blocks_dir
        {
            let _ = std::thread::Builder::new()
                .name("games-cache-prune".into())
                .spawn(move || Self::prune_block_cache(&dir));
        }
        if let ReaderPeers::Owned(p) = peers {
            p.shutdown().await;
        }
        if let Some(cache) = cache {
            cache.close().await;
        }
    }

    pub(crate) fn track_release(&self) {
        *self.public_blocks.lock().unwrap() = Some(HashSet::new());
    }

    /// The catalog calls this only after checking a public game release.
    pub(crate) fn allow_public_blocks(&self) {
        if let Some(shared) = self.peers.shared_blocks() {
            shared.enable();
        }
    }

    async fn sync_routes(&self) {
        if !self.use_network {
            return;
        }
        let mut hosts = routed::default_blossom_read_hosts();
        if !hosts.is_empty() {
            let mut seen: HashSet<String> = hosts.iter().cloned().collect();
            let extra = self.author_mirrors.read().await;
            for server in extra.iter() {
                if seen.insert(server.clone()) {
                    hosts.push(server.clone());
                }
            }
        }
        let entries =
            routed::build_route_entries(self.peer_route.clone(), &hosts, BLOCK_READ_TIMEOUT);
        let _ = self.routed.router().set_routes(entries).await;
    }

    /// Resolve and attach the opened game author's BUD-03 kind 10063 read-only Blossom servers
    /// for this reader session (reusing the FileEventBus cache, relays, and P2P).
    pub async fn load_author_blossom_servers(&self, author: PublicKey) {
        if !self.use_network {
            return;
        }
        let filter = Filter::new()
            .kind(Kind::from(BLOSSOM_SERVER_LIST_KIND))
            .author(author)
            .limit(1);
        let events = timeout(Duration::from_millis(1500), self.query(filter))
            .await
            .unwrap_or_default();
        let servers = select_latest_blossom_servers(&events, author);
        {
            let mut guard = self.author_mirrors.write().await;
            *guard = servers;
        }
        self.sync_routes().await;
    }

    pub async fn get(&self, hash: [u8; 32], limit: usize) -> Result<Vec<u8>> {
        ensure!(limit <= 64 * 1024 * 1024 + 64, "Oversized block request");
        let result = routed::read_routed_block(&self.routed, hash, limit).await?;
        self.budget
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |b| {
                b.checked_sub(result.len() as u64)
            })
            .ok()
            .context("Download budget exceeded")?;
        self.record_verified(hash, &result);
        Ok(result)
    }

    fn record_verified(&self, hash: [u8; 32], bytes: &[u8]) {
        if let Some(blocks) = self.public_blocks.lock().unwrap().as_mut() {
            blocks.insert(hash);
        }
        if let Some(shared) = self.peers.shared_blocks() {
            shared.insert_verified(hash, bytes);
        }
    }

    pub async fn query(&self, filter: Filter) -> Vec<Event> {
        if !events::allowed_filter(&filter) {
            return Vec::new();
        }
        let mut found = Vec::new();
        let targeted = filter.authors.is_some() && !filter.generic_tags.is_empty();
        let relay_grace = if targeted {
            Duration::from_millis(250)
        } else {
            Duration::from_millis(450)
        };
        let relay_found = Arc::new(AtomicBool::new(false));
        let relay_done = Arc::new(tokio::sync::Notify::new());
        let relay_found_tx = relay_found.clone();
        let relay_done_tx = relay_done.clone();
        let relay = async {
            let mut requests = FuturesUnordered::new();
            for url in relays(events::live(&filter)) {
                requests.push(query_relay(url, &filter));
            }
            let mut grace: Option<tokio::time::Instant> = None;
            loop {
                let next = match grace {
                    Some(deadline) => {
                        match tokio::time::timeout_at(deadline, requests.next()).await {
                            Ok(item) => item,
                            Err(_) => break,
                        }
                    }
                    None => requests.next().await,
                };
                let Some(mut rows) = next else { break };
                if !rows.is_empty() && grace.is_none() {
                    grace = Some(tokio::time::Instant::now() + relay_grace);
                }
                found.append(&mut rows);
            }
            if !found.is_empty() {
                relay_found_tx.store(true, Ordering::Release);
            }
            relay_done_tx.notify_waiters();
        };
        let mut received = Vec::new();
        let peers = async {
            let peers = match &self.peers {
                ReaderPeers::None => return,
                ReaderPeers::Shared(shared) => {
                    received = shared
                        .query_peers(filter.clone(), relay_found.clone(), relay_done.clone())
                        .await;
                    return;
                }
                ReaderPeers::Owned(peers) => peers,
            };
            // Only public catalog and session queries need to find providers.
            let discovery = filter
                .kinds
                .as_ref()
                .is_some_and(|k| k.iter().any(|kind| matches!(kind.as_u16(), 30078 | 32267)));
            let started = tokio::time::Instant::now();
            let connecting = if discovery {
                let browse = peers
                    .lan
                    .get_or_init(|| crate::net::lan::browse(&peers.endpoint, None));
                tokio::pin!(browse);
                if relay_found.load(Ordering::Acquire) {
                    tokio::time::timeout(Duration::from_millis(250), browse)
                        .await
                        .ok()
                        .copied()
                        .unwrap_or(false)
                } else {
                    let notified = relay_done.notified();
                    tokio::pin!(notified);
                    tokio::select! {
                        found_lan = &mut browse => *found_lan,
                        _ = &mut notified => {
                            if relay_found.load(Ordering::Acquire) {
                                tokio::time::timeout(Duration::from_millis(250), browse)
                                    .await
                                    .ok()
                                    .copied()
                                    .unwrap_or(false)
                            } else {
                                *browse.await
                            }
                        }
                    }
                }
            } else {
                false
            };
            if !connecting && peers.connected_peers().await.is_empty() {
                return;
            }
            let Some(client) = peers.pubsub.as_ref() else {
                return;
            };
            let Ok(mut sub) = client.subscribe(vec![filter.clone()]).await else {
                return;
            };
            let mut deadline = if connecting {
                started + Duration::from_secs(4)
            } else {
                tokio::time::Instant::now() + Duration::from_millis(1200)
            };
            // When relays already returned events, keep only a brief grace window for peers
            // so online browsing and game launch never stall 4s waiting on LAN timeouts.
            if relay_found.load(Ordering::Acquire) {
                deadline = deadline.min(tokio::time::Instant::now() + Duration::from_millis(250));
            }
            let mut relay_notified = relay_found.load(Ordering::Acquire);
            loop {
                let notified = relay_done.notified();
                tokio::pin!(notified);
                tokio::select! {
                    _ = &mut notified, if !relay_notified => {
                        relay_notified = true;
                        if relay_found.load(Ordering::Acquire) {
                            deadline = deadline.min(tokio::time::Instant::now() + Duration::from_millis(250));
                        }
                    }
                    msg = tokio::time::timeout_at(deadline, sub.recv()) => {
                        let Ok(Some(delivery)) = msg else { break };
                        if connecting && received.is_empty() {
                            let grace = tokio::time::Instant::now() + Duration::from_millis(500);
                            deadline = deadline.min(grace.max(started + Duration::from_millis(2500)));
                        }
                        received.push(delivery.event.into_event());
                        if received.len() >= events::MAX_RESULTS {
                            break;
                        }
                    }
                }
            }
            sub.close();
        };
        tokio::join!(relay, peers);
        found.extend(received);
        events::merge(self.cache.as_deref(), filter, found).await
    }
}

fn relay_event(row: &mut serde_json::Value) -> Option<Event> {
    if row.get(0)? != "EVENT" || row.get(1)? != "iris" {
        return None;
    }
    serde_json::from_value(row.get_mut(2)?.take()).ok()
}

async fn query_relay(url: &str, filter: &Filter) -> Vec<Event> {
    let mut out = vec![];
    let _ = timeout(Duration::from_millis(4200), async {
        let cfg = WebSocketConfig::default()
            .max_message_size(Some(events::MAX_FRAME))
            .max_frame_size(Some(events::MAX_FRAME));
        let Ok((mut ws, _)) = connect_async_with_config(url, Some(cfg), false).await else {
            return;
        };
        let req = serde_json::json!(["REQ", "iris", filter]);
        if ws
            .send(Message::Text(req.to_string().into()))
            .await
            .is_err()
        {
            return;
        }
        for _ in 0..80 {
            let Some(Ok(message)) = ws.next().await else {
                break;
            };
            let Message::Text(text) = message else {
                continue;
            };
            let Ok(mut row) = serde_json::from_str::<serde_json::Value>(&text) else {
                continue;
            };
            if row[1] != "iris" {
                continue;
            }
            if row[0] == "EOSE" {
                break;
            }
            if let Some(event) = relay_event(&mut row) {
                out.push(event);
                if out.len() >= filter.limit.unwrap_or(40).min(events::MAX_RESULTS) {
                    break;
                }
            }
        }
    })
    .await;
    out
}

#[cfg(test)]
mod tests {
    use sha2::{Digest, Sha256};

    #[test]
    fn malformed_relay_events_are_ignored() {
        for row in [
            r#"["EVENT","iris"]"#,
            "{}",
            "[]",
            "null",
            r#"["EVENT","iris",{}]"#,
        ] {
            let mut row = serde_json::from_str(row).unwrap();
            assert!(super::relay_event(&mut row).is_none());
        }
    }

    #[tokio::test]
    async fn block_cache_round_trips_and_evicts_corrupt_files() {
        let dir = tempfile::tempdir().unwrap();
        let reader = super::Reader::open(&dir.path().join("events"), false)
            .await
            .unwrap();
        let data = b"verified-block-payload";
        let hash: [u8; 32] = Sha256::digest(data).into();
        assert!(reader.read_cached_block(hash, 1024).is_none());

        reader.write_cached_block(hash, data);
        assert_eq!(
            reader.read_cached_block(hash, 1024).as_deref(),
            Some(&data[..])
        );

        // Tamper with the cached block and verify the hash check rejects and removes it.
        let id = hex::encode(hash);
        let path = dir.path().join("Blocks").join(&id[..2]).join(&id);
        std::fs::write(&path, b"corrupted-payload-byte").unwrap();
        assert!(reader.read_cached_block(hash, 1024).is_none());
        assert!(!path.exists());
        reader.close().await;
    }

    #[test]
    fn bud03_blossom_sanitizer_and_latest_selection() {
        use nostr::{EventBuilder, Keys, Kind, Tag, TagKind, Timestamp};

        assert_eq!(
            super::sanitize_blossom_server_url("https://blossom.example.com///"),
            Some("https://blossom.example.com".to_string())
        );
        for unsafe_url in [
            "http://blossom.example.com",
            "https://127.0.0.1:8080",
            "https://192.168.1.5",
            "https://localhost",
            "https://user:pass@blossom.example.com",
            "https://blossom.example.com?q=1",
            "https://intranet",
        ] {
            assert!(
                super::sanitize_blossom_server_url(unsafe_url).is_none(),
                "expected {unsafe_url} to be rejected"
            );
        }

        let author = Keys::generate();
        let other = Keys::generate();
        let older = EventBuilder::new(Kind::Custom(10063), "")
            .tags([Tag::custom(
                TagKind::Custom("server".into()),
                ["https://old.example.com"],
            )])
            .custom_created_at(Timestamp::from(100))
            .sign_with_keys(&author)
            .unwrap();
        let newer = EventBuilder::new(Kind::Custom(10063), "")
            .tags([
                Tag::custom(
                    TagKind::Custom("server".into()),
                    ["https://new.example.com/"],
                ),
                Tag::custom(TagKind::Custom("server".into()), ["http://127.0.0.1:8080"]),
            ])
            .custom_created_at(Timestamp::from(200))
            .sign_with_keys(&author)
            .unwrap();
        let stranger = EventBuilder::new(Kind::Custom(10063), "")
            .tags([Tag::custom(
                TagKind::Custom("server".into()),
                ["https://stranger.example.com"],
            )])
            .custom_created_at(Timestamp::from(300))
            .sign_with_keys(&other)
            .unwrap();

        assert_eq!(
            super::select_latest_blossom_servers(&[older, stranger, newer], author.public_key()),
            vec!["https://new.example.com".to_string()]
        );
    }

    #[tokio::test]
    async fn routed_store_retries_transient_503_and_falls_back_across_adapters() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        async fn spawn_http_server(
            statuses: Vec<&'static str>,
            body: Vec<u8>,
        ) -> (String, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let hits = Arc::new(AtomicUsize::new(0));
            let hits_bg = hits.clone();
            let handle = tokio::spawn(async move {
                for _ in 0..8 {
                    let Ok((mut stream, _)) = listener.accept().await else {
                        break;
                    };
                    let idx = hits_bg.fetch_add(1, Ordering::SeqCst);
                    let status = statuses
                        .get(idx)
                        .copied()
                        .unwrap_or(*statuses.last().unwrap());
                    let mut req_buf = [0u8; 1024];
                    let _ = stream.read(&mut req_buf).await;
                    let payload = if status.starts_with("200") {
                        body.as_slice()
                    } else {
                        &[]
                    };
                    let header = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        payload.len()
                    );
                    let _ = stream.write_all(header.as_bytes()).await;
                    let _ = stream.write_all(payload).await;
                }
            });
            (format!("http://127.0.0.1:{}", addr.port()), hits, handle)
        }

        let dir = tempfile::tempdir().unwrap();
        let payload = b"verified-mirror-fallback-block".to_vec();
        let hash: [u8; 32] = Sha256::digest(&payload).into();

        // 1. All routes fail / 404 -> surfaces clear failure diagnostics.
        let (url_404, _, h1) = spawn_http_server(vec!["404 Not Found"], Vec::new()).await;
        let (url_503, _, h2) = spawn_http_server(vec!["503 Service Unavailable"], Vec::new()).await;
        let primary = Arc::new(super::routed::DiskBlockStore::new(
            Some(dir.path().join("Blocks")),
            Arc::new(AtomicBool::new(false)),
            super::BLOCK_CACHE_MAX_ITEM,
            false,
            None,
        ));
        let failing = super::routed::build_routed_store(
            primary.clone(),
            None,
            &[url_404, url_503],
            std::time::Duration::from_secs(5),
        )
        .unwrap();
        let err = super::routed::read_routed_block(&failing, hash, 1024)
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("Game block unavailable"), "got: {err}");
        assert!(err.contains("503"), "expected 503 diagnostic in: {err}");
        h1.abort();
        h2.abort();

        // 2. Single flaky mirror returning 503 once recovers automatically on retry and caches locally.
        let (url_flaky, flaky_hits, h3) =
            spawn_http_server(vec!["503 Service Unavailable", "200 OK"], payload.clone()).await;
        let flaky = super::routed::build_routed_store(
            primary.clone(),
            None,
            &[url_flaky],
            std::time::Duration::from_secs(5),
        )
        .unwrap();
        let fetched = super::routed::read_routed_block(&flaky, hash, 1024)
            .await
            .unwrap();
        assert_eq!(fetched, payload);
        assert_eq!(flaky_hits.load(Ordering::SeqCst), 2);
        assert_eq!(
            primary.read_local(hash, 1024).as_deref(),
            Some(&payload[..])
        );
        h3.abort();
    }

    #[tokio::test]
    async fn routed_store_fetches_block_from_connected_fips_peer_without_blossom() {
        use fips_core::{
            Config, FipsEndpoint, UdpConfig,
            config::{PeerConfig, TransportInstances},
        };
        use hashtree_core::{BlobRoute, MemoryStore, Store};
        use hashtree_fips_transport::TcpBlobTransport;
        use std::sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        };
        use tokio::time::{Duration, timeout};

        let loopback = || {
            let mut cfg = Config::new();
            cfg.node.control.enabled = false;
            cfg.node.strict_client_only = true;
            cfg.node.discovery.local.enabled = false;
            cfg.node.discovery.lan.enabled = false;
            cfg.node.discovery.nostr.enabled = false;
            cfg.transports.udp = TransportInstances::Single(UdpConfig {
                bind_addr: Some("127.0.0.1:0".into()),
                public: Some(false),
                accept_connections: Some(true),
                advertise_on_nostr: Some(false),
                ..Default::default()
            });
            cfg
        };

        let payload = b"fips-p2p-routed-block-payload".to_vec();
        let hash: [u8; 32] = Sha256::digest(&payload).into();
        let host_store = Arc::new(MemoryStore::new());
        host_store.put(hash, payload.clone()).await.unwrap();

        let host_endpoint = Arc::new(
            FipsEndpoint::builder()
                .config(loopback())
                .without_system_tun()
                .bind()
                .await
                .unwrap(),
        );
        let host_blobs = TcpBlobTransport::bind(host_endpoint.clone(), host_store)
            .await
            .unwrap();

        let mut guest_cfg = loopback();
        let addr = host_endpoint.bound_udp_listen_addrs().await.unwrap()[0];
        guest_cfg.peers.push(PeerConfig::for_peer_with_address(
            host_endpoint.identity(),
            "udp",
            addr.to_string(),
        ));
        let guest_endpoint = Arc::new(
            FipsEndpoint::builder()
                .config(guest_cfg)
                .without_system_tun()
                .bind()
                .await
                .unwrap(),
        );
        let guest_blobs = Arc::new(
            TcpBlobTransport::bind(guest_endpoint.clone(), Arc::new(MemoryStore::new()))
                .await
                .unwrap(),
        );

        timeout(Duration::from_secs(5), async {
            loop {
                let connected = guest_endpoint
                    .peers()
                    .await
                    .unwrap_or_default()
                    .into_iter()
                    .any(|p| p.connected);
                if connected {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("guest should connect to loopback host");

        let dir = tempfile::tempdir().unwrap();
        let primary = Arc::new(super::routed::DiskBlockStore::new(
            Some(dir.path().join("Blocks")),
            Arc::new(AtomicBool::new(false)),
            super::BLOCK_CACHE_MAX_ITEM,
            false,
            None,
        ));
        let hits = Arc::new(AtomicUsize::new(0));
        let peer_route: Arc<dyn BlobRoute> = Arc::new(
            super::routed::FipsPeersRoute::new(
                guest_endpoint.clone(),
                guest_blobs.clone(),
                Some(hits.clone()),
            )
            .unwrap(),
        );
        let routed = super::routed::build_routed_store(
            primary.clone(),
            Some(peer_route),
            &[],
            Duration::from_secs(5),
        )
        .unwrap();

        let fetched = super::routed::read_routed_block(&routed, hash, 1024)
            .await
            .unwrap();
        assert_eq!(fetched, payload);
        assert_eq!(hits.load(Ordering::Relaxed), 1);
        assert_eq!(
            primary.read_local(hash, 1024).as_deref(),
            Some(&payload[..])
        );

        drop(routed);
        if let Ok(owned) = Arc::try_unwrap(guest_blobs) {
            let _ = owned.shutdown().await;
        }
        let _ = guest_endpoint.shutdown().await;
        let _ = host_blobs.shutdown().await;
        let _ = host_endpoint.shutdown().await;
    }

    #[tokio::test]
    async fn shared_store_peers_reuses_persistent_endpoint_and_shuts_down_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let discovery = dir.path().join("Discovery");
        std::fs::create_dir_all(&discovery).unwrap();

        let first = super::Reader::open(&discovery, true).await.unwrap();
        let id1 = super::shared_peers_if_running(dir.path())
            .expect("persistent store peers should start")
            .endpoint
            .identity();
        first.close().await;

        // Closing the first Reader keeps the persistent store endpoint alive for reuse.
        let second = super::Reader::open(&discovery, true).await.unwrap();
        let id2 = super::shared_peers_if_running(dir.path())
            .expect("persistent store peers should remain warm")
            .endpoint
            .identity();
        assert_eq!(id1.pubkey_bytes(), id2.pubkey_bytes());
        second.close().await;

        // Disabling peers shuts down and removes the persistent endpoint immediately.
        super::shutdown_shared_peers(dir.path());
        assert!(super::shared_peers_if_running(dir.path()).is_none());
    }

    #[tokio::test]
    async fn active_session_peer_route_serves_blocks_across_runtimes_without_blossom() {
        use fips_core::{
            Config, FipsEndpoint, UdpConfig,
            config::{PeerConfig, TransportInstances},
        };
        use hashtree_core::{MemoryStore, Store};
        use hashtree_fips_transport::TcpBlobTransport;
        use std::sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        };
        use tokio::time::{Duration, timeout};

        let loopback = || {
            let mut cfg = Config::new();
            cfg.node.control.enabled = false;
            cfg.node.strict_client_only = true;
            cfg.node.discovery.local.enabled = false;
            cfg.node.discovery.lan.enabled = false;
            cfg.node.discovery.nostr.enabled = false;
            cfg.transports.udp = TransportInstances::Single(UdpConfig {
                bind_addr: Some("127.0.0.1:0".into()),
                public: Some(false),
                accept_connections: Some(true),
                advertise_on_nostr: Some(false),
                ..Default::default()
            });
            cfg
        };

        let payload = b"active-multiplayer-session-block".to_vec();
        let hash: [u8; 32] = Sha256::digest(&payload).into();
        let host_store = Arc::new(MemoryStore::new());
        host_store.put(hash, payload.clone()).await.unwrap();

        let host_endpoint = Arc::new(
            FipsEndpoint::builder()
                .config(loopback())
                .without_system_tun()
                .bind()
                .await
                .unwrap(),
        );
        let host_blobs = TcpBlobTransport::bind(host_endpoint.clone(), host_store)
            .await
            .unwrap();

        let mut guest_cfg = loopback();
        let addr = host_endpoint.bound_udp_listen_addrs().await.unwrap()[0];
        guest_cfg.peers.push(PeerConfig::for_peer_with_address(
            host_endpoint.identity(),
            "udp",
            addr.to_string(),
        ));
        let guest_endpoint = Arc::new(
            FipsEndpoint::builder()
                .config(guest_cfg)
                .without_system_tun()
                .bind()
                .await
                .unwrap(),
        );
        let guest_blobs = Arc::new(
            TcpBlobTransport::bind(guest_endpoint.clone(), Arc::new(MemoryStore::new()))
                .await
                .unwrap(),
        );
        timeout(Duration::from_secs(5), async {
            loop {
                let connected = guest_endpoint
                    .peers()
                    .await
                    .unwrap_or_default()
                    .into_iter()
                    .any(|p| p.connected);
                if connected {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("guest should connect to session host");

        let guard = super::routed::register_session_peer_route(
            tokio::runtime::Handle::current(),
            guest_endpoint.clone(),
            guest_blobs.clone(),
        )
        .expect("session peer route guard");

        // Read from a completely separate OS thread + separate current_thread Tokio runtime.
        let dir = tempfile::tempdir().unwrap();
        let blocks_dir = dir.path().join("Blocks");
        let expected = payload.clone();
        let fetched = tokio::task::spawn_blocking(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let primary = Arc::new(super::routed::DiskBlockStore::new(
                    Some(blocks_dir),
                    Arc::new(AtomicBool::new(false)),
                    super::BLOCK_CACHE_MAX_ITEM,
                    false,
                    None,
                ));
                let hits = Arc::new(AtomicUsize::new(0));
                let peer_route =
                    super::routed::DynamicPeersRoute::new(None, true, Some(hits.clone()));
                let routed = super::routed::build_routed_store(
                    primary,
                    Some(peer_route),
                    &[],
                    Duration::from_secs(5),
                )
                .unwrap();
                let bytes = super::routed::read_routed_block(&routed, hash, 1024)
                    .await
                    .unwrap();
                assert_eq!(hits.load(Ordering::Relaxed), 1);
                bytes
            })
        })
        .await
        .unwrap();
        assert_eq!(fetched, expected);

        drop(guard);
        assert!(super::routed::active_session_route().is_none());
        if let Ok(owned) = Arc::try_unwrap(guest_blobs) {
            let _ = owned.shutdown().await;
        }
        let _ = guest_endpoint.shutdown().await;
        let _ = host_blobs.shutdown().await;
        let _ = host_endpoint.shutdown().await;
    }

    #[tokio::test]
    async fn lan_store_peer_serves_indexed_public_blocks_and_refuses_unindexed_blocks() {
        use fips_core::{
            Config, FipsEndpoint, UdpConfig,
            config::{PeerConfig, TransportInstances},
        };
        use hashtree_core::BlobRoute;
        use std::sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        };
        use tokio::time::{Duration, timeout};

        // Store endpoint config enables automatic LAN discovery on the standard FIPS scope.
        if std::env::var_os("IRIS_GAMES_TEST_LAN").is_none() {
            let cfg = crate::net::store_endpoint_config();
            assert!(cfg.node.discovery.lan.enabled);
            assert_eq!(
                cfg.node.discovery.lan.scope.as_deref(),
                Some(hashtree_fips_transport::DEFAULT_FIPS_DISCOVERY_SCOPE)
            );
            assert!(cfg.node.discovery.local.enabled);
        }

        let loopback = || {
            let mut cfg = Config::new();
            cfg.node.control.enabled = false;
            cfg.node.strict_client_only = true;
            cfg.node.discovery.local.enabled = false;
            cfg.node.discovery.lan.enabled = false;
            cfg.node.discovery.nostr.enabled = false;
            cfg.transports.udp = TransportInstances::Single(UdpConfig {
                bind_addr: Some("127.0.0.1:0".into()),
                public: Some(false),
                accept_connections: Some(true),
                advertise_on_nostr: Some(false),
                ..Default::default()
            });
            cfg
        };

        let host_dir = tempfile::tempdir().unwrap();
        let host_blocks = host_dir.path().join("Blocks");
        let public_payload = b"indexed-public-game-block-for-lan".to_vec();
        let public_hash: [u8; 32] = Sha256::digest(&public_payload).into();
        let private_payload = b"unindexed-private-save-block".to_vec();
        let private_hash: [u8; 32] = Sha256::digest(&private_payload).into();
        super::write_cached_block_to(&host_blocks, public_hash, &public_payload);
        super::write_cached_block_to(&host_blocks, private_hash, &private_payload);

        let host_endpoint = Arc::new(
            FipsEndpoint::builder()
                .config(loopback())
                .without_system_tun()
                .bind()
                .await
                .unwrap(),
        );
        let host_peers = super::Peers::bind(host_endpoint.clone(), None)
            .await
            .unwrap();
        host_peers
            .shared
            .allow_disk_blocks(host_blocks, [public_hash]);

        let mut guest_cfg = loopback();
        let addr = host_endpoint.bound_udp_listen_addrs().await.unwrap()[0];
        guest_cfg.peers.push(PeerConfig::for_peer_with_address(
            host_endpoint.identity(),
            "udp",
            addr.to_string(),
        ));
        let guest_endpoint = Arc::new(
            FipsEndpoint::builder()
                .config(guest_cfg)
                .without_system_tun()
                .bind()
                .await
                .unwrap(),
        );
        let guest_peers = super::Peers::bind(guest_endpoint.clone(), None)
            .await
            .unwrap();
        timeout(Duration::from_secs(5), async {
            loop {
                let connected = guest_endpoint
                    .peers()
                    .await
                    .unwrap_or_default()
                    .into_iter()
                    .any(|p| p.connected);
                if connected {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("LAN peer should connect over loopback UDP");

        let guest_dir = tempfile::tempdir().unwrap();
        let primary = Arc::new(super::routed::DiskBlockStore::new(
            Some(guest_dir.path().join("Blocks")),
            Arc::new(AtomicBool::new(false)),
            super::BLOCK_CACHE_MAX_ITEM,
            false,
            None,
        ));
        let hits = Arc::new(AtomicUsize::new(0));
        let peer_route: Arc<dyn BlobRoute> = Arc::new(
            super::routed::FipsPeersRoute::new(
                guest_peers.endpoint.clone(),
                guest_peers.blobs.clone(),
                Some(hits.clone()),
            )
            .unwrap(),
        );
        let routed = super::routed::build_routed_store(
            primary,
            Some(peer_route),
            &[],
            Duration::from_secs(5),
        )
        .unwrap();

        // Indexed public block is served over LAN UDP.
        let got = super::routed::read_routed_block(&routed, public_hash, 1024)
            .await
            .unwrap();
        assert_eq!(got, public_payload);
        assert_eq!(hits.load(Ordering::Relaxed), 1);

        // Unindexed block sitting in host's Blocks/ is refused.
        assert!(
            super::routed::read_routed_block(&routed, private_hash, 1024)
                .await
                .is_err()
        );

        drop(routed);
        guest_peers.shutdown().await;
        host_peers.shutdown().await;
    }
}
