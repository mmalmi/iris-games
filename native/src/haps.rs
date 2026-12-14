//! Read a pinned Haps package directly or through its outer catalog directory.
//! Only a hash and byte limit ever reach the host's network reader.
use crate::{
    package::{MAX_TOTAL, file_limit},
    store::Reader,
};
use anyhow::{Context, Result, bail, ensure};
use hashtree_core::{
    Cid, Hash, LinkType, NHashData, decode_tree_node, decrypt_object, nhash_decode,
    nhash_encode_full, sha256, tree_walk::child_cid,
};
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap};

const MB: usize = 1024 * 1024;
const CHUNK: usize = 2 * MB;
const JSON: usize = 16 * 1024;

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
    let mut catalog = Catalog::new(|h, limit| reader.get(h, limit), Some(payload))?;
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
        manifest.schema == "haps.files.v1" && (2..=34).contains(&manifest.files.len()),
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
async fn assemble(
    root: Cid,
    size: usize,
    mut read: impl AsyncFnMut(Hash, usize) -> Result<Vec<u8>>,
) -> Result<Vec<u8>> {
    let mut left = size.div_ceil(CHUNK) * 2 + 32;
    let mut pending = vec![(root, size, LinkType::Blob)];
    let mut out = Vec::with_capacity(size);
    while let Some((id, len, kind)) = pending.pop() {
        ensure!(left != 0, "Too many Haps file chunks");
        left -= 1;
        let bytes = plaintext(&id, read(id.hash, (CHUNK + 64).min(size + 28)).await?)?;
        if kind == LinkType::Blob && bytes.len() == len {
            ensure!(out.len() + len <= size, "Oversized game file");
            out.extend_from_slice(&bytes);
            continue;
        }
        let node = decode_tree_node(&bytes)?;
        ensure!(
            node.is_file() && pending.len() + node.links.len() <= left,
            "Invalid Haps file tree"
        );
        let mut remaining = len;
        for link in node.links.iter().rev() {
            ensure!(
                !link.link_type.is_directory_like() && (1..=remaining as u64).contains(&link.size),
                "Invalid Haps chunk size"
            );
            remaining -= link.size as usize;
            pending.push((child_cid(&id, link), link.size as usize, link.link_type));
        }
        ensure!(remaining == 0, "Incomplete Haps file tree");
    }
    ensure!(out.len() == size, "Incomplete game file");
    Ok(out)
}

struct Catalog<R> {
    read: R,
    root: Option<Cid>,
    dirs: HashMap<Hash, Vec<u8>>,
    remaining: usize,
    lookups: usize,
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
            dirs: HashMap::new(),
            remaining: MAX_TOTAL + 32 * MB,
            lookups: 4096,
        })
    }

    async fn fetch(&mut self, hash: Hash, limit: usize, directory: bool) -> Result<Vec<u8>> {
        ensure!(self.lookups > 0, "Too many Haps blocks");
        self.lookups -= 1;
        if directory && let Some(data) = self.dirs.get(&hash) {
            return Ok(data.clone());
        }
        let limit = limit.min(self.remaining);
        ensure!(limit > 0, "Haps catalog too large");
        let data = (self.read)(hash, limit).await?;
        ensure!(
            !data.is_empty() && data.len() <= limit,
            "Invalid Haps block length"
        );
        self.remaining -= data.len();
        if directory {
            self.dirs.insert(hash, data.clone());
        }
        Ok(data)
    }

    async fn locate(&mut self, mut id: Cid, hash: Hash) -> Result<(Cid, usize)> {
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

    async fn block(&mut self, hash: Hash, limit: usize) -> Result<Vec<u8>> {
        let Some(root) = self.root.clone() else {
            return self.fetch(hash, limit, false).await;
        };
        let (file, size) = self.locate(root, hash).await?;
        ensure!((1..=limit).contains(&size), "Invalid catalog file length");
        let data = assemble(file, size, async |h, n| self.fetch(h, n, false).await).await?;
        // Directory membership alone does not authenticate the inner Haps object.
        ensure!(sha256(&data) == hash, "Invalid Haps catalog block");
        Ok(data)
    }

    async fn object(&mut self, id: &Cid, limit: usize) -> Result<Vec<u8>> {
        let overhead = if id.key.is_some() { 28 } else { 0 };
        let bytes = plaintext(id, self.block(id.hash, limit + overhead).await?)?;
        ensure!(bytes.len() <= limit, "Oversized Haps object");
        Ok(bytes)
    }

    async fn files(&mut self, nhash: &str) -> Result<BTreeMap<String, Vec<u8>>> {
        let manifest = self.object(&pin(nhash)?, JSON).await?;
        let mut files = BTreeMap::new();
        for (name, (id, size)) in entries(&manifest)? {
            let data = if size <= CHUNK {
                self.object(&id, size).await?
            } else {
                assemble(id, size, async |h, n| self.block(h, n).await).await?
            };
            ensure!(data.len() == size, "Incomplete game file");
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
            let mut catalog = Catalog::new(read, Some(&payload))?;
            let result = catalog.object(&id, JSON).await;
            if valid {
                assert_eq!(result?, manifest)
            } else {
                assert!(result.is_err())
            }
        }
        Ok(())
    }
}
