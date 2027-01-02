//! An installed public release can seed exactly the Hashtree blocks fetched
//! for it. Never serve arbitrary cache entries or forward a peer's miss.
//!
//! Upload pacing is tiered per peer class (LAN / verified Friend / Other) and
//! adapts to active gameplay so LAN sharing runs uncapped when idle and
//! soft-throttles during solo or multiplayer matches without letting a slow
//! WAN peer stall a LAN peer.
use super::bandwidth::{
    PeerClassifier, SharePurpose, current_upload_limit, is_sharing_paused, record_upload,
};
use super::{BLOCK_CACHE_MAX_ITEM, Reader, events::PublicGames};
use anyhow::{Result, ensure};
use async_trait::async_trait;
use fips_core::FipsEndpoint;
use hashtree_core::{BlobReply, BlobRequest, BlobRoute, Hash, MemoryStore, StoreError};
use hashtree_fips_transport::{TcpBlobTransport, current_inbound_blob_peer};
use nostr::{Event, Kind};
use nostr_pubsub::{EventBus, EventSource, InMemoryEventBus, VerifiedEvent};
use nostr_pubsub_fips::FipsPubsubClient;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use tokio::{
    sync::{Mutex, Semaphore},
    time::{Instant, sleep_until},
};

const MAX_BLOCKS: usize = 8192; // Two bounded catalog walks (release and package).
const MAX_INDEX: u64 = 2 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
struct Release {
    head: Event,
    blocks: HashSet<Hash>,
}

fn index(root: &Path, id: &str) -> PathBuf {
    root.join("Discovery").join("Releases").join(id)
}

impl Reader {
    pub(crate) fn remember_release(&self, head: &Event, library: &Path, id: &str) -> Result<()> {
        let Some(root) = library.parent() else {
            return Ok(());
        };
        let Some(blocks) = self.public_blocks.lock().unwrap().take() else {
            return Ok(());
        };
        ensure!(
            !blocks.is_empty() && blocks.len() <= MAX_BLOCKS,
            "Invalid release block count"
        );
        let path = index(root, id);
        let folder = path.parent().unwrap();
        std::fs::create_dir_all(folder)?;
        let mut file = tempfile::NamedTempFile::new_in(folder)?;
        file.write_all(&serde_json::to_vec(&Release {
            head: head.clone(),
            blocks: blocks.clone(),
        })?)?;
        file.persist(path)?;
        if let Some(shared) = super::shared_peers_if_running(root) {
            shared.allow_disk_blocks(root.join("Blocks"), blocks);
        }
        Ok(())
    }
}

/// Collect verified public Store release block hashes from `<root>/Discovery/Releases`
/// for LAN / same-machine seeding (never includes private saves, links, or folder imports).
pub(crate) fn load_public_release_blocks(root: &Path) -> HashSet<Hash> {
    const MAX_RELEASE_FILES: usize = 32;
    const MAX_TOTAL_BLOCKS: usize = 16_384;
    let dir = root.join("Discovery").join("Releases");
    let Ok(entries) = std::fs::read_dir(dir) else {
        return HashSet::new();
    };
    let mut out = HashSet::new();
    for entry in entries.flatten().take(MAX_RELEASE_FILES) {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() || meta.len() > MAX_INDEX {
            continue;
        }
        let Ok(file) = std::fs::File::open(&path) else {
            continue;
        };
        let mut raw = Vec::new();
        if file.take(MAX_INDEX).read_to_end(&mut raw).is_err() {
            continue;
        }
        let Ok(release) = serde_json::from_slice::<Release>(&raw) else {
            continue;
        };
        if release.head.kind != Kind::from(32267)
            || release.blocks.len() > MAX_BLOCKS
            || release.head.verify().is_err()
        {
            continue;
        }
        for hash in release.blocks {
            if out.len() >= MAX_TOTAL_BLOCKS {
                return out;
            }
            out.insert(hash);
        }
    }
    out
}

pub(crate) async fn serve(
    root: &Path,
    id: &str,
    game_key: &str,
    endpoint: Arc<FipsEndpoint>,
    feed: Option<&FipsPubsubClient>,
) -> Result<Option<Arc<TcpBlobTransport>>> {
    let path = index(root, id);
    if !path.is_file() || crate::settings::Preferences::load(root)?.disable_peers {
        return Ok(None);
    }
    let file = std::fs::File::open(path)?;
    ensure!(
        file.metadata()?.len() <= MAX_INDEX,
        "Release index too large"
    );
    let mut data = Vec::new();
    file.take(MAX_INDEX).read_to_end(&mut data)?;
    let Release { head, mut blocks } = serde_json::from_slice(&data)?;
    let name = crate::net::announce::single_tag(&head, "d").unwrap_or_default();
    ensure!(
        head.kind == Kind::from(32267)
            && game_key == format!("{}/{name}", head.pubkey.to_hex())
            && blocks.len() <= MAX_BLOCKS,
        "Mismatched public release"
    );
    // Also allow seeding the host's explicitly published public blobs (e.g. profile picture).
    blocks.extend(super::blobs::load_public_blobs(root));
    let source = Arc::new(InMemoryEventBus::with_policy(Arc::new(PublicGames)));
    let report = source
        .publish(
            VerifiedEvent::try_from(head)?,
            EventSource::local_index("games"),
        )
        .await?;
    ensure!(report.accepted, "Release is not public");
    let now = Instant::now();
    let route = Arc::new(ReleaseBlocks {
        dir: root.join("Blocks"),
        blocks,
        classifier: PeerClassifier::new(Arc::downgrade(&endpoint)),
        reads: Semaphore::new(12),
        next_send: [Mutex::new(now), Mutex::new(now), Mutex::new(now)],
    });
    let transport = Arc::new(
        TcpBlobTransport::bind_route(endpoint, Arc::new(MemoryStore::new()), route).await?,
    );
    if let Some(feed) = feed {
        feed.set_replay_source(Some(source))?;
    }
    Ok(Some(transport))
}

struct ReleaseBlocks {
    dir: PathBuf,
    blocks: HashSet<Hash>,
    classifier: PeerClassifier,
    reads: Semaphore,
    /// Independent pacing schedules per `PeerClass` so a throttled WAN peer never stalls LAN.
    next_send: [Mutex<Instant>; 3],
}

#[async_trait]
impl BlobRoute for ReleaseBlocks {
    async fn route(&self, request: BlobRequest) -> Result<BlobReply, StoreError> {
        if is_sharing_paused() {
            return Ok(BlobReply::NoResult);
        }
        let hash = request.hash;
        if !self.blocks.contains(&hash) {
            return Ok(BlobReply::NoResult);
        }
        let class = self.classifier.classify(current_inbound_blob_peer()).await;
        let limit = current_upload_limit(class, SharePurpose::HostedRelease);
        if limit == Some(0) {
            return Ok(BlobReply::NoResult);
        }
        let Ok(_permit) = self.reads.try_acquire() else {
            return Ok(BlobReply::NoResult);
        };
        let dir = self.dir.clone();
        let data = tokio::task::spawn_blocking(move || {
            super::cached_block(&dir, hash, BLOCK_CACHE_MAX_ITEM)
        })
        .await;
        let bytes = data.ok().flatten();
        let size = bytes.as_ref().map_or(0, Vec::len);

        // Pace per peer class. Unlimited LAN/Friend hits return immediately without
        // artificial per-block sleep; misses and throttled classes remain paced.
        match limit {
            Some(bps) if bps > 0 => {
                let mut next = self.next_send[class.index()].lock().await;
                sleep_until(*next).await;
                let cost = Duration::from_secs_f64(size as f64 / bps as f64);
                let floor = if size == 0 {
                    Duration::from_millis(5)
                } else {
                    Duration::from_millis(2)
                };
                *next = Instant::now() + cost.max(floor);
            }
            None if size == 0 => {
                let mut next = self.next_send[class.index()].lock().await;
                sleep_until(*next).await;
                *next = Instant::now() + Duration::from_millis(2);
            }
            _ => {}
        }

        if let Some(bytes) = bytes {
            record_upload(class, bytes.len());
            Ok(BlobReply::Data(bytes))
        } else {
            Ok(BlobReply::NoResult)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::bandwidth::set_sharing_paused;
    use hashtree_core::sha256;

    #[tokio::test]
    async fn only_share_intact_blocks_from_the_selected_public_release() {
        let root = tempfile::tempdir().unwrap();
        let allowed = sha256(b"public");
        let private = sha256(b"other");
        let put = |hash: Hash, bytes: &[u8]| {
            let id = hex::encode(hash);
            let dir = root.path().join(&id[..2]);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(id), bytes).unwrap();
        };
        let now = Instant::now();
        let route = ReleaseBlocks {
            dir: root.path().to_owned(),
            blocks: HashSet::from([allowed]),
            classifier: PeerClassifier::new(std::sync::Weak::new()),
            reads: Semaphore::new(12),
            next_send: [Mutex::new(now), Mutex::new(now), Mutex::new(now)],
        };
        let get = |hash| route.route(BlobRequest { hash, htl: 4 });
        set_sharing_paused(false);
        put(private, b"other");
        assert_eq!(get(private).await.unwrap(), BlobReply::NoResult);
        put(allowed, b"wrong");
        assert_eq!(get(allowed).await.unwrap(), BlobReply::NoResult);
        put(allowed, b"public");
        assert_eq!(
            get(allowed).await.unwrap(),
            BlobReply::Data(b"public".to_vec())
        );

        // Pausing sharing immediately suppresses release block replies.
        set_sharing_paused(true);
        assert_eq!(get(allowed).await.unwrap(), BlobReply::NoResult);
        set_sharing_paused(false);

        // Recorded public profile blobs are included in the local P2P seeding allowlist.
        let pic = b"\x89PNG\r\n\x1a\nprofile-pic";
        let pic_hash = sha256(pic);
        super::super::blobs::record_public_blobs(root.path(), &[pic_hash]);
        assert!(super::super::blobs::load_public_blobs(root.path()).contains(&pic_hash));
        assert!(!super::super::blobs::load_public_blobs(root.path()).contains(&private));
    }
}
