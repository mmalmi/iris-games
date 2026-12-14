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
use std::path::Path;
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
    async fn fetch(&self, hash: [u8; 32]) -> Option<Vec<u8>> {
        let mut queries = FuturesUnordered::new();
        for p in self
            .endpoint
            .peers()
            .await
            .ok()?
            .into_iter()
            .filter(|p| p.connected)
            .take(4)
        {
            queries.push(self.blobs.fetch_from_peer(&hash, p.identity));
        }
        while let Some(response) = queries.next().await {
            if let Ok(Some(bytes)) = response {
                return Some(bytes);
            }
        }
        None
    }
}

pub struct Reader {
    peers: Option<Peers>,
    cache: Option<Arc<FileEventBus>>,
    http: reqwest::Client,
    budget: AtomicUsize,
    pub hits: AtomicUsize,
}
impl Reader {
    pub async fn new() -> Result<Self> {
        Self::start(None, true).await
    }

    pub async fn open(root: &Path, use_peers: bool) -> Result<Self> {
        // A locked or damaged optional cache must not break reading a game.
        Self::start(events::open(root).await.ok(), use_peers).await
    }

    async fn start(cache: Option<Arc<FileEventBus>>, use_peers: bool) -> Result<Self> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(8))
            .build()?;
        let peers = if use_peers {
            timeout(Duration::from_secs(3), Peers::start(cache.clone()))
                .await
                .ok()
                .and_then(Result::ok)
        } else {
            None
        };
        Ok(Self {
            peers,
            cache,
            http,
            // One pinned read plus its catalog retry, including tree overhead.
            budget: AtomicUsize::new(2 * (crate::package::MAX_TOTAL + 32 * 1024 * 1024)),
            hits: AtomicUsize::new(0),
        })
    }
    pub async fn close(self) {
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
        let download = self.mirror(hash, limit);
        tokio::pin!(download);
        let result = if let Some(peers) = &self.peers {
            let direct = async {
                if let Some(data) = peers.fetch(hash).await {
                    return Some(data);
                }
                tokio::time::sleep(Duration::from_millis(300)).await;
                peers.fetch(hash).await
            };
            let direct = timeout(Duration::from_secs(3), direct);
            tokio::pin!(direct);
            let http = async {
                tokio::time::sleep(Duration::from_millis(140)).await;
                download.await
            };
            tokio::pin!(http);
            tokio::select! {
                bytes=&mut direct=> match bytes {
                    Ok(Some(data))=>{self.hits.fetch_add(1,Ordering::Relaxed);data}
                    _=>http.await?,
                },
                resp=&mut http=>match resp{
                    Ok(data)=>data,
                    Err(error)=>match direct.await{
                        Ok(Some(data))=>{self.hits.fetch_add(1,Ordering::Relaxed);data}
                        _=>return Err(error)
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
            while let Some(mut rows) = requests.next().await {
                found.append(&mut rows);
            }
        };
        let mut received = Vec::new();
        let peers = async {
            let Some(client) = self.peers.as_ref().and_then(|p| p.pubsub.as_ref()) else {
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
}
