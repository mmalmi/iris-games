//! Signed update discovery over Nostr relays + optional FIPS pubsub and
//! content-addressed block reads over local cache + Blossom mirrors.
use anyhow::{Context, Result};
use async_trait::async_trait;
use fips_core::FipsEndpoint;
use futures_util::{SinkExt, StreamExt, stream::FuturesUnordered};
use hashtree_core::{Hash, Store, StoreError, sha256};
use hashtree_fips_transport::TcpBlobTransport;
use hashtree_updater::{
    DownloadCallback, DownloadOptions, HashtreeUpdater, NostrEventSubscriber, PubsubRootResolver,
    UpdateCheck, UpdateCheckOptions, UpdateRef, UpdateTarget, build_secure_pubsub_store_updater,
    env_csv,
};
use nostr::{Event, Filter};
use nostr_pubsub::{
    EventSource, NostrEventHandler, NostrEventSubscription, QueryEvent, SubscriptionDeliveryStatus,
    VerifiedEvent,
};
use nostr_pubsub_fips::{FipsPubsubClient, FipsPubsubClientOptions};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::task::JoinHandle;
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::protocol::{Message, WebSocketConfig},
};

const DEFAULT_UPDATE_BLOSSOM_SERVERS: &[&str] = &[
    "https://cdn.iris.to",
    "https://upload.iris.to",
    "https://blossom.primal.net",
];
const MAX_WS_FRAME: usize = 128 * 1024;
const MAX_UPDATE_BLOCK_BYTES: usize = 4 * 1024 * 1024;
const MIRROR_HEDGE_DELAY: Duration = Duration::from_millis(150);
const UPDATE_PROGRESS_CHUNK: u64 = 2 * 1024 * 1024;

pub(crate) struct TransportConfig {
    pub relays: Vec<String>,
    pub blossom_servers: Vec<String>,
    pub blocks_dir: Option<PathBuf>,
    pub use_peers: bool,
    pub manifest_timeout: Duration,
    pub download_timeout: Duration,
}

impl TransportConfig {
    pub(crate) fn from_env(
        blocks_dir: Option<PathBuf>,
        use_peers: bool,
        manifest_timeout: Duration,
        download_timeout: Duration,
    ) -> Self {
        let relays_override = env_csv("IRIS_GAMES_UPDATE_RELAYS");
        let blossom_override = env_csv("IRIS_GAMES_UPDATE_BLOSSOM_SERVERS");
        let peer_enabled = use_peers && relays_override.is_none() && blossom_override.is_none();
        let relays = relays_override.unwrap_or_else(|| {
            crate::store::RELAYS
                .iter()
                .map(|url| (*url).to_owned())
                .collect()
        });
        let blossom_servers = blossom_override.unwrap_or_else(|| {
            DEFAULT_UPDATE_BLOSSOM_SERVERS
                .iter()
                .map(|url| (*url).to_owned())
                .collect()
        });
        Self {
            relays,
            blossom_servers,
            blocks_dir,
            use_peers: peer_enabled,
            manifest_timeout,
            download_timeout,
        }
    }
}

struct PeerHandle {
    endpoint: Arc<FipsEndpoint>,
    blobs: TcpBlobTransport,
    pubsub: Option<Arc<FipsPubsubClient>>,
}

impl PeerHandle {
    async fn try_start(reference: &UpdateRef) -> Option<Self> {
        let endpoint =
            tokio::time::timeout(Duration::from_millis(900), crate::net::store_endpoint())
                .await
                .ok()?
                .ok()?;
        let endpoint = Arc::new(endpoint);
        let blobs = TcpBlobTransport::bind(
            endpoint.clone(),
            Arc::new(hashtree_core::MemoryStore::new()),
        )
        .await
        .ok()?;
        let mut options = FipsPubsubClientOptions {
            max_replay_events: 16,
            max_connected_peers: 8,
            max_active_subscriptions: 4,
            fanout: 4,
            max_frame_bytes: MAX_WS_FRAME,
            ..Default::default()
        };
        if let Ok(publisher) = fips_core::PeerIdentity::from_npub(&reference.npub) {
            options.routed_peers = vec![publisher];
        }
        let pubsub = FipsPubsubClient::start(endpoint.clone(), options)
            .await
            .ok()
            .map(Arc::new);
        Some(Self {
            endpoint,
            blobs,
            pubsub,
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

    async fn fetch_block(&self, hash: [u8; 32]) -> Option<Vec<u8>> {
        let peers = self.connected_peers().await;
        if peers.is_empty() {
            return None;
        }
        let mut queries = FuturesUnordered::new();
        for peer in peers {
            queries.push(self.blobs.fetch_from_peer(&hash, peer));
        }
        while let Some(reply) = queries.next().await {
            if let Ok(Some(bytes)) = reply {
                return Some(bytes);
            }
        }
        None
    }

    async fn shutdown(self) {
        if let Some(pubsub) = self.pubsub
            && let Ok(owned) = Arc::try_unwrap(pubsub)
        {
            owned.shutdown().await;
        }
        let _ = self.blobs.shutdown().await;
        let _ = self.endpoint.shutdown().await;
    }
}

struct UpdateSubscriber {
    relays: Vec<String>,
    peer_pubsub: Option<Arc<FipsPubsubClient>>,
    connect_timeout: Duration,
}

struct UpdateSubscription {
    cancel: Arc<AtomicBool>,
    healthy: Arc<AtomicUsize>,
    tasks: Vec<JoinHandle<()>>,
    peer_sub: Option<Box<dyn NostrEventSubscription>>,
}

#[async_trait]
impl NostrEventSubscription for UpdateSubscription {
    fn delivery_status(&self) -> Option<SubscriptionDeliveryStatus> {
        if self.healthy.load(Ordering::Acquire) > 0 {
            return Some(SubscriptionDeliveryStatus::Active);
        }
        if let Some(peer_sub) = self.peer_sub.as_ref()
            && peer_sub.delivery_status() == Some(SubscriptionDeliveryStatus::Active)
        {
            return Some(SubscriptionDeliveryStatus::Active);
        }
        Some(SubscriptionDeliveryStatus::Closed)
    }

    async fn close(mut self: Box<Self>) -> nostr_pubsub::Result<()> {
        self.cancel.store(true, Ordering::Release);
        for task in self.tasks.drain(..) {
            task.abort();
        }
        if let Some(peer_sub) = self.peer_sub.take() {
            let _ = peer_sub.close().await;
        }
        Ok(())
    }
}

#[async_trait]
impl NostrEventSubscriber for UpdateSubscriber {
    async fn subscribe(
        &self,
        filters: Vec<Filter>,
        handler: NostrEventHandler,
    ) -> nostr_pubsub::Result<Box<dyn NostrEventSubscription>> {
        let cancel = Arc::new(AtomicBool::new(false));
        let healthy = Arc::new(AtomicUsize::new(0));
        let mut tasks = Vec::with_capacity(self.relays.len());
        for (idx, relay_url) in self.relays.iter().cloned().enumerate() {
            let filters = filters.clone();
            let handler = handler.clone();
            let cancel = cancel.clone();
            let healthy = healthy.clone();
            let connect_timeout = self.connect_timeout;
            let sub_id = format!("iris-upd-{idx}");
            tasks.push(tokio::spawn(async move {
                observe_relay(
                    &relay_url,
                    &sub_id,
                    &filters,
                    handler,
                    cancel,
                    healthy,
                    connect_timeout,
                )
                .await;
            }));
        }
        let peer_sub = if let Some(pubsub) = self.peer_pubsub.as_ref() {
            let fresh = pubsub.fresh_subscriber();
            let peer_handler = handler.clone();
            let peer_healthy = healthy.clone();
            fresh
                .subscribe(
                    filters,
                    Arc::new(move |incoming| {
                        peer_healthy.fetch_add(1, Ordering::AcqRel);
                        peer_handler(incoming);
                    }),
                )
                .await
                .ok()
        } else {
            None
        };
        Ok(Box::new(UpdateSubscription {
            cancel,
            healthy,
            tasks,
            peer_sub,
        }))
    }
}

async fn observe_relay(
    url: &str,
    sub_id: &str,
    filters: &[Filter],
    handler: NostrEventHandler,
    cancel: Arc<AtomicBool>,
    healthy: Arc<AtomicUsize>,
    connect_timeout: Duration,
) {
    let cfg = WebSocketConfig::default()
        .max_message_size(Some(MAX_WS_FRAME))
        .max_frame_size(Some(MAX_WS_FRAME));
    let Ok(Ok((mut ws, _))) = tokio::time::timeout(
        connect_timeout,
        connect_async_with_config(url, Some(cfg), false),
    )
    .await
    else {
        return;
    };
    let mut req = Vec::with_capacity(filters.len() + 2);
    req.push(serde_json::Value::String("REQ".into()));
    req.push(serde_json::Value::String(sub_id.into()));
    for filter in filters {
        if let Ok(val) = serde_json::to_value(filter) {
            req.push(val);
        }
    }
    if ws
        .send(Message::Text(
            serde_json::Value::Array(req).to_string().into(),
        ))
        .await
        .is_err()
    {
        return;
    }
    let mut counted = false;
    let mut mark_healthy = || {
        if !counted {
            counted = true;
            healthy.fetch_add(1, Ordering::AcqRel);
        }
    };
    let mut delivered = 0usize;
    while !cancel.load(Ordering::Acquire) {
        let Some(Ok(message)) = ws.next().await else {
            break;
        };
        let Message::Text(text) = message else {
            continue;
        };
        let Ok(mut row) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        let Some(kind) = row.get(0).and_then(serde_json::Value::as_str) else {
            continue;
        };
        if row.get(1).and_then(serde_json::Value::as_str) != Some(sub_id) {
            continue;
        }
        if kind == "EOSE" {
            mark_healthy();
            let _ = ws
                .send(Message::Text(
                    serde_json::json!(["CLOSE", sub_id]).to_string().into(),
                ))
                .await;
            break;
        }
        if kind == "EVENT"
            && let Some(raw) = row.get_mut(2).map(serde_json::Value::take)
            && let Ok(event) = serde_json::from_value::<Event>(raw)
            && let Ok(verified) = VerifiedEvent::try_from(event)
        {
            mark_healthy();
            let source = EventSource::relay(url);
            let priority = source.kind.default_priority();
            handler(QueryEvent {
                event: verified,
                source,
                priority,
            });
            delivered += 1;
            if delivered >= 32 {
                break;
            }
        }
    }
}

pub(crate) struct UpdateBlockStore {
    blocks_dir: Option<PathBuf>,
    memory: Mutex<HashMap<Hash, Vec<u8>>>,
    http: reqwest::Client,
    blossom_servers: Vec<String>,
    peers: Option<Arc<PeerHandle>>,
}

impl UpdateBlockStore {
    fn new(
        blocks_dir: Option<PathBuf>,
        blossom_servers: Vec<String>,
        peers: Option<Arc<PeerHandle>>,
        timeout: Duration,
    ) -> Result<Self> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(6))
            .timeout(timeout.min(Duration::from_secs(30)))
            .build()
            .context("failed to initialize update HTTP client")?;
        Ok(Self {
            blocks_dir,
            memory: Mutex::new(HashMap::new()),
            http,
            blossom_servers,
            peers,
        })
    }

    async fn fetch_from_host(
        &self,
        host: &str,
        hash: Hash,
    ) -> std::result::Result<Option<Vec<u8>>, String> {
        let hash_hex = hex::encode(hash);
        let base = host.trim_end_matches('/');
        let mut saw_not_found = false;
        let mut last_error: Option<String> = None;
        for suffix in [".bin", ""] {
            let url = format!("{base}/{hash_hex}{suffix}");
            let mut resp = match self.http.get(&url).send().await {
                Ok(resp) => resp,
                Err(err) => {
                    last_error = Some(err.to_string());
                    break;
                }
            };
            if resp.status().as_u16() == 404 {
                saw_not_found = true;
                continue;
            }
            if !resp.status().is_success() {
                last_error = Some(format!("HTTP {}", resp.status().as_u16()));
                continue;
            }
            let mut buf = Vec::new();
            let mut failed = false;
            loop {
                match resp.chunk().await {
                    Ok(Some(chunk)) => {
                        if buf.len() + chunk.len() > MAX_UPDATE_BLOCK_BYTES {
                            last_error = Some("update block exceeds size limit".into());
                            failed = true;
                            break;
                        }
                        buf.extend_from_slice(&chunk);
                    }
                    Ok(None) => break,
                    Err(err) => {
                        last_error = Some(err.to_string());
                        failed = true;
                        break;
                    }
                }
            }
            if !failed && !buf.is_empty() && sha256(&buf) == hash {
                return Ok(Some(buf));
            }
            if !failed {
                last_error = Some("update block hash mismatch".into());
            }
        }
        if saw_not_found && last_error.is_none() {
            Ok(None)
        } else {
            Err(last_error.unwrap_or_else(|| "block unavailable".into()))
        }
    }

    async fn fetch_from_mirrors(&self, hash: Hash) -> std::result::Result<Option<Vec<u8>>, String> {
        if self.blossom_servers.is_empty() {
            return Ok(None);
        }
        let mut in_flight = FuturesUnordered::new();
        for (idx, host) in self.blossom_servers.iter().cloned().enumerate() {
            let delay = MIRROR_HEDGE_DELAY.saturating_mul(idx as u32);
            in_flight.push(async move {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                self.fetch_from_host(&host, hash).await
            });
        }
        let mut all_not_found = true;
        let mut last_err = None;
        while let Some(res) = in_flight.next().await {
            match res {
                Ok(Some(bytes)) => return Ok(Some(bytes)),
                Ok(None) => {}
                Err(err) => {
                    all_not_found = false;
                    last_err = Some(err);
                }
            }
        }
        if all_not_found {
            Ok(None)
        } else {
            Err(last_err.unwrap_or_else(|| "all mirrors failed".into()))
        }
    }

    fn cache_verified(&self, hash: Hash, bytes: &[u8]) {
        if let Some(dir) = self.blocks_dir.as_deref() {
            crate::store::write_cached_block_to(dir, hash, bytes);
        }
        if let Ok(mut mem) = self.memory.lock() {
            if mem.len() >= 128 {
                mem.clear();
            }
            mem.insert(hash, bytes.to_vec());
        }
    }
}

#[async_trait]
impl Store for UpdateBlockStore {
    async fn get(&self, hash: &Hash) -> std::result::Result<Option<Vec<u8>>, StoreError> {
        if let Ok(mem) = self.memory.lock()
            && let Some(bytes) = mem.get(hash)
        {
            return Ok(Some(bytes.clone()));
        }
        if let Some(dir) = self.blocks_dir.as_deref()
            && let Some(bytes) = crate::store::cached_block(dir, *hash, MAX_UPDATE_BLOCK_BYTES)
        {
            if let Ok(mut mem) = self.memory.lock()
                && mem.len() < 128
            {
                mem.insert(*hash, bytes.clone());
            }
            return Ok(Some(bytes));
        }
        if let Some(peers) = self.peers.as_ref()
            && let Ok(Some(bytes)) =
                tokio::time::timeout(Duration::from_secs(2), peers.fetch_block(*hash)).await
            && !bytes.is_empty()
            && bytes.len() <= MAX_UPDATE_BLOCK_BYTES
            && sha256(&bytes) == *hash
        {
            self.cache_verified(*hash, &bytes);
            return Ok(Some(bytes));
        }
        match self.fetch_from_mirrors(*hash).await {
            Ok(Some(bytes)) => {
                self.cache_verified(*hash, &bytes);
                Ok(Some(bytes))
            }
            Ok(None) => Ok(None),
            Err(err) => Err(StoreError::Other(err)),
        }
    }

    async fn has(&self, hash: &Hash) -> std::result::Result<bool, StoreError> {
        if let Ok(mem) = self.memory.lock()
            && mem.contains_key(hash)
        {
            return Ok(true);
        }
        if let Some(dir) = self.blocks_dir.as_deref()
            && crate::store::cached_block(dir, *hash, MAX_UPDATE_BLOCK_BYTES).is_some()
        {
            return Ok(true);
        }
        Ok(false)
    }

    async fn put(&self, hash: Hash, data: Vec<u8>) -> std::result::Result<bool, StoreError> {
        if sha256(&data) != hash {
            return Err(StoreError::Other("hash mismatch".into()));
        }
        self.cache_verified(hash, &data);
        Ok(true)
    }

    async fn delete(&self, hash: &Hash) -> std::result::Result<bool, StoreError> {
        if let Ok(mut mem) = self.memory.lock() {
            return Ok(mem.remove(hash).is_some());
        }
        Ok(false)
    }
}

pub(crate) struct ResolvedUpdate {
    pub check: UpdateCheck,
    pub watermark: Option<Event>,
}

pub(crate) async fn check_for_update(
    reference: &UpdateRef,
    current_version: &str,
    target: UpdateTarget,
    watermark: Option<Event>,
    config: &TransportConfig,
    cancel: &AtomicBool,
) -> Result<ResolvedUpdate> {
    if cancel.load(Ordering::Acquire) {
        anyhow::bail!("update check cancelled");
    }
    let peers = if config.use_peers {
        PeerHandle::try_start(reference).await.map(Arc::new)
    } else {
        None
    };
    let subscriber = Arc::new(UpdateSubscriber {
        relays: config.relays.clone(),
        peer_pubsub: peers.as_ref().and_then(|p| p.pubsub.clone()),
        connect_timeout: config.manifest_timeout.min(Duration::from_secs(4)),
    });
    let store = Arc::new(UpdateBlockStore::new(
        config.blocks_dir.clone(),
        config.blossom_servers.clone(),
        peers.clone(),
        config.download_timeout,
    )?);
    let updater: HashtreeUpdater<PubsubRootResolver, UpdateBlockStore> =
        build_secure_pubsub_store_updater(subscriber, store, config.manifest_timeout);
    if let Some(event) = watermark {
        let _ = updater.resolver().ingest_event(event).await;
    }
    let key = reference.resolver_key();
    let check_res = updater
        .check_unified(UpdateCheckOptions {
            reference: reference.clone(),
            current_version: current_version.to_owned(),
            target,
            ..UpdateCheckOptions::default()
        })
        .await;
    let latest_watermark = updater.resolver().latest_event(&key).await.ok().flatten();
    drop(updater);
    if let Some(peers) = peers
        && let Ok(owned) = Arc::try_unwrap(peers)
    {
        owned.shutdown().await;
    }
    let check = check_res.context("failed to verify update release")?;
    Ok(ResolvedUpdate {
        check,
        watermark: latest_watermark,
    })
}

pub(crate) enum DownloadedPayload {
    /// Materialized unpacked files from `haps.files.v1`.
    UnpackedDir(PathBuf),
    /// Single downloaded archive/binary file.
    File(PathBuf),
}

pub(crate) async fn download_verified_update(
    reference: &UpdateRef,
    check: &UpdateCheck,
    staging_dir: &Path,
    config: &TransportConfig,
    on_event: Option<DownloadCallback>,
    cancel: &AtomicBool,
) -> Result<DownloadedPayload> {
    if cancel.load(Ordering::Acquire) {
        anyhow::bail!("update download cancelled");
    }
    let asset = check
        .asset
        .as_ref()
        .context("update release has no asset for this computer")?;
    let peers = if config.use_peers {
        PeerHandle::try_start(reference).await.map(Arc::new)
    } else {
        None
    };
    let subscriber = Arc::new(UpdateSubscriber {
        relays: Vec::new(),
        peer_pubsub: None,
        connect_timeout: Duration::from_secs(2),
    });
    let store = Arc::new(UpdateBlockStore::new(
        config.blocks_dir.clone(),
        config.blossom_servers.clone(),
        peers.clone(),
        config.download_timeout,
    )?);
    let updater = build_secure_pubsub_store_updater(subscriber, store, config.manifest_timeout);
    let options = DownloadOptions {
        max_size: Some(512 * 1024 * 1024),
        progress_chunk: Some(UPDATE_PROGRESS_CHUNK),
    };
    let result = if asset
        .path
        .starts_with(hashtree_updater::HAPS_FILES_PATH_PREFIX)
    {
        let unpacked = staging_dir.join("files");
        updater
            .download_haps_files(check, &unpacked, options, on_event)
            .await
            .context("failed to download update files")?;
        Ok(DownloadedPayload::UnpackedDir(unpacked))
    } else {
        let downloaded = updater
            .download(check, options, on_event)
            .await
            .context("failed to download update archive")?;
        let file_name = hashtree_updater::safe_download_file_name(&asset.name, "iris-games-update");
        let dest = staging_dir.join(file_name);
        hashtree_updater::write_downloaded_asset(&dest, &downloaded.bytes)
            .context("failed to write downloaded update")?;
        Ok(DownloadedPayload::File(dest))
    };
    drop(updater);
    if let Some(peers) = peers
        && let Ok(owned) = Arc::try_unwrap(peers)
    {
        owned.shutdown().await;
    }
    if cancel.load(Ordering::Acquire) {
        anyhow::bail!("update download cancelled");
    }
    result
}
