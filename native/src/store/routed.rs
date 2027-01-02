//! Unified Hashtree multi-adapter block store (`RoutedStore` + `BlobRouter`) combining
//! local verified disk/memory storage, FIPS P2P peer routes (`FipsBlobRoute`), and
//! Blossom HTTP routes (`BlossomStore` with retries, `.bin` URLs, and SHA-256 verification).
use super::{BLOCK_CACHE_MAX_ITEM, cached_block, write_cached_block_to};
use anyhow::{Result, bail};
use async_trait::async_trait;
use fips_core::FipsEndpoint;
use hashtree_blossom::{BlossomClient, BlossomStore};
use hashtree_core::{
    BlobReply, BlobRequest, BlobRoute, BlobRouteContext, Hash, MemoryStore, Store, StoreBlobRoute,
    StoreError, sha256,
};
use hashtree_fips_transport::{FipsBlobRoute, TcpBlobTransport};
use hashtree_network::{BlobRouteEntry, BlobRouter, BlobRouterConfig, RoutedStore};
use nostr::Keys;
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

const MAX_OUTBOUND_PEER_HTL: u8 = 2;
const MAX_PEER_ATTEMPTS: usize = 4;
const MAX_CONNECTED_PEERS: usize = 8;
const MAX_MEMORY_ENTRIES: usize = 128;

type VerifiedHook = Arc<dyn Fn(Hash, &[u8]) + Send + Sync>;

/// Verified content-addressed local cache backed by `<app_root>/Blocks` (and optional small
/// in-memory map for short-lived operations like updates or tests without a disk dir).
pub(crate) struct DiskBlockStore {
    blocks_dir: Option<PathBuf>,
    memory: Option<Mutex<HashMap<Hash, Vec<u8>>>>,
    wrote_block: Arc<AtomicBool>,
    max_item_bytes: usize,
    on_verified: Option<VerifiedHook>,
}

impl DiskBlockStore {
    pub(crate) fn new(
        blocks_dir: Option<PathBuf>,
        wrote_block: Arc<AtomicBool>,
        max_item_bytes: usize,
        with_memory: bool,
        on_verified: Option<VerifiedHook>,
    ) -> Self {
        Self {
            blocks_dir,
            memory: with_memory.then(|| Mutex::new(HashMap::new())),
            wrote_block,
            max_item_bytes,
            on_verified,
        }
    }

    pub(crate) fn read_local(&self, hash: Hash, limit: usize) -> Option<Vec<u8>> {
        let cap = limit.min(self.max_item_bytes);
        if let Some(mem) = &self.memory
            && let Ok(guard) = mem.lock()
            && let Some(bytes) = guard.get(&hash)
            && !bytes.is_empty()
            && bytes.len() <= cap
        {
            return Some(bytes.clone());
        }
        let dir = self.blocks_dir.as_deref()?;
        let bytes = cached_block(dir, hash, cap)?;
        if let Some(mem) = &self.memory
            && let Ok(mut guard) = mem.lock()
            && guard.len() < MAX_MEMORY_ENTRIES
        {
            guard.insert(hash, bytes.clone());
        }
        Some(bytes)
    }

    pub(crate) fn write_local(&self, hash: Hash, bytes: &[u8]) {
        if bytes.is_empty() || bytes.len() > self.max_item_bytes {
            return;
        }
        if let Some(dir) = self.blocks_dir.as_deref() {
            write_cached_block_to(dir, hash, bytes);
            self.wrote_block.store(true, Ordering::Relaxed);
        }
        if let Some(mem) = &self.memory
            && let Ok(mut guard) = mem.lock()
        {
            if guard.len() >= MAX_MEMORY_ENTRIES {
                guard.clear();
            }
            guard.insert(hash, bytes.to_vec());
        }
        if let Some(hook) = &self.on_verified {
            hook(hash, bytes);
        }
    }
}

#[async_trait]
impl Store for DiskBlockStore {
    async fn put(&self, hash: Hash, data: Vec<u8>) -> std::result::Result<bool, StoreError> {
        if data.is_empty() || data.len() > self.max_item_bytes {
            return Ok(false);
        }
        if sha256(&data) != hash {
            return Err(StoreError::Other("hash mismatch".into()));
        }
        self.write_local(hash, &data);
        Ok(true)
    }

    async fn get(&self, hash: &Hash) -> std::result::Result<Option<Vec<u8>>, StoreError> {
        Ok(self.read_local(*hash, self.max_item_bytes))
    }

    async fn has(&self, hash: &Hash) -> std::result::Result<bool, StoreError> {
        if let Some(mem) = &self.memory
            && let Ok(guard) = mem.lock()
            && guard.contains_key(hash)
        {
            return Ok(true);
        }
        Ok(self
            .blocks_dir
            .as_deref()
            .is_some_and(|dir| cached_block(dir, *hash, self.max_item_bytes).is_some()))
    }

    async fn delete(&self, hash: &Hash) -> std::result::Result<bool, StoreError> {
        let mut removed = false;
        if let Some(mem) = &self.memory
            && let Ok(mut guard) = mem.lock()
        {
            removed |= guard.remove(hash).is_some();
        }
        if let Some(dir) = self.blocks_dir.as_deref() {
            let id = hex::encode(hash);
            let path = dir.join(&id[..2]).join(&id);
            if std::fs::remove_file(path).is_ok() {
                removed = true;
            }
        }
        Ok(removed)
    }
}

/// Dynamic Hashtree `BlobRoute` over a live FIPS endpoint + `TcpBlobTransport`, combining
/// connected FIPS peers (LAN, WebRTC, seeds) with same-host capability providers via `FipsBlobRoute`.
pub(crate) struct FipsPeersRoute {
    endpoint: Arc<FipsEndpoint>,
    inner: FipsBlobRoute<MemoryStore>,
    hits: Option<Arc<AtomicUsize>>,
}

impl FipsPeersRoute {
    pub(crate) fn new(
        endpoint: Arc<FipsEndpoint>,
        transport: Arc<TcpBlobTransport>,
        hits: Option<Arc<AtomicUsize>>,
    ) -> Result<Self> {
        let inner = FipsBlobRoute::discovered_and_explicit(
            endpoint.clone(),
            transport,
            Vec::new(),
            MAX_PEER_ATTEMPTS,
        )?;
        Ok(Self {
            endpoint,
            inner,
            hits,
        })
    }

    async fn refresh_connected_peers(&self) {
        let peers = self
            .endpoint
            .peers()
            .await
            .ok()
            .into_iter()
            .flatten()
            .filter(|p| p.connected)
            .take(MAX_CONNECTED_PEERS)
            .map(|p| p.identity)
            .collect();
        self.inner.set_explicit_peers(peers);
    }

    fn bound_request(request: BlobRequest) -> BlobRequest {
        BlobRequest {
            hash: request.hash,
            htl: request.htl.min(MAX_OUTBOUND_PEER_HTL),
        }
    }
}

#[async_trait]
impl BlobRoute for FipsPeersRoute {
    async fn route(&self, request: BlobRequest) -> std::result::Result<BlobReply, StoreError> {
        self.refresh_connected_peers().await;
        let reply = self.inner.route(Self::bound_request(request)).await?;
        if matches!(reply, BlobReply::Data(_))
            && let Some(hits) = &self.hits
        {
            hits.fetch_add(1, Ordering::Relaxed);
        }
        Ok(reply)
    }

    async fn route_with_context(
        &self,
        request: BlobRequest,
        context: BlobRouteContext,
    ) -> std::result::Result<BlobReply, StoreError> {
        self.refresh_connected_peers().await;
        let reply = self
            .inner
            .route_with_context(Self::bound_request(request), context)
            .await?;
        if matches!(reply, BlobReply::Data(_))
            && let Some(hits) = &self.hits
        {
            hits.fetch_add(1, Ordering::Relaxed);
        }
        Ok(reply)
    }
}

/// Build one `BlobRouteEntry` per Blossom read mirror using `hashtree-blossom::BlossomStore`
/// (which owns `.bin` requests, 3-attempt retries on `408`/`429`/`5xx`/network errors, and SHA-256 verification).
pub(crate) fn blossom_route_entries(hosts: &[String], timeout: Duration) -> Vec<BlobRouteEntry> {
    let mut entries = Vec::with_capacity(hosts.len());
    let mut seen = HashSet::new();
    for raw in hosts {
        let normalized = raw.trim().trim_end_matches('/').to_string();
        if normalized.is_empty() || !seen.insert(normalized.clone()) {
            continue;
        }
        let client = BlossomClient::new_empty(Keys::generate())
            .with_read_servers(vec![normalized.clone()])
            .with_timeout(timeout);
        let store = Arc::new(BlossomStore::new(client).with_max_cache_bytes(0));
        let route: Arc<dyn BlobRoute> = Arc::new(StoreBlobRoute::new(store));
        entries.push(BlobRouteEntry::new(format!("blossom:{normalized}"), route));
    }
    entries
}

pub(crate) fn build_route_entries(
    peer_route: Option<Arc<dyn BlobRoute>>,
    hosts: &[String],
    timeout: Duration,
) -> Vec<BlobRouteEntry> {
    let mut entries = Vec::with_capacity(hosts.len() + usize::from(peer_route.is_some()));
    if let Some(peers) = peer_route {
        entries.push(BlobRouteEntry::new("fips-peers", peers));
    }
    entries.extend(blossom_route_entries(hosts, timeout));
    entries
}

pub(crate) fn build_routed_store(
    primary: Arc<DiskBlockStore>,
    peer_route: Option<Arc<dyn BlobRoute>>,
    hosts: &[String],
    timeout: Duration,
) -> Result<Arc<RoutedStore<DiskBlockStore>>> {
    let entries = build_route_entries(peer_route, hosts, timeout);
    let router = BlobRouter::new(
        entries,
        Some(primary.clone()),
        BlobRouterConfig {
            request_timeout: timeout.max(Duration::from_secs(20)),
            max_routes: 20,
            max_route_attempts: 20,
            route_attempt_budget: 4,
            max_in_flight: 2,
            hedge_delay: Duration::from_millis(80),
            initial_cooldown: Duration::from_millis(500),
            max_cooldown: Duration::from_secs(10),
            exploration_interval: 0,
        },
    )
    .map_err(|err| anyhow::anyhow!("failed to build Hashtree router: {err}"))?;
    Ok(Arc::new(RoutedStore::new(primary, Arc::new(router))))
}

/// Read one verified block from a `RoutedStore` with a hard byte bound and clear diagnostics.
pub(crate) async fn read_routed_block(
    store: &RoutedStore<DiskBlockStore>,
    hash: Hash,
    limit: usize,
) -> Result<Vec<u8>> {
    let bytes = match store.get(&hash).await {
        Ok(Some(bytes)) => bytes,
        Ok(None) => bail!("Game block unavailable"),
        Err(err) => bail!("Game block unavailable ({err})"),
    };
    if bytes.is_empty() || bytes.len() > limit || sha256(&bytes) != hash {
        bail!("Invalid game block");
    }
    Ok(bytes)
}

pub(crate) fn default_blossom_read_hosts() -> Vec<String> {
    #[cfg(test)]
    if std::env::var_os("IRIS_GAMES_TEST_LAN").is_some() {
        return Vec::new();
    }
    match super::blobs::configured_blossom_env() {
        Some(configured) => configured,
        None => super::MIRRORS.iter().map(|s| (*s).to_string()).collect(),
    }
}

pub(crate) fn read_cache_limit() -> usize {
    BLOCK_CACHE_MAX_ITEM
}
