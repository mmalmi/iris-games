//! Bounded on-disk cache for precompiled Wasmtime `.cwasm` artifacts.
//!
//! Entries are keyed by `SHA-256(wasm_bytes || engine_fingerprint)` where
//! `engine_fingerprint` binds the Wasmtime version, CPU architecture, OS, and
//! `Engine::precompile_compatibility_hash`. Artifacts are written atomically
//! with restrictive permissions and verified against a SHA-256 sidecar in memory
//! before `Module::deserialize` so corrupt or stale files are transparently rebuilt.
use anyhow::{Context, Result};
use sha2::{Digest, Sha256};
use std::{
    collections::hash_map::DefaultHasher,
    fs,
    hash::{Hash, Hasher},
    io::Write,
    path::{Path, PathBuf},
    time::SystemTime,
};
use wasmtime::{Engine, Module};

const MAX_CACHE_ENTRIES: usize = 32;
const MAX_CACHE_BYTES: u64 = 256 * 1024 * 1024;
const FORMAT_TAG: &[u8] = b"iris-cwasm-v2";

pub(crate) fn cache_key(engine: &Engine, wasm: &[u8], memory_mib: u16) -> String {
    let mut compat = DefaultHasher::new();
    engine.precompile_compatibility_hash().hash(&mut compat);
    let mut hasher = Sha256::new();
    hasher.update(FORMAT_TAG);
    hasher.update(std::env::consts::ARCH.as_bytes());
    hasher.update(std::env::consts::OS.as_bytes());
    hasher.update(compat.finish().to_le_bytes());
    hasher.update(memory_mib.to_le_bytes());
    hasher.update((wasm.len() as u64).to_le_bytes());
    hasher.update(wasm);
    hex::encode(hasher.finalize())
}

fn artifact_paths(dir: &Path, key: &str) -> (PathBuf, PathBuf) {
    (
        dir.join(format!("{key}.cwasm")),
        dir.join(format!("{key}.sha256")),
    )
}

pub(crate) fn load_or_compile_with_progress(
    engine: &Engine,
    wasm: &[u8],
    memory_mib: u16,
    cache_dir: Option<&Path>,
    on_phase: Option<&(dyn Fn(&str) + Sync)>,
) -> Result<Module> {
    let Some(dir) = cache_dir else {
        if let Some(cb) = on_phase {
            cb("Compiling WebAssembly…");
        }
        super::policy::check(wasm, memory_mib)?;
        return Module::new(engine, wasm).map_err(|e| anyhow::anyhow!("{e}"));
    };
    let key = cache_key(engine, wasm, memory_mib);
    let (cwasm_path, sha_path) = artifact_paths(dir, &key);
    // A cache entry is only persisted after `policy::check(wasm, memory_mib)` succeeds,
    // and its filename key commits to the full SHA-256 of `(wasm, memory_mib, engine)`.
    if cwasm_path.is_file() && sha_path.is_file() {
        if let Some(cb) = on_phase {
            cb("Loading WebAssembly…");
        }
        if let Some(module) = try_load_cached(engine, &cwasm_path, &sha_path) {
            return Ok(module);
        }
    }
    if let Some(cb) = on_phase {
        cb("Compiling WebAssembly…");
    }
    super::policy::check(wasm, memory_mib)?;
    let module = Module::new(engine, wasm).map_err(|e| anyhow::anyhow!("{e}"))?;
    // Serialize and persist off the critical launch path so first-launch time is never slowed by disk I/O.
    let dir_owned = dir.to_path_buf();
    let module_clone = module.clone();
    std::thread::Builder::new()
        .name("iris-cwasm-save".into())
        .spawn(move || {
            let _ = store_module(&dir_owned, &key, &module_clone);
        })
        .ok();
    Ok(module)
}

#[cfg(test)]
pub(crate) fn load_or_compile_sync(
    engine: &Engine,
    wasm: &[u8],
    memory_mib: u16,
    cache_dir: &Path,
) -> Result<(Module, bool)> {
    let key = cache_key(engine, wasm, memory_mib);
    let (cwasm_path, sha_path) = artifact_paths(cache_dir, &key);
    if let Some(module) = try_load_cached(engine, &cwasm_path, &sha_path) {
        return Ok((module, true));
    }
    super::policy::check(wasm, memory_mib)?;
    let module = Module::new(engine, wasm).map_err(|e| anyhow::anyhow!("{e}"))?;
    store_module(cache_dir, &key, &module)?;
    Ok((module, false))
}

fn try_load_cached(engine: &Engine, cwasm_path: &Path, sha_path: &Path) -> Option<Module> {
    let expected = fs::read(sha_path).ok()?;
    if expected.len() != 32 {
        return None;
    }
    let meta = fs::metadata(cwasm_path).ok()?;
    if meta.len() > MAX_CACHE_BYTES {
        let _ = fs::remove_file(cwasm_path);
        let _ = fs::remove_file(sha_path);
        return None;
    }
    let bytes = fs::read(cwasm_path).ok()?;
    let actual: [u8; 32] = Sha256::digest(&bytes).into();
    if actual.as_slice() != expected.as_slice() {
        let _ = fs::remove_file(cwasm_path);
        let _ = fs::remove_file(sha_path);
        return None;
    }
    // SAFETY: `bytes` came from `cwasm_path` in the private app cache directory,
    // matched our SHA-256 sidecar written from `Module::serialize` in memory (no TOCTOU
    // or mmap SIGBUS window), and `Engine::precompile_compatibility_hash` is bound into
    // both the filename key and Wasmtime's own header validation.
    match unsafe { Module::deserialize(engine, &bytes) } {
        Ok(module) => {
            // Bump sidecar mtime without truncating or rewriting the digest file
            // (avoids concurrent reader races and Windows AV re-scans on cache hit).
            let _ = fs::OpenOptions::new()
                .write(true)
                .open(sha_path)
                .and_then(|f| f.set_modified(SystemTime::now()));
            Some(module)
        }
        Err(_) => {
            let _ = fs::remove_file(cwasm_path);
            let _ = fs::remove_file(sha_path);
            None
        }
    }
}

fn write_atomic(dir: &Path, dest: &Path, bytes: &[u8]) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tmp
            .as_file()
            .set_permissions(fs::Permissions::from_mode(0o600));
    }
    tmp.write_all(bytes)?;
    // Close our file handle before renaming (required on Windows to avoid
    // self-sharing conflicts and transient AV/reader locks during MoveFileExW).
    #[cfg(windows)]
    {
        let mut temp_path = tmp.into_temp_path();
        const ERROR_ACCESS_DENIED: i32 = 5;
        const ERROR_SHARING_VIOLATION: i32 = 32;
        for attempt in 0..6 {
            match temp_path.persist(dest) {
                Ok(()) => return Ok(()),
                Err(err)
                    if attempt < 5
                        && matches!(
                            err.error.raw_os_error(),
                            Some(ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION)
                        ) =>
                {
                    temp_path = err.path;
                    std::thread::sleep(std::time::Duration::from_millis(5 * (attempt + 1)));
                }
                Err(err) => return Err(err.error.into()),
            }
        }
        unreachable!()
    }
    #[cfg(not(windows))]
    {
        let temp_path = tmp.into_temp_path();
        temp_path.persist(dest).map_err(|e| e.error)?;
        Ok(())
    }
}

pub(crate) fn store_module(dir: &Path, key: &str, module: &Module) -> Result<()> {
    fs::create_dir_all(dir)?;
    let bytes = module.serialize().map_err(|e| anyhow::anyhow!("{e}"))?;
    if bytes.len() as u64 > MAX_CACHE_BYTES {
        return Ok(());
    }
    let digest: [u8; 32] = Sha256::digest(&bytes).into();
    let (cwasm_path, sha_path) = artifact_paths(dir, key);
    write_atomic(dir, &cwasm_path, &bytes).context("Failed to write cwasm artifact")?;
    write_atomic(dir, &sha_path, &digest).context("Failed to write cwasm digest")?;
    prune_cache(dir);
    Ok(())
}

fn prune_cache(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<(String, u64, SystemTime)> = Vec::new();
    let mut total_bytes = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("cwasm") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let size = meta.len();
        let sha_mtime = dir
            .join(format!("{stem}.sha256"))
            .metadata()
            .and_then(|m| m.modified())
            .ok();
        let mtime = sha_mtime
            .or_else(|| meta.modified().ok())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        total_bytes = total_bytes.saturating_add(size);
        items.push((stem.to_owned(), size, mtime));
    }
    if items.len() <= MAX_CACHE_ENTRIES && total_bytes <= MAX_CACHE_BYTES {
        return;
    }
    items.sort_by_key(|(_, _, mtime)| *mtime);
    let mut count = items.len();
    for (stem, size, _) in items {
        if count <= MAX_CACHE_ENTRIES && total_bytes <= MAX_CACHE_BYTES {
            break;
        }
        let (cwasm_path, sha_path) = artifact_paths(dir, &stem);
        let _ = fs::remove_file(cwasm_path);
        let _ = fs::remove_file(sha_path);
        count = count.saturating_sub(1);
        total_bytes = total_bytes.saturating_sub(size);
    }
}
