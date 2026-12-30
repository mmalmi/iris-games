//! Presentation-only session identities. Keep the authenticated peer roster used
//! by messaging separate from these rows, which also include the local player.
use super::{Status, announce::query_social_lists, chat::ChatMessage};
use crate::{frame::Hud, names};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use futures_util::{StreamExt, stream};
use hmac::{Hmac, Mac};
use image::{ImageFormat, ImageReader};
use nostr::{EventId, PublicKey, Timestamp, nips::nip19::FromBech32};
use serde::Serialize;
use std::{
    collections::HashMap,
    io::Cursor,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

pub const SIDE: u32 = 48;
pub struct Avatar {
    pub rgba: Vec<u8>,
    png: String,
}

impl Avatar {
    pub fn png(&self) -> &str {
        &self.png
    }

    pub fn png_bytes(&self) -> Option<Vec<u8>> {
        STANDARD.decode(&self.png).ok()
    }

    pub fn from_shrunk_png_bytes(bytes: &[u8]) -> Option<Self> {
        if bytes.is_empty() || bytes.len() > 65536 {
            return None;
        }
        let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(SIDE);
        limits.max_image_height = Some(SIDE);
        limits.max_alloc = Some(1024 * 1024);
        reader.limits(limits);
        let decoded = reader.decode().ok()?;
        if decoded.width() != SIDE || decoded.height() != SIDE {
            return None;
        }
        Some(Self {
            rgba: decoded.into_rgba8().into_raw(),
            png: STANDARD.encode(bytes),
        })
    }

    pub fn from_png_base64(encoded: &str) -> Option<Self> {
        if encoded.len() > 96 * 1024 {
            return None;
        }
        let bytes = STANDARD.decode(encoded).ok()?;
        if bytes.len() > 65536 {
            return None;
        }
        decode(&bytes)
    }

    pub fn from_image_bytes(data: &[u8]) -> Option<Self> {
        if data.is_empty() || data.len() > crate::profile_edit::MAX_AVATAR_UPLOAD_BYTES {
            return None;
        }
        let mut reader = ImageReader::new(Cursor::new(data))
            .with_guessed_format()
            .ok()?;
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(4096);
        limits.max_image_height = Some(4096);
        limits.max_alloc = Some(64 * 1024 * 1024);
        reader.limits(limits);
        let decoded = reader.decode().ok()?;
        encode_avatar(decoded)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerRow {
    pub peer_id: u16,
    #[serde(skip_serializing)]
    pub pubkey: Option<String>,
    pub name: String,
    pub is_self: bool,
    pub is_host: bool,
    pub checked: bool,
    pub speaking: bool,
    pub overmuted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rtt_ms: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direct: Option<bool>,
    #[serde(serialize_with = "picture")]
    pub avatar: Option<Arc<Avatar>>,
}

fn picture<S: serde::Serializer>(
    avatar: &Option<Arc<Avatar>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    avatar
        .as_ref()
        .map(|a| a.png.as_str())
        .serialize(serializer)
}

struct Profile {
    version: (Timestamp, std::cmp::Reverse<EventId>),
    name: Option<String>,
    source: Option<String>,
    avatar: Option<Arc<Avatar>>,
}

const MAX_CACHED_PROFILES: usize = 128;

#[derive(Default)]
struct Cache {
    profiles: HashMap<PublicKey, Profile>,
    authors: Vec<PublicKey>,
    last: Option<Instant>,
    fetching: bool,
    pending_authors: Option<Vec<PublicKey>>,
    revision: u64,
}

impl Cache {
    // Events here were verified against the requested kinds and authors by query_social_lists.
    fn update(&mut self, events: Vec<nostr::Event>) {
        for event in events {
            let version = (event.created_at, std::cmp::Reverse(event.id));
            if event.tags.len() > 4096
                || event.content.len() > 65_536
                || event.created_at.as_secs() > Timestamp::now().as_secs() + 300
                || self
                    .profiles
                    .get(&event.pubkey)
                    .is_some_and(|p| p.version >= version)
            {
                continue;
            }
            let Ok(value) = serde_json::from_str::<serde_json::Value>(&event.content) else {
                continue;
            };
            let source = value["picture"]
                .as_str()
                .or_else(|| value["image"].as_str())
                .and_then(avatar_source);
            let avatar = self
                .profiles
                .get(&event.pubkey)
                .filter(|p| p.source == source)
                .and_then(|p| p.avatar.clone());
            let name = names::display(&value);
            let prev_name = self
                .profiles
                .get(&event.pubkey)
                .and_then(|p| p.name.as_deref());
            if prev_name != name.as_deref() {
                self.revision = self.revision.saturating_add(1);
            }
            self.profiles.insert(
                event.pubkey,
                Profile {
                    version,
                    name,
                    source,
                    avatar,
                },
            );
        }
    }

    fn apply_local(&mut self, event: nostr::Event, override_avatar: Option<Arc<Avatar>>) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(&event.content) else {
            return;
        };
        let version = (event.created_at, std::cmp::Reverse(event.id));
        let source = value["picture"]
            .as_str()
            .or_else(|| value["image"].as_str())
            .and_then(avatar_source);
        let avatar = override_avatar.or_else(|| {
            self.profiles
                .get(&event.pubkey)
                .filter(|p| p.source == source)
                .and_then(|p| p.avatar.clone())
        });
        let name = names::display(&value);
        self.profiles.insert(
            event.pubkey,
            Profile {
                version,
                name,
                source,
                avatar,
            },
        );
        self.revision = self.revision.saturating_add(1);
    }
}

pub(crate) struct Roster {
    own: Option<PublicKey>,
    runtime: tokio::runtime::Handle,
    cache: Arc<Mutex<Cache>>,
}

impl Roster {
    pub(super) fn new(own: Option<PublicKey>, runtime: tokio::runtime::Handle) -> Self {
        Self {
            own,
            runtime,
            cache: Default::default(),
        }
    }

    pub(crate) fn apply_local_profile(&self, event: nostr::Event, avatar: Option<Arc<Avatar>>) {
        let key = event.pubkey;
        let url = {
            let mut cache = self.cache.lock().unwrap();
            cache.apply_local(event, avatar);
            cache
                .profiles
                .get(&key)
                .filter(|p| p.avatar.is_none())
                .and_then(|p| p.source.clone())
        };
        if let Some(url) = url {
            let shared = self.cache.clone();
            self.runtime.spawn(async move {
                fetch_single_avatar(&shared, None, key, url).await;
            });
        }
    }

    pub(crate) fn profile_revision(&self) -> u64 {
        self.cache.lock().unwrap().revision
    }

    pub(crate) fn own_hex(&self) -> Option<String> {
        self.own.map(|k| k.to_hex())
    }

    pub(crate) fn own_fallback(&self) -> Option<String> {
        self.own.map(names::fallback)
    }

    pub(crate) fn own_name(&self, status: &Status) -> Option<String> {
        let key = self.own?;
        let authors = self.collect_authors(status);
        let mut cache = self.cache.lock().unwrap();
        let resolved = cache.profiles.get(&key).and_then(|p| p.name.clone());
        if resolved.is_none() {
            Self::schedule_refresh(&mut cache, &self.runtime, &self.cache, authors);
        }
        resolved
    }

    fn collect_authors(&self, status: &Status) -> Vec<PublicKey> {
        let mut authors = Vec::new();
        if let Some(key) = self.own {
            authors.push(key);
        }
        for peer in status.peers.iter().take(super::MAX_PEERS) {
            if let Some(key) = peer
                .pubkey
                .as_deref()
                .and_then(|s| PublicKey::from_hex(s).ok())
            {
                authors.push(key);
            }
        }
        authors.sort_unstable();
        authors.dedup();
        authors
    }

    fn schedule_refresh(
        cache: &mut Cache,
        runtime: &tokio::runtime::Handle,
        shared: &Arc<Mutex<Cache>>,
        mut authors: Vec<PublicKey>,
    ) {
        authors.sort_unstable();
        authors.dedup();
        if authors.is_empty() {
            return;
        }
        let has_new_author = authors.iter().any(|a| !cache.authors.contains(a));
        if cache.fetching {
            if has_new_author {
                let pending = cache.pending_authors.get_or_insert_with(Vec::new);
                pending.extend(authors);
                pending.sort_unstable();
                pending.dedup();
            }
            return;
        }
        let retry_interval = if authors.iter().any(|a| !cache.profiles.contains_key(a)) {
            Duration::from_secs(6)
        } else {
            Duration::from_secs(45)
        };
        let due = has_new_author || cache.last.is_none_or(|t| t.elapsed() >= retry_interval);
        if !due {
            return;
        }
        cache.fetching = true;
        cache.last = Some(Instant::now());
        cache.authors.clone_from(&authors);
        if cache.profiles.len() > MAX_CACHED_PROFILES {
            cache.profiles.retain(|k, _| authors.contains(k));
        }
        let shared = shared.clone();
        let rt = runtime.clone();
        runtime.spawn(async move {
            refresh(&shared, &authors).await;
            let followup = {
                let mut guard = shared.lock().unwrap();
                guard.fetching = false;
                guard.pending_authors.take()
            };
            if let Some(next_authors) = followup {
                let mut guard = shared.lock().unwrap();
                Self::schedule_refresh(&mut guard, &rt, &shared, next_authors);
            }
        });
    }

    // Resolve wasm-v1 HUD_TEXT peer name references (`flags = style | ((peer_id + 1) << 2)`)
    // and inline tokens (`\x1e<peer_id>:<fallback>\x1f`) strictly on the host side after
    // WASM finishes stepping. Games never see profile data.
    pub(crate) fn resolve_hud(&self, status: &Status, hud: &mut [Hud]) {
        if !status.connected {
            strip_hud_peer_tokens(hud);
            return;
        }
        let authors = self.collect_authors(status);
        let mut cache = self.cache.lock().unwrap();
        Self::schedule_refresh(&mut cache, &self.runtime, &self.cache, authors);
        let local_peer_id: u16 = if status.role == 1 {
            0
        } else {
            (status.peer_id & 0xffff) as u16
        };
        let lookup = |peer_id: u16| -> Option<String> {
            let key = if peer_id == local_peer_id {
                self.own
            } else {
                status
                    .peers
                    .iter()
                    .find(|p| p.peer_id == peer_id)
                    .and_then(|p| p.pubkey.as_deref())
                    .and_then(|hex| PublicKey::from_hex(hex).ok())
            };
            key.map(|pk| {
                let raw = cache
                    .profiles
                    .get(&pk)
                    .and_then(|p| p.name.clone())
                    .unwrap_or_else(|| names::fallback(pk));
                scoreboard_name(&raw)
            })
        };
        for cmd in hud.iter_mut() {
            let Hud::Text { flags, text, .. } = cmd else {
                continue;
            };
            let peer_ref = *flags >> 2;
            if peer_ref != 0 {
                if let Some(resolved) = lookup(u16::from(peer_ref - 1)) {
                    *text = resolved;
                }
            } else if text.contains('\x1e') {
                *text = resolve_inline_peer_tokens(text, &lookup);
            }
        }
    }

    pub(crate) fn enrich_chat(&self, status: &Status, messages: &mut [ChatMessage]) {
        let mut authors = self.collect_authors(status);
        for msg in messages.iter() {
            if let Some(pk) = msg
                .pubkey
                .as_deref()
                .and_then(|hex| PublicKey::from_hex(hex).ok())
            {
                authors.push(pk);
            }
        }
        let mut cache = self.cache.lock().unwrap();
        Self::schedule_refresh(&mut cache, &self.runtime, &self.cache, authors);
        for msg in messages.iter_mut() {
            let key = msg
                .pubkey
                .as_deref()
                .and_then(|hex| PublicKey::from_hex(hex).ok())
                .or_else(|| {
                    if msg.mine {
                        self.own
                    } else {
                        status
                            .peers
                            .iter()
                            .find(|p| p.peer_id == msg.peer_id)
                            .and_then(|p| p.pubkey.as_deref())
                            .and_then(|hex| PublicKey::from_hex(hex).ok())
                    }
                });
            let Some(pk) = key else {
                continue;
            };
            if msg.pubkey.is_none() {
                msg.pubkey = Some(pk.to_hex());
            }
            if let Some(resolved) = cache.profiles.get(&pk).and_then(|p| p.name.clone()) {
                msg.name = resolved;
            } else if msg.name.starts_with("Guest ") || msg.name == "Host" || msg.name == "You" {
                msg.name = names::fallback(pk);
            }
        }
    }

    // No relay or image request for anonymous players. Session shutdown drops the runtime.
    pub(crate) fn rows(&self, status: &Status) -> Vec<PlayerRow> {
        self.rows_capped(status, super::MAX_PEERS)
    }

    pub(crate) fn rows_capped(&self, status: &Status, max_peers: usize) -> Vec<PlayerRow> {
        if !status.connected {
            return Vec::new();
        }
        let limit = max_peers.min(super::MAX_PEERS);
        let authors = self.collect_authors(status);
        let mut cache = self.cache.lock().unwrap();
        let make_row = |cache: &Cache,
                        peer_id: u16,
                        key: Option<PublicKey>,
                        name: String,
                        is_self: bool,
                        is_host: bool,
                        speaking: bool,
                        rtt_ms: Option<u32>,
                        direct: Option<bool>| {
            let profile = key.and_then(|k| cache.profiles.get(&k));
            let pubkey = key.map(|k| k.to_hex());
            let overmuted = !is_self
                && pubkey
                    .as_deref()
                    .is_some_and(crate::social::is_overmuted_cached);
            PlayerRow {
                peer_id,
                pubkey,
                name: profile.and_then(|p| p.name.clone()).unwrap_or(name),
                is_self,
                is_host,
                checked: is_self && key.is_some(),
                speaking,
                overmuted,
                rtt_ms,
                direct,
                avatar: profile.and_then(|p| p.avatar.clone()),
            }
        };
        let local_peer_id: u16 = if status.role == 1 {
            0
        } else {
            (status.peer_id & 0xffff) as u16
        };
        let mut rows = vec![make_row(
            &cache,
            local_peer_id,
            self.own,
            self.own
                .map(names::fallback)
                .unwrap_or_else(|| "You".into()),
            true,
            status.role == 1,
            false,
            None,
            None,
        )];
        let selected_peers: Vec<&super::PeerInfo> = if status.peers.len() <= limit {
            status.peers.iter().collect()
        } else {
            let mut speaking: Vec<&super::PeerInfo> = status
                .peers
                .iter()
                .filter(|p| status.speaking_peers.contains(&p.peer_id))
                .take(limit)
                .collect();
            if speaking.len() < limit {
                for p in &status.peers {
                    if speaking.len() >= limit {
                        break;
                    }
                    if !status.speaking_peers.contains(&p.peer_id) {
                        speaking.push(p);
                    }
                }
            }
            speaking
        };
        for peer in selected_peers {
            let key = peer
                .pubkey
                .as_deref()
                .and_then(|s| PublicKey::from_hex(s).ok());
            rows.push(make_row(
                &cache,
                peer.peer_id,
                key,
                key.map(names::fallback)
                    .unwrap_or_else(|| peer.name.clone()),
                false,
                peer.is_host,
                status.speaking_peers.contains(&peer.peer_id),
                peer.rtt_ms,
                peer.direct,
            ));
        }
        Self::schedule_refresh(&mut cache, &self.runtime, &self.cache, authors);
        rows
    }
}

fn scoreboard_name(name: &str) -> String {
    let mut chars = name.chars();
    let prefix: String = chars.by_ref().take(15).collect();
    if chars.next().is_some() && chars.next().is_some() {
        format!("{prefix}…")
    } else {
        name.to_owned()
    }
}

pub(crate) fn strip_hud_peer_tokens(hud: &mut [Hud]) {
    for cmd in hud.iter_mut() {
        if let Hud::Text { flags, text, .. } = cmd
            && (*flags >> 2) == 0
            && text.contains('\x1e')
        {
            *text = resolve_inline_peer_tokens(text, &|_| None);
        }
    }
}

fn resolve_inline_peer_tokens(text: &str, lookup: &dyn Fn(u16) -> Option<String>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('\x1e') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let Some(end) = after.find('\x1f') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let body = &after[..end];
        if let Some((raw_id, fallback)) = body.split_once(':')
            && !raw_id.is_empty()
            && raw_id.len() <= 5
            && !fallback.contains('\x1e')
            && let Ok(peer_id) = raw_id.parse::<u16>()
        {
            if let Some(name) = lookup(peer_id) {
                out.push_str(&name);
            } else {
                out.push_str(fallback);
            }
        } else {
            out.push_str(&rest[start..start + 1 + end + 1]);
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

pub(crate) fn avatar_http_client() -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(concat!("Iris Games/", env!("CARGO_PKG_VERSION")))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .ok()
}

fn parse_pubkey(raw: &str) -> Option<PublicKey> {
    let trimmed = raw.trim();
    if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        PublicKey::from_hex(trimmed).ok()
    } else if trimmed.starts_with("npub1") {
        PublicKey::from_bech32(trimmed).ok()
    } else {
        None
    }
}

pub fn pubkey_hex(raw: &str) -> Option<String> {
    parse_pubkey(raw).map(|k| k.to_hex())
}

/// Host-side Nostr kind-0 display-name and avatar cache shared by Friends,
/// Open sessions, and Settings profile views. Never exposes profile data to games.
pub struct ProfileCache {
    offline: bool,
    blocks_root: Option<PathBuf>,
    cache: Arc<Mutex<Cache>>,
    failed_sources: Arc<Mutex<HashMap<PublicKey, (String, Instant)>>>,
}

impl ProfileCache {
    pub fn new(offline: bool) -> Self {
        Self::with_blocks_root(offline, None)
    }

    pub fn with_blocks_root(offline: bool, blocks_root: Option<PathBuf>) -> Self {
        Self {
            offline,
            blocks_root,
            cache: Default::default(),
            failed_sources: Default::default(),
        }
    }

    pub fn revision(&self) -> u64 {
        self.cache.lock().unwrap().revision
    }

    pub fn pending(&self) -> bool {
        self.cache.lock().unwrap().fetching
    }

    pub fn avatar_for(&self, raw_key: &str) -> Option<Arc<Avatar>> {
        let key = parse_pubkey(raw_key)?;
        self.cache
            .lock()
            .unwrap()
            .profiles
            .get(&key)
            .and_then(|p| p.avatar.clone())
    }

    pub fn name_for(&self, raw_key: &str) -> Option<String> {
        let key = parse_pubkey(raw_key)?;
        self.cache
            .lock()
            .unwrap()
            .profiles
            .get(&key)
            .and_then(|p| p.name.clone())
    }

    pub fn seed_avatar(&self, raw_key: &str, avatar: Arc<Avatar>) {
        let Some(key) = parse_pubkey(raw_key) else {
            return;
        };
        let mut cache = self.cache.lock().unwrap();
        if let Some(existing) = cache.profiles.get_mut(&key) {
            if existing.avatar.is_none() {
                existing.avatar = Some(avatar);
                cache.revision = cache.revision.saturating_add(1);
            }
            return;
        }
        if cache.profiles.len() >= MAX_CACHED_PROFILES {
            let keep: std::collections::HashSet<PublicKey> =
                cache.authors.iter().copied().collect();
            cache.profiles.retain(|k, _| keep.contains(k));
        }
        cache.profiles.insert(
            key,
            Profile {
                version: (
                    Timestamp::from_secs(0),
                    std::cmp::Reverse(EventId::all_zeros()),
                ),
                name: None,
                source: None,
                avatar: Some(avatar),
            },
        );
        cache.revision = cache.revision.saturating_add(1);
    }

    pub fn apply_profile_event(&self, event: nostr::Event, avatar: Option<Arc<Avatar>>) {
        let key = event.pubkey;
        if let Ok(mut failed) = self.failed_sources.lock() {
            failed.remove(&key);
        }
        let url = {
            let mut cache = self.cache.lock().unwrap();
            cache.apply_local(event, avatar);
            cache
                .profiles
                .get(&key)
                .filter(|p| p.avatar.is_none())
                .and_then(|p| p.source.clone())
                .filter(|src| {
                    !self.offline || (src.starts_with("htree://") && self.blocks_root.is_some())
                })
        };
        if let Some(url) = url {
            let shared = self.cache.clone();
            let blocks_root = self.blocks_root.clone();
            let _ = std::thread::Builder::new()
                .name("iris-avatar-self".into())
                .spawn(move || {
                    if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                    {
                        rt.block_on(fetch_single_avatar(
                            &shared,
                            blocks_root.as_deref(),
                            key,
                            url,
                        ));
                    }
                });
        }
    }

    pub fn ensure_pubkeys<'a>(&self, keys: impl IntoIterator<Item = &'a str>) {
        let parsed: Vec<PublicKey> = keys.into_iter().filter_map(parse_pubkey).collect();
        self.ensure_keys(parsed);
    }

    pub fn ensure_keys(&self, keys: impl IntoIterator<Item = PublicKey>) {
        if self.offline {
            return;
        }
        let mut authors: Vec<PublicKey> = keys.into_iter().collect();
        authors.sort_unstable();
        authors.dedup();
        authors.truncate(MAX_CACHED_PROFILES);
        if authors.is_empty() {
            return;
        }
        let mut cache = self.cache.lock().unwrap();
        let has_new_author = authors.iter().any(|a| !cache.authors.contains(a));
        if cache.fetching {
            if has_new_author {
                let pending = cache.pending_authors.get_or_insert_with(Vec::new);
                pending.extend(authors);
                pending.sort_unstable();
                pending.dedup();
                pending.truncate(MAX_CACHED_PROFILES);
            }
            return;
        }
        let has_uncached = authors.iter().any(|a| !cache.profiles.contains_key(a));
        let retry_interval = if has_uncached {
            Duration::from_secs(15)
        } else {
            Duration::from_secs(120)
        };
        let due = has_new_author || cache.last.is_none_or(|t| t.elapsed() >= retry_interval);
        if !due {
            return;
        }
        let batch: Vec<PublicKey> = if has_new_author {
            authors
                .iter()
                .copied()
                .filter(|a| !cache.authors.contains(a))
                .collect()
        } else {
            authors.clone()
        };
        if batch.is_empty() {
            return;
        }
        cache.fetching = true;
        cache.last = Some(Instant::now());
        for &a in &authors {
            if !cache.authors.contains(&a) {
                cache.authors.push(a);
            }
        }
        if cache.authors.len() > MAX_CACHED_PROFILES {
            let excess = cache.authors.len() - MAX_CACHED_PROFILES;
            cache.authors.drain(..excess);
        }
        if cache.profiles.len() > MAX_CACHED_PROFILES {
            let keep: std::collections::HashSet<PublicKey> =
                cache.authors.iter().copied().collect();
            cache.profiles.retain(|k, _| keep.contains(k));
        }
        let shared = self.cache.clone();
        let failed = self.failed_sources.clone();
        let blocks_root = self.blocks_root.clone();
        let spawned = std::thread::Builder::new()
            .name("iris-avatars".into())
            .spawn(move || {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    shared.lock().unwrap().fetching = false;
                    return;
                };
                let mut current = batch;
                loop {
                    rt.block_on(refresh_profile_cache(
                        &shared,
                        &failed,
                        blocks_root.as_deref(),
                        &current,
                    ));
                    let next = {
                        let mut guard = shared.lock().unwrap();
                        let pending = guard.pending_authors.take();
                        if let Some(mut next_authors) = pending {
                            next_authors.retain(|a| !guard.authors.contains(a));
                            if !next_authors.is_empty() {
                                for &a in &next_authors {
                                    guard.authors.push(a);
                                }
                                if guard.authors.len() > MAX_CACHED_PROFILES {
                                    let excess = guard.authors.len() - MAX_CACHED_PROFILES;
                                    guard.authors.drain(..excess);
                                }
                                Some(next_authors)
                            } else {
                                guard.fetching = false;
                                None
                            }
                        } else {
                            guard.fetching = false;
                            None
                        }
                    };
                    match next {
                        Some(next_authors) => current = next_authors,
                        None => break,
                    }
                }
            });
        if spawned.is_err() {
            cache.fetching = false;
        }
    }
}

async fn refresh_profile_cache(
    shared: &Mutex<Cache>,
    failed_sources: &Mutex<HashMap<PublicKey, (String, Instant)>>,
    blocks_root: Option<&Path>,
    authors: &[PublicKey],
) {
    let events = query_social_lists(authors, &[0]).await;
    let pending = {
        let mut cache = shared.lock().unwrap();
        cache.update(events);
        let failed = failed_sources.lock().unwrap();
        let now = Instant::now();
        authors
            .iter()
            .filter_map(|k| {
                let p = cache.profiles.get(k)?;
                if p.avatar.is_some() {
                    return None;
                }
                let url = p.source.clone()?;
                if failed.get(k).is_some_and(|(u, at)| {
                    *u == url && now.duration_since(*at) < Duration::from_secs(300)
                }) {
                    return None;
                }
                Some((*k, url))
            })
            .collect::<Vec<_>>()
    };
    if pending.is_empty() {
        return;
    }
    let client = avatar_http_client();
    let work = stream::iter(pending).for_each_concurrent(4, |(key, url)| {
        let client = client.as_ref();
        async move {
            if let Some(avatar) = fetch_avatar(client, blocks_root, key, &url).await {
                failed_sources.lock().unwrap().remove(&key);
                let mut guard = shared.lock().unwrap();
                if let Some(p) = guard.profiles.get_mut(&key) {
                    p.avatar = Some(Arc::new(avatar));
                    guard.revision = guard.revision.saturating_add(1);
                }
            } else {
                let mut failed = failed_sources.lock().unwrap();
                if failed.len() >= MAX_CACHED_PROFILES {
                    failed.clear();
                }
                failed.insert(key, (url, Instant::now()));
            }
        }
    });
    let _ = tokio::time::timeout(Duration::from_secs(12), work).await;
}

async fn fetch_single_avatar(
    shared: &Mutex<Cache>,
    blocks_root: Option<&Path>,
    key: PublicKey,
    url: String,
) {
    let client = avatar_http_client();
    if let Ok(Some(avatar)) = tokio::time::timeout(
        Duration::from_secs(10),
        fetch_avatar(client.as_ref(), blocks_root, key, &url),
    )
    .await
    {
        let mut guard = shared.lock().unwrap();
        if let Some(p) = guard.profiles.get_mut(&key)
            && p.source.as_deref() == Some(url.as_str())
        {
            p.avatar = Some(Arc::new(avatar));
            guard.revision = guard.revision.saturating_add(1);
        }
    }
}

async fn refresh(shared: &Mutex<Cache>, authors: &[PublicKey]) {
    let events = query_social_lists(authors, &[0]).await;
    let pending = {
        let mut cache = shared.lock().unwrap();
        cache.update(events);
        cache
            .profiles
            .iter()
            .filter(|(_, p)| p.avatar.is_none())
            .filter_map(|(k, p)| Some((*k, p.source.clone()?)))
            .collect::<Vec<_>>()
    };
    if pending.is_empty() {
        return;
    }
    let client = avatar_http_client();
    let work = stream::iter(pending).for_each_concurrent(4, |(key, url)| {
        let client = client.as_ref();
        async move {
            if let Some(avatar) = fetch_avatar(client, None, key, &url).await {
                let mut guard = shared.lock().unwrap();
                if let Some(p) = guard.profiles.get_mut(&key) {
                    p.avatar = Some(Arc::new(avatar));
                    guard.revision = guard.revision.saturating_add(1);
                }
            }
        }
    });
    let _ = tokio::time::timeout(Duration::from_secs(12), work).await;
}

fn avatar_source(raw: &str) -> Option<String> {
    proxy_url(raw).or_else(|| crate::store::blobs::sanitize_htree_picture_url(raw))
}

async fn fetch_avatar(
    client: Option<&reqwest::Client>,
    blocks_root: Option<&Path>,
    author: PublicKey,
    source: &str,
) -> Option<Avatar> {
    if source.starts_with("htree://") {
        if let Some(root) = blocks_root
            && let Some(cached_png) = crate::store::blobs::load_shrunk_avatar_png(root, source)
            && let Some(avatar) = Avatar::from_shrunk_png_bytes(&cached_png)
        {
            return Some(avatar);
        }
        let bytes = crate::store::blobs::read_htree_picture_bytes(
            blocks_root,
            source,
            Some(author),
            crate::profile_edit::MAX_AVATAR_UPLOAD_BYTES,
        )
        .await?;
        let avatar = Avatar::from_image_bytes(&bytes)?;
        if let Some(root) = blocks_root
            && let Some(png) = avatar.png_bytes()
        {
            crate::store::blobs::save_shrunk_avatar_png(root, source, &png);
        }
        return Some(avatar);
    }
    download_avatar(client?, source).await
}

// Same public client defaults as @iris/svelte-ui/src/imgproxy.ts. A profile
// supplies only the encoded image source, never our HTTP destination.
pub(crate) fn proxy_url(source: &str) -> Option<String> {
    let source = source.trim();
    if source.is_empty() || source.len() > 2048 || source.chars().any(char::is_control) {
        return None;
    }
    let url = url::Url::parse(source).ok()?;
    let domain = url.domain()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || !domain.contains('.')
        || domain.ends_with(".localhost")
        || domain == "imgproxy.iris.to"
    {
        return None;
    }
    let path = format!(
        "/rs:fill:{SIDE}:{SIDE}/dpr:1/{}.png",
        URL_SAFE_NO_PAD.encode(url.as_str())
    );
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(
        &hex::decode("f66233cb160ea07078ff28099bfa3e3e654bc10aa4a745e12176c433d79b8996").ok()?,
    )
    .ok()?;
    mac.update(
        &hex::decode("5e608e60945dcd2a787e8465d76ba34149894765061d39287609fb9d776caa0c").ok()?,
    );
    mac.update(path.as_bytes());
    let signature = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    Some(format!("https://imgproxy.iris.to/{signature}{path}"))
}

pub(crate) async fn download_avatar(client: &reqwest::Client, url: &str) -> Option<Avatar> {
    let mut response = client.get(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if data.len() + chunk.len() > 65536 {
            return None;
        }
        data.extend_from_slice(&chunk);
    }
    decode(&data)
}

fn decode(data: &[u8]) -> Option<Avatar> {
    let mut reader = ImageReader::with_format(Cursor::new(data), ImageFormat::Png);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(SIDE);
    limits.max_image_height = Some(SIDE);
    limits.max_alloc = Some(1024 * 1024);
    reader.limits(limits);
    encode_avatar(reader.decode().ok()?)
}

fn encode_avatar(decoded: image::DynamicImage) -> Option<Avatar> {
    let mut image = decoded
        .resize_to_fill(SIDE, SIDE, image::imageops::FilterType::Triangle)
        .into_rgba8();
    for (x, y, p) in image.enumerate_pixels_mut() {
        let d = (x as f32 + 0.5 - SIDE as f32 / 2.).hypot(y as f32 + 0.5 - SIDE as f32 / 2.);
        p[3] = (p[3] as f32 * (SIDE as f32 / 2. - d).clamp(0., 1.)) as u8;
    }
    let mut png = Cursor::new(Vec::new());
    image.write_to(&mut png, ImageFormat::Png).ok()?;
    Some(Avatar {
        rgba: image.into_raw(),
        png: STANDARD.encode(png.into_inner()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::{EventBuilder, Keys, Kind};
    use sha2::Digest;

    #[test]
    fn only_small_proxy_images_become_avatars() {
        for url in [
            "http://example.org/a.png",
            "https://127.0.0.1/a",
            "https://[::1]/a",
            "https://user:pass@example.org/a",
            "file:///a",
            "https://imgproxy.iris.to/a",
        ] {
            assert!(proxy_url(url).is_none());
        }
        let url = proxy_url("https://games.iris.to/icon-192.png").unwrap();
        // Vector generated with Iris Kit's public client configuration.
        assert_eq!(
            hex::encode(sha2::Sha256::digest(url)),
            "48bfc9d6350bd1c6b19adc01046a4131d76aec9a7b2f8c08aa935721e298338d"
        );
        assert!(decode(b"bad png").is_none());
        for width in [SIDE, SIDE + 1] {
            let frame = image::RgbaImage::from_pixel(width, SIDE, image::Rgba([255; 4]));
            let mut png = Cursor::new(Vec::new());
            frame.write_to(&mut png, ImageFormat::Png).unwrap();
            let avatar = decode(png.get_ref());
            if width > SIDE {
                assert!(avatar.is_none());
                continue;
            }
            let avatar = avatar.unwrap();
            assert_eq!(avatar.rgba[3], 0);
            assert_eq!(avatar.rgba[(SIDE * SIDE * 2 + SIDE * 2 + 3) as usize], 255);
        }
    }

    #[tokio::test]
    async fn players_include_self_refresh_names_and_do_not_change_permissions() {
        let own = Keys::generate();
        let other = Keys::generate();
        let mut status = Status {
            role: 1,
            connected: true,
            peer_id: 0,
            peer_count: 1,
            max_players: 4,
            peers: vec![crate::net::PeerInfo {
                peer_id: 1,
                name: "Guest 1".into(),
                pubkey: None,
                is_host: false,
                rtt_ms: Some(14),
                direct: Some(true),
            }],
            access: "link".into(),
            listed: false,
            world: false,
            world_mode: String::new(),
            seed: 0,
            invite: String::new(),
            detail: String::new(),
            rtt_ms: Some(14),
            direct: Some(true),
            speaking_peers: vec![1],
            chat_seq: 0,
            error: None,
        };
        let guest = Roster::new(None, tokio::runtime::Handle::current());
        let rows = guest.rows(&status);
        assert!(rows[0].is_self && rows[0].is_host && !rows[0].checked);
        assert_eq!(rows[1].name, "Guest 1");
        assert!(guest.cache.lock().unwrap().last.is_none());

        status.peers[0].pubkey = Some(other.public_key().to_hex());
        let roster = Roster::new(Some(own.public_key()), tokio::runtime::Handle::current());
        let event = |keys: &Keys, name: &str, time: u64| {
            EventBuilder::new(
                Kind::Metadata,
                serde_json::json!({"display_name":name}).to_string(),
            )
            .custom_created_at(Timestamp::from(time))
            .sign_with_keys(keys)
            .unwrap()
        };
        {
            let mut cache = roster.cache.lock().unwrap();
            cache.fetching = true; // exercise these signed snapshots without contacting relays
            cache.update(vec![event(&own, "Sam", 1), event(&other, "Mira", 1)]);
        }
        let rows = roster.rows(&status);
        assert_eq!(rows[0].name, "Sam");
        assert!(rows[0].checked);
        assert_eq!(rows[1].name, "Mira");
        assert!(!rows[1].checked && !rows[1].is_self);
        roster
            .cache
            .lock()
            .unwrap()
            .update(vec![event(&other, "Fox", 2), event(&other, "stale", 1)]);
        let rows = roster.rows(&status);
        assert_eq!(rows[1].name, "Fox");
        assert_eq!(status.peers.len(), 1);
        assert!(
            !serde_json::to_string(&rows)
                .unwrap()
                .contains(&other.public_key().to_hex())
        );
        status.connected = false;
        assert!(roster.rows(&status).is_empty());
    }

    #[tokio::test]
    async fn resolve_hud_and_chat_substitute_nostr_names_and_accept_many_kind0_tags() {
        let own = Keys::generate();
        let host = Keys::generate();
        let status = Status {
            role: 2,
            connected: true,
            peer_id: 11,
            peer_count: 2,
            max_players: 16,
            peers: vec![
                crate::net::PeerInfo {
                    peer_id: 0,
                    name: "Host".into(),
                    pubkey: Some(host.public_key().to_hex()),
                    is_host: true,
                    rtt_ms: Some(18),
                    direct: Some(true),
                },
                crate::net::PeerInfo {
                    peer_id: 4,
                    name: "Guest 4".into(),
                    pubkey: None,
                    is_host: false,
                    rtt_ms: None,
                    direct: None,
                },
            ],
            access: "open".into(),
            listed: false,
            world: false,
            world_mode: String::new(),
            seed: 1,
            invite: String::new(),
            detail: String::new(),
            rtt_ms: Some(18),
            direct: Some(true),
            speaking_peers: vec![],
            chat_seq: 0,
            error: None,
        };
        let roster = Roster::new(Some(own.public_key()), tokio::runtime::Handle::current());
        let mut tags = Vec::new();
        for i in 0..48 {
            tags.push(nostr::Tag::parse(["i", &format!("site:{i}"), "proof"]).unwrap());
        }
        let own_ev = EventBuilder::new(
            Kind::Metadata,
            serde_json::json!({"display_name": "Martti"}).to_string(),
        )
        .tags(tags)
        .custom_created_at(Timestamp::from(10))
        .sign_with_keys(&own)
        .unwrap();
        let host_ev = EventBuilder::new(
            Kind::Metadata,
            serde_json::json!({"displayName": "Alice"}).to_string(),
        )
        .custom_created_at(Timestamp::from(10))
        .sign_with_keys(&host)
        .unwrap();
        {
            let mut cache = roster.cache.lock().unwrap();
            cache.fetching = true;
            cache.update(vec![own_ev, host_ev]);
        }

        let mut hud = vec![
            Hud::Text {
                x: 10.,
                y: 10.,
                size: 16.,
                color: 0xffffffff,
                align: 0,
                flags: 1 | ((11 + 1) << 2),
                text: "Guest 11".into(),
            },
            Hud::Text {
                x: 10.,
                y: 30.,
                size: 16.,
                color: 0xffffffff,
                align: 0,
                flags: 1 << 2,
                text: "Host".into(),
            },
            Hud::Text {
                x: 10.,
                y: 50.,
                size: 16.,
                color: 0xffffffff,
                align: 0,
                flags: (4 + 1) << 2,
                text: "Guest 4".into(),
            },
            Hud::Text {
                x: 10.,
                y: 70.,
                size: 16.,
                color: 0xffffffff,
                align: 0,
                flags: 3,
                text: "Score 99".into(),
            },
            Hud::Text {
                x: 10.,
                y: 90.,
                size: 13.,
                color: 0xffffffff,
                align: 0,
                flags: 3,
                text:
                    "\x1e11:Guest 11\x1f chewed on \x1e0:Host\x1f's boomstick (\x1e4:Guest 4\x1f)"
                        .into(),
            },
        ];
        roster.resolve_hud(&status, &mut hud);
        let texts: Vec<&str> = hud
            .iter()
            .map(|h| match h {
                Hud::Text { text, .. } => text.as_str(),
                _ => "",
            })
            .collect();
        assert_eq!(
            texts,
            vec![
                "Martti",
                "Alice",
                "Guest 4",
                "Score 99",
                "Martti chewed on Alice's boomstick (Guest 4)",
            ]
        );

        let mut disconnected_hud = vec![Hud::Text {
            x: 10.,
            y: 90.,
            size: 13.,
            color: 0xffffffff,
            align: 0,
            flags: 3,
            text: "\x1e11:Guest 11\x1f WINS".into(),
        }];
        strip_hud_peer_tokens(&mut disconnected_hud);
        assert_eq!(
            match &disconnected_hud[0] {
                Hud::Text { text, .. } => text.as_str(),
                _ => "",
            },
            "Guest 11 WINS"
        );

        // Signed peer without kind-0 profile gets deterministic coolname in HUD, chat, and roster rows.
        let cool_peer = Keys::generate();
        let cool_expected = names::fallback(cool_peer.public_key());
        let mut status_with_cool = status.clone();
        status_with_cool.peers.push(crate::net::PeerInfo {
            peer_id: 7,
            name: "Guest 7".into(),
            pubkey: Some(cool_peer.public_key().to_hex()),
            is_host: false,
            rtt_ms: None,
            direct: None,
        });
        let mut cool_hud = vec![Hud::Text {
            x: 10.,
            y: 10.,
            size: 13.,
            color: 0xffffffff,
            align: 0,
            flags: 3,
            text: "Watching \x1e7:Guest 7\x1f".into(),
        }];
        roster.resolve_hud(&status_with_cool, &mut cool_hud);
        assert_eq!(
            match &cool_hud[0] {
                Hud::Text { text, .. } => text.as_str(),
                _ => "",
            },
            format!("Watching {}", scoreboard_name(&cool_expected))
        );
        let rows = roster.rows(&status_with_cool);
        assert_eq!(
            rows.iter()
                .find(|r| r.peer_id == 7)
                .map(|r| r.name.as_str()),
            Some(cool_expected.as_str())
        );

        let mut chat = vec![
            ChatMessage {
                id: "111111111111".into(),
                peer_id: 11,
                pubkey: None,
                is_host: false,
                name: "Guest 11".into(),
                text: "hi".into(),
                mine: true,
                created_at: 1,
            },
            ChatMessage {
                id: "222222222222".into(),
                peer_id: 0,
                pubkey: None,
                is_host: true,
                name: "Host".into(),
                text: "yo".into(),
                mine: false,
                created_at: 2,
            },
        ];
        roster.enrich_chat(&status, &mut chat);
        assert_eq!(chat[0].name, "Martti");
        assert_eq!(
            chat[0].pubkey.as_deref(),
            Some(own.public_key().to_hex().as_str())
        );
        assert_eq!(chat[1].name, "Alice");
        assert_eq!(
            chat[1].pubkey.as_deref(),
            Some(host.public_key().to_hex().as_str())
        );
    }

    #[test]
    fn cache_queues_new_authors_while_fetching_and_reads_image_field() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let first = Keys::generate();
        let second = Keys::generate();
        let shared = Arc::new(Mutex::new(Cache::default()));
        {
            let mut cache = shared.lock().unwrap();
            cache.fetching = true;
            cache.authors = vec![first.public_key()];
            Roster::schedule_refresh(
                &mut cache,
                rt.handle(),
                &shared,
                vec![first.public_key(), second.public_key()],
            );
            let pending = cache.pending_authors.as_ref().unwrap();
            assert!(pending.contains(&second.public_key()));

            let ev = EventBuilder::new(
                Kind::Metadata,
                r#"{"name":"ImgUser","image":"https://cdn.iris.to/avatar.png"}"#,
            )
            .sign_with_keys(&second)
            .unwrap();
            cache.update(vec![ev]);
            let prof = cache.profiles.get(&second.public_key()).unwrap();
            assert_eq!(prof.name.as_deref(), Some("ImgUser"));
            assert!(
                prof.source
                    .as_deref()
                    .is_some_and(|s| s.starts_with("https://imgproxy.iris.to/"))
            );
        }
    }

    #[test]
    fn profile_cache_seeds_roundtrips_base64_avatar_and_matches_hex_or_npub() {
        use nostr::nips::nip19::ToBech32;
        let keys = Keys::generate();
        let hex = keys.public_key().to_hex();
        let npub = keys.public_key().to_bech32().unwrap();

        let img = image::RgbaImage::from_pixel(SIDE, SIDE, image::Rgba([20, 200, 140, 255]));
        let mut png = Cursor::new(Vec::new());
        img.write_to(&mut png, ImageFormat::Png).unwrap();
        let encoded = STANDARD.encode(png.into_inner());
        let decoded = Arc::new(Avatar::from_png_base64(&encoded).expect("valid avatar"));
        assert!(Avatar::from_png_base64("not-base64!!!").is_none());

        let cache = ProfileCache::new(true);
        let before = cache.revision();
        cache.seed_avatar(&hex, decoded.clone());
        assert_eq!(cache.revision(), before + 1);
        assert!(cache.avatar_for(&hex).is_some());
        assert!(cache.avatar_for(&npub).is_some());
        assert_eq!(pubkey_hex(&npub).as_deref(), Some(hex.as_str()));
        assert!(proxy_url("  https://games.iris.to/icon-192.png  ").is_some());
    }

    #[tokio::test]
    async fn fetch_avatar_resolves_and_caches_shrunk_htree_picture() {
        let dir = tempfile::tempdir().unwrap();
        let keys = Keys::generate();
        let img = image::RgbaImage::from_pixel(128, 128, image::Rgba([0x40, 0x90, 0xff, 0xff]));
        let mut png = Cursor::new(Vec::new());
        img.write_to(&mut png, ImageFormat::Png).unwrap();
        let png_bytes = png.into_inner();

        let written = crate::store::blobs::put_encrypted_file(
            Some(dir.path()),
            &keys,
            &png_bytes,
            "pic.png",
            "image/png",
            Some(&[]),
        )
        .await
        .unwrap();

        assert_eq!(
            avatar_source(&written.url).as_deref(),
            Some(written.url.as_str())
        );
        let avatar = fetch_avatar(None, Some(dir.path()), keys.public_key(), &written.url)
            .await
            .expect("resolve htree avatar locally");
        assert_eq!(avatar.rgba.len(), (SIDE * SIDE * 4) as usize);

        // Removing the raw Blocks/ directory proves the shrunk disk LRU cache serves repeat reads.
        std::fs::remove_dir_all(dir.path().join("Blocks")).unwrap();
        let from_thumb_lru = fetch_avatar(None, Some(dir.path()), keys.public_key(), &written.url)
            .await
            .expect("resolve htree avatar from shrunk disk LRU");
        assert_eq!(from_thumb_lru.rgba, avatar.rgba);
    }
}
