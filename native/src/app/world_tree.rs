//! Scalable per-world file tree storage for wasm-v1 host I/O ops 13..16
//! (`INPUT_WORLD_TREE`). Wire format and limits mirror `src/sandbox/world-tree-session.ts`.
//! No game-provided path ever becomes an OS filesystem path: blobs are stored
//! content-addressed by SHA-256 and mapped through an atomic JSON index.
use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::io::{Read, Seek, SeekFrom};

pub(super) const IO_OP_WORLD_LIST: u16 = 13;
pub(super) const IO_OP_WORLD_READ: u16 = 14;
pub(super) const IO_OP_WORLD_WRITE: u16 = 15;
pub(super) const IO_OP_WORLD_DELETE: u16 = 16;
pub(super) const INPUT_WORLD_TREE: u32 = 1 << 15;

pub(super) const MAX_WORLD_TREE_BYTES: usize = 1024 * 1024 * 1024;
pub(super) const MAX_WORLD_FILE_BYTES: usize = 64 * 1024 * 1024;
pub(super) const MAX_WORLD_FILES: usize = 65_536;
const MAX_IO_PAYLOAD: usize = 240 * 1024;
pub(super) const MAX_WORLD_READ_CHUNK: usize = MAX_IO_PAYLOAD - 8;
const MAX_WORLD_PATH_BYTES: usize = 256;
const MAX_WORLD_DEPTH: usize = 16;
const MAX_CONCURRENT_UPLOADS: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct StoredEntry {
    hash: String,
    size: u64,
}

type EntryIndex = BTreeMap<String, StoredEntry>;

struct PendingUpload {
    total_len: usize,
    buf: Vec<u8>,
}

pub(super) fn is_valid_world_path(path: &str) -> bool {
    if path.is_empty()
        || path.len() > MAX_WORLD_PATH_BYTES
        || path.starts_with('/')
        || path.ends_with('/')
        || path.contains("//")
        || path == "world.save"
        || path == ".hashtree"
        || path.starts_with(".hashtree/")
    {
        return false;
    }
    if path.bytes().any(|b| b < 0x20 || b == 0x7f || b == b'\\') {
        return false;
    }
    let mut depth = 0usize;
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return false;
        }
        depth += 1;
        if depth > MAX_WORLD_DEPTH {
            return false;
        }
    }
    depth > 0
}

fn is_valid_prefix(prefix: &str) -> bool {
    prefix.is_empty() || is_valid_world_path(prefix)
}

fn path_conflicts(entries: &EntryIndex, path: &str) -> bool {
    let dir_prefix = format!("{path}/");
    for existing in entries.keys() {
        if existing == path {
            continue;
        }
        if existing.starts_with(&dir_prefix) {
            return true;
        }
        if path.starts_with(existing.as_str())
            && path.as_bytes().get(existing.len()) == Some(&b'/')
        {
            return true;
        }
    }
    false
}

fn decode_hex32(hex_str: &str) -> Option<[u8; 32]> {
    let bytes = hex::decode(hex_str).ok()?;
    bytes.try_into().ok()
}

pub(super) struct WorldTreeStore {
    loaded_dir: Option<PathBuf>,
    entries: EntryIndex,
    total_bytes: usize,
    uploads: BTreeMap<String, PendingUpload>,
    quota_bytes: usize,
}

impl Default for WorldTreeStore {
    fn default() -> Self {
        Self::with_quota(MAX_WORLD_TREE_BYTES)
    }
}

impl WorldTreeStore {
    pub(super) fn with_quota(quota_bytes: usize) -> Self {
        Self {
            loaded_dir: None,
            entries: BTreeMap::new(),
            total_bytes: 0,
            uploads: BTreeMap::new(),
            quota_bytes,
        }
    }

    fn ensure_loaded(&mut self, dir: &Path) -> Result<()> {
        if self.loaded_dir.as_deref() == Some(dir) {
            return Ok(());
        }
        self.uploads.clear();
        let idx_path = dir.join("index.json");
        let entries: EntryIndex = match Player::read_save_file(&idx_path)? {
            Some(raw) => serde_json::from_slice(&raw)?,
            None => BTreeMap::new(),
        };
        let mut total = 0usize;
        ensure!(entries.len() <= MAX_WORLD_FILES, "World tree entry limit exceeded");
        for (path, entry) in &entries {
            ensure!(is_valid_world_path(path), "Invalid path in world tree index");
            ensure!(decode_hex32(&entry.hash).is_some(), "Invalid hash in world tree index");
            let sz = usize::try_from(entry.size)?;
            ensure!(sz <= MAX_WORLD_FILE_BYTES, "World file size exceeds limit");
            total = total.saturating_add(sz);
            ensure!(total <= self.quota_bytes, "World tree quota exceeded");
        }
        self.entries = entries;
        self.total_bytes = total;
        self.loaded_dir = Some(dir.to_path_buf());
        Ok(())
    }

    fn persist_index(dir: &Path, entries: &EntryIndex) -> Result<()> {
        std::fs::create_dir_all(dir)?;
        Player::write_save_file(&dir.join("index.json"), &serde_json::to_vec(entries)?)
    }

    pub(super) fn handle(
        &mut self,
        dir: &Path,
        writable: bool,
        op: u16,
        flags: &[u8],
        payload: &[u8],
        max_reply_bytes: usize,
    ) -> Result<(u16, Vec<u8>)> {
        if flags != [0, 0] {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        self.ensure_loaded(dir)?;
        match op {
            IO_OP_WORLD_LIST => self.handle_list(payload, max_reply_bytes),
            IO_OP_WORLD_READ => self.handle_read(dir, payload, max_reply_bytes),
            IO_OP_WORLD_WRITE => self.handle_write(dir, writable, payload),
            IO_OP_WORLD_DELETE => self.handle_delete(dir, writable, payload),
            _ => Ok((IO_STATUS_INVALID, Vec::new())),
        }
    }

    fn handle_list(&self, payload: &[u8], max_reply_bytes: usize) -> Result<(u16, Vec<u8>)> {
        if payload.len() < 8 {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        let prefix_len = u16::from_le_bytes([payload[0], payload[1]]) as usize;
        if prefix_len > MAX_WORLD_PATH_BYTES || payload.len() != 2 + prefix_len + 6 {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        let Ok(prefix) = std::str::from_utf8(&payload[2..2 + prefix_len]) else {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        };
        if !is_valid_prefix(prefix) {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        let start_index = u32::from_le_bytes(payload[2 + prefix_len..6 + prefix_len].try_into().unwrap()) as usize;
        let max_entries = u16::from_le_bytes([payload[6 + prefix_len], payload[7 + prefix_len]]) as usize;
        if max_entries > 2048 {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }

        let dir_prefix = if prefix.is_empty() {
            String::new()
        } else {
            format!("{prefix}/")
        };
        let matched: Vec<(&String, &StoredEntry)> = self
            .entries
            .iter()
            .filter(|(p, _)| {
                prefix.is_empty() || p.as_str() == prefix || p.starts_with(dir_prefix.as_str())
            })
            .collect();

        let total_entries = matched.len();
        let cap = if max_entries == 0 { 2048 } else { max_entries.min(2048) };
        let budget = max_reply_bytes.min(MAX_IO_PAYLOAD);
        if budget < 10 {
            return Ok((IO_STATUS_QUOTA, Vec::new()));
        }
        let mut out = Vec::with_capacity(64);
        out.extend_from_slice(&(total_entries as u32).to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes()); // next_index placeholder
        out.extend_from_slice(&0u16.to_le_bytes()); // count placeholder

        let mut idx = start_index.min(total_entries);
        let mut count = 0u16;
        while idx < total_entries && usize::from(count) < cap {
            let (path, entry) = matched[idx];
            let entry_bytes = 2 + path.len() + 8 + 32;
            if out.len() + entry_bytes > budget {
                break;
            }
            let hash = decode_hex32(&entry.hash).unwrap_or([0u8; 32]);
            out.extend_from_slice(&(path.len() as u16).to_le_bytes());
            out.extend_from_slice(path.as_bytes());
            out.extend_from_slice(&entry.size.to_le_bytes());
            out.extend_from_slice(&hash);
            count += 1;
            idx += 1;
        }
        out[4..8].copy_from_slice(&(idx as u32).to_le_bytes());
        out[8..10].copy_from_slice(&count.to_le_bytes());
        Ok((IO_STATUS_OK, out))
    }

    fn handle_read(&self, dir: &Path, payload: &[u8], max_reply_bytes: usize) -> Result<(u16, Vec<u8>)> {
        if payload.len() < 11 {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        let path_len = u16::from_le_bytes([payload[0], payload[1]]) as usize;
        if path_len == 0 || path_len > MAX_WORLD_PATH_BYTES || payload.len() != 2 + path_len + 8 {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        let Ok(path) = std::str::from_utf8(&payload[2..2 + path_len]) else {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        };
        if !is_valid_world_path(path) {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        let offset = u32::from_le_bytes(payload[2 + path_len..6 + path_len].try_into().unwrap()) as u64;
        let len = u32::from_le_bytes(payload[6 + path_len..10 + path_len].try_into().unwrap()) as usize;
        if len == 0 || len > MAX_WORLD_READ_CHUNK {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        let Some(entry) = self.entries.get(path) else {
            return Ok((IO_STATUS_NOT_FOUND, Vec::new()));
        };
        let to_read = if offset >= entry.size {
            0
        } else {
            usize::try_from((entry.size - offset).min(len as u64)).unwrap_or(0)
        };
        if 8 + to_read > max_reply_bytes {
            return Ok((IO_STATUS_QUOTA, Vec::new()));
        }
        let mut out = Vec::with_capacity(8 + to_read);
        out.extend_from_slice(&entry.size.to_le_bytes());
        if to_read > 0 {
            let blob_path = dir.join(&entry.hash);
            let mut file = match std::fs::File::open(&blob_path) {
                Ok(f) => f,
                Err(_) => return Ok((IO_STATUS_NOT_FOUND, Vec::new())),
            };
            file.seek(SeekFrom::Start(offset))?;
            let mut slice = vec![0u8; to_read];
            file.read_exact(&mut slice)?;
            out.extend_from_slice(&slice);
        }
        Ok((IO_STATUS_OK, out))
    }

    fn handle_write(&mut self, dir: &Path, writable: bool, payload: &[u8]) -> Result<(u16, Vec<u8>)> {
        if !writable {
            return Ok((IO_STATUS_DENIED, Vec::new()));
        }
        if payload.len() < 11 || payload.len() > MAX_IO_PAYLOAD {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        let path_len = u16::from_le_bytes([payload[0], payload[1]]) as usize;
        if path_len == 0 || path_len > MAX_WORLD_PATH_BYTES || 10 + path_len > payload.len() {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        let Ok(path) = std::str::from_utf8(&payload[2..2 + path_len]) else {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        };
        if !is_valid_world_path(path) {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        let offset = u32::from_le_bytes(payload[2 + path_len..6 + path_len].try_into().unwrap()) as usize;
        let total_len = u32::from_le_bytes(payload[6 + path_len..10 + path_len].try_into().unwrap()) as usize;
        let chunk = &payload[10 + path_len..];
        if total_len > MAX_WORLD_FILE_BYTES
            || offset > total_len
            || offset.saturating_add(chunk.len()) > total_len
            || (total_len > 0 && chunk.is_empty())
        {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        if path_conflicts(&self.entries, path) {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }

        let replacing_bytes = self
            .entries
            .get(path)
            .map_or(0, |e| usize::try_from(e.size).unwrap_or(0));
        let other_pending: usize = self
            .uploads
            .iter()
            .filter(|(k, _)| k.as_str() != path)
            .map(|(_, u)| u.total_len)
            .sum();
        let projected_files = self.entries.len()
            + self.uploads.len()
            - usize::from(self.uploads.contains_key(path));
        if !self.entries.contains_key(path) && projected_files >= MAX_WORLD_FILES {
            return Ok((IO_STATUS_QUOTA, Vec::new()));
        }
        if self.total_bytes.saturating_sub(replacing_bytes).saturating_add(other_pending).saturating_add(total_len)
            > self.quota_bytes
        {
            return Ok((IO_STATUS_QUOTA, Vec::new()));
        }

        let full_bytes: Vec<u8> = if offset == 0 && chunk.len() == total_len {
            self.uploads.remove(path);
            chunk.to_vec()
        } else if offset == 0 {
            if !self.uploads.contains_key(path) && self.uploads.len() >= MAX_CONCURRENT_UPLOADS {
                return Ok((IO_STATUS_QUOTA, Vec::new()));
            }
            let mut buf = Vec::with_capacity(total_len);
            buf.extend_from_slice(chunk);
            self.uploads.insert(path.to_string(), PendingUpload { total_len, buf });
            return Ok((
                IO_STATUS_OK,
                self.encode_write_response(false, &[0u8; 32]),
            ));
        } else {
            let valid = self
                .uploads
                .get(path)
                .is_some_and(|u| u.total_len == total_len && u.buf.len() == offset);
            if !valid {
                self.uploads.remove(path);
                return Ok((IO_STATUS_INVALID, Vec::new()));
            }
            let upload = self.uploads.get_mut(path).unwrap();
            upload.buf.extend_from_slice(chunk);
            if upload.buf.len() < upload.total_len {
                return Ok((
                    IO_STATUS_OK,
                    self.encode_write_response(false, &[0u8; 32]),
                ));
            }
            self.uploads.remove(path).unwrap().buf
        };

        let digest: [u8; 32] = Sha256::digest(&full_bytes).into();
        let hash_hex = hex::encode(digest);
        let blob_path = dir.join(&hash_hex);
        std::fs::create_dir_all(dir)?;
        if !blob_path.exists() {
            Player::write_save_file(&blob_path, &full_bytes)?;
        }

        let prev_hash = self.entries.get(path).map(|e| e.hash.clone());
        self.entries.insert(
            path.to_string(),
            StoredEntry {
                hash: hash_hex.clone(),
                size: full_bytes.len() as u64,
            },
        );
        self.total_bytes = self
            .total_bytes
            .saturating_sub(replacing_bytes)
            .saturating_add(full_bytes.len());
        Self::persist_index(dir, &self.entries)?;

        if let Some(old_hash) = prev_hash
            && old_hash != hash_hex
            && !self.entries.values().any(|e| e.hash == old_hash)
        {
            let _ = std::fs::remove_file(dir.join(old_hash));
        }
        Ok((IO_STATUS_OK, self.encode_write_response(true, &digest)))
    }

    fn handle_delete(&mut self, dir: &Path, writable: bool, payload: &[u8]) -> Result<(u16, Vec<u8>)> {
        if !writable {
            return Ok((IO_STATUS_DENIED, Vec::new()));
        }
        if payload.len() < 3 {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        let path_len = u16::from_le_bytes([payload[0], payload[1]]) as usize;
        if path_len == 0 || path_len > MAX_WORLD_PATH_BYTES || payload.len() != 2 + path_len {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        let Ok(path) = std::str::from_utf8(&payload[2..2 + path_len]) else {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        };
        if !is_valid_world_path(path) {
            return Ok((IO_STATUS_INVALID, Vec::new()));
        }
        self.uploads.remove(path);
        let Some(removed) = self.entries.remove(path) else {
            return Ok((IO_STATUS_NOT_FOUND, Vec::new()));
        };
        self.total_bytes = self
            .total_bytes
            .saturating_sub(usize::try_from(removed.size).unwrap_or(0));
        Self::persist_index(dir, &self.entries)?;
        let still_referenced: BTreeSet<&str> = self.entries.values().map(|e| e.hash.as_str()).collect();
        if !still_referenced.contains(removed.hash.as_str()) {
            let _ = std::fs::remove_file(dir.join(removed.hash));
        }
        let mut out = Vec::with_capacity(8);
        out.extend_from_slice(&(self.total_bytes.div_ceil(1024) as u32).to_le_bytes());
        out.extend_from_slice(&((self.quota_bytes / 1024) as u32).to_le_bytes());
        Ok((IO_STATUS_OK, out))
    }

    fn encode_write_response(&self, committed: bool, hash: &[u8; 32]) -> Vec<u8> {
        let mut out = Vec::with_capacity(41);
        out.push(u8::from(committed));
        out.extend_from_slice(hash);
        out.extend_from_slice(&(self.total_bytes.div_ceil(1024) as u32).to_le_bytes());
        out.extend_from_slice(&((self.quota_bytes / 1024) as u32).to_le_bytes());
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_write(path: &str, offset: u32, total: u32, chunk: &[u8]) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&(path.len() as u16).to_le_bytes());
        buf.extend_from_slice(path.as_bytes());
        buf.extend_from_slice(&offset.to_le_bytes());
        buf.extend_from_slice(&total.to_le_bytes());
        buf.extend_from_slice(chunk);
        buf
    }

    fn encode_read(path: &str, offset: u32, len: u32) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&(path.len() as u16).to_le_bytes());
        buf.extend_from_slice(path.as_bytes());
        buf.extend_from_slice(&offset.to_le_bytes());
        buf.extend_from_slice(&len.to_le_bytes());
        buf
    }

    fn encode_list(prefix: &str, start: u32, max_entries: u16) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&(prefix.len() as u16).to_le_bytes());
        buf.extend_from_slice(prefix.as_bytes());
        buf.extend_from_slice(&start.to_le_bytes());
        buf.extend_from_slice(&max_entries.to_le_bytes());
        buf
    }

    fn encode_delete(path: &str) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&(path.len() as u16).to_le_bytes());
        buf.extend_from_slice(path.as_bytes());
        buf
    }

    #[test]
    fn chunked_write_lazy_read_list_delete_and_persistence() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().join("world");
        let mut store = WorldTreeStore::default();

        // Stream a 300 KiB tile across two chunks (> MAX_IO_PAYLOAD).
        let big: Vec<u8> = (0..300_000).map(|i| (i % 251) as u8).collect();
        let (st1, res1) = store.handle(
            &dir,
            true,
            IO_OP_WORLD_WRITE,
            &[0, 0],
            &encode_write("planets/0/cells/1_2.bin", 0, big.len() as u32, &big[..200_000]),
            MAX_IO_PAYLOAD,
        )?;
        assert_eq!(st1, IO_STATUS_OK);
        assert_eq!(res1[0], 0); // intermediate chunk

        let (st2, res2) = store.handle(
            &dir,
            true,
            IO_OP_WORLD_WRITE,
            &[0, 0],
            &encode_write("planets/0/cells/1_2.bin", 200_000, big.len() as u32, &big[200_000..]),
            MAX_IO_PAYLOAD,
        )?;
        assert_eq!(st2, IO_STATUS_OK);
        assert_eq!(res2[0], 1); // committed
        let expected_hash: [u8; 32] = Sha256::digest(&big).into();
        assert_eq!(&res2[1..33], &expected_hash);

        // Fresh store reloads index lazily from disk and serves exact range reads.
        let mut reloaded = WorldTreeStore::default();
        let (lst, lres) = reloaded.handle(
            &dir,
            false,
            IO_OP_WORLD_LIST,
            &[0, 0],
            &encode_list("planets/0", 0, 16),
            MAX_IO_PAYLOAD,
        )?;
        assert_eq!(lst, IO_STATUS_OK);
        assert_eq!(u32::from_le_bytes(lres[0..4].try_into().unwrap()), 1);
        assert_eq!(u16::from_le_bytes(lres[8..10].try_into().unwrap()), 1);

        let (rst, rres) = reloaded.handle(
            &dir,
            false,
            IO_OP_WORLD_READ,
            &[0, 0],
            &encode_read("planets/0/cells/1_2.bin", 199_990, 32),
            MAX_IO_PAYLOAD,
        )?;
        assert_eq!(rst, IO_STATUS_OK);
        assert_eq!(u64::from_le_bytes(rres[0..8].try_into().unwrap()), big.len() as u64);
        assert_eq!(&rres[8..], &big[199_990..200_022]);

        // Read-only role rejects writes/deletes; reserved paths rejected.
        let (wst, _) = reloaded.handle(
            &dir,
            false,
            IO_OP_WORLD_WRITE,
            &[0, 0],
            &encode_write("a.bin", 0, 1, &[1]),
            MAX_IO_PAYLOAD,
        )?;
        assert_eq!(wst, IO_STATUS_DENIED);
        let (bad, _) = reloaded.handle(
            &dir,
            true,
            IO_OP_WORLD_WRITE,
            &[0, 0],
            &encode_write(".hashtree/world.json", 0, 2, b"{}"),
            MAX_IO_PAYLOAD,
        )?;
        assert_eq!(bad, IO_STATUS_INVALID);

        // Delete removes file and frees space.
        let (dst, dres) = reloaded.handle(
            &dir,
            true,
            IO_OP_WORLD_DELETE,
            &[0, 0],
            &encode_delete("planets/0/cells/1_2.bin"),
            MAX_IO_PAYLOAD,
        )?;
        assert_eq!(dst, IO_STATUS_OK);
        assert_eq!(u32::from_le_bytes(dres[0..4].try_into().unwrap()), 0);
        let (missing, _) = reloaded.handle(
            &dir,
            false,
            IO_OP_WORLD_READ,
            &[0, 0],
            &encode_read("planets/0/cells/1_2.bin", 0, 16),
            MAX_IO_PAYLOAD,
        )?;
        assert_eq!(missing, IO_STATUS_NOT_FOUND);
        Ok(())
    }
}
