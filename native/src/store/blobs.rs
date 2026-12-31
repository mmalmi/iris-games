//! Hashtree-owned CHK-encrypted file storage, P2P seeding allowlist, shrunk avatar disk LRU,
//! and Blossom write/read routing. Feature modules (such as profile editing) write files here
//! instead of calling Blossom servers directly; this Hashtree store encrypts with CHK (so
//! servers like `upload.iris.to` accept the ciphertext blocks), persists verified blocks locally
//! for P2P seeding, and decides which Blossom servers (if any) outbound writes mirror to.
use super::{
    BLOCK_CACHE_MAX_ITEM, MIRRORS, cached_block, sanitize_blossom_server_url,
    select_latest_blossom_servers, write_cached_block_to,
};
use crate::net::announce::query_social_lists;
use anyhow::{Context, Result, bail, ensure};
use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{StreamExt, stream::FuturesUnordered};
use hashtree_core::{
    Cid, Hash, HashTree, HashTreeConfig, MemoryStore, NHashData, Store, StoreError, nhash_decode,
    nhash_encode_full,
};
use nostr::{Event, EventBuilder, Keys, Kind, PublicKey, Tag, Timestamp};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime},
};
use url::Url;

pub const DEFAULT_BLOSSOM_WRITE_URL: &str = "https://upload.iris.to";
pub const DEFAULT_BLOSSOM_READ_HOST: &str = "cdn.iris.to";
pub const BLOSSOM_AUTH_KIND: u16 = 24242;
pub const BLOSSOM_AUTH_EXPIRATION_SECONDS: u64 = 300;
pub const MAX_PUBLIC_BLOB_BYTES: usize = 10 * 1024 * 1024;
const HTREE_CHUNK_SIZE: usize = 2 * 1024 * 1024;
const MAX_PUBLIC_BLOBS: usize = 128;
const MAX_PUBLIC_BLOBS_INDEX_BYTES: u64 = 16 * 1024;
const MAX_AVATAR_THUMB_FILES: usize = 256;
const MAX_AVATAR_THUMB_TOTAL_BYTES: u64 = 4 * 1024 * 1024;
const MAX_AVATAR_THUMB_SINGLE_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug)]
pub struct HashtreeFileWrite {
    pub cid: Cid,
    pub hash: Hash,
    pub hash_hex: String,
    pub nhash: String,
    /// Canonical `htree://<nhash>/<filename>` URL (CHK-encrypted, matching Iris Chat).
    pub url: String,
    pub stored_local: bool,
    pub servers: Vec<String>,
}

fn public_blobs_index(root: &Path) -> PathBuf {
    root.join("Discovery").join("public-blobs.json")
}

/// Load explicitly published blob hashes (e.g. CHK-encrypted profile pictures) eligible for P2P seeding.
pub(crate) fn load_public_blobs(root: &Path) -> HashSet<Hash> {
    let path = public_blobs_index(root);
    let Ok(file) = std::fs::File::open(path) else {
        return HashSet::new();
    };
    let mut raw = Vec::new();
    if file
        .take(MAX_PUBLIC_BLOBS_INDEX_BYTES)
        .read_to_end(&mut raw)
        .is_err()
    {
        return HashSet::new();
    }
    let Ok(list) = serde_json::from_slice::<Vec<String>>(&raw) else {
        return HashSet::new();
    };
    list.into_iter()
        .take(MAX_PUBLIC_BLOBS)
        .filter_map(|hex_str| {
            let bytes = hex::decode(hex_str).ok()?;
            Hash::try_from(bytes.as_slice()).ok()
        })
        .collect()
}

pub(crate) fn record_public_blobs(root: &Path, hashes: &[Hash]) {
    if hashes.is_empty() {
        return;
    }
    let path = public_blobs_index(root);
    let Some(dir) = path.parent() else {
        return;
    };
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    let mut entries: Vec<String> = std::fs::File::open(&path)
        .ok()
        .and_then(|f| {
            let mut raw = Vec::new();
            f.take(MAX_PUBLIC_BLOBS_INDEX_BYTES)
                .read_to_end(&mut raw)
                .ok()?;
            serde_json::from_slice::<Vec<String>>(&raw).ok()
        })
        .unwrap_or_default();
    for hash in hashes {
        let encoded = hex::encode(hash);
        entries.retain(|existing| existing != &encoded);
        entries.insert(0, encoded);
    }
    entries.truncate(MAX_PUBLIC_BLOBS);
    if let Ok(mut tmp) = tempfile::NamedTempFile::new_in(dir)
        && serde_json::to_writer(&mut tmp, &entries).is_ok()
        && tmp.flush().is_ok()
    {
        let _ = tmp.persist(path);
    }
}

fn avatar_thumb_path(root: &Path, key: &str) -> PathBuf {
    let digest: [u8; 32] = Sha256::digest(key.as_bytes()).into();
    root.join("Avatars")
        .join(format!("{}.png", hex::encode(digest)))
}

/// Load a previously shrunk 64×64 circular avatar PNG from `<app_root>/Avatars`.
pub(crate) fn load_shrunk_avatar_png(root: &Path, key: &str) -> Option<Vec<u8>> {
    let path = avatar_thumb_path(root, key);
    let file = std::fs::File::open(&path).ok()?;
    let mut raw = Vec::new();
    file.take(MAX_AVATAR_THUMB_SINGLE_BYTES as u64 + 1)
        .read_to_end(&mut raw)
        .ok()?;
    if raw.is_empty() || raw.len() > MAX_AVATAR_THUMB_SINGLE_BYTES {
        let _ = std::fs::remove_file(&path);
        return None;
    }
    Some(raw)
}

/// Save a shrunk 64×64 circular avatar PNG into `<app_root>/Avatars` and enforce bounded LRU caps.
pub(crate) fn save_shrunk_avatar_png(root: &Path, key: &str, png: &[u8]) {
    if png.is_empty() || png.len() > MAX_AVATAR_THUMB_SINGLE_BYTES {
        return;
    }
    let dir = root.join("Avatars");
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = avatar_thumb_path(root, key);
    if let Ok(mut tmp) = tempfile::NamedTempFile::new_in(&dir)
        && tmp.write_all(png).is_ok()
        && tmp.flush().is_ok()
    {
        let _ = tmp.persist(&path);
    }
    prune_avatar_thumbs(&dir);
}

fn prune_avatar_thumbs(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, u64, SystemTime)> = entries
        .flatten()
        .filter_map(|e| {
            let path = e.path();
            if path.extension().and_then(|s| s.to_str()) != Some("png") {
                return None;
            }
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            Some((path, meta.len(), modified))
        })
        .collect();
    let total_bytes: u64 = files.iter().map(|(_, len, _)| *len).sum();
    if files.len() <= MAX_AVATAR_THUMB_FILES && total_bytes <= MAX_AVATAR_THUMB_TOTAL_BYTES {
        return;
    }
    files.sort_by_key(|(_, _, modified)| std::cmp::Reverse(*modified));
    let mut kept_bytes = 0u64;
    for (idx, (path, len, _)) in files.into_iter().enumerate() {
        if idx < MAX_AVATAR_THUMB_FILES
            && kept_bytes.saturating_add(len) <= MAX_AVATAR_THUMB_TOTAL_BYTES
        {
            kept_bytes = kept_bytes.saturating_add(len);
        } else {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let unreserved = matches!(
            *byte,
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
        );
        if unreserved {
            out.push(*byte as char);
        } else {
            out.push('%');
            let hi = (byte >> 4) & 0xf;
            let lo = byte & 0xf;
            let hex_digit = |n: u8| if n < 10 { b'0' + n } else { b'A' + (n - 10) } as char;
            out.push(hex_digit(hi));
            out.push(hex_digit(lo));
        }
    }
    out
}

fn percent_decode_component(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn is_safe_raster_extension(name: &str) -> bool {
    let Some((_, ext)) = name.rsplit_once('.') else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "avif" | "bmp"
    )
}

fn has_disallowed_filename_chars(name: &str) -> bool {
    name.is_empty()
        || name.len() > 128
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.chars().any(char::is_control)
}

/// Parse and validate an `htree://nhash1…[/<filename>]` or `nhash://nhash1…[/<filename>]`
/// profile picture reference (accepting CHK-encrypted and plain unencrypted nhashes, rejecting SVG).
pub fn parse_htree_picture_url(raw: &str) -> Option<(Cid, Option<String>, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return None;
    }
    let rest = trimmed
        .strip_prefix("htree://")
        .or_else(|| trimmed.strip_prefix("nhash://"))?;
    let (nhash, raw_name) = match rest.split_once('/') {
        Some((h, name)) => {
            if name.is_empty() || name.contains('/') {
                return None;
            }
            (h, Some(name))
        }
        None => (rest, None),
    };
    if !nhash.starts_with("nhash1") || nhash.len() > 200 {
        return None;
    }
    let decoded = nhash_decode(nhash).ok()?;
    if let Some(key) = decoded.decrypt_key
        && key.mode().is_randomized()
    {
        return None;
    }
    if nhash_encode_full(&decoded).ok().as_deref() != Some(nhash) {
        return None;
    }
    let cid = Cid {
        hash: decoded.hash,
        key: decoded.decrypt_key,
    };
    let filename = match raw_name {
        Some(encoded) => {
            let decoded_name = percent_decode_component(encoded)?;
            if has_disallowed_filename_chars(&decoded_name)
                || !is_safe_raster_extension(&decoded_name)
            {
                return None;
            }
            Some(decoded_name)
        }
        None => None,
    };
    let canonical = match &filename {
        Some(name) => format!("htree://{nhash}/{}", percent_encode_component(name)),
        None => format!("htree://{nhash}"),
    };
    Some((cid, filename, canonical))
}

pub fn sanitize_htree_picture_url(raw: &str) -> Option<String> {
    parse_htree_picture_url(raw).map(|(_, _, canonical)| canonical)
}

fn extension_for_mime(mime: &str, file_name: &str) -> &'static str {
    match mime {
        "image/jpeg" => ".jpg",
        "image/webp" => ".webp",
        "image/gif" => ".gif",
        "image/avif" => ".avif",
        "image/bmp" => ".bmp",
        "image/png" => ".png",
        _ => {
            let lower = file_name.to_ascii_lowercase();
            if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
                ".jpg"
            } else if lower.ends_with(".webp") {
                ".webp"
            } else if lower.ends_with(".gif") {
                ".gif"
            } else if lower.ends_with(".avif") {
                ".avif"
            } else if lower.ends_with(".bmp") {
                ".bmp"
            } else {
                ".png"
            }
        }
    }
}

pub fn format_htree_picture_url(nhash: &str, file_name: &str, mime: &str) -> String {
    let base = file_name.trim().rsplit(['/', '\\']).next().unwrap_or("");
    let clean: String = base
        .chars()
        .filter(|&c| !c.is_control() && c != '/' && c != '\\')
        .collect();
    let clean = clean.trim();
    let safe_name =
        if !clean.is_empty() && clean != "." && clean != ".." && is_safe_raster_extension(clean) {
            if clean.len() <= 96 {
                clean.to_owned()
            } else {
                let ext = clean
                    .rsplit_once('.')
                    .map(|(_, e)| format!(".{e}"))
                    .unwrap_or_else(|| extension_for_mime(mime, file_name).to_owned());
                let stem_max = 96usize.saturating_sub(ext.len()).max(1);
                let stem: String = clean.chars().take(stem_max).collect();
                format!("{stem}{ext}")
            }
        } else {
            let ext = extension_for_mime(mime, file_name);
            let stem_raw = if !clean.is_empty() && clean != "." && clean != ".." {
                clean.rsplit_once('.').map_or(clean, |(s, _)| s)
            } else {
                "avatar"
            };
            let stem_max = 96usize.saturating_sub(ext.len()).max(1);
            let stem: String = stem_raw.chars().take(stem_max).collect();
            let stem = if stem.is_empty() { "avatar" } else { &stem };
            format!("{stem}{ext}")
        };
    format!("htree://{nhash}/{}", percent_encode_component(&safe_name))
}

/// Read explicit Blossom server override from `IRIS_GAMES_BLOSSOM_SERVERS`.
/// - Unset: `None` (Hashtree defaults apply).
/// - Empty (`""` / whitespace): `Some(vec![])` (Blossom-free local/P2P-only mode).
/// - Comma-separated URLs: `Some(normalized_urls)`.
pub(crate) fn configured_blossom_env() -> Option<Vec<String>> {
    let raw = std::env::var("IRIS_GAMES_BLOSSOM_SERVERS").ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Some(Vec::new());
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for part in trimmed.split(',') {
        let candidate = part.trim().trim_end_matches('/');
        if candidate.is_empty() {
            continue;
        }
        if let Some(url) = sanitize_configured_blossom_url(candidate)
            && seen.insert(url.clone())
        {
            out.push(url);
        }
    }
    Some(out)
}

fn sanitize_configured_blossom_url(candidate: &str) -> Option<String> {
    if let Some(url) = sanitize_blossom_server_url(candidate) {
        return Some(url);
    }
    #[cfg(test)]
    {
        let parsed = Url::parse(candidate).ok()?;
        if parsed.scheme() == "http" && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"))
        {
            return Some(parsed.as_str().trim_end_matches('/').to_string());
        }
    }
    None
}

async fn resolve_write_blossom_servers(
    author: PublicKey,
    explicit_override: Option<&[String]>,
) -> Vec<String> {
    if let Some(list) = explicit_override {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for s in list {
            let norm = s.trim().trim_end_matches('/').to_owned();
            if !norm.is_empty() && seen.insert(norm.clone()) {
                out.push(norm);
            }
        }
        return out;
    }

    if let Some(configured) = configured_blossom_env() {
        if configured.is_empty() {
            return Vec::new();
        }
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for url in configured {
            if let Ok(parsed) = Url::parse(&url) {
                match parsed.host_str().map(|h| h.to_ascii_lowercase()).as_deref() {
                    Some("cdn.iris.to") => {
                        if seen.insert(DEFAULT_BLOSSOM_WRITE_URL.to_string()) {
                            out.push(DEFAULT_BLOSSOM_WRITE_URL.to_string());
                        }
                    }
                    Some("blossom.primal.net") => {}
                    _ => {
                        if seen.insert(url.clone()) {
                            out.push(url);
                        }
                    }
                }
            }
        }
        return out;
    }

    #[cfg(test)]
    if std::env::var_os("IRIS_GAMES_TEST_LAN").is_some() {
        return Vec::new();
    }

    let mut out = vec![DEFAULT_BLOSSOM_WRITE_URL.to_owned()];
    let mut seen: HashSet<String> = out.iter().cloned().collect();
    let events = query_social_lists(&[author], &[10063]).await;
    for url in select_latest_blossom_servers(&events, author) {
        if seen.insert(url.clone()) {
            out.push(url);
        }
    }
    out
}

async fn resolve_read_blossom_servers(author: Option<PublicKey>) -> Vec<String> {
    let mut out = match configured_blossom_env() {
        Some(list) => list,
        None => {
            #[cfg(test)]
            if std::env::var_os("IRIS_GAMES_TEST_LAN").is_some() {
                return Vec::new();
            }
            MIRRORS.iter().map(|s| (*s).to_owned()).collect()
        }
    };
    if out.is_empty() {
        return out;
    }
    let mut seen: HashSet<String> = out.iter().cloned().collect();
    if let Some(pk) = author {
        let events = query_social_lists(&[pk], &[10063]).await;
        for url in select_latest_blossom_servers(&events, pk) {
            if seen.insert(url.clone()) {
                out.push(url);
            }
        }
    }
    out
}

fn build_blossom_auth_event(
    keys: &Keys,
    file_name: &str,
    hash_hex: &str,
    now_sec: u64,
) -> Result<Event> {
    let safe_name = file_name
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("blob");
    let expiration = now_sec.saturating_add(BLOSSOM_AUTH_EXPIRATION_SECONDS);
    let tags = vec![
        Tag::parse(["t", "upload"])?,
        Tag::parse(["x", hash_hex])?,
        Tag::parse(["expiration", &expiration.to_string()])?,
    ];
    EventBuilder::new(Kind::from(BLOSSOM_AUTH_KIND), format!("Upload {safe_name}"))
        .tags(tags)
        .custom_created_at(Timestamp::from(now_sec))
        .sign_with_keys(keys)
        .context("Could not authorize upload.")
}

fn validate_blossom_upload_response(
    status: u16,
    body_text: &str,
    reason_header: Option<&str>,
    hash_hex: &str,
) -> Result<()> {
    if !(200..300).contains(&status) {
        if let Some(reason) = reason_header.map(str::trim).filter(|s| !s.is_empty()) {
            bail!("{reason}");
        }
        if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(body_text) {
            for key in ["error", "message"] {
                if let Some(msg) = map.get(key).and_then(Value::as_str).map(str::trim)
                    && !msg.is_empty()
                {
                    bail!("{msg}");
                }
            }
        }
        let plain = body_text.trim();
        if !plain.is_empty() && plain.len() <= 160 {
            bail!("{plain}");
        }
        bail!("Upload failed (HTTP {status}).");
    }

    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(body_text)
        && let Some(sha) = map.get("sha256").and_then(Value::as_str)
        && !sha.eq_ignore_ascii_case(hash_hex)
    {
        bail!("Uploaded block checksum did not match.");
    }
    Ok(())
}

/// CHK-encrypt a file into Hashtree blocks, persist every ciphertext block locally (for immediate
/// local reads and P2P seeding), and mirror those encrypted blocks to whichever Blossom write
/// servers Hashtree selects (if any).
pub async fn put_encrypted_file(
    root: Option<&Path>,
    keys: &Keys,
    bytes: &[u8],
    file_name: &str,
    mime: &str,
    servers_override: Option<&[String]>,
) -> Result<HashtreeFileWrite> {
    ensure!(!bytes.is_empty(), "Selected file is empty.");
    ensure!(
        bytes.len() <= MAX_PUBLIC_BLOB_BYTES,
        "File must be 10 MB or smaller."
    );

    let mem = Arc::new(MemoryStore::new());
    let tree = HashTree::new(HashTreeConfig::new(mem.clone()).with_chunk_size(HTREE_CHUNK_SIZE));
    let (cid, _) = tree
        .put_file(bytes)
        .await
        .context("Could not encrypt file.")?;
    ensure!(cid.key.is_some(), "Expected CHK encryption key.");
    let nhash = nhash_encode_full(&NHashData {
        hash: cid.hash,
        decrypt_key: cid.key,
    })
    .context("Could not encode content hash.")?;
    let root_hash = cid.hash;
    let root_hash_hex = hex::encode(root_hash);
    let url = format_htree_picture_url(&nhash, file_name, mime);

    // Order children before root so partial remote writes never expose a dangling root block.
    let mut blocks: Vec<(Hash, Vec<u8>)> = Vec::new();
    let mut root_block: Option<(Hash, Vec<u8>)> = None;
    for block_hash in mem.keys() {
        if let Ok(Some(chunk)) = mem.get(&block_hash).await
            && !chunk.is_empty()
        {
            if block_hash == cid.hash {
                root_block = Some((block_hash, chunk));
            } else {
                blocks.push((block_hash, chunk));
            }
        }
    }
    if let Some(rb) = root_block {
        blocks.push(rb);
    }
    ensure!(!blocks.is_empty(), "Could not stage encrypted file blocks.");

    // 1. Always persist encrypted blocks locally first so P2P seeding and local reads work immediately.
    let mut stored_local = false;
    if let Some(app_root) = root {
        let blocks_dir = app_root.join("Blocks");
        let mut stored_hashes = Vec::with_capacity(blocks.len());
        for (block_hash, chunk) in &blocks {
            if chunk.len() <= BLOCK_CACHE_MAX_ITEM {
                write_cached_block_to(&blocks_dir, *block_hash, chunk);
                stored_hashes.push(*block_hash);
            }
        }
        if stored_hashes.len() == blocks.len() {
            record_public_blobs(app_root, &stored_hashes);
            stored_local = true;
        }
    }

    // 2. Let Hashtree decide which Blossom write servers (if any) mirror the ciphertext blocks.
    let servers = resolve_write_blossom_servers(keys.public_key(), servers_override).await;
    if servers.is_empty() {
        return Ok(HashtreeFileWrite {
            cid,
            hash: root_hash,
            hash_hex: root_hash_hex,
            nhash,
            url,
            stored_local,
            servers: Vec::new(),
        });
    }

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .context("Could not start upload.")?;

    let mut accepted = Vec::new();
    let mut accepted_set = HashSet::new();

    for (block_hash, chunk) in blocks {
        let block_hex = hex::encode(block_hash);
        let now_sec = Timestamp::now().as_secs();
        let auth_event = build_blossom_auth_event(keys, file_name, &block_hex, now_sec)?;
        let auth_json = serde_json::to_string(&auth_event)?;
        let auth_header = format!("Nostr {}", STANDARD.encode(auth_json.as_bytes()));
        let payload = Arc::new(chunk);

        let mut in_flight = FuturesUnordered::new();
        for server in &servers {
            let client = client.clone();
            let server = server.clone();
            let auth_header = auth_header.clone();
            let block_hex = block_hex.clone();
            let payload = payload.clone();
            in_flight.push(async move {
                let upload_url = format!("{}/upload", server.trim_end_matches('/'));
                let resp = client
                    .put(&upload_url)
                    .header("Accept", "application/json")
                    .header("Authorization", &auth_header)
                    .header("Content-Type", "application/octet-stream")
                    .header("X-SHA-256", &block_hex)
                    .body((*payload).clone())
                    .send()
                    .await
                    .map_err(|err| anyhow::anyhow!("Network error uploading picture: {err}"))?;
                let status = resp.status().as_u16();
                let reason = resp
                    .headers()
                    .get("x-reason")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                let body = resp.text().await.unwrap_or_default();
                validate_blossom_upload_response(status, &body, reason.as_deref(), &block_hex)?;
                Ok::<String, anyhow::Error>(server)
            });
        }

        let mut confirmed = false;
        let mut last_err = anyhow::anyhow!("Couldn’t upload picture.");
        while let Some(res) = in_flight.next().await {
            match res {
                Ok(server) => {
                    if accepted_set.insert(server.clone()) {
                        accepted.push(server);
                    }
                    confirmed = true;
                    // Give remaining in-flight secondary mirrors a short window to finish before
                    // returning (callers like profile save may drop their short-lived runtime).
                    if !in_flight.is_empty() {
                        let _ = tokio::time::timeout(Duration::from_secs(3), async {
                            while let Some(res) = in_flight.next().await {
                                if let Ok(extra) = res
                                    && accepted_set.insert(extra.clone())
                                {
                                    accepted.push(extra);
                                }
                            }
                        })
                        .await;
                    }
                    break;
                }
                Err(err) => last_err = err,
            }
        }
        if !confirmed {
            return Err(last_err);
        }
    }

    Ok(HashtreeFileWrite {
        cid,
        hash: root_hash,
        hash_hex: root_hash_hex,
        nhash,
        url,
        stored_local,
        servers: accepted,
    })
}

struct HtreePictureReadStore {
    blocks_dir: Option<PathBuf>,
    servers: Vec<String>,
    client: Option<reqwest::Client>,
    remaining_budget: AtomicUsize,
}

#[async_trait]
impl Store for HtreePictureReadStore {
    async fn put(&self, _hash: Hash, _data: Vec<u8>) -> std::result::Result<bool, StoreError> {
        Ok(false)
    }

    async fn get(&self, hash: &Hash) -> std::result::Result<Option<Vec<u8>>, StoreError> {
        if let Some(dir) = &self.blocks_dir
            && let Some(local) = cached_block(dir, *hash, BLOCK_CACHE_MAX_ITEM)
        {
            if self.consume_budget(local.len()).is_err() {
                return Err(StoreError::Other("Avatar exceeds size budget".into()));
            }
            return Ok(Some(local));
        }

        let Some(client) = &self.client else {
            return Ok(None);
        };
        if self.servers.is_empty() {
            return Ok(None);
        }

        let hex_hash = hex::encode(hash);
        for server in &self.servers {
            let url = format!("{}/{hex_hash}", server.trim_end_matches('/'));
            let Ok(mut resp) = client.get(&url).send().await else {
                continue;
            };
            if !resp.status().is_success() {
                continue;
            }
            if resp
                .content_length()
                .is_some_and(|len| len > BLOCK_CACHE_MAX_ITEM as u64)
            {
                continue;
            }
            let mut data = Vec::new();
            let mut oversized = false;
            let mut read_failed = false;
            loop {
                match resp.chunk().await {
                    Ok(Some(chunk)) => {
                        if data.len().saturating_add(chunk.len()) > BLOCK_CACHE_MAX_ITEM {
                            oversized = true;
                            break;
                        }
                        data.extend_from_slice(&chunk);
                    }
                    Ok(None) => break,
                    Err(_) => {
                        read_failed = true;
                        break;
                    }
                }
            }
            if read_failed || oversized || data.is_empty() {
                continue;
            }
            let digest: Hash = Sha256::digest(&data).into();
            if digest != *hash {
                continue;
            }
            if self.consume_budget(data.len()).is_err() {
                return Err(StoreError::Other("Avatar exceeds size budget".into()));
            }
            if let Some(dir) = &self.blocks_dir {
                write_cached_block_to(dir, *hash, &data);
            }
            return Ok(Some(data));
        }
        Ok(None)
    }

    async fn has(&self, hash: &Hash) -> std::result::Result<bool, StoreError> {
        Ok(self
            .blocks_dir
            .as_ref()
            .is_some_and(|dir| cached_block(dir, *hash, BLOCK_CACHE_MAX_ITEM).is_some()))
    }

    async fn delete(&self, _hash: &Hash) -> std::result::Result<bool, StoreError> {
        Ok(false)
    }
}

impl HtreePictureReadStore {
    fn consume_budget(&self, len: usize) -> Result<()> {
        let mut current = self.remaining_budget.load(Ordering::Relaxed);
        loop {
            if len > current {
                bail!("budget exceeded");
            }
            match self.remaining_budget.compare_exchange_weak(
                current,
                current - len,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => return Ok(()),
                Err(next) => current = next,
            }
        }
    }
}

/// Read and decrypt an `htree://nhash1…[/<filename>]` (or `nhash://…`) profile picture via
/// local `<app_root>/Blocks` first, falling back to configured Blossom mirrors + optional
/// author BUD-03 servers (respecting Blossom-free mode).
pub async fn read_htree_picture_bytes(
    root: Option<&Path>,
    raw_url: &str,
    author: Option<PublicKey>,
    max_bytes: usize,
) -> Option<Vec<u8>> {
    let (cid, _, _) = parse_htree_picture_url(raw_url)?;
    let blocks_dir = root.map(|r| r.join("Blocks"));
    // Fast path: if root block is already cached locally and single-block, avoid network lookups.
    let local_only_servers = blocks_dir
        .as_ref()
        .is_some_and(|dir| cached_block(dir, cid.hash, BLOCK_CACHE_MAX_ITEM).is_some());
    let servers = if local_only_servers {
        Vec::new()
    } else {
        resolve_read_blossom_servers(author).await
    };
    let client = if servers.is_empty() {
        None
    } else {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(12))
            .build()
            .ok()
    };
    let store = Arc::new(HtreePictureReadStore {
        blocks_dir: blocks_dir.clone(),
        servers,
        client,
        remaining_budget: AtomicUsize::new(max_bytes.saturating_add(256 * 1024)),
    });
    let tree = HashTree::new(HashTreeConfig::new(store));
    if let Ok(Some(bytes)) = tree.get(&cid, Some(max_bytes as u64)).await
        && !bytes.is_empty()
        && bytes.len() <= max_bytes
    {
        return Some(bytes);
    }

    // If local root block was a multi-block tree missing a child block locally, retry with mirrors.
    if local_only_servers {
        let servers = resolve_read_blossom_servers(author).await;
        if servers.is_empty() {
            return None;
        }
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(12))
            .build()
            .ok()?;
        let store = Arc::new(HtreePictureReadStore {
            blocks_dir,
            servers,
            client: Some(client),
            remaining_budget: AtomicUsize::new(max_bytes.saturating_add(256 * 1024)),
        });
        let tree = HashTree::new(HashTreeConfig::new(store));
        let bytes = tree.get(&cid, Some(max_bytes as u64)).await.ok()??;
        if !bytes.is_empty() && bytes.len() <= max_bytes {
            return Some(bytes);
        }
    }
    None
}
