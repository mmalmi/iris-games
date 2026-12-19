//! An installed public release can seed exactly the Hashtree blocks fetched
//! for it. Never serve arbitrary cache entries or forward a peer's miss.
use super::{BLOCK_CACHE_MAX_ITEM, Reader, events::PublicGames};
use anyhow::{Result, ensure};
use async_trait::async_trait;
use fips_core::FipsEndpoint;
use hashtree_core::{BlobReply, BlobRequest, BlobRoute, Hash, MemoryStore, StoreError};
use hashtree_fips_transport::TcpBlobTransport;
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
const MAX_UPLOAD_PER_SECOND: usize = 8 * 1024 * 1024;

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
            blocks,
        })?)?;
        file.persist(path)?;
        Ok(())
    }
}

pub(crate) async fn serve(
    root: &Path,
    id: &str,
    game_key: &str,
    endpoint: Arc<FipsEndpoint>,
    feed: &FipsPubsubClient,
) -> Result<Option<TcpBlobTransport>> {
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
    let Release { head, blocks } = serde_json::from_slice(&data)?;
    let name = crate::net::announce::single_tag(&head, "d").unwrap_or_default();
    ensure!(
        head.kind == Kind::from(32267)
            && game_key == format!("{}/{name}", head.pubkey.to_hex())
            && blocks.len() <= MAX_BLOCKS,
        "Mismatched public release"
    );
    let source = Arc::new(InMemoryEventBus::with_policy(Arc::new(PublicGames)));
    let report = source
        .publish(
            VerifiedEvent::try_from(head)?,
            EventSource::local_index("games"),
        )
        .await?;
    ensure!(report.accepted, "Release is not public");
    let route = Arc::new(ReleaseBlocks {
        dir: root.join("Blocks"),
        blocks,
        reads: Semaphore::new(8),
        next_send: Mutex::new(Instant::now()),
    });
    let transport =
        TcpBlobTransport::bind_route(endpoint, Arc::new(MemoryStore::new()), route).await?;
    feed.set_replay_source(Some(source))?;
    Ok(Some(transport))
}

struct ReleaseBlocks {
    dir: PathBuf,
    blocks: HashSet<Hash>,
    reads: Semaphore,
    next_send: Mutex<Instant>,
}

#[async_trait]
impl BlobRoute for ReleaseBlocks {
    async fn route(&self, request: BlobRequest) -> Result<BlobReply, StoreError> {
        let hash = request.hash;
        if !self.blocks.contains(&hash) {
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
        // Pace replies instead of dropping a valid request halfway through
        // a pack. Bound request rate even for tiny or evicted blocks.
        let mut next = self.next_send.lock().await;
        sleep_until(*next).await;
        let size = data
            .as_ref()
            .ok()
            .and_then(|b| b.as_ref())
            .map_or(0, Vec::len);
        let cost = Duration::from_secs_f64(size as f64 / MAX_UPLOAD_PER_SECOND as f64);
        *next = Instant::now() + cost.max(Duration::from_millis(5));
        Ok(match data {
            Ok(Some(bytes)) => BlobReply::Data(bytes),
            _ => BlobReply::NoResult,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
        let route = ReleaseBlocks {
            dir: root.path().to_owned(),
            blocks: HashSet::from([allowed]),
            reads: Semaphore::new(8),
            next_send: Mutex::new(Instant::now()),
        };
        let get = |hash| route.route(BlobRequest { hash, htl: 4 });
        put(private, b"other");
        assert_eq!(get(private).await.unwrap(), BlobReply::NoResult);
        put(allowed, b"wrong");
        assert_eq!(get(allowed).await.unwrap(), BlobReply::NoResult);
        put(allowed, b"public");
        assert_eq!(
            get(allowed).await.unwrap(),
            BlobReply::Data(b"public".to_vec())
        );
    }
}
