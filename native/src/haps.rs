//! Read a pinned Haps package directly or through its outer catalog directory.
//! Only a hash and byte limit ever reach the host's network reader.
use crate::{
    package::{MAX_ASSETS, MAX_LAZY_ASSETS, MAX_TOTAL, Package, file_limit, manifest},
    store::Reader,
};
use anyhow::{Context, Result, bail, ensure};
use futures_util::stream::{self, StreamExt};
use hashtree_core::{
    Cid, Hash, LinkType, NHashData, decode_tree_node, decrypt_object, nhash_decode,
    nhash_encode_full, sha256, tree_walk::child_cid,
};
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::ops::Range;
use std::sync::{
    Arc,
    atomic::{AtomicU64, AtomicUsize, Ordering},
};
use tokio::sync::{Mutex, OnceCell, Semaphore};

const MB: usize = 1024 * 1024;
const CHUNK: usize = 2 * MB;
const JSON: usize = 256 * 1024;
const PARALLEL: usize = 8;
const MAX_FILES: usize = MAX_ASSETS + MAX_LAZY_ASSETS + 2;

pub(crate) fn cid(text: &str) -> Result<Cid> {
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

pub(crate) async fn package(
    reader: &Reader,
    nhash: &str,
    payload: Option<&str>,
    author: Option<String>,
) -> Result<Package> {
    Catalog::new(|h, limit| reader.get(h, limit), payload)?
        .package(nhash, payload, author)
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
fn entries(data: &[u8]) -> Result<BTreeMap<String, (String, usize)>> {
    let manifest: Manifest = serde_json::from_slice(data)?;
    ensure!(
        manifest.schema == "haps.files.v1" && (2..=MAX_FILES).contains(&manifest.files.len()),
        "Invalid Haps file manifest"
    );
    let mut remaining = MAX_TOTAL;
    let mut entries = BTreeMap::new();
    for file in manifest.files {
        let limit = (file_limit(&file.path) as u64).min(remaining);
        ensure!(
            !file.executable && (1..=limit).contains(&(file.size as u64)),
            "Invalid game file"
        );
        remaining -= file.size as u64;
        cid(&file.cid)?;
        ensure!(
            entries.insert(file.path, (file.cid, file.size)).is_none(),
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
async fn assemble<R, F>(root: Cid, size: usize, range: Range<usize>, read: R) -> Result<Vec<u8>>
where
    R: Fn(Hash, usize) -> F,
    F: Future<Output = Result<Vec<u8>>>,
{
    ensure!(
        range.start <= range.end && range.end <= size,
        "Invalid Haps range"
    );
    if range.is_empty() {
        return Ok(Vec::new());
    }
    let mut left = size.div_ceil(CHUNK) * 2 + 32;
    let mut pending = vec![(root, size, LinkType::Blob, 0usize)];
    let mut out = Vec::with_capacity(range.len());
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
            .map(|(idx, (id, len, kind, start))| {
                let fut = read(id.hash, max_chunk);
                async move {
                    let bytes = plaintext(&id, fut.await?)?;
                    Ok::<_, anyhow::Error>((idx, id, len, kind, start, bytes))
                }
            })
            .buffered(PARALLEL);

        while let Some(item) = fetched.next().await {
            let (idx, id, len, kind, start, bytes) = item?;
            if kind == LinkType::Blob && bytes.len() == len {
                let part = &bytes[range.start.saturating_sub(start)..len.min(range.end - start)];
                ensure!(out.len() + part.len() <= range.len(), "Oversized game file");
                out.extend_from_slice(part);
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
                // Validate every link, but fetch only subtrees intersecting
                // the requested range. All offsets are bounded by size.
                let at = start + remaining;
                if at < range.end && at + link.size as usize > range.start {
                    pending.push((child_cid(&id, link), link.size as usize, link.link_type, at));
                }
            }
            ensure!(remaining == 0, "Incomplete Haps file tree");
            break;
        }
    }
    ensure!(out.len() == range.len(), "Incomplete game file");
    Ok(out)
}

pub(crate) struct Catalog<R> {
    read: R,
    root: Option<Cid>,
    dirs: Mutex<HashMap<Hash, Arc<OnceCell<Vec<u8>>>>>,
    ranges: Mutex<VecDeque<(Hash, Vec<u8>)>>,
    remaining: AtomicU64,
    lookups: AtomicUsize,
    slots: Semaphore,
}

impl<R, F> Catalog<R>
where
    R: Fn(Hash, usize) -> F,
    F: Future<Output = Result<Vec<u8>>>,
{
    pub(crate) fn new(read: R, payload: Option<&str>) -> Result<Self> {
        let root = payload
            .map(|s| pin(s.strip_prefix("htree://").context("Invalid Haps catalog")?))
            .transpose()?;
        Ok(Self {
            read,
            root,
            dirs: Mutex::new(HashMap::new()),
            ranges: Mutex::new(VecDeque::new()),
            remaining: AtomicU64::new(MAX_TOTAL + 64 * MB as u64),
            lookups: AtomicUsize::new(32768),
            slots: Semaphore::new(PARALLEL),
        })
    }

    async fn read_bounded(&self, hash: Hash, limit: usize) -> Result<Vec<u8>> {
        let _permit = self.slots.acquire().await.context("Download cancelled")?;
        let avail = self.remaining.load(Ordering::Relaxed);
        let cap = (limit as u64).min(avail) as usize;
        ensure!(cap > 0, "Haps catalog too large");
        let data = (self.read)(hash, cap).await?;
        ensure!(
            !data.is_empty() && data.len() <= cap,
            "Invalid Haps block length"
        );
        self.remaining
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |r| {
                r.checked_sub(data.len() as u64)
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
        let data = assemble(file, size, 0..size, |h, n| self.fetch(h, n, false)).await?;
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

    // A guest may consume a 2 MiB block in many 240 KiB reads. Reuse the
    // authenticated tree and adjacent blocks without charging the download
    // budget for every slice. Whole-file loads do not populate this cache.
    async fn range_block(&self, hash: Hash, limit: usize) -> Result<Vec<u8>> {
        if let Some((_, data)) = self.ranges.lock().await.iter().find(|(h, _)| *h == hash) {
            ensure!(data.len() <= limit, "Oversized Haps block");
            return Ok(data.clone());
        }
        let data = self.block(hash, limit).await?;
        let mut recent = self.ranges.lock().await;
        if recent.len() >= 4 {
            recent.pop_front();
        }
        recent.push_back((hash, data.clone()));
        Ok(data)
    }

    pub(crate) async fn file(
        &self,
        raw: &str,
        size: usize,
        range: Range<usize>,
    ) -> Result<Vec<u8>> {
        ensure!(
            range.start <= range.end && range.end <= size,
            "Invalid Haps range"
        );
        if range.is_empty() {
            return Ok(Vec::new());
        }
        let id = cid(raw)?;
        let partial = range != (0..size);
        let read = |hash, limit| async move {
            if partial {
                self.range_block(hash, limit).await
            } else {
                self.block(hash, limit).await
            }
        };
        if size > CHUNK {
            return assemble(id, size, range, read).await;
        }
        let overhead = if id.key.is_some() { 28 } else { 0 };
        let data = plaintext(&id, read(id.hash, size + overhead).await?)?;
        ensure!(data.len() == size, "Incomplete game file");
        if !partial {
            return Ok(data);
        }
        Ok(data.get(range).context("Invalid Haps range")?.to_vec())
    }

    async fn package(
        &self,
        nhash: &str,
        payload: Option<&str>,
        author: Option<String>,
    ) -> Result<Package> {
        let mut file_entries = entries(&self.object(&pin(nhash)?, JSON).await?)?;
        let (id, size) = file_entries
            .remove("game.json")
            .context("Missing game.json")?;
        let json = self.file(&id, size, 0..size).await?;
        let spec = manifest(&json)?;
        let mut deferred = BTreeMap::new();
        for path in &spec.lazy_assets {
            let entry = file_entries.remove(path).context("Missing lazy asset")?;
            ensure!(entry.1 <= spec.asset_limit(path, true), "Oversized lazy asset");
            deferred.insert(path.clone(), entry);
        }
        ensure!(
            file_entries.len() == spec.assets.len() + 1
                && spec.assets.iter().all(|p| file_entries
                    .get(p)
                    .is_some_and(|(_, len)| *len <= spec.asset_limit(p, false))),
            "Game files differ from the manifest"
        );
        let results = stream::iter(file_entries)
            .map(|(name, (id, size))| async move {
                let data = self.file(&id, size, 0..size).await?;
                Ok::<_, anyhow::Error>((name, data))
            })
            .buffer_unordered(4)
            .collect::<Vec<_>>()
            .await;
        let mut files = BTreeMap::from([("game.json".into(), json)]);
        for item in results {
            let (name, data) = item?;
            files.insert(name, data);
        }
        Package::from_haps(files, deferred, payload.map(String::from), author)
    }
}

#[cfg(test)]
pub(crate) mod tests {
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
            ("size", json!(crate::package::MAX_MANIFEST + 1)),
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
        let check = |extra: &[(&str, usize)]| {
            let mut files = vec![entry("game.json", 100), entry("game.wasm", 8)];
            for &(path, size) in extra {
                files.push(entry(path, size));
            }
            entries(&serde_json::to_vec(&json!({"schema":"haps.files.v1","files":files})).unwrap())
        };
        assert!(
            check(&[
                ("assets/a.pak", 1024 * MB),
                ("assets/b.pak", 1024 * MB),
                ("assets/c.pak", 1024 * MB),
                ("assets/d.pak", 1024 * MB - 108),
            ])
            .is_ok()
        );
        assert!(
            check(&[
                ("assets/a.pak", 1024 * MB),
                ("assets/b.pak", 1024 * MB),
                ("assets/c.pak", 1024 * MB),
                ("assets/d.pak", 1024 * MB - 107),
            ])
            .is_err()
        );
        assert!(check(&[("assets/a.pak", 1024 * MB + 1)]).is_err());
        assert!(check(&[("assets/a.png", 64 * MB + 1)]).is_err());
    }

    #[tokio::test]
    async fn lazy_install_reopen_and_encrypted_chunk_range() -> Result<()> {
        let storage = Arc::new(MemoryStore::new());
        let tree = HashTree::new(HashTreeConfig::new(storage.clone()).with_chunk_size(CHUNK));
        let mut files = vec![];
        let mut data = vec![1; CHUNK];
        data.extend(vec![2; CHUNK]);
        data.extend(vec![3; 100]);
        for (path, bytes) in [
            ("game.json", br#"{"engine":"wasm-v1","title":"A","objective":"B","lazyAssets":["assets/chapter.pak"]}"#.to_vec()),
            ("game.wasm", crate::runtime::tests::guest("", "", "")),
            ("assets/chapter.pak", data.clone()),
        ] {
            let (cid, size) = tree.put_file(&bytes).await?;
            files.push(json!({"path":path,"size":size,"executable":false,"cid":cid.to_string()}));
        }
        let chapter = files[2]["cid"].as_str().unwrap().to_owned();
        let manifest = serde_json::to_vec(&json!({"schema":"haps.files.v1","files":files}))?;
        let (id, _) = tree.put_file(&manifest).await?;
        let nhash = manifest_hash(&id.to_string())?;
        let reads = AtomicUsize::new(0);
        let catalog = Catalog::new(
            |hash, _limit| {
                let store = storage.clone();
                reads.fetch_add(1, Ordering::SeqCst);
                async move { store.get(&hash).await?.context("missing test block") }
            },
            None,
        )?;
        let package = catalog.package(&nhash, None, None).await?;
        let temp = tempfile::tempdir()?;
        let library = temp.path().join("Library");
        package.install(&library)?;
        let dest = library.join(&package.id);
        assert!(!dest.join("assets/chapter.pak").exists());
        assert!(
            Package::open(&dest).is_err(),
            "imports cannot use installation metadata"
        );
        let restored = Package::open_installed(&dest)?;
        assert_eq!(restored.id, package.id);
        assert_eq!(restored.lazy_slot(1), Some("assets/chapter.pak"));
        assert_eq!(
            reads.swap(0, Ordering::SeqCst),
            3,
            "only manifest, JSON and WASM"
        );
        let bytes = catalog
            .file(&chapter, data.len(), CHUNK - 2..CHUNK + 2)
            .await?;
        assert_eq!(bytes, [1, 1, 2, 2]);
        assert_eq!(
            reads.load(Ordering::SeqCst),
            3,
            "tree and two intersecting chunks only"
        );
        assert_eq!(
            catalog.file(&chapter, data.len(), CHUNK..CHUNK + 2).await?,
            [2, 2]
        );
        assert_eq!(
            reads.load(Ordering::SeqCst),
            3,
            "adjacent range reuses verified blocks"
        );
        assert!(
            catalog
                .file(&chapter, data.len(), data.len()..data.len() + 1)
                .await
                .is_err()
        );
        assert_eq!(
            catalog.file(&chapter, data.len(), 0..data.len()).await?,
            data
        );
        let index = dest.join(".iris-lazy.json");
        let text = std::fs::read_to_string(&index)?;
        std::fs::write(&index, text.replace(&chapter, &"00".repeat(32)))?;
        assert!(
            Package::open_installed(&dest).is_err(),
            "CID substitution changes the ID"
        );
        Ok(())
    }

    #[tokio::test]
    async fn encrypted_catalog_and_chunked_asset_round_trip() -> Result<()> {
        let storage = Arc::new(MemoryStore::new());
        let tree = HashTree::new(HashTreeConfig::new(storage.clone()));
        let mut files = vec![];
        for (path, data) in [
            (
                "game.json",
                br#"{"engine":"wasm-v1","title":"A","objective":"B","assets":["assets/map.pak"]}"#
                    .to_vec(),
            ),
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
        let direct = Catalog::new(read, None)?
            .package(&nhash, None, None)
            .await?;
        assert_eq!(direct.assets()?.0[0].1, vec![2; CHUNK + 100]);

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
            (
                "game.json",
                br#"{"engine":"wasm-v1","title":"A","objective":"B","assets":["assets/pak0.pak"]}"#
                    .to_vec(),
            ),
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

        let payload = wrap_public_catalog(&storage).await?;
        let read = |hash: Hash, _limit| {
            let store = storage.clone();
            async move { store.get(&hash).await?.context("missing test block") }
        };
        let catalog = Catalog::new(read, Some(&payload))?;
        let loaded = catalog.package(&nhash, Some(&payload), None).await?;
        assert_eq!(loaded.assets()?.0[0].1, pak);
        assert_eq!(loaded.source(), vec![1; 10]);
        Ok(())
    }

    pub(crate) async fn wrap_public_catalog(storage: &Arc<MemoryStore>) -> Result<String> {
        let tree = HashTree::new(HashTreeConfig::new(storage.clone()).public());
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
        Ok(payload)
    }
}
