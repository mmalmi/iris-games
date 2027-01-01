//! One short-lived FIPS endpoint per explicit operation. Only scoped public
//! filters and hashes are queried. Replay is restricted to public game events.
pub mod bandwidth;
pub mod blobs;
mod events;
pub(crate) use events::{game_address, game_like_target};
pub(crate) mod release;
mod sharing;
use anyhow::{Context, Result, bail, ensure};
use fips_core::FipsEndpoint;
use futures_util::{SinkExt, StreamExt, stream::FuturesUnordered};
use hashtree_core::MemoryStore;
use hashtree_fips_transport::TcpBlobTransport;
use nostr::{Event, Filter, Kind, PublicKey};
use nostr_pubsub::FileEventBus;
use nostr_pubsub_fips::{FipsPubsubClient, FipsPubsubClientOptions};
use sha2::{Digest, Sha256};
use sharing::SharedBlocks;
use std::collections::HashSet;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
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
const MIRROR_HEDGE_DELAY: Duration = Duration::from_millis(150);

fn display_mirror_host(raw: &str) -> String {
    if let Ok(parsed) = Url::parse(raw)
        && let Some(host) = parsed.host_str()
    {
        return match parsed.port() {
            Some(port) => format!("{host}:{port}"),
            None => host.to_string(),
        };
    }
    raw.trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_end_matches('/')
        .to_string()
}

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
    blobs: TcpBlobTransport,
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
        let shared = Arc::new(SharedBlocks::default());
        let local = Arc::downgrade(&endpoint);
        let blobs = TcpBlobTransport::bind_advertised_route_with_config_and_policy(
            endpoint.clone(),
            Arc::new(MemoryStore::new()),
            shared.clone(),
            Default::default(),
            -10,
            Arc::new(move |peer| {
                local
                    .upgrade()
                    .and_then(|endpoint| endpoint.local_instance_advertisements().ok())
                    .is_some_and(|peers| {
                        peers
                            .iter()
                            .any(|a| a.pubkey_bytes() == peer.pubkey_bytes())
                    })
            }),
        )
        .await?;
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
    async fn fetch(&self, hash: [u8; 32], peers: Vec<fips_core::PeerIdentity>) -> Option<Vec<u8>> {
        let mut queries = FuturesUnordered::new();
        for identity in peers {
            queries.push(self.blobs.fetch_from_peer(&hash, identity));
        }
        while let Some(response) = queries.next().await {
            if let Ok(Some(bytes)) = response {
                return Some(bytes);
            }
        }
        None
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
    peers: Option<Peers>,
    cache: Option<Arc<FileEventBus>>,
    public_blocks: std::sync::Mutex<Option<HashSet<[u8; 32]>>>,
    blocks_dir: Option<PathBuf>,
    wrote_block: AtomicBool,
    http: reqwest::Client,
    author_mirrors: RwLock<Vec<String>>,
    budget: AtomicU64,
    pub hits: AtomicUsize,
}
impl Reader {
    pub async fn new() -> Result<Self> {
        Self::start(None, None, true).await
    }

    pub async fn open(root: &Path, use_peers: bool) -> Result<Self> {
        // A locked or damaged optional cache must not break reading a game.
        let blocks_dir = root.parent().map(|parent| parent.join("Blocks"));
        Self::start(events::open(root).await.ok(), blocks_dir, use_peers).await
    }

    /// Open only the local verified Nostr event cache and Hashtree block store
    /// without starting FIPS peers or contacting any network endpoint.
    pub async fn open_cached(root: &Path) -> Result<Self> {
        let blocks_dir = root.parent().map(|parent| parent.join("Blocks"));
        Self::start(events::open(root).await.ok(), blocks_dir, false).await
    }

    async fn start(
        cache: Option<Arc<FileEventBus>>,
        blocks_dir: Option<PathBuf>,
        use_peers: bool,
    ) -> Result<Self> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(15))
            .build()?;
        let peers = if use_peers {
            timeout(Duration::from_millis(800), Peers::start(cache.clone()))
                .await
                .ok()
                .and_then(Result::ok)
        } else {
            None
        };
        // Seed any explicitly published local public blobs (e.g. profile pictures) over P2P.
        if let (Some(peers), Some(dir)) = (peers.as_ref(), blocks_dir.as_ref())
            && let Some(app_root) = dir.parent()
        {
            let public_hashes = blobs::load_public_blobs(app_root);
            if !public_hashes.is_empty() {
                peers.shared.enable();
                for hash in public_hashes {
                    if let Some(bytes) = cached_block(dir, hash, BLOCK_CACHE_MAX_ITEM) {
                        peers.shared.insert_verified(hash, &bytes);
                    }
                }
            }
        }
        Ok(Self {
            peers,
            cache,
            blocks_dir,
            wrote_block: AtomicBool::new(false),
            public_blocks: Default::default(),
            http,
            author_mirrors: RwLock::new(Vec::new()),
            // One pinned read plus its catalog retry, including tree overhead.
            budget: AtomicU64::new(2 * (crate::package::MAX_TOTAL + 64 * 1024 * 1024)),
            hits: AtomicUsize::new(0),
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
        if self.wrote_block.load(Ordering::Relaxed)
            && let Some(dir) = self.blocks_dir
        {
            let _ = std::thread::Builder::new()
                .name("games-cache-prune".into())
                .spawn(move || Self::prune_block_cache(&dir));
        }
        if let Some(p) = self.peers {
            if let Some(client) = p.pubsub {
                client.shutdown().await;
            }
            let _ = p.blobs.shutdown().await;
            let _ = p.endpoint.shutdown().await;
        }
        if let Some(cache) = self.cache {
            cache.close().await;
        }
    }

    pub(crate) fn track_release(&self) {
        *self.public_blocks.lock().unwrap() = Some(HashSet::new());
    }

    /// The catalog calls this only after checking a public game release.
    pub(crate) fn allow_public_blocks(&self) {
        if let Some(peers) = &self.peers {
            peers.shared.enable();
        }
    }
    /// Resolve and attach the opened game author's BUD-03 kind 10063 read-only Blossom servers
    /// for this reader session (reusing the FileEventBus cache, relays, and P2P).
    pub async fn load_author_blossom_servers(&self, author: PublicKey) {
        let filter = Filter::new()
            .kind(Kind::from(BLOSSOM_SERVER_LIST_KIND))
            .author(author)
            .limit(1);
        let events = timeout(Duration::from_millis(500), self.query(filter))
            .await
            .unwrap_or_default();
        let servers = select_latest_blossom_servers(&events, author);
        let mut guard = self.author_mirrors.write().await;
        *guard = servers;
    }

    async fn fetch_from_host(
        &self,
        host: &str,
        hash: [u8; 32],
        limit: usize,
    ) -> std::result::Result<Vec<u8>, String> {
        let hash_hex = hex::encode(hash);
        let mut last_error: Option<String> = None;
        for suffix in [".bin", ""] {
            let link = format!("{host}/{hash_hex}{suffix}");
            let mut response = match self.http.get(link).send().await {
                Ok(resp) => resp,
                Err(err) => {
                    last_error = Some(if err.is_timeout() {
                        "timeout".to_string()
                    } else if err.is_connect() {
                        "unreachable".to_string()
                    } else {
                        "network error".to_string()
                    });
                    break;
                }
            };
            if !response.status().is_success() {
                last_error = Some(format!("HTTP {}", response.status().as_u16()));
                continue;
            }
            let mut out = Vec::new();
            let mut failed = false;
            loop {
                match response.chunk().await {
                    Ok(Some(part)) => {
                        if out.len() + part.len() > limit {
                            last_error = Some("size limit exceeded".to_string());
                            failed = true;
                            break;
                        }
                        out.extend_from_slice(&part);
                    }
                    Ok(None) => break,
                    Err(err) => {
                        last_error = Some(if err.is_timeout() {
                            "timeout".to_string()
                        } else {
                            "download interrupted".to_string()
                        });
                        failed = true;
                        break;
                    }
                }
            }
            if !failed {
                if out.is_empty() {
                    last_error = Some("empty response".to_string());
                } else if Sha256::digest(&out)[..] == hash {
                    return Ok(out);
                } else {
                    last_error = Some("hash mismatch".to_string());
                }
            }
        }
        Err(last_error.unwrap_or_else(|| "unavailable".to_string()))
    }

    async fn mirror_from_hosts(
        &self,
        hosts: Vec<String>,
        hash: [u8; 32],
        limit: usize,
    ) -> Result<Vec<u8>> {
        let mut in_flight = FuturesUnordered::new();
        for (idx, host) in hosts.into_iter().enumerate() {
            let delay = MIRROR_HEDGE_DELAY.saturating_mul(idx as u32);
            in_flight.push(async move {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                let outcome = self.fetch_from_host(&host, hash, limit).await;
                (host, outcome)
            });
        }

        let mut failures: Vec<String> = Vec::new();
        while let Some((host, result)) = in_flight.next().await {
            match result {
                Ok(bytes) => return Ok(bytes),
                Err(reason) => {
                    let label = display_mirror_host(&host);
                    log::warn!("Blossom mirror {label} failed: {reason}");
                    failures.push(format!("{label}: {reason}"));
                }
            }
        }
        if failures.is_empty() {
            bail!("Game block unavailable");
        }
        let summary = failures.join(", ");
        log::warn!("All Blossom mirrors failed: {summary}");
        bail!("Game block unavailable (Blossom mirrors failed: {summary})")
    }

    /// Fetch from configured + author BUD-03 Blossom mirrors with staggered hedged concurrency
    /// so a slow or hung Blossom server never blocks block downloads.
    async fn mirror(&self, hash: [u8; 32], limit: usize) -> Result<Vec<u8>> {
        #[cfg(test)]
        if std::env::var_os("IRIS_GAMES_TEST_LAN").is_some() {
            bail!("Mirrors disabled in the offline test");
        }
        let mut hosts: Vec<String> = match blobs::configured_blossom_env() {
            Some(configured) if configured.is_empty() => {
                bail!("Blossom mirrors disabled");
            }
            Some(configured) => configured,
            None => MIRRORS.iter().map(|s| (*s).to_string()).collect(),
        };
        let mut seen: HashSet<String> = hosts.iter().cloned().collect();
        {
            let extra = self.author_mirrors.read().await;
            for server in extra.iter() {
                if seen.insert(server.clone()) {
                    hosts.push(server.clone());
                }
            }
        }
        self.mirror_from_hosts(hosts, hash, limit).await
    }
    pub async fn get(&self, hash: [u8; 32], limit: usize) -> Result<Vec<u8>> {
        ensure!(limit <= 64 * 1024 * 1024 + 64, "Oversized block request");
        if let Some(cached) = self.read_cached_block(hash, limit) {
            self.budget
                .try_update(Ordering::Relaxed, Ordering::Relaxed, |b| {
                    b.checked_sub(cached.len() as u64)
                })
                .ok()
                .context("Download budget exceeded")?;
            self.record_verified(hash, &cached);
            return Ok(cached);
        }
        let download = self.mirror(hash, limit);
        tokio::pin!(download);
        let result = if let Some(peers) = &self.peers {
            let connected = peers.connected_peers().await;
            if connected.is_empty() {
                download.await?
            } else {
                let direct = timeout(Duration::from_secs(3), peers.fetch(hash, connected));
                tokio::pin!(direct);
                let delay = tokio::time::sleep(Duration::from_millis(80));
                tokio::pin!(delay);
                tokio::select! {
                    bytes = &mut direct => match bytes {
                        Ok(Some(data)) => {
                            self.hits.fetch_add(1, Ordering::Relaxed);
                            data
                        }
                        _ => download.await?,
                    },
                    _ = &mut delay => {
                        tokio::select! {
                            bytes = &mut direct => match bytes {
                                Ok(Some(data)) => {
                                    self.hits.fetch_add(1, Ordering::Relaxed);
                                    data
                                }
                                _ => download.await?,
                            },
                            resp = &mut download => match resp {
                                Ok(data) => data,
                                Err(error) => match direct.await {
                                    Ok(Some(data)) => {
                                        self.hits.fetch_add(1, Ordering::Relaxed);
                                        data
                                    }
                                    _ => return Err(error),
                                },
                            },
                        }
                    }
                }
            }
        } else {
            download.await?
        };
        ensure!(
            !result.is_empty() && result.len() <= limit && Sha256::digest(&result)[..] == hash,
            "Invalid game block"
        );
        self.budget
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |b| {
                b.checked_sub(result.len() as u64)
            })
            .ok()
            .context("Download budget exceeded")?;
        self.write_cached_block(hash, &result);
        self.record_verified(hash, &result);
        Ok(result)
    }

    fn record_verified(&self, hash: [u8; 32], bytes: &[u8]) {
        if let Some(blocks) = self.public_blocks.lock().unwrap().as_mut() {
            blocks.insert(hash);
        }
        if let Some(peers) = &self.peers {
            peers.shared.insert_verified(hash, bytes);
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
            let Some(peers) = self.peers.as_ref() else {
                return;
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
    async fn mirror_failure_diagnostics_report_each_failed_host_and_succeed_quietly_on_fallback() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        async fn spawn_http_server(
            status: &'static str,
            body: Vec<u8>,
        ) -> (String, tokio::task::JoinHandle<()>) {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let handle = tokio::spawn(async move {
                for _ in 0..4 {
                    let Ok((mut stream, _)) = listener.accept().await else {
                        break;
                    };
                    let mut req_buf = [0u8; 1024];
                    let _ = stream.read(&mut req_buf).await;
                    let header = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes()).await;
                    let _ = stream.write_all(&body).await;
                }
            });
            (format!("http://127.0.0.1:{}", addr.port()), handle)
        }

        let dir = tempfile::tempdir().unwrap();
        let reader = super::Reader::open(&dir.path().join("events"), false)
            .await
            .unwrap();
        let payload = b"verified-mirror-fallback-block".to_vec();
        let hash: [u8; 32] = Sha256::digest(&payload).into();

        let (url_404, h1) = spawn_http_server("404 Not Found", Vec::new()).await;
        let (url_503, h2) = spawn_http_server("503 Service Unavailable", Vec::new()).await;
        let err = reader
            .mirror_from_hosts(vec![url_404.clone(), url_503.clone()], hash, 1024)
            .await
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("Blossom mirrors failed:"),
            "expected failure detail, got: {err}"
        );
        assert!(err.contains("HTTP 404"), "expected HTTP 404 in: {err}");
        assert!(err.contains("HTTP 503"), "expected HTTP 503 in: {err}");
        h1.abort();
        h2.abort();

        // When one mirror fails and another succeeds, mirror_from_hosts returns Ok quietly.
        let (url_fail, h3) = spawn_http_server("503 Service Unavailable", Vec::new()).await;
        let (url_ok, h4) = spawn_http_server("200 OK", payload.clone()).await;
        let fetched = reader
            .mirror_from_hosts(vec![url_fail, url_ok], hash, 1024)
            .await
            .unwrap();
        assert_eq!(fetched, payload);
        h3.abort();
        h4.abort();
        reader.close().await;
    }
}
