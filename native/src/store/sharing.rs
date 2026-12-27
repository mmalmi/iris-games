//! A terminal memory-only route for authenticated applications on this device.
//! It never forwards misses, stores a key or reads files. The route and its
//! capacity disappear as soon as the explicit store operation finishes.
//!
//! Same-machine peers are classified as `PeerClass::LocalOrLan`: unlimited when
//! idle, gently soft-throttled while a game or multiplayer match is active, and
//! paused immediately when sharing is paused.
use super::bandwidth::{
    ActivityMode, PeerClass, SharePurpose, current_activity_mode, is_sharing_paused, record_upload,
    upload_limit_for,
};
use async_trait::async_trait;
use hashtree_core::{BlobReply, BlobRequest, BlobRoute, Hash, StoreError};
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_BLOCK_BYTES: usize = 4 * 1024 * 1024;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_BLOCKS: usize = 128;
const REQUESTS_PER_SECOND: usize = 256;

#[derive(Default)]
pub(super) struct SharedBlocks(Mutex<Option<Window>>);

struct Window {
    data: BTreeMap<Hash, Vec<u8>>,
    size: usize,
    since: Instant,
    requests: usize,
    sent: usize,
}

impl SharedBlocks {
    pub fn enable(&self) {
        self.0.lock().unwrap().get_or_insert_with(|| Window {
            data: BTreeMap::new(),
            size: 0,
            since: Instant::now(),
            requests: 0,
            sent: 0,
        });
    }

    pub fn insert_verified(&self, hash: Hash, bytes: &[u8]) {
        let mut guard = self.0.lock().unwrap();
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
        let mut guard = self.0.lock().unwrap();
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
}

#[async_trait]
impl BlobRoute for SharedBlocks {
    async fn route(&self, request: BlobRequest) -> Result<BlobReply, StoreError> {
        Ok(self.route_with_policy(request, current_activity_mode(), is_sharing_paused()))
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
