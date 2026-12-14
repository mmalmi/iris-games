//! One short-lived FIPS endpoint per explicit operation. Only scoped public
//! filters and hashes are queried. Replay is restricted to public game events.
mod events;
mod sharing;
use anyhow::{Context, Result, bail, ensure};
use fips_core::FipsEndpoint;
use futures_util::{SinkExt, StreamExt, stream::FuturesUnordered};
use hashtree_core::MemoryStore;
use hashtree_fips_transport::TcpBlobTransport;
use nostr::{Event, Filter};
use nostr_pubsub::FileEventBus;
use nostr_pubsub_fips::{FipsPubsubClient, FipsPubsubClientOptions};
use sha2::{Digest, Sha256};
use sharing::SharedBlocks;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokio::time::{Duration, timeout};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::protocol::{Message, WebSocketConfig},
};

pub(crate) const RELAYS: [&str; 3] = [
    "wss://vault.iris.to",
    "wss://relay.primal.net",
    "wss://relay.damus.io",
];
const MIRRORS: [&str; 2] = ["https://cdn.iris.to", "https://blossom.primal.net"];

struct Peers {
    endpoint: Arc<FipsEndpoint>,
    blobs: TcpBlobTransport,
    shared: Arc<SharedBlocks>,
    pubsub: Option<FipsPubsubClient>,
}
impl Peers {
    async fn start(cache: Option<Arc<FileEventBus>>) -> Result<Self> {
        Self::bind(Arc::new(crate::net::store_endpoint().await?), cache).await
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
        let options = FipsPubsubClientOptions {
            max_replay_events: 32,
            max_connected_peers: 8,
            max_active_subscriptions: 12,
            fanout: 4,
            max_frame_bytes: events::MAX_FRAME,
            ..Default::default()
        };
        let pubsub = FipsPubsubClient::start_with_policy(
            endpoint.clone(),
            options,
            Arc::new(events::PublicGames),
        )
        .await
        .ok();
        if let (Some(client), Some(cache)) = (&pubsub, cache) {
            client.set_replay_source(Some(cache))?;
        }
        Ok(Self {
            endpoint,
            blobs,
            shared,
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
            .take(4)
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

const BLOCK_CACHE_LIMIT: u64 = 512 * 1024 * 1024;
const BLOCK_CACHE_MAX_ITEM: usize = 4 * 1024 * 1024;

pub struct Reader {
    peers: Option<Peers>,
    cache: Option<Arc<FileEventBus>>,
    blocks_dir: Option<PathBuf>,
    http: reqwest::Client,
    budget: AtomicUsize,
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
        Ok(Self {
            peers,
            cache,
            blocks_dir,
            http,
            // One pinned read plus its catalog retry, including tree overhead.
            budget: AtomicUsize::new(2 * (crate::package::MAX_TOTAL + 32 * 1024 * 1024)),
            hits: AtomicUsize::new(0),
        })
    }

    fn read_cached_block(&self, hash: [u8; 32], limit: usize) -> Option<Vec<u8>> {
        let dir = self.blocks_dir.as_ref()?;
        let id = hex::encode(hash);
        let path = dir.join(&id[..2]).join(&id);
        let meta = std::fs::metadata(&path).ok()?;
        let len = usize::try_from(meta.len()).ok()?;
        if len == 0 || len > limit {
            return None;
        }
        let bytes = std::fs::read(&path).ok()?;
        if bytes.len() == len && Sha256::digest(&bytes)[..] == hash {
            Some(bytes)
        } else {
            let _ = std::fs::remove_file(&path);
            None
        }
    }

    fn write_cached_block(&self, hash: [u8; 32], bytes: &[u8]) {
        if bytes.is_empty() || bytes.len() > BLOCK_CACHE_MAX_ITEM {
            return;
        }
        let Some(dir) = self.blocks_dir.as_ref() else {
            return;
        };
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
        if let Some(dir) = self.blocks_dir {
            Self::prune_block_cache(&dir);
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

    /// The catalog calls this only after checking a public game release.
    pub(crate) fn allow_public_blocks(&self) {
        if let Some(peers) = &self.peers {
            peers.shared.enable();
        }
    }
    async fn mirror(&self, hash: [u8; 32], limit: usize) -> Result<Vec<u8>> {
        for host in MIRRORS {
            for suffix in [".bin", ""] {
                let link = format!("{host}/{}{suffix}", hex::encode(hash));
                let Ok(mut response) = self.http.get(link).send().await else {
                    break;
                };
                if !response.status().is_success() {
                    continue;
                }
                let mut out = Vec::new();
                while let Some(part) = response.chunk().await? {
                    ensure!(out.len() + part.len() <= limit, "Oversized block");
                    out.extend_from_slice(&part);
                }
                if !out.is_empty() && Sha256::digest(&out)[..] == hash {
                    return Ok(out);
                }
            }
        }
        bail!("Game block unavailable")
    }
    pub async fn get(&self, hash: [u8; 32], limit: usize) -> Result<Vec<u8>> {
        ensure!(limit <= 32 * 1024 * 1024 + 64, "Oversized block request");
        if let Some(cached) = self.read_cached_block(hash, limit) {
            self.budget
                .try_update(Ordering::Relaxed, Ordering::Relaxed, |b| {
                    b.checked_sub(cached.len())
                })
                .ok()
                .context("Download budget exceeded")?;
            if let Some(peers) = &self.peers {
                peers.shared.insert_verified(hash, &cached);
            }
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
                b.checked_sub(result.len())
            })
            .ok()
            .context("Download budget exceeded")?;
        self.write_cached_block(hash, &result);
        if let Some(peers) = &self.peers {
            peers.shared.insert_verified(hash, &result);
        }
        Ok(result)
    }

    pub async fn query(&self, filter: Filter) -> Vec<Event> {
        if !events::allowed_filter(&filter) {
            return Vec::new();
        }
        let mut found = Vec::new();
        let relay = async {
            let mut requests = FuturesUnordered::new();
            for url in RELAYS {
                requests.push(query_relay(url, &filter));
            }
            if events::live(&filter) {
                requests.push(query_relay("wss://temp.iris.to", &filter));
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
                    grace = Some(tokio::time::Instant::now() + Duration::from_millis(500));
                }
                found.append(&mut rows);
            }
        };
        let mut received = Vec::new();
        let peers = async {
            let Some(peers) = self.peers.as_ref() else {
                return;
            };
            if peers.connected_peers().await.is_empty() {
                return;
            }
            let Some(client) = peers.pubsub.as_ref() else {
                return;
            };
            let Ok(mut sub) = client.subscribe(vec![filter.clone()]).await else {
                return;
            };
            let _ = timeout(Duration::from_millis(1400), async {
                while let Some(delivery) = sub.recv().await {
                    received.push(delivery.event.into_event());
                    if received.len() >= events::MAX_RESULTS {
                        break;
                    }
                }
            })
            .await;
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
}
