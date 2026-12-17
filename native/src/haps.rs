//! Read a pinned Haps package directly or through its outer catalog directory.
//! Only a hash and byte limit ever reach the host's network reader.
use crate::{
    package::{MAX_TOTAL, file_limit},
    store::Reader,
};
use anyhow::{Context, Result, bail, ensure};
use futures_util::stream::{self, StreamExt};
use hashtree_core::{
    Cid, Hash, LinkType, NHashData, decode_tree_node, decrypt_object, nhash_decode,
    nhash_encode_full, sha256, tree_walk::child_cid,
};
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use tokio::sync::{Mutex, OnceCell, Semaphore};

const MB: usize = 1024 * 1024;
const CHUNK: usize = 2 * MB;
const JSON: usize = 16 * 1024;
const PARALLEL: usize = 8;

fn cid(text: &str) -> Result<Cid> {
    ensure!(
        text.len() <= 131 && !text.bytes().any(|b| b.is_ascii_uppercase()),
        "Invalid Haps content ID"
    );
    Ok(Cid::parse(text)?)
}

pub fn manifest_hash(text: &str) -> Result<String> {
    let Cid { hash, key } = cid(text)?;
    Ok(nhash_encode_full(&NHashData {
        hash,
        decrypt_key: key,
    })?)
}

fn pin(text: &str) -> Result<Cid> {
    let data = nhash_decode(&crate::address::pin(text)?)?;
    Ok(Cid {
        hash: data.hash,
        key: data.decrypt_key,
    })
}

pub async fn json(reader: &Reader, id: &str, payload: &str) -> Result<serde_json::Value> {
    let catalog = Catalog::new(|h, limit| reader.get(h, limit), Some(payload))?;
    let data = catalog.object(&cid(id)?, JSON).await?;
    Ok(serde_json::from_slice(&data)?)
}

pub async fn files(
    reader: &Reader,
    nhash: &str,
    payload: Option<&str>,
) -> Result<BTreeMap<String, Vec<u8>>> {
    Catalog::new(|h, limit| reader.get(h, limit), payload)?
        .files(nhash)
        .await
}

#[derive(Deserialize)]
struct Manifest {
    schema: String,
    files: Vec<Entry>,
}

#[derive(Deserialize)]
struct Entry {
    path: String,
    cid: String,
    size: usize,
    executable: bool,
}

// Check the entire file set before making the first request for a game byte.
fn entries(data: &[u8]) -> Result<BTreeMap<String, (Cid, usize)>> {
    let manifest: Manifest = serde_json::from_slice(data)?;
    ensure!(
        manifest.schema == "haps.files.v1" && (2..=98).contains(&manifest.files.len()),
        "Invalid Haps file manifest"
    );
    let mut remaining = MAX_TOTAL;
    let mut entries = BTreeMap::new();
    for file in manifest.files {
        let limit = file_limit(&file.path);
        ensure!(
            !file.executable && (1..=limit.min(remaining)).contains(&file.size),
            "Invalid game file"
        );
        remaining -= file.size;
        ensure!(
            entries
                .insert(file.path, (cid(&file.cid)?, file.size))
                .is_none(),
            "Repeated game file"
        );
    }
    ensure!(
        entries.contains_key("game.json") && entries.contains_key("game.wasm"),
        "Incomplete game package"
    );
    Ok(entries)
}

fn plaintext(cid: &Cid, raw: Vec<u8>) -> Result<Vec<u8>> {
    match cid.key {
        Some(key) => Ok(decrypt_object(&raw, &key)?),
        None => Ok(raw),
    }
}

// Both the outer catalog and the inner Haps asset can be split into chunks.
// Walk iteratively, account for repeated links, and never reserve a buffer
// based on a subtree's untrusted size. A literal chunk may resemble a tree.
async fn assemble<R, F>(root: Cid, size: usize, read: R) -> Result<Vec<u8>>
where
    R: Fn(Hash, usize) -> F,
    F: Future<Output = Result<Vec<u8>>>,
{
    let mut left = size.div_ceil(CHUNK) * 2 + 32;
    let mut pending = vec![(root, size, LinkType::Blob)];
    let mut out = Vec::with_capacity(size);
    let max_chunk = (CHUNK + 64).min(size + 28);
    while let Some(first) = pending.pop() {
        ensure!(left != 0, "Too many Haps file chunks");
        left -= 1;

        // Batch consecutive leaf chunks for parallel HTTP/2 fetching while preserving order.
        let is_leaf = first.2 == LinkType::Blob && first.1 <= CHUNK;
        let mut batch = vec![first];
        if is_leaf {
            while batch.len() < PARALLEL
                && left > 0
                && pending
                    .last()
                    .is_some_and(|item| item.2 == LinkType::Blob && item.1 <= CHUNK)
            {
                left -= 1;
                batch.push(pending.pop().unwrap());
            }
        }

        let mut fetched = stream::iter(batch.iter().cloned().enumerate())
            .map(|(idx, (id, len, kind))| {
                let fut = read(id.hash, max_chunk);
                async move {
                    let bytes = plaintext(&id, fut.await?)?;
                    Ok::<_, anyhow::Error>((idx, id, len, kind, bytes))
                }
            })
            .buffered(PARALLEL);

        while let Some(item) = fetched.next().await {
            let (idx, id, len, kind, bytes) = item?;
            if kind == LinkType::Blob && bytes.len() == len {
                ensure!(out.len() + len <= size, "Oversized game file");
                out.extend_from_slice(&bytes);
                continue;
            }
            // Unexpected tree node inside a batch: push unconsumed batch items back in order.
            for rest in batch[idx + 1..].iter().rev() {
                left += 1;
                pending.push(rest.clone());
            }
            let node = decode_tree_node(&bytes)?;
            ensure!(
                node.is_file() && pending.len() + node.links.len() <= left,
                "Invalid Haps file tree"
            );
            let mut remaining = len;
            for link in node.links.iter().rev() {
                ensure!(
                    !link.link_type.is_directory_like()
                        && (1..=remaining as u64).contains(&link.size),
                    "Invalid Haps chunk size"
                );
                remaining -= link.size as usize;
                pending.push((child_cid(&id, link), link.size as usize, link.link_type));
            }
            ensure!(remaining == 0, "Incomplete Haps file tree");
            break;
        }
    }
    ensure!(out.len() == size, "Incomplete game file");
    Ok(out)
}

struct Catalog<R> {
    read: R,
    root: Option<Cid>,
    dirs: Mutex<HashMap<Hash, Arc<OnceCell<Vec<u8>>>>>,
    remaining: AtomicUsize,
    lookups: AtomicUsize,
    slots: Semaphore,
}

impl<R, F> Catalog<R>
where
    R: Fn(Hash, usize) -> F,
    F: Future<Output = Result<Vec<u8>>>,
{
    fn new(read: R, payload: Option<&str>) -> Result<Self> {
        let root = payload
            .map(|s| pin(s.strip_prefix("htree://").context("Invalid Haps catalog")?))
            .transpose()?;
        Ok(Self {
            read,
            root,
            dirs: Mutex::new(HashMap::new()),
            remaining: AtomicUsize::new(MAX_TOTAL + 32 * MB),
            lookups: AtomicUsize::new(4096),
            slots: Semaphore::new(PARALLEL),
        })
    }

    async fn read_bounded(&self, hash: Hash, limit: usize) -> Result<Vec<u8>> {
        let _permit = self.slots.acquire().await.context("Download cancelled")?;
        let avail = self.remaining.load(Ordering::Relaxed);
        let cap = limit.min(avail);
        ensure!(cap > 0, "Haps catalog too large");
        let data = (self.read)(hash, cap).await?;
        ensure!(
            !data.is_empty() && data.len() <= cap,
            "Invalid Haps block length"
        );
        self.remaining
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |r| {
                r.checked_sub(data.len())
            })
            .ok()
            .context("Haps catalog too large")?;
        Ok(data)
    }

    async fn fetch(&self, hash: Hash, limit: usize, directory: bool) -> Result<Vec<u8>> {
        self.lookups
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_sub(1))
            .ok()
            .context("Too many Haps blocks")?;
        if directory {
            let cell = {
                let mut map = self.dirs.lock().await;
                map.entry(hash)
                    .or_insert_with(|| Arc::new(OnceCell::new()))
                    .clone()
            };
            let data = cell
                .get_or_try_init(|| self.read_bounded(hash, limit))
                .await?;
            return Ok(data.clone());
        }
        self.read_bounded(hash, limit).await
    }

    async fn locate(&self, mut id: Cid, hash: Hash) -> Result<(Cid, usize)> {
        let hex = hex::encode(hash);
        let mut left = 64;
        for name in ["blobs", &hex[..2], &hex[2..4], &hex[4..]] {
            let mut queue = vec![id];
            loop {
                let current = queue.pop().context("Missing Haps block")?;
                ensure!(left > 0, "Too many Haps directory blocks");
                left -= 1;
                let raw = self.fetch(current.hash, 64 * 1024, true).await?;
                let node = decode_tree_node(&plaintext(&current, raw)?)?;
                ensure!(node.is_dir(), "Expected a Haps directory");
                if let Some(link) = node.links.iter().find(|l| l.name.as_deref() == Some(name)) {
                    id = child_cid(&current, link);
                    if name == &hex[4..] {
                        ensure!(!link.link_type.is_directory_like(), "Expected a Haps block");
                        return Ok((id, usize::try_from(link.size)?));
                    }
                    ensure!(
                        link.link_type.is_directory_like(),
                        "Expected a Haps directory"
                    );
                    break;
                }
                // BUD-17 fanout and historical named directory chunks.
                for link in node.links.iter().rev() {
                    if link.link_type.is_directory_like()
                        && (node.node_type == LinkType::Fanout
                            || link
                                .name
                                .as_deref()
                                .is_some_and(|s| s.starts_with("_chunk_")))
                    {
                        ensure!(queue.len() < left, "Too many Haps directory blocks");
                        queue.push(child_cid(&current, link));
                    }
                }
            }
        }
        bail!("Missing Haps block")
    }

    async fn block(&self, hash: Hash, limit: usize) -> Result<Vec<u8>> {
        let Some(root) = self.root.clone() else {
            return self.fetch(hash, limit, false).await;
        };
        let (file, size) = self.locate(root, hash).await?;
        ensure!((1..=limit).contains(&size), "Invalid catalog file length");
        let data = assemble(file, size, |h, n| self.fetch(h, n, false)).await?;
        // Directory membership alone does not authenticate the inner Haps object.
        ensure!(sha256(&data) == hash, "Invalid Haps catalog block");
        Ok(data)
    }

    async fn object(&self, id: &Cid, limit: usize) -> Result<Vec<u8>> {
        let overhead = if id.key.is_some() { 28 } else { 0 };
        let bytes = plaintext(id, self.block(id.hash, limit + overhead).await?)?;
        ensure!(bytes.len() <= limit, "Oversized Haps object");
        Ok(bytes)
    }

    async fn files(&self, nhash: &str) -> Result<BTreeMap<String, Vec<u8>>> {
        let manifest = self.object(&pin(nhash)?, JSON).await?;
        let file_entries: Vec<(String, (Cid, usize))> = entries(&manifest)?.into_iter().collect();
        let results = stream::iter(file_entries)
            .map(|(name, (id, size))| async move {
                let data = if size <= CHUNK {
                    self.object(&id, size).await?
                } else {
                    assemble(id, size, |h, n| self.block(h, n)).await?
                };
                ensure!(data.len() == size, "Incomplete game file");
                Ok::<_, anyhow::Error>((name, data))
            })
            .buffer_unordered(4)
            .collect::<Vec<_>>()
            .await;
        let mut files = BTreeMap::new();
        for item in results {
            let (name, data) = item?;
            files.insert(name, data);
        }
        Ok(files)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hashtree_core::{DirEntry, HashTree, HashTreeConfig, MemoryStore, Store};
    use serde_json::json;
    use std::sync::Arc;

    #[test]
    fn checks_entire_manifest_before_file_reads() {
        let hash = "ab".repeat(32);
        let file = json!({"path":"game.json", "size":2, "executable":false, "cid":hash});
        for (attr, bad) in [
            ("path", json!("../game.json")),
            ("size", json!(4097)),
            ("executable", json!(true)),
            ("cid", json!("https://example.invalid")),
        ] {
            let mut item = file.clone();
            item[attr] = bad;
            assert!(
                entries(
                    &serde_json::to_vec(&json!({"schema":"haps.files.v1","files":[item,{"path":"game.wasm","size":8,"executable":false,"cid":hash}]})).unwrap()
                )
                .is_err()
            );
        }
        let name = manifest_hash(&hash).unwrap();
        assert_eq!(pin(&name).unwrap().to_string(), hash);
        assert!(pin(&format!("{name}/extra")).is_err());
        assert!(manifest_hash(&hash.to_uppercase()).is_err());
    }

    #[test]
    fn large_package_boundaries_include_manifest_and_module() {
        let hash = "ab".repeat(32);
        let entry = |path: &str, size: usize| json!({"path":path,"size":size,"executable":false,"cid":hash});
        let check = |path, a, b| {
            let files = [
                entry("game.json", 100),
                entry("game.wasm", 8),
                entry(path, a),
                entry("assets/b.pak", b),
            ];
            entries(&serde_json::to_vec(&json!({"schema":"haps.files.v1","files":files})).unwrap())
        };
        assert!(check("assets/a.pak", 256 * MB, 256 * MB - 108).is_ok());
        assert!(check("assets/a.pak", 256 * MB, 256 * MB - 107).is_err());
        assert!(check("assets/a.pak", 256 * MB + 1, 1).is_err());
        assert!(check("assets/a.png", 32 * MB + 1, 1).is_err());
    }

    #[tokio::test]
    async fn encrypted_catalog_and_chunked_asset_round_trip() -> Result<()> {
        let storage = Arc::new(MemoryStore::new());
        let tree = HashTree::new(HashTreeConfig::new(storage.clone()));
        let mut files = vec![];
        for (path, data) in [
            ("game.json", b"{}".to_vec()),
            ("game.wasm", vec![1; 10]),
            ("assets/map.pak", vec![2; CHUNK + 100]),
        ] {
            let (cid, size) = tree.put_file(&data).await?;
            files.push(json!({"path":path,"size":size,"executable":false,"cid":cid.to_string()}));
        }
        let manifest = serde_json::to_vec(&json!({"schema":"haps.files.v1","files":files}))?;
        let (id, _) = tree.put_file(&manifest).await?;
        let nhash = manifest_hash(&id.to_string())?;
        let read = |hash: Hash, _limit| {
            let store = storage.clone();
            async move { store.get(&hash).await?.context("missing test block") }
        };
        let direct = Catalog::new(read, None)?.files(&nhash).await?;
        assert_eq!(direct["assets/map.pak"], vec![2; CHUNK + 100]);

        // Outer catalog chunks a Haps block that was already encrypted.
        let raw = storage.get(&id.hash).await?.unwrap();
        let outer = HashTree::new(HashTreeConfig::new(storage.clone()).with_chunk_size(128));
        let hex = hex::encode(id.hash);
        for (data, valid) in [(raw.clone(), true), (vec![8; raw.len()], false)] {
            let (file, size) = outer.put_file(&data).await?;
            let mut link = DirEntry::from_cid(&hex[4..], &file).with_size(size);
            for name in [&hex[2..4], &hex[..2], "blobs"] {
                let dir = outer.put_directory(vec![link]).await?;
                link = DirEntry::from_cid(name, &dir).with_link_type(LinkType::Dir);
            }
            let root = outer.put_directory(vec![link]).await?;
            let payload = format!("htree://{}", manifest_hash(&root.to_string())?);
            let catalog = Catalog::new(read, Some(&payload))?;
            let result = catalog.object(&id, JSON).await;
            if valid {
                assert_eq!(result?, manifest)
            } else {
                assert!(result.is_err())
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn unencrypted_catalog_and_chunked_asset_round_trip() -> Result<()> {
        let storage = Arc::new(MemoryStore::new());
        let tree = HashTree::new(HashTreeConfig::new(storage.clone()).public());
        let pak = vec![7u8; CHUNK * 2 + 1234];
        let mut files = vec![];
        for (path, data) in [
            ("game.json", b"{}".to_vec()),
            ("game.wasm", vec![1; 10]),
            ("assets/pak0.pak", pak.clone()),
        ] {
            let (cid, size) = tree.put_file(&data).await?;
            assert!(cid.key.is_none());
            files.push(json!({"path":path,"size":size,"executable":false,"cid":cid.to_string()}));
        }
        let manifest = serde_json::to_vec(&json!({"schema":"haps.files.v1","files":files}))?;
        let (manifest_cid, _) = tree.put_file(&manifest).await?;
        let nhash = manifest_hash(&manifest_cid.to_string())?;

        // Wrap every unencrypted inner block (including pak0.pak's unencrypted File tree node)
        // in an unencrypted outer catalog directory under blobs/xx/yy/zzzz...
        let mut by_prefix: BTreeMap<(String, String), Vec<DirEntry>> = BTreeMap::new();
        for hash in storage.keys() {
            let bytes = storage.get(&hash).await?.unwrap();
            let hex = hex::encode(hash);
            by_prefix
                .entry((hex[..2].to_string(), hex[2..4].to_string()))
                .or_default()
                .push(
                    DirEntry::from_cid(&hex[4..], &Cid::public(hash))
                        .with_size(bytes.len() as u64)
                        .with_link_type(LinkType::Blob),
                );
        }
        let mut top_dirs: BTreeMap<String, Vec<DirEntry>> = BTreeMap::new();
        for ((p1, p2), entries) in by_prefix {
            let dir = tree.put_directory(entries).await?;
            top_dirs
                .entry(p1)
                .or_default()
                .push(DirEntry::from_cid(p2, &dir).with_link_type(LinkType::Dir));
        }
        let mut blob_entries = Vec::new();
        for (p1, entries) in top_dirs {
            let dir = tree.put_directory(entries).await?;
            blob_entries.push(DirEntry::from_cid(p1, &dir).with_link_type(LinkType::Dir));
        }
        let blobs_dir = tree.put_directory(blob_entries).await?;
        let root_dir = tree
            .put_directory(vec![
                DirEntry::from_cid("blobs", &blobs_dir).with_link_type(LinkType::Dir),
            ])
            .await?;
        let payload = format!("htree://{}", manifest_hash(&root_dir.to_string())?);
        let read = |hash: Hash, _limit| {
            let store = storage.clone();
            async move { store.get(&hash).await?.context("missing test block") }
        };
        let catalog = Catalog::new(read, Some(&payload))?;
        let loaded = catalog.files(&nhash).await?;
        assert_eq!(loaded["assets/pak0.pak"], pak);
        assert_eq!(loaded["game.wasm"], vec![1; 10]);
        Ok(())
    }
}
