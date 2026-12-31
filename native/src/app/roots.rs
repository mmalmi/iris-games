//! Package-scoped retention for the optional local storage ABI. Only named
//! data crosses a native player restart. The capture sink is separate.
use super::*;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

type Hash = [u8; 32];
type Names = BTreeMap<String, Vec<Hash>>;
type Blobs = BTreeMap<Hash, Vec<u8>>;
const MAX_BLOCKS: usize = 4096;
const MAX_REFS: usize = 16384;
const MAX_NAMES: usize = 128;

fn valid(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

fn decode(op: u16, payload: &[u8]) -> Option<(&str, Vec<Hash>)> {
    let (&n, bytes) = payload.split_first()?;
    let (label, rest) = bytes.split_at_checked(n as usize)?;
    let name = std::str::from_utf8(label).ok()?;
    if !valid(name)
        || !rest.len().is_multiple_of(32)
        || rest.len() > MAX_BLOCKS * 32
        || (op == IO_OP_RETAIN) == rest.is_empty()
    {
        return None;
    }
    let mut seen = BTreeSet::new();
    let hashes = rest
        .chunks_exact(32)
        .map(|h| <Hash>::try_from(h).unwrap())
        .filter(|h| seen.insert(*h))
        .collect();
    Some((name, hashes))
}

fn read_names(path: &Path) -> Result<Names> {
    let Some(bytes) = Player::read_save_file(&path.join("index"))? else {
        return Ok(Names::new());
    };
    let names: Names = serde_json::from_slice(&bytes)?;
    ensure!(
        names.len() <= MAX_NAMES && names.values().map(Vec::len).sum::<usize>() <= MAX_REFS,
        "Oversized storage index"
    );
    ensure!(
        names
            .iter()
            .all(|(name, set)| valid(name) && (1..=MAX_BLOCKS).contains(&set.len())),
        "Invalid storage index"
    );
    Ok(names)
}

fn referenced(names: &Names) -> BTreeSet<Hash> {
    names.values().flatten().copied().collect()
}

#[derive(Default)]
pub(super) struct Bucket {
    names: Option<Names>,
    loaded_path: Option<PathBuf>,
}

impl Bucket {
    pub fn reset(&mut self) {
        self.names = None;
        self.loaded_path = None;
    }

    pub fn load(&mut self, path: &Path, blobs: &mut Blobs, used: &mut usize) -> Result<()> {
        if self.names.is_some() && self.loaded_path.as_deref() == Some(path) {
            return Ok(());
        }
        let names = read_names(path)?;
        let mut loaded = Blobs::new();
        let mut size = 0;
        for hash in referenced(&names) {
            let bytes = Player::read_save_file(&path.join(hex::encode(hash)))?
                .context("Missing storage block")?;
            size += bytes.len();
            ensure!(
                size <= DEFAULT_EXTRA_QUOTA_BYTES
                    && bytes.len() <= 240 * 1024
                    && !bytes.is_empty()
                    && Hash::from(Sha256::digest(&bytes)) == hash,
                "Invalid storage block"
            );
            loaded.insert(hash, bytes);
        }
        *blobs = loaded;
        *used = size;
        self.names = Some(names);
        self.loaded_path = Some(path.to_path_buf());
        Ok(())
    }

    pub fn request(
        &mut self,
        path: &Path,
        blobs: &mut Blobs,
        used: &mut usize,
        op: u16,
        payload: &[u8],
    ) -> Result<(u16, Option<Hash>)> {
        let Some((name, hashes)) = decode(op, payload) else {
            return Ok((IO_STATUS_INVALID, None));
        };
        let current = self.names.as_ref().context("Storage unavailable")?;
        if op == IO_OP_RESOLVE {
            return Ok(match current.get(name) {
                Some(list) => (IO_STATUS_OK, Some(list[0])),
                None => (IO_STATUS_NOT_FOUND, None),
            });
        }
        let mut next = current.clone();
        if op == IO_OP_RELEASE {
            if next.remove(name).is_none() {
                return Ok((IO_STATUS_NOT_FOUND, None));
            }
        } else {
            if hashes.iter().any(|h| !blobs.contains_key(h)) {
                return Ok((IO_STATUS_NOT_FOUND, None));
            }
            next.insert(name.to_string(), hashes);
        }
        if next.len() > MAX_NAMES || next.values().map(Vec::len).sum::<usize>() > MAX_REFS {
            return Ok((IO_STATUS_QUOTA, None));
        }
        std::fs::create_dir_all(path)?;
        let lock = std::fs::File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(path.join("lock"))?;
        lock.try_lock()?;
        ensure!(
            *current == read_names(path)?,
            "Storage changed in another player"
        );
        let before = referenced(current);
        let after = referenced(&next);
        // Persist new blocks before the atomic index swap. No game-provided
        // text becomes a file path. Drop obsolete blocks only after commit.
        let mut staged = Vec::new();
        let mut write = || -> Result<()> {
            for h in after.difference(&before) {
                let file = path.join(hex::encode(h));
                Player::write_save_file(&file, &blobs[h])?;
                staged.push(file);
            }
            Player::write_save_file(&path.join("index"), &serde_json::to_vec(&next)?)
        };
        if let Err(error) = write() {
            for file in staged {
                let _ = std::fs::remove_file(file);
            }
            return Err(error);
        }
        self.names = Some(next);
        for h in before.difference(&after) {
            if let Some(data) = blobs.remove(h) {
                *used -= data.len()
            }
            let _ = std::fs::remove_file(path.join(hex::encode(h)));
        }
        Ok((IO_STATUS_OK, None))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retained_blocks_survive_restart_and_last_release_collects() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path();
        let mut bucket = Bucket::default();
        let mut blobs = Blobs::new();
        let mut used = 0;
        bucket.load(path, &mut blobs, &mut used)?;
        let hash: Hash = Sha256::digest(b"abc").into();
        blobs.insert(hash, b"abc".to_vec());
        used += 3;
        for label in [b'a', b'b'] {
            let mut retain = vec![1, label];
            retain.extend_from_slice(&hash);
            assert_eq!(
                bucket
                    .request(path, &mut blobs, &mut used, IO_OP_RETAIN, &retain)?
                    .0,
                IO_STATUS_OK
            );
        }
        let mut bucket = Bucket::default();
        blobs.clear();
        bucket.load(path, &mut blobs, &mut used)?;
        assert_eq!(used, 3);
        assert_eq!(
            bucket
                .request(path, &mut blobs, &mut used, IO_OP_RELEASE, b"\x01a")?
                .0,
            IO_STATUS_OK
        );
        assert_eq!(
            bucket
                .request(path, &mut blobs, &mut used, IO_OP_RESOLVE, b"\x01b")?
                .1,
            Some(hash)
        );
        assert_eq!(
            bucket
                .request(path, &mut blobs, &mut used, IO_OP_RELEASE, b"\x01b")?
                .0,
            IO_STATUS_OK
        );
        assert_eq!(used, 0);
        assert!(!path.join(hex::encode(hash)).exists());
        Ok(())
    }
}
