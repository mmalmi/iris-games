//! A terminal memory-only route for authenticated applications on this device.
//! It never forwards misses, stores a key or reads files. The route and its
//! capacity disappear as soon as the explicit store operation finishes.
use async_trait::async_trait;
use hashtree_core::{BlobReply, BlobRequest, BlobRoute, Hash, StoreError};
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const BYTES_PER_SECOND: usize = 384 * 1024;
const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_BLOCKS: usize = 64;
const REQUESTS_PER_SECOND: usize = 20;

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
        if bytes.len() <= BYTES_PER_SECOND
            && window.size + bytes.len() <= MAX_BYTES
            && window.data.len() < MAX_BLOCKS
            && !window.data.contains_key(&hash)
        {
            window.size += bytes.len();
            window.data.insert(hash, bytes.to_vec());
        }
    }
}

#[async_trait]
impl BlobRoute for SharedBlocks {
    async fn route(&self, request: BlobRequest) -> Result<BlobReply, StoreError> {
        let mut guard = self.0.lock().unwrap();
        let Some(window) = guard.as_mut() else {
            return Ok(BlobReply::NoResult);
        };
        if window.since.elapsed() >= Duration::from_secs(1) {
            window.since = Instant::now();
            window.sent = 0;
            window.requests = 0;
        }
        if window.requests >= REQUESTS_PER_SECOND {
            return Ok(BlobReply::NoResult);
        }
        window.requests += 1;
        if let Some(data) = window.data.get(&request.hash)
            && window.sent + data.len() <= BYTES_PER_SECOND
        {
            window.sent += data.len();
            return Ok(BlobReply::Data(data.clone()));
        }
        Ok(BlobReply::NoResult)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn explicit_public_reads_only_and_upload_cap() {
        let route = SharedBlocks::default();
        let bytes = vec![47; BYTES_PER_SECOND];
        let hash = hashtree_core::sha256(&bytes);
        let req = BlobRequest { hash, htl: 1 };
        route.insert_verified(hash, &bytes);
        route.enable();
        assert_eq!(route.route(req).await.unwrap(), BlobReply::NoResult);
        route.insert_verified(hash, &bytes);
        assert_eq!(route.route(req).await.unwrap(), BlobReply::Data(bytes));
        assert_eq!(route.route(req).await.unwrap(), BlobReply::NoResult);
    }
}
