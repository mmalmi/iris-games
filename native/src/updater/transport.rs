//! Signed update discovery over Nostr relays + optional FIPS pubsub and
//! content-addressed block reads over a Hashtree `RoutedStore` (local cache,
//! FIPS P2P peers via `FipsBlobRoute`, and Blossom mirrors via `BlossomStore`).
use crate::store::routed::{DiskBlockStore, FipsPeersRoute};
use anyhow::{Context, Result};
use async_trait::async_trait;
use fips_core::FipsEndpoint;
use futures_util::{SinkExt, StreamExt};
use hashtree_core::BlobRoute;
use hashtree_fips_transport::TcpBlobTransport;
use hashtree_network::RoutedStore;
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
    path::{Path, PathBuf},
    sync::{
        Arc,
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
    blobs: Arc<TcpBlobTransport>,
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
        let blobs = Arc::new(
            TcpBlobTransport::bind(
                endpoint.clone(),
                Arc::new(hashtree_core::MemoryStore::new()),
            )
            .await
            .ok()?,
        );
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

    fn blob_route(&self) -> Option<Arc<dyn BlobRoute>> {
        FipsPeersRoute::new(self.endpoint.clone(), self.blobs.clone(), None)
            .ok()
            .map(|r| Arc::new(r) as Arc<dyn BlobRoute>)
    }

    async fn shutdown(self) {
        if let Some(pubsub) = self.pubsub
            && let Ok(owned) = Arc::try_unwrap(pubsub)
        {
            owned.shutdown().await;
        }
        if let Ok(blobs) = Arc::try_unwrap(self.blobs) {
            let _ = blobs.shutdown().await;
        }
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

fn build_update_store(
    config: &TransportConfig,
    peer_route: Option<Arc<dyn BlobRoute>>,
) -> Result<Arc<RoutedStore<DiskBlockStore>>> {
    let primary = Arc::new(DiskBlockStore::new(
        config.blocks_dir.clone(),
        Arc::new(AtomicBool::new(false)),
        MAX_UPDATE_BLOCK_BYTES,
        true,
        None,
    ));
    let routed_peers = if config.use_peers {
        Some(crate::store::routed::DynamicPeersRoute::new(
            peer_route, true, None,
        ))
    } else {
        None
    };
    let timeout = config.download_timeout.min(Duration::from_secs(30));
    crate::store::routed::build_routed_store(
        primary,
        routed_peers,
        &config.blossom_servers,
        timeout,
    )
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
        PeerHandle::try_start(reference).await
    } else {
        None
    };
    let subscriber = Arc::new(UpdateSubscriber {
        relays: config.relays.clone(),
        peer_pubsub: peers.as_ref().and_then(|p| p.pubsub.clone()),
        connect_timeout: config.manifest_timeout.min(Duration::from_secs(4)),
    });
    let store = build_update_store(config, peers.as_ref().and_then(PeerHandle::blob_route))?;
    let updater: HashtreeUpdater<PubsubRootResolver, RoutedStore<DiskBlockStore>> =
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
    if let Some(peers) = peers {
        peers.shutdown().await;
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
    let (shared_peer_route, owned_peers) = if config.use_peers {
        if let Some(app_root) = config.blocks_dir.as_deref().and_then(Path::parent) {
            let route = crate::store::get_or_start_shared_peers(app_root, None)
                .await
                .and_then(|shared| shared.peer_route(None));
            (route, None)
        } else {
            let handle = PeerHandle::try_start(reference).await;
            let route = handle.as_ref().and_then(PeerHandle::blob_route);
            (route, handle)
        }
    } else {
        (None, None)
    };
    let subscriber = Arc::new(UpdateSubscriber {
        relays: Vec::new(),
        peer_pubsub: None,
        connect_timeout: Duration::from_secs(2),
    });
    let store = build_update_store(config, shared_peer_route)?;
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
    if let Some(peers) = owned_peers {
        peers.shutdown().await;
    }
    if cancel.load(Ordering::Acquire) {
        anyhow::bail!("update download cancelled");
    }
    result
}
