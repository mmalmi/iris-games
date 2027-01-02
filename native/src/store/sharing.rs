//! A terminal route for same-machine and verified LAN peers (`PeerClass::LocalOrLan`).
//! It never forwards misses, serves only explicitly allowed public blocks (in-memory
//! verified reads plus indexed public store releases / public blobs on disk), and
//! rejects non-LAN peers.
//!
//! Local and LAN peers are unlimited when idle, gently soft-throttled while a game or
//! multiplayer match is active, and paused immediately when sharing is paused.
use super::bandwidth::{
    ActivityMode, PeerClass, PeerClassifier, SharePurpose, current_activity_mode,
    is_sharing_paused, record_upload, upload_limit_for,
};
use async_trait::async_trait;
use fips_core::FipsEndpoint;
use hashtree_core::{BlobReply, BlobRequest, BlobRoute, Hash, StoreError};
use hashtree_fips_transport::current_inbound_blob_peer;
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_BLOCK_BYTES: usize = 4 * 1024 * 1024;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_BLOCKS: usize = 128;
const MAX_DISK_BLOCKS: usize = 16_384;
const REQUESTS_PER_SECOND: usize = 256;

#[derive(Default)]
pub(super) struct SharedBlocks {
    state: Mutex<Option<Window>>,
    classifier: Option<PeerClassifier>,
}

struct Window {
    data: BTreeMap<Hash, Vec<u8>>,
    disk_dir: Option<PathBuf>,
    disk_allowed: HashSet<Hash>,
    size: usize,
    since: Instant,
    requests: usize,
    sent: usize,
}

impl Window {
    fn new() -> Self {
        Self {
            data: BTreeMap::new(),
            disk_dir: None,
            disk_allowed: HashSet::new(),
            size: 0,
            since: Instant::now(),
            requests: 0,
            sent: 0,
        }
    }
}

impl SharedBlocks {
    pub fn with_endpoint(endpoint: &Arc<FipsEndpoint>) -> Self {
        Self {
            state: Mutex::new(None),
            classifier: Some(PeerClassifier::new(Arc::downgrade(endpoint))),
        }
    }

    pub fn enable(&self) {
        self.state.lock().unwrap().get_or_insert_with(Window::new);
    }

    pub fn insert_verified(&self, hash: Hash, bytes: &[u8]) {
        let mut guard = self.state.lock().unwrap();
        let Some(window) = guard.as_mut() else { return };
        if !bytes.is_empty()
            && bytes.len() <= MAX_BLOCK_BYTES
            && window.size + bytes.len() <= MAX_BYTES
            && window.data.len() < MAX_BLOCKS
            && !window.data.contains_key(&hash)
        {
            window.size += bytes.len();
            window.data.insert(hash, bytes.to_vec());
        }
    }

    /// Allow serving verified public release / public-blob hashes already on disk in `blocks_dir`.
    pub fn allow_disk_blocks(&self, blocks_dir: PathBuf, hashes: impl IntoIterator<Item = Hash>) {
        let mut guard = self.state.lock().unwrap();
        let window = guard.get_or_insert_with(Window::new);
        window.disk_dir = Some(blocks_dir);
        for hash in hashes {
            if window.disk_allowed.len() >= MAX_DISK_BLOCKS {
                break;
            }
            window.disk_allowed.insert(hash);
        }
    }

    fn route_with_policy(
        &self,
        request: BlobRequest,
        mode: ActivityMode,
        paused: bool,
    ) -> BlobReply {
        let limit = upload_limit_for(
            PeerClass::LocalOrLan,
            mode,
            SharePurpose::Background,
            cfg!(target_os = "android"),
            paused,
        );
        if limit == Some(0) {
            return BlobReply::NoResult;
        }
        let mut guard = self.state.lock().unwrap();
        let Some(window) = guard.as_mut() else {
            return BlobReply::NoResult;
        };
        if window.since.elapsed() >= Duration::from_secs(1) {
            window.since = Instant::now();
            window.sent = 0;
            window.requests = 0;
        }
        if window.requests >= REQUESTS_PER_SECOND {
            return BlobReply::NoResult;
        }
        window.requests += 1;
        let Some(data) = window.data.get(&request.hash) else {
            return BlobReply::NoResult;
        };
        if let Some(cap) = limit
            && window.sent > 0
            && window.sent.saturating_add(data.len()) > cap
        {
            return BlobReply::NoResult;
        }
        window.sent = window.sent.saturating_add(data.len());
        let out = data.clone();
        drop(guard);
        record_upload(PeerClass::LocalOrLan, out.len());
        BlobReply::Data(out)
    }

    async fn route_async(&self, request: BlobRequest) -> BlobReply {
        if let Some(classifier) = &self.classifier {
            let class = classifier.classify(current_inbound_blob_peer()).await;
            if class != PeerClass::LocalOrLan {
                return BlobReply::NoResult;
            }
        }
        let mode = current_activity_mode();
        let paused = is_sharing_paused();
        let limit = upload_limit_for(
            PeerClass::LocalOrLan,
            mode,
            SharePurpose::Background,
            cfg!(target_os = "android"),
            paused,
        );
        if limit == Some(0) {
            return BlobReply::NoResult;
        }
        let disk_lookup = {
            let mut guard = self.state.lock().unwrap();
            let Some(window) = guard.as_mut() else {
                return BlobReply::NoResult;
            };
            if window.since.elapsed() >= Duration::from_secs(1) {
                window.since = Instant::now();
                window.sent = 0;
                window.requests = 0;
            }
            if window.requests >= REQUESTS_PER_SECOND {
                return BlobReply::NoResult;
            }
            window.requests += 1;
            if let Some(data) = window.data.get(&request.hash) {
                if let Some(cap) = limit
                    && window.sent > 0
                    && window.sent.saturating_add(data.len()) > cap
                {
                    return BlobReply::NoResult;
                }
                window.sent = window.sent.saturating_add(data.len());
                let out = data.clone();
                drop(guard);
                record_upload(PeerClass::LocalOrLan, out.len());
                return BlobReply::Data(out);
            }
            if window.disk_allowed.contains(&request.hash) {
                window.disk_dir.clone()
            } else {
                None
            }
        };
        let Some(dir) = disk_lookup else {
            return BlobReply::NoResult;
        };
        let hash = request.hash;
        let Ok(Some(bytes)) =
            tokio::task::spawn_blocking(move || super::cached_block(&dir, hash, MAX_BLOCK_BYTES))
                .await
        else {
            return BlobReply::NoResult;
        };
        {
            let mut guard = self.state.lock().unwrap();
            let Some(window) = guard.as_mut() else {
                return BlobReply::NoResult;
            };
            if let Some(cap) = limit
                && window.sent > 0
                && window.sent.saturating_add(bytes.len()) > cap
            {
                return BlobReply::NoResult;
            }
            window.sent = window.sent.saturating_add(bytes.len());
        }
        record_upload(PeerClass::LocalOrLan, bytes.len());
        BlobReply::Data(bytes)
    }
}

#[async_trait]
impl BlobRoute for SharedBlocks {
    async fn route(&self, request: BlobRequest) -> Result<BlobReply, StoreError> {
        Ok(self.route_async(request).await)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::bandwidth::MULTIPLAYER_LAN_BYTES_PER_SEC;

    #[test]
    fn explicit_public_reads_only_unlimited_when_idle_and_soft_throttled_in_game() {
        let route = SharedBlocks::default();
        let bytes = vec![47; 2 * 1024 * 1024];
        let hash = hashtree_core::sha256(&bytes);
        let req = BlobRequest { hash, htl: 1 };

        // Disabled until explicitly enabled.
        route.insert_verified(hash, &bytes);
        route.enable();
        assert_eq!(
            route.route_with_policy(req, ActivityMode::Idle, false),
            BlobReply::NoResult
        );

        // Enabled + idle: same-machine local sharing is unlimited (multiple 2 MiB reads succeed).
        route.insert_verified(hash, &bytes);
        for _ in 0..4 {
            assert_eq!(
                route.route_with_policy(req, ActivityMode::Idle, false),
                BlobReply::Data(bytes.clone())
            );
        }

        // Paused: immediately denies reads.
        assert_eq!(
            route.route_with_policy(req, ActivityMode::Idle, true),
            BlobReply::NoResult
        );

        // Multiplayer: soft-throttled to MULTIPLAYER_LAN_BYTES_PER_SEC (4 MiB/s).
        let route_mp = SharedBlocks::default();
        route_mp.enable();
        let chunk = vec![9; MULTIPLAYER_LAN_BYTES_PER_SEC];
        let chunk_hash = hashtree_core::sha256(&chunk);
        route_mp.insert_verified(chunk_hash, &chunk);
        let mp_req = BlobRequest {
            hash: chunk_hash,
            htl: 1,
        };
        assert_eq!(
            route_mp.route_with_policy(mp_req, ActivityMode::Multiplayer, false),
            BlobReply::Data(chunk)
        );
        assert_eq!(
            route_mp.route_with_policy(mp_req, ActivityMode::Multiplayer, false),
            BlobReply::NoResult
        );
    }
}
