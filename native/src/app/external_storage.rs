//! Off-thread external content-addressed Hashtree reads (`IO_OP_STORAGE_READ = 3`).
//! Matches web `src/sandbox/host-io.ts`: fetches and verifies blocks via `store::Reader`,
//! decrypts 32-byte legacy CHK or 33-byte `chk-v1` objects, returns raw blobs and Dir/Fanout
//! nodes directly in 1 fetch, and serves byte ranges from chunked files with a 16-block cap.
use crate::{settings::Preferences, store::Reader};
use anyhow::{Context, Result};
use async_trait::async_trait;
use hashtree_core::{
    Cid, Hash, HashTree, HashTreeConfig, LinkType, ObjectKey, Store, StoreError, decrypt_object,
    sha256, try_decode_tree_node,
};
use nostr::PublicKey;
use std::{
    collections::VecDeque,
    future::Future,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    sync::{Semaphore, mpsc},
    time::timeout,
};

const MAX_IN_FLIGHT: usize = 16;
const SINGLE_BLOCK_LIMIT: usize = 2 * 1024 * 1024;
const MAX_CHILD_LOOKUPS: usize = 16;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const MEM_CACHE_BLOCKS: usize = 8;

const IO_STATUS_OK: u16 = 0;
const IO_STATUS_NOT_FOUND: u16 = 1;
const IO_STATUS_ERROR: u16 = 5;

pub(super) struct Request {
    pub id: u32,
    pub op: u16,
    pub hash: [u8; 32],
    pub key: Vec<u8>,
    pub offset: u64,
    pub len: usize,
}

pub(super) struct Reply {
    pub id: u32,
    pub op: u16,
    pub status: u16,
    pub data: Vec<u8>,
}

struct Worker {
    tx: mpsc::Sender<Request>,
    rx: mpsc::Receiver<Reply>,
    pending: usize,
}

#[derive(Default)]
pub(super) struct ExternalStorage(Option<Worker>);

impl ExternalStorage {
    pub fn request(&mut self, root: PathBuf, author: Option<PublicKey>, request: Request) -> bool {
        if self.0.is_none() {
            let (tx, mut requests) = mpsc::channel::<Request>(MAX_IN_FLIGHT);
            let (replies, rx) = mpsc::channel(MAX_IN_FLIGHT * 2);
            let spawn = std::thread::Builder::new()
                .name("iris-ext-storage".into())
                .spawn(move || {
                    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                    else {
                        requests.close();
                        while let Some(req) = requests.blocking_recv() {
                            if replies
                                .blocking_send(Reply {
                                    id: req.id,
                                    op: req.op,
                                    status: IO_STATUS_ERROR,
                                    data: Vec::new(),
                                })
                                .is_err()
                            {
                                break;
                            }
                        }
                        return;
                    };
                    rt.block_on(run(root, author, requests, replies));
                });
            if spawn.is_err() {
                return false;
            }
            self.0 = Some(Worker { tx, rx, pending: 0 });
        }
        let worker = self.0.as_mut().unwrap();
        if worker.pending >= MAX_IN_FLIGHT || worker.tx.try_send(request).is_err() {
            return false;
        }
        worker.pending += 1;
        true
    }

    pub fn busy(&self) -> bool {
        self.0.as_ref().is_some_and(|w| w.pending != 0)
    }

    pub fn poll(&mut self) -> Option<Reply> {
        let worker = self.0.as_mut()?;
        let reply = worker.rx.try_recv().ok()?;
        worker.pending = worker.pending.saturating_sub(1);
        Some(reply)
    }
}

#[derive(Default)]
struct RecentBlocks(Mutex<VecDeque<([u8; 32], Arc<Vec<u8>>)>>);

impl RecentBlocks {
    fn get(&self, hash: &[u8; 32]) -> Option<Arc<Vec<u8>>> {
        let mut guard = self.0.lock().unwrap();
        let pos = guard.iter().position(|(h, _)| h == hash)?;
        let entry = guard.remove(pos)?;
        let out = Arc::clone(&entry.1);
        guard.push_back(entry);
        Some(out)
    }

    fn insert(&self, hash: [u8; 32], data: Arc<Vec<u8>>) {
        let mut guard = self.0.lock().unwrap();
        if let Some(pos) = guard.iter().position(|(h, _)| *h == hash) {
            guard.remove(pos);
        } else if guard.len() >= MEM_CACHE_BLOCKS {
            guard.pop_front();
        }
        guard.push_back((hash, data));
    }
}

struct ReadOnlyBlockStore<R, F>
where
    R: Fn([u8; 32], usize) -> F + Send + Sync + 'static,
    F: Future<Output = Result<Vec<u8>>> + Send + 'static,
{
    root_hash: [u8; 32],
    root_raw: Vec<u8>,
    remaining_lookups: AtomicUsize,
    read_block: R,
}

#[async_trait]
impl<R, F> Store for ReadOnlyBlockStore<R, F>
where
    R: Fn([u8; 32], usize) -> F + Send + Sync + 'static,
    F: Future<Output = Result<Vec<u8>>> + Send + 'static,
{
    async fn put(&self, _hash: Hash, _data: Vec<u8>) -> std::result::Result<bool, StoreError> {
        Err(StoreError::Other("Read-only storage.".into()))
    }

    async fn get(&self, hash: &Hash) -> std::result::Result<Option<Vec<u8>>, StoreError> {
        if *hash == self.root_hash {
            return Ok(Some(self.root_raw.clone()));
        }
        let prev = self
            .remaining_lookups
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_sub(1));
        if prev.is_err() {
            return Err(StoreError::Other("Too many blocks.".into()));
        }
        let raw = (self.read_block)(*hash, SINGLE_BLOCK_LIMIT + 64)
            .await
            .map_err(|e| StoreError::Other(e.to_string()))?;
        if sha256(&raw) != *hash {
            return Err(StoreError::Other("Corrupt block.".into()));
        }
        Ok(Some(raw))
    }

    async fn has(&self, _hash: &Hash) -> std::result::Result<bool, StoreError> {
        Err(StoreError::Other("Read-only storage.".into()))
    }

    async fn delete(&self, _hash: &Hash) -> std::result::Result<bool, StoreError> {
        Err(StoreError::Other("Read-only storage.".into()))
    }
}

pub(crate) async fn read_external_range<R, F>(
    hash: [u8; 32],
    key: &[u8],
    offset: u64,
    len: usize,
    read_block: R,
) -> Result<Option<Vec<u8>>>
where
    R: Fn([u8; 32], usize) -> F + Clone + Send + Sync + 'static,
    F: Future<Output = Result<Vec<u8>>> + Send + 'static,
{
    let has_key = !key.iter().all(|&b| b == 0);
    let obj_key = if has_key {
        Some(ObjectKey::from_bytes(key).context("Invalid object key")?)
    } else {
        None
    };

    let root_raw = read_block(hash, SINGLE_BLOCK_LIMIT + 64).await?;
    anyhow::ensure!(sha256(&root_raw) == hash, "Corrupt block.");

    let root_plain = match obj_key {
        Some(k) => match decrypt_object(&root_raw, &k) {
            Ok(plain) => plain,
            Err(err) => {
                if key.len() == 32 && try_decode_tree_node(&root_raw).is_some() {
                    root_raw.clone()
                } else {
                    return Err(err.into());
                }
            }
        },
        None => root_raw.clone(),
    };

    let root_node = if obj_key.is_some_and(|k| k.mode().is_compressed()) {
        None
    } else {
        try_decode_tree_node(&root_plain)
    };

    if root_node
        .as_ref()
        .is_none_or(|n| matches!(n.node_type, LinkType::Dir | LinkType::Fanout))
    {
        let start = usize::try_from(offset).unwrap_or(root_plain.len());
        let slice = if start < root_plain.len() {
            root_plain[start..root_plain.len().min(start.saturating_add(len))].to_vec()
        } else {
            Vec::new()
        };
        return Ok(Some(slice));
    }

    let store = Arc::new(ReadOnlyBlockStore {
        root_hash: hash,
        root_raw,
        remaining_lookups: AtomicUsize::new(MAX_CHILD_LOOKUPS),
        read_block,
    });
    let tree = HashTree::new(HashTreeConfig::new(store));
    let cid = Cid { hash, key: obj_key };
    let end = offset.checked_add(len as u64);
    let data = tree.read_file_range_cid(&cid, offset, end).await?;
    Ok(data)
}

async fn open_reader(root: PathBuf, author: Option<PublicKey>) -> Result<Reader> {
    let prefs = Preferences::load(&root).unwrap_or_default();
    let reader = Reader::open(&root.join("Discovery"), !prefs.disable_peers).await?;
    if let Some(key) = author {
        reader.load_author_blossom_servers(key).await;
    }
    Ok(reader)
}

async fn run(
    root: PathBuf,
    author: Option<PublicKey>,
    mut requests: mpsc::Receiver<Request>,
    replies: mpsc::Sender<Reply>,
) {
    let reader = open_reader(root, author).await.ok().map(Arc::new);
    let recent = Arc::new(RecentBlocks::default());
    let sem = Arc::new(Semaphore::new(MAX_IN_FLIGHT));
    let serve = async {
        while let Some(req) = requests.recv().await {
            let Ok(permit) = Arc::clone(&sem).acquire_owned().await else {
                break;
            };
            let reader = reader.clone();
            let recent = Arc::clone(&recent);
            let replies = replies.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let (status, data) = match reader {
                    Some(reader) => {
                        let res = timeout(REQUEST_TIMEOUT, async move {
                            let read_block = move |hash: [u8; 32], limit: usize| {
                                let reader = Arc::clone(&reader);
                                let recent = Arc::clone(&recent);
                                async move {
                                    if let Some(hit) = recent.get(&hash)
                                        && hit.len() <= limit
                                    {
                                        return Ok((*hit).clone());
                                    }
                                    let bytes = reader.get(hash, limit).await?;
                                    recent.insert(hash, Arc::new(bytes.clone()));
                                    Ok(bytes)
                                }
                            };
                            read_external_range(req.hash, &req.key, req.offset, req.len, read_block)
                                .await
                        })
                        .await;
                        match res {
                            Ok(Ok(Some(bytes))) => (IO_STATUS_OK, bytes),
                            Ok(Ok(None)) => (IO_STATUS_NOT_FOUND, Vec::new()),
                            Ok(Err(_)) | Err(_) => (IO_STATUS_ERROR, Vec::new()),
                        }
                    }
                    None => (IO_STATUS_ERROR, Vec::new()),
                };
                let _ = replies
                    .send(Reply {
                        id: req.id,
                        op: req.op,
                        status,
                        data,
                    })
                    .await;
            });
        }
    };
    tokio::select! {
        _ = serve => (),
        _ = replies.closed() => (),
    }
    if let Some(reader) = reader.and_then(|arc| Arc::try_unwrap(arc).ok()) {
        let _ = timeout(Duration::from_secs(2), reader.close()).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hashtree_core::{
        DirEntry, EncryptionMode, MemoryStore, encode_and_hash, encrypt_object,
    };
    use std::collections::HashMap;

    #[tokio::test]
    async fn reads_dir_node_in_one_fetch_and_chunked_file_ranges() -> Result<()> {
        // 1. Encrypted 32-byte legacy CHK Dir node returns raw decrypted MessagePack in 1 fetch.
        let child_hash = sha256(b"child-not-fetched");
        let dir_node = hashtree_core::TreeNode::dir(vec![
            hashtree_core::Link::new(child_hash)
                .with_name("p:helsinki:8689032:place:1")
                .with_link_type(LinkType::Blob),
        ]);
        let (dir_plain, _) = encode_and_hash(&dir_node)?;
        let (dir_cipher, legacy_key) = encrypt_object(&dir_plain, EncryptionMode::LegacyChk)?;
        let dir_hash = sha256(&dir_cipher);

        let blocks = Arc::new(HashMap::from([(dir_hash, dir_cipher)]));
        let fetches = Arc::new(AtomicUsize::new(0));
        let b1 = Arc::clone(&blocks);
        let f1 = Arc::clone(&fetches);
        let got = read_external_range(dir_hash, legacy_key.as_bytes(), 0, 240 * 1024, move |h, _| {
            let b = Arc::clone(&b1);
            let f = Arc::clone(&f1);
            async move {
                f.fetch_add(1, Ordering::Relaxed);
                b.get(&h).cloned().context("missing block")
            }
        })
        .await?
        .expect("dir node bytes");
        assert_eq!(got, dir_plain);
        assert_eq!(fetches.load(Ordering::Relaxed), 1, "Dir node must not traverse children");

        // 2. Encrypted chk-v1 chunked multi-block file serves arbitrary byte range.
        let mem = Arc::new(MemoryStore::new());
        let tree = HashTree::new(HashTreeConfig::new(Arc::clone(&mem)).with_chunk_size(1024));
        let payload: Vec<u8> = (0u8..=255).cycle().take(5000).collect();
        let (file_cid, _) = tree.put_file(&payload).await?;
        let key_bytes = file_cid.key.expect("encrypted chk-v1").as_bytes().to_vec();

        let mem_ref = Arc::clone(&mem);
        let slice = read_external_range(file_cid.hash, &key_bytes, 1500, 1200, move |h, _| {
            let m = Arc::clone(&mem_ref);
            async move { m.get(&h).await?.context("missing chunk") }
        })
        .await?
        .expect("chunked file range");
        assert_eq!(slice, payload[1500..2700]);

        // 3. Unencrypted raw blob range read.
        let raw = b"hello helsinki world".to_vec();
        let raw_hash = sha256(&raw);
        let raw_clone = raw.clone();
        let raw_slice = read_external_range(raw_hash, &[0u8; 32], 6, 8, move |h, _| {
            let data = raw_clone.clone();
            async move {
                anyhow::ensure!(h == raw_hash);
                Ok(data)
            }
        })
        .await?
        .expect("raw range");
        assert_eq!(raw_slice, b"helsinki");

        // 4. Corrupt block hash is rejected.
        let bad = read_external_range(raw_hash, &[0u8; 32], 0, 8, move |_, _| async move {
            Ok(b"tampered".to_vec())
        })
        .await;
        assert!(bad.is_err());

        // 5. Public Dir node via HashTree::put_directory also returns in 1 fetch.
        let pub_tree = HashTree::new(HashTreeConfig::new(Arc::clone(&mem)).public());
        let pub_dir = pub_tree
            .put_directory(vec![DirEntry::new("a", raw_hash)])
            .await?;
        let pub_fetches = Arc::new(AtomicUsize::new(0));
        let m2 = Arc::clone(&mem);
        let f2 = Arc::clone(&pub_fetches);
        let pub_bytes = read_external_range(pub_dir.hash, &[0u8; 32], 0, 4096, move |h, _| {
            let m = Arc::clone(&m2);
            let f = Arc::clone(&f2);
            async move {
                f.fetch_add(1, Ordering::Relaxed);
                m.get(&h).await?.context("missing dir")
            }
        })
        .await?
        .expect("public dir bytes");
        assert!(try_decode_tree_node(&pub_bytes).is_some());
        assert_eq!(pub_fetches.load(Ordering::Relaxed), 1);

        Ok(())
    }
}
