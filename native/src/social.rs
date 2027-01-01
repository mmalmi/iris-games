//! Social-graph filtering and publisher-diversified store ranking matching
//! `src/publisher-trust.ts`, `src/publisher-directory.ts`, and `src/store-catalog.ts`.
use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use futures_util::{SinkExt, StreamExt, future::select_ok};
use hashtree_core::{
    Cid, Hash, HashTree, HashTreeConfig, LinkType, ObjectKey, Store, StoreError, TreeEntry,
    from_hex, sha256, to_hex,
};
use negentropy::{Id as NegId, Negentropy, NegentropyStorageVector};
use nostr::{Event, PublicKey};
use nostr_social_graph::{BinaryBudget, MOBILE_MAX_BYTES, NostrEvent, SocialGraph};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

/// Default Iris public social graph root (matches `PUBLIC_SOCIAL_ROOT` on web).
pub const PUBLIC_SOCIAL_ROOT: &str =
    "4523be58d395b1b196a9b8c82b038b6895cb02b683d0c253a955068dba1facd0";
/// Official Iris Games publisher (`npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag`).
pub const OFFICIAL_PUBLISHER: &str =
    "a1e807ded602e0ab44d6400b20120f120a4adb1a5f4cdfc25eb5a576dc391235";
pub const OVERMUTE_THRESHOLD: f64 = 3.0;
pub const MAX_VISIBLE_FOLLOW_DISTANCE: u32 = 5;
pub const MAX_DISCOVERY_LIKE_DISTANCE: u32 = 2;
pub const PUBLISHER_DIVERSITY_DECAY: f64 = 0.72;
pub const DUPLICATE_TITLE_FACTOR: f64 = 0.5;
pub const LIKE_SCORE_WEIGHT: f64 = 4.5;
pub const LIKE_SCORE_CAP: f64 = 18.0;
pub const LIKE_WEIGHT_DIRECT: f64 = 1.0;
pub const LIKE_WEIGHT_FOF: f64 = 0.5;
pub const LIKE_WEIGHT_HOP3: f64 = 0.25;
pub const LIKE_WEIGHT_DISTANT: f64 = 0.1;

/// Logarithmic, capped popularity boost from distance-weighted in-graph likes
/// (matches `popularityLift` on web).
pub fn popularity_lift(weighted_likes: f64) -> f64 {
    if !weighted_likes.is_finite() || weighted_likes <= 0.0 {
        return 0.0;
    }
    LIKE_SCORE_CAP.min((1.0 + weighted_likes).log2() * LIKE_SCORE_WEIGHT)
}

const SNAPSHOT_PUBLISHER: &str = "npub1yscmnnadrmvape0mvgzfx9uyl267klnhzy8znsr6ysl8wtxngpqsnx6dm0";
const SNAPSHOT_DIRECTORY: &str = "social-graph";
const SNAPSHOT_RELAYS: [&str; 2] = ["wss://temp.iris.to", "wss://relay.primal.net"];
const GRAPH_SYNC_RELAYS: [&str; 1] = ["wss://graph-relay.iris.to"];
const SNAPSHOT_BLOCKS: &str = "https://cdn.iris.to";
const SNAPSHOT_CACHE_FILE: &str = "social-graph.bin";
const SNAPSHOT_META_FILE: &str = "social-graph.meta.json";
const SNAPSHOT_CACHE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const NEGENTROPY_INTERVAL_SECS: u64 = 5 * 60;
const NEGENTROPY_MAX_AUTHORS: usize = 256;
const NEGENTROPY_MAX_BYTES: usize = 512 * 1024;
const NEGENTROPY_TIMEOUT: Duration = Duration::from_secs(6);
const NEGENTROPY_MAX_FRAME_BYTES: usize = 512 * 1024;
const PERSIST_COMPACT_USERS: usize = 35_000;
const PERSIST_COMPACT_EDGES: usize = 220_000;
const PERSIST_TARGET_USERS: usize = 32_000;
const PERSIST_TARGET_EDGES: usize = 200_000;
const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
const MAX_BLOCK_BYTES: usize = MOBILE_MAX_BYTES + 128 * 1024;
const MAX_WIRE_BYTES: usize = 2 * MAX_BLOCK_BYTES;
const MAX_BLOCK_READS: usize = 128;
const MAX_FRAME_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
struct SnapshotCacheMeta {
    #[serde(default)]
    completed_at: u64,
    #[serde(default)]
    event_id: String,
    #[serde(default)]
    last_snapshot_check_at: u64,
    #[serde(default)]
    last_negentropy_sync_at: u64,
}
fn is_valid_pubkey(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

const DAY_SECS: f64 = 86_400.0;

#[derive(Deserialize)]
struct SnapshotManifest {
    version: u32,
    root: String,
    graph_since: u64,
    graph_completed_at: u64,
    generated_at: u64,
    files: HashMap<String, SnapshotFile>,
    #[serde(default)]
    mobile_roots: HashMap<String, SnapshotProjection>,
}

#[derive(Deserialize)]
struct SnapshotFile {
    size: u64,
    sha256: String,
}

#[derive(Deserialize)]
struct SnapshotProjection {
    file: String,
    #[serde(flatten)]
    info: SnapshotFile,
}

pub struct StoreSocialFilter {
    graph: SocialGraph,
    viewer_hex: Option<String>,
    effective_root_hex: String,
    official_hex: String,
    muted_by_owner: HashSet<String>,
    root_follows: HashSet<String>,
    viewer_follows: HashSet<String>,
}

impl StoreSocialFilter {
    pub fn from_graph(
        mut graph: SocialGraph,
        viewer: Option<PublicKey>,
        live_events: &[Event],
    ) -> Self {
        let viewer_hex = viewer.map(|pk| pk.to_hex());
        for ev in live_events {
            if matches!(ev.kind.as_u16(), 3 | 10000) && ev.verify().is_ok() {
                let converted = to_graph_event(ev);
                graph.handle_event(&converted, true, OVERMUTE_THRESHOLD);
            }
        }
        let effective_root_hex = match &viewer_hex {
            Some(v) if v == PUBLIC_SOCIAL_ROOT || !graph.get_followed_by_user(v).is_empty() => {
                v.clone()
            }
            _ => PUBLIC_SOCIAL_ROOT.to_owned(),
        };
        let _ = graph.set_root(&effective_root_hex);
        graph.recalculate_follow_distances();

        let mute_owner = viewer_hex.as_deref().unwrap_or(&effective_root_hex);
        let muted_by_owner: HashSet<String> =
            graph.get_muted_by_user(mute_owner).into_iter().collect();
        let root_follows: HashSet<String> = graph
            .get_followed_by_user(&effective_root_hex)
            .into_iter()
            .collect();
        let viewer_follows: HashSet<String> = viewer_hex
            .as_deref()
            .map(|v| graph.get_followed_by_user(v).into_iter().collect())
            .unwrap_or_default();

        Self {
            graph,
            viewer_hex,
            effective_root_hex,
            official_hex: OFFICIAL_PUBLISHER.to_owned(),
            muted_by_owner,
            root_follows,
            viewer_follows,
        }
    }

    /// Exact parity with `isPubkeyAllowedInGraph` / `isAuthorVisible` in `src/publisher-trust.ts`.
    pub fn is_store_author_allowed(&self, pubkey: PublicKey) -> bool {
        self.is_store_author_allowed_hex(&pubkey.to_hex())
    }

    pub fn is_store_author_allowed_hex(&self, author: &str) -> bool {
        if !is_valid_pubkey(author) {
            return false;
        }
        if self.viewer_hex.as_deref() == Some(author) {
            return true;
        }
        if self.muted_by_owner.contains(author) {
            return false;
        }
        if author == self.official_hex || author == self.effective_root_hex {
            return true;
        }
        if self.root_follows.contains(author) || self.viewer_follows.contains(author) {
            return true;
        }
        if self.graph.is_overmuted(author, OVERMUTE_THRESHOLD) {
            return false;
        }
        let distance = self.graph.get_follow_distance(author);
        distance <= MAX_VISIBLE_FOLLOW_DISTANCE
    }

    /// Strict in-graph, non-muted, non-overmuted check for reaction/like authors (no official bypass).
    pub fn is_like_author_allowed_hex(&self, author: &str) -> bool {
        self.allows_liker(author, MAX_VISIBLE_FOLLOW_DISTANCE)
    }

    /// Social-distance weight for a verified in-graph liker (matches `likeWeightInGraph` on web).
    pub fn like_weight_hex(&self, author: &str) -> f64 {
        if !is_valid_pubkey(author) {
            return 0.0;
        }
        if self.viewer_hex.as_deref() == Some(author) {
            return LIKE_WEIGHT_DIRECT;
        }
        if self.muted_by_owner.contains(author) {
            return 0.0;
        }
        if author == self.effective_root_hex
            || self.root_follows.contains(author)
            || self.viewer_follows.contains(author)
        {
            return LIKE_WEIGHT_DIRECT;
        }
        if self.graph.is_overmuted(author, OVERMUTE_THRESHOLD) {
            return 0.0;
        }
        match self.graph.get_follow_distance(author) {
            0 | 1 => LIKE_WEIGHT_DIRECT,
            2 => LIKE_WEIGHT_FOF,
            3 => LIKE_WEIGHT_HOP3,
            4..=MAX_VISIBLE_FOLLOW_DISTANCE => LIKE_WEIGHT_DISTANT,
            _ => 0.0,
        }
    }

    pub fn is_discovery_liker(&self, author: &str) -> bool {
        self.allows_liker(author, MAX_DISCOVERY_LIKE_DISTANCE)
    }

    pub fn can_discover_by_like(&self, publisher: &str) -> bool {
        is_valid_pubkey(publisher)
            && !self.is_store_author_allowed_hex(publisher)
            && !self.is_deprioritized_hex(publisher)
    }

    fn allows_liker(&self, author: &str, max_distance: u32) -> bool {
        if !is_valid_pubkey(author) {
            return false;
        }
        if self.viewer_hex.as_deref() == Some(author) {
            return true;
        }
        if self.muted_by_owner.contains(author) {
            return false;
        }
        if author == self.effective_root_hex {
            return true;
        }
        if self.root_follows.contains(author) || self.viewer_follows.contains(author) {
            return true;
        }
        if self.graph.is_overmuted(author, OVERMUTE_THRESHOLD) {
            return false;
        }
        self.graph.get_follow_distance(author) <= max_distance
    }

    pub fn is_overmuted_hex(&self, author: &str) -> bool {
        if self.viewer_hex.as_deref() == Some(author) || author == self.effective_root_hex {
            return false;
        }
        self.graph.is_overmuted(author, OVERMUTE_THRESHOLD)
    }

    fn is_deprioritized_hex(&self, author: &str) -> bool {
        if self.viewer_hex.as_deref() == Some(author) || author == self.effective_root_hex {
            return false;
        }
        self.muted_by_owner.contains(author) || self.graph.is_overmuted(author, OVERMUTE_THRESHOLD)
    }

    fn friends_count_hex(&self, author: &str) -> usize {
        if self.root_follows.is_empty() {
            return 0;
        }
        self.graph
            .get_followers_by_user(author)
            .into_iter()
            .filter(|follower| {
                follower != &self.effective_root_hex
                    && self.viewer_hex.as_deref() != Some(follower.as_str())
                    && follower != author
                    && !self.muted_by_owner.contains(follower)
                    && self.root_follows.contains(follower)
                    && !self.graph.is_overmuted(follower, OVERMUTE_THRESHOLD)
            })
            .count()
    }

    /// Exact parity with `trustScore` in `src/store-catalog.ts`.
    pub fn trust_score_hex(&self, author: &str) -> f64 {
        if self.is_deprioritized_hex(author) {
            return -8.0;
        }
        let is_self = self.viewer_hex.as_deref() == Some(author);
        let follows = author != self.effective_root_hex && self.root_follows.contains(author);
        let mut score = if is_self || follows {
            3.0
        } else {
            let friends = self.friends_count_hex(author);
            if friends > 0 {
                1.1 + 1.8_f64.min((1.0 + friends as f64).log2() * 0.5)
            } else if self.graph.get_follow_distance(author) == 3 {
                0.45
            } else {
                0.0
            }
        };
        if author == self.official_hex {
            score = score.max(2.2);
        }
        score
    }

    /// Compute the endorsement lift portion of the Hot score (preserved during publisher decay).
    pub fn hot_endorsement(&self, author_hex: &str, weighted_likes: f64) -> f64 {
        if self.is_deprioritized_hex(author_hex) {
            0.0
        } else {
            popularity_lift(weighted_likes)
        }
    }

    /// Compute the same Hot ranking score used by `sortStoreGames(..., { sort: 'hot' })` on web.
    pub fn hot_score(&self, author_hex: &str, updated_at: u64, has_cover: bool, now: u64) -> f64 {
        self.hot_score_with_likes(author_hex, updated_at, has_cover, now, 0.0)
    }

    /// Compute the Hot ranking score including distance-weighted in-graph like popularity lift.
    pub fn hot_score_with_likes(
        &self,
        author_hex: &str,
        updated_at: u64,
        has_cover: bool,
        now: u64,
        weighted_likes: f64,
    ) -> f64 {
        let trust = self.trust_score_hex(author_hex);
        let age_days = if updated_at > 0 {
            now.saturating_sub(updated_at) as f64 / DAY_SECS
        } else {
            30.0
        };
        let freshness = if updated_at > 0 {
            1.6 * 0.5_f64.powf(age_days / 14.0)
        } else {
            0.3
        };
        let polish = if has_cover { 0.35 } else { 0.0 };
        let popularity = self.hot_endorsement(author_hex, weighted_likes);
        trust * 0.6 + freshness + polish + popularity
    }
}

/// Normalize a game title for duplicate-clone detection (matches `normalizeGameTitle` on web).
pub fn normalize_title(title: &str) -> String {
    title
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Greedy publisher- and title-diversified ordering matching `diversifyRankedItems` in `src/store-catalog.ts`.
/// Continuous exponential decay (`0.72^count`) decays each publisher's unendorsed baseline
/// (`trust + freshness + polish`) while preserving verified in-graph like lift. Duplicate titles
/// sink across the full score.
pub fn diversify_by_publisher<T>(
    items: Vec<T>,
    author_of: impl Fn(&T) -> String,
    title_of: impl Fn(&T) -> String,
    score_of: impl Fn(&T) -> f64,
    endorsement_of: impl Fn(&T) -> f64,
    updated_at_of: impl Fn(&T) -> u64,
) -> Vec<T> {
    if items.len() <= 1 {
        return items;
    }
    struct Scored<T> {
        item: T,
        author: String,
        norm_title: String,
        score: f64,
        endorsement: f64,
        updated_at: u64,
        index: usize,
    }
    let mut unique_authors = HashSet::new();
    let mut title_counts: HashMap<String, usize> = HashMap::new();
    let mut remaining: Vec<Scored<T>> = items
        .into_iter()
        .enumerate()
        .map(|(index, item)| {
            let author = author_of(&item);
            let norm_title = normalize_title(&title_of(&item));
            let score = score_of(&item);
            let endorsement = endorsement_of(&item);
            let updated_at = updated_at_of(&item);
            unique_authors.insert(author.clone());
            if !norm_title.is_empty() {
                *title_counts.entry(norm_title.clone()).or_insert(0) += 1;
            }
            Scored {
                item,
                author,
                norm_title,
                score,
                endorsement,
                updated_at,
                index,
            }
        })
        .collect();
    remaining.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
            .then_with(|| a.index.cmp(&b.index))
    });
    let multi_author = unique_authors.len() > 1;
    let has_duplicate_titles = title_counts.values().any(|&c| c > 1);
    if !multi_author && !has_duplicate_titles {
        return remaining.into_iter().map(|r| r.item).collect();
    }

    let mut shown_authors: HashMap<String, i32> = HashMap::new();
    let mut shown_titles: HashMap<String, i32> = HashMap::new();
    let mut output = Vec::with_capacity(remaining.len());
    while !remaining.is_empty() {
        let mut best_idx = 0usize;
        let mut best_value = f64::NEG_INFINITY;
        for (i, row) in remaining.iter().enumerate() {
            let author_factor = if multi_author {
                let count = shown_authors.get(&row.author).copied().unwrap_or(0);
                PUBLISHER_DIVERSITY_DECAY.powi(count)
            } else {
                1.0
            };
            let title_factor = if !row.norm_title.is_empty() {
                let count = shown_titles.get(&row.norm_title).copied().unwrap_or(0);
                if count > 0 {
                    DUPLICATE_TITLE_FACTOR.powi(count)
                } else {
                    1.0
                }
            } else {
                1.0
            };
            let value = if row.score >= 0.0 {
                let endorsement = if row.endorsement.is_finite() && row.endorsement > 0.0 {
                    row.score.min(row.endorsement)
                } else {
                    0.0
                };
                let base = row.score - endorsement;
                (base * author_factor + endorsement) * title_factor
            } else {
                row.score / (author_factor * title_factor)
            };
            if value > best_value {
                best_value = value;
                best_idx = i;
            }
        }
        let picked = remaining.remove(best_idx);
        *shown_authors.entry(picked.author).or_insert(0) += 1;
        if !picked.norm_title.is_empty() {
            *shown_titles.entry(picked.norm_title).or_insert(0) += 1;
        }
        output.push(picked.item);
    }
    output
}

/// Select distinct illustrated games in Hot order, matching selectFeaturedGames on web.
pub fn featured_indices<'a>(hot: impl Iterator<Item = (&'a str, bool)>, now: u64) -> Vec<usize> {
    let mut titles = HashSet::new();
    let mut candidates: Vec<usize> = hot
        .enumerate()
        .filter_map(|(index, (title, has_art))| {
            if !has_art {
                return None;
            }
            let normalized = normalize_title(title);
            let key = if normalized.is_empty() {
                title.to_owned()
            } else {
                normalized
            };
            titles.insert(key).then_some(index)
        })
        .collect();
    if candidates.len() > 2 {
        let count = 5.min((candidates.len() as f64).sqrt().ceil() as usize);
        let day = (now / DAY_SECS as u64) as usize;
        let pool = &mut candidates[count - 1..];
        pool.swap(0, day % pool.len());
        candidates.truncate(count);
    }
    candidates
}

fn to_graph_event(ev: &Event) -> NostrEvent {
    NostrEvent {
        created_at: ev.created_at.as_secs(),
        content: ev.content.clone(),
        tags: ev.tags.iter().map(|t| t.as_slice().to_vec()).collect(),
        kind: u32::from(ev.kind.as_u16()),
        pubkey: ev.pubkey.to_hex(),
        id: ev.id.to_hex(),
        sig: ev.sig.to_string(),
    }
}

fn parse_cached_graph(bytes: &[u8]) -> Option<SocialGraph> {
    SocialGraph::from_mobile_binary(PUBLIC_SOCIAL_ROOT, bytes, 1)
        .or_else(|_| SocialGraph::from_binary(PUBLIC_SOCIAL_ROOT, bytes).map_err(|_| ()))
        .ok()
}

fn read_cached_snapshot(path: &Path) -> Option<(SocialGraph, bool)> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MOBILE_MAX_BYTES as u64 {
        return None;
    }
    let fresh = meta
        .modified()
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age < SNAPSHOT_CACHE_TTL);
    let bytes = std::fs::read(path).ok()?;
    let graph = parse_cached_graph(&bytes)?;
    Some((graph, fresh))
}

fn read_cache_meta(path: &Path) -> SnapshotCacheMeta {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<SnapshotCacheMeta>(&bytes).ok())
        .unwrap_or_default()
}

fn write_cache_meta(path: &Path, meta: &SnapshotCacheMeta) {
    if let Ok(bytes) = serde_json::to_vec(meta) {
        write_cached_snapshot(path, &bytes);
    }
}

fn serialize_graph_bounded(graph: &SocialGraph) -> Result<Vec<u8>> {
    let stats = graph.size();
    if stats.users > PERSIST_COMPACT_USERS || stats.follows + stats.mutes > PERSIST_COMPACT_EDGES {
        let mut budget = BinaryBudget::default();
        budget.max_nodes = Some(PERSIST_TARGET_USERS);
        budget.max_edges = Some(PERSIST_TARGET_EDGES);
        graph
            .to_binary_with_budget(budget)
            .map_err(|e| anyhow::anyhow!("encode bounded social graph: {e}"))
    } else {
        graph
            .to_binary()
            .map_err(|e| anyhow::anyhow!("encode social graph: {e}"))
    }
}

fn write_cached_snapshot(path: &Path, bytes: &[u8]) {
    let Some(dir) = path.parent() else { return };
    if std::fs::create_dir_all(dir).is_err() {
        return;
    }
    if let Ok(mut file) = tempfile::NamedTempFile::new_in(dir)
        && file.write_all(bytes).is_ok()
    {
        let _ = file.persist(path);
    }
}

static CACHED_OVERMUTE: std::sync::OnceLock<std::sync::RwLock<Option<Arc<StoreSocialFilter>>>> =
    std::sync::OnceLock::new();
static BACKGROUND_SYNC_RUNNING: AtomicBool = AtomicBool::new(false);

fn overmute_cache() -> &'static std::sync::RwLock<Option<Arc<StoreSocialFilter>>> {
    CACHED_OVERMUTE.get_or_init(|| std::sync::RwLock::new(None))
}

/// Instant non-blocking check against the latest loaded social graph snapshot.
/// Returns true only for accounts widely overmuted in the social graph (never self).
pub fn is_overmuted_cached(pubkey_hex: &str) -> bool {
    let Ok(guard) = overmute_cache().read() else {
        return false;
    };
    guard
        .as_ref()
        .is_some_and(|filter| filter.is_overmuted_hex(pubkey_hex))
}

const MAX_GRAPH_KEYS: usize = 131072;
const MAX_GRAPH_LINKS: usize = 4194304;

pub(crate) struct GameSocialSnapshot {
    pub legacy: Vec<u8>,
    pub graph: Vec<u8>,
    pub members: HashSet<PublicKey>,
}

pub(crate) fn game_social_snapshot(account: Option<&str>) -> Option<GameSocialSnapshot> {
    let viewer = account
        .map(PublicKey::parse)
        .transpose()
        .ok()?
        .map(|k| k.to_hex());
    let guard = overmute_cache().read().ok()?;
    let filter = guard.as_ref()?;
    if filter.viewer_hex != viewer {
        return None;
    }
    let root = viewer.as_deref().unwrap_or(PUBLIC_SOCIAL_ROOT);
    let (graph, members) = graph_snapshot(filter, root)?;
    Some(GameSocialSnapshot {
        legacy: legacy_snapshot(filter, root)?,
        graph,
        members,
    })
}

// Enumerate public follow endpoints only. Do not copy mute-only IDs, reports
// or raw events into the game. The root is node zero even for an empty graph.
fn graph_snapshot(filter: &StoreSocialFilter, root: &str) -> Option<(Vec<u8>, HashSet<PublicKey>)> {
    let state = filter.graph.export_state();
    let mut keys = Vec::with_capacity(state.unique_ids.len().min(MAX_GRAPH_KEYS) + 1);
    keys.push(root.to_owned());
    let mut endpoints = HashSet::with_capacity(state.unique_ids.len());
    let mut outgoing = HashMap::with_capacity(state.followed_by_user.len());
    let mut est_links = 0usize;
    for (from, targets) in state.followed_by_user {
        if targets.is_empty() {
            continue;
        }
        est_links = est_links.saturating_add(targets.len());
        endpoints.insert(from);
        endpoints.extend(targets.iter().copied());
        outgoing.insert(from, targets);
    }
    let mut indices = HashMap::with_capacity(endpoints.len() + 1);
    let mut ids = Vec::with_capacity(endpoints.len().min(MAX_GRAPH_KEYS) + 1);
    ids.push(None);
    for (key, id) in state.unique_ids {
        if key == root {
            indices.insert(id, 0);
            ids[0] = Some(id);
        } else if endpoints.contains(&id)
            && is_valid_pubkey(&key)
            && !filter.muted_by_owner.contains(&key)
            && !filter.is_overmuted_hex(&key)
        {
            if keys.len() >= MAX_GRAPH_KEYS {
                return None;
            }
            indices.insert(id, keys.len() as u32);
            keys.push(key);
            ids.push(Some(id));
        }
    }
    let est_bytes = 16usize
        .saturating_add(keys.len().saturating_mul(56))
        .saturating_add(est_links.min(MAX_GRAPH_LINKS).saturating_mul(4));
    let mut out = Vec::with_capacity(est_bytes);
    out.extend_from_slice(&[2, filter.viewer_hex.is_none() as u8, 0, 0]);
    out.extend_from_slice(&[0; 12]);
    let mut links = 0u32;
    let mut members = HashSet::with_capacity(keys.len());
    for (i, key) in keys.iter().enumerate() {
        let pk = PublicKey::from_hex(key).ok()?;
        members.insert(pk);
        let label = crate::names::fallback(pk);
        out.extend(pk.as_bytes());
        out.push(label.len() as u8);
        out.extend(label.as_bytes());
        let start = out.len();
        out.extend([0; 4]);
        let before = links;
        if let Some(targets) = ids[i].and_then(|id| outgoing.get(&id)) {
            for target in targets {
                if let Some(&j) = indices.get(target)
                    && j != i as u32
                {
                    if links as usize >= MAX_GRAPH_LINKS {
                        return None;
                    }
                    out.extend(j.to_le_bytes());
                    links += 1;
                }
            }
        }
        out[start..start + 4].copy_from_slice(&(links - before).to_le_bytes());
    }
    let len = out.len() as u32;
    out[4..8].copy_from_slice(&len.to_le_bytes());
    out[8..12].copy_from_slice(&(keys.len() as u32).to_le_bytes());
    out[12..16].copy_from_slice(&links.to_le_bytes());
    Some((out, members))
}

fn legacy_snapshot(filter: &StoreSocialFilter, root: &str) -> Option<Vec<u8>> {
    let mut keys = filter.graph.get_followed_by_user(root);
    keys.sort_unstable();
    let keys: Vec<_> = keys
        .into_iter()
        .filter(|pk| {
            pk != root
                && is_valid_pubkey(pk)
                && !filter.muted_by_owner.contains(pk)
                && !filter.is_overmuted_hex(pk)
        })
        .take(96)
        .collect();
    let mut out = vec![1, filter.viewer_hex.is_none() as u8, keys.len() as u8, 0];
    for key in &keys {
        let label = crate::names::fallback(PublicKey::from_hex(key).ok()?);
        out.extend([
            filter.graph.is_following(key, root) as u8,
            label.len() as u8,
        ]);
        out.extend(label.as_bytes());
    }
    let mut remaining = 288;
    for gap in 1..keys.len() {
        for from in 0..keys.len() {
            let to = (from + gap) % keys.len();
            if filter.graph.is_following(&keys[from], &keys[to]) {
                out.extend([from as u8, to as u8]);
                remaining -= 1;
                if remaining == 0 {
                    return Some(out);
                }
            }
        }
    }
    Some(out)
}

/// Use only the active viewer’s store graph. Activity can open before the store
/// has loaded a snapshot, in which case the live social lists provide the ranking.
pub(crate) fn cached_game_author_in_graph(
    author: PublicKey,
    viewer: Option<PublicKey>,
) -> Option<bool> {
    let guard = overmute_cache().read().ok()?;
    let filter = guard.as_ref()?;
    if filter.viewer_hex != viewer.map(|pk| pk.to_hex()) {
        return None;
    }
    // As with likes, only actual graph membership counts, with no official bypass.
    Some(filter.is_like_author_allowed_hex(&author.to_hex()))
}

#[cfg(test)]
fn set_cached_social_filter_for_tests(filter: Option<StoreSocialFilter>) {
    if let Ok(mut guard) = overmute_cache().write() {
        *guard = filter.map(Arc::new);
    }
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

enum SnapshotFetchOutcome {
    UpToDate {
        completed_at: u64,
        event_id: String,
    },
    Updated {
        graph: SocialGraph,
        bytes: Vec<u8>,
        completed_at: u64,
        event_id: String,
    },
}

struct SyncRunningGuard;
impl Drop for SyncRunningGuard {
    fn drop(&mut self) {
        BACKGROUND_SYNC_RUNNING.store(false, Ordering::Release);
    }
}

/// Load the social filter purely from local disk caches (`social-graph.bin` + cached
/// kind 3/10000 events in `FileEventBus`) without touching the network.
pub async fn load_cached_store_filter(
    reader: &crate::store::Reader,
    cache_dir: &Path,
    viewer: Option<PublicKey>,
) -> Arc<StoreSocialFilter> {
    let cache_path = cache_dir.join(SNAPSHOT_CACHE_FILE);
    let graph = read_cached_snapshot(&cache_path)
        .map(|(g, _)| g)
        .unwrap_or_else(|| SocialGraph::new(PUBLIC_SOCIAL_ROOT));
    let public_root = PublicKey::from_hex(PUBLIC_SOCIAL_ROOT).expect("valid public social root");
    let mut social_authors = vec![public_root];
    if let Some(v) = viewer
        && v != public_root
    {
        social_authors.push(v);
    }
    let filter = nostr::Filter::new()
        .kinds([nostr::Kind::from(3), nostr::Kind::from(10000)])
        .authors(social_authors)
        .limit(8);
    let cached_events = reader.query_cached(filter).await;
    let out = Arc::new(StoreSocialFilter::from_graph(graph, viewer, &cached_events));
    if let Ok(mut guard) = overmute_cache().write()
        && guard.is_none()
    {
        *guard = Some(Arc::clone(&out));
    }
    out
}

/// Load the cached/bootstrapped public social graph + live kind 3/10000 overlay for store filtering.
/// Serves warm cached graphs immediately without blocking on network snapshot checks (stale-while-revalidate),
/// parses the snapshot binary once, and runs bounded background Hashtree/NIP-77 maintenance when due.
pub async fn load_store_filter(
    cache_dir: &Path,
    viewer: Option<PublicKey>,
    cache_reader: Option<&crate::store::Reader>,
) -> Arc<StoreSocialFilter> {
    let cache_path = cache_dir.join(SNAPSHOT_CACHE_FILE);
    let meta_path = cache_dir.join(SNAPSHOT_META_FILE);
    let cached = read_cached_snapshot(&cache_path);
    let mut meta = read_cache_meta(&meta_path);
    let now = now_unix_secs();

    let public_root = PublicKey::from_hex(PUBLIC_SOCIAL_ROOT).expect("valid public social root");
    let mut social_authors = vec![public_root];
    if let Some(v) = viewer
        && v != public_root
    {
        social_authors.push(v);
    }

    let (graph, spawn_bg) = if let Some((cached_graph, file_fresh)) = cached {
        let live_events =
            crate::net::announce::query_social_lists(&social_authors, &[3, 10000]).await;
        if let Some(reader) = cache_reader
            && !live_events.is_empty()
        {
            let filter = nostr::Filter::new()
                .kinds([nostr::Kind::from(3), nostr::Kind::from(10000)])
                .authors(social_authors.clone())
                .limit(8);
            reader.cache_events(filter, live_events.clone()).await;
        }
        let filter = Arc::new(StoreSocialFilter::from_graph(
            cached_graph,
            viewer,
            &live_events,
        ));
        if let Ok(mut guard) = overmute_cache().write() {
            *guard = Some(Arc::clone(&filter));
        }
        let snapshot_due = !file_fresh
            || now.saturating_sub(meta.last_snapshot_check_at) >= SNAPSHOT_CACHE_TTL.as_secs();
        let negentropy_due =
            now.saturating_sub(meta.last_negentropy_sync_at) >= NEGENTROPY_INTERVAL_SECS;
        if (snapshot_due || negentropy_due)
            && BACKGROUND_SYNC_RUNNING
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
        {
            let bg_dir = cache_dir.to_path_buf();
            let bg_graph = filter.graph.clone();
            let bg_meta = meta;
            // Spawn on a detached OS thread with its own Tokio runtime because callers like
            // `app::resolve_request` run on a short-lived current-thread runtime that drops on return.
            if std::thread::Builder::new()
                .name("iris-social-sync".into())
                .spawn(move || {
                    let _guard = SyncRunningGuard;
                    if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                    {
                        rt.block_on(run_background_graph_maintenance(
                            bg_dir,
                            viewer,
                            bg_graph,
                            live_events,
                            bg_meta,
                            snapshot_due,
                            negentropy_due,
                        ));
                    }
                })
                .is_err()
            {
                BACKGROUND_SYNC_RUNNING.store(false, Ordering::Release);
            }
        }
        return filter;
    } else {
        let (fetched, live_events) = tokio::join!(
            fetch_public_snapshot_if_newer(PUBLIC_SOCIAL_ROOT, 0, ""),
            crate::net::announce::query_social_lists(&social_authors, &[3, 10000]),
        );
        if let Some(reader) = cache_reader
            && !live_events.is_empty()
        {
            let filter = nostr::Filter::new()
                .kinds([nostr::Kind::from(3), nostr::Kind::from(10000)])
                .authors(social_authors.clone())
                .limit(8);
            reader.cache_events(filter, live_events.clone()).await;
        }
        let graph = match fetched {
            Ok(SnapshotFetchOutcome::Updated {
                graph,
                bytes,
                completed_at,
                event_id,
            }) => {
                write_cached_snapshot(&cache_path, &bytes);
                meta.completed_at = completed_at;
                meta.event_id = event_id;
                meta.last_snapshot_check_at = now;
                write_cache_meta(&meta_path, &meta);
                graph
            }
            _ => SocialGraph::new(PUBLIC_SOCIAL_ROOT),
        };
        (
            StoreSocialFilter::from_graph(graph, viewer, &live_events),
            false,
        )
    };
    let _ = spawn_bg;
    let filter = Arc::new(graph);
    if let Ok(mut guard) = overmute_cache().write() {
        *guard = Some(Arc::clone(&filter));
    }
    filter
}

async fn run_background_graph_maintenance(
    cache_dir: PathBuf,
    viewer: Option<PublicKey>,
    mut graph: SocialGraph,
    live_events: Vec<Event>,
    mut meta: SnapshotCacheMeta,
    snapshot_due: bool,
    negentropy_due: bool,
) {
    let cache_path = cache_dir.join(SNAPSHOT_CACHE_FILE);
    let meta_path = cache_dir.join(SNAPSHOT_META_FILE);
    let mut changed = false;

    if snapshot_due {
        match fetch_public_snapshot_if_newer(PUBLIC_SOCIAL_ROOT, meta.completed_at, &meta.event_id)
            .await
        {
            Ok(SnapshotFetchOutcome::Updated {
                graph: mut fresh_graph,
                completed_at,
                event_id,
                ..
            }) => {
                for ev in &live_events {
                    if matches!(ev.kind.as_u16(), 3 | 10000) && ev.verify().is_ok() {
                        fresh_graph.handle_event(&to_graph_event(ev), true, OVERMUTE_THRESHOLD);
                    }
                }
                graph = fresh_graph;
                meta.completed_at = completed_at;
                meta.event_id = event_id;
                meta.last_snapshot_check_at = now_unix_secs();
                changed = true;
            }
            Ok(SnapshotFetchOutcome::UpToDate {
                completed_at,
                event_id,
            }) => {
                meta.completed_at = meta.completed_at.max(completed_at);
                if !event_id.is_empty() {
                    meta.event_id = event_id;
                }
                meta.last_snapshot_check_at = now_unix_secs();
                write_cache_meta(&meta_path, &meta);
            }
            Err(_) => {}
        }
    }

    if negentropy_due {
        let authors = select_negentropy_authors(&graph, NEGENTROPY_MAX_AUTHORS);
        if !authors.is_empty() {
            for relay in GRAPH_SYNC_RELAYS {
                if let Ok(outcome) =
                    sync_graph_lists_negentropy(&mut graph, relay, &authors, NEGENTROPY_MAX_BYTES)
                        .await
                {
                    meta.last_negentropy_sync_at = now_unix_secs();
                    if outcome.applied_events > 0 {
                        changed = true;
                    } else {
                        write_cache_meta(&meta_path, &meta);
                    }
                    break;
                }
            }
        }
    }

    if changed {
        if let Ok(bytes) = serialize_graph_bounded(&graph) {
            write_cached_snapshot(&cache_path, &bytes);
        }
        write_cache_meta(&meta_path, &meta);
        let updated = Arc::new(StoreSocialFilter::from_graph(graph, viewer, &[]));
        if let Ok(mut guard) = overmute_cache().write() {
            let same_viewer = guard
                .as_ref()
                .is_none_or(|existing| existing.viewer_hex == updated.viewer_hex);
            if same_viewer {
                *guard = Some(updated);
            }
        }
    }
}

/// Select up to `max_authors` near-first authors for a bounded NIP-77 catch-up pass:
/// root (distance 0), direct follows (distance 1, up to half budget), then distance 2–3.
pub(crate) fn select_negentropy_authors(graph: &SocialGraph, max_authors: usize) -> Vec<String> {
    if max_authors == 0 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(max_authors);
    let mut seen = HashSet::with_capacity(max_authors);
    let root = graph.get_root().to_owned();
    if is_valid_pubkey(&root) && seen.insert(root.clone()) {
        out.push(root);
    }
    let mut hop1 = graph.get_users_by_follow_distance(1);
    hop1.sort_unstable();
    let near_limit = (max_authors / 2).max(1);
    for pk in hop1 {
        if out.len() >= near_limit || out.len() >= max_authors {
            break;
        }
        if is_valid_pubkey(&pk) && seen.insert(pk.clone()) {
            out.push(pk);
        }
    }
    for distance in 2..=3 {
        if out.len() >= max_authors {
            break;
        }
        let mut bucket = graph.get_users_by_follow_distance(distance);
        bucket.sort_unstable();
        for pk in bucket {
            if out.len() >= max_authors {
                break;
            }
            if is_valid_pubkey(&pk) && seen.insert(pk.clone()) {
                out.push(pk);
            }
        }
    }
    out
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct NegentropySyncOutcome {
    pub received_events: usize,
    pub applied_events: usize,
    pub wire_bytes: usize,
}

/// Bounded NIP-77 Negentropy reconciliation for kind 3 follow lists and kind 10000 mute lists.
/// Uses `SocialGraph::get_list_revisions()` for complete revisions, requests only exact missing
/// event IDs in 64-ID chunks, verifies signatures, and fails cleanly if the relay rejects NIP-77.
pub(crate) async fn sync_graph_lists_negentropy(
    graph: &mut SocialGraph,
    relay: &str,
    authors: &[String],
    max_bytes: usize,
) -> Result<NegentropySyncOutcome> {
    if authors.is_empty() {
        return Ok(NegentropySyncOutcome::default());
    }
    let allowed: HashSet<&str> = authors
        .iter()
        .map(String::as_str)
        .filter(|pk| is_valid_pubkey(pk))
        .collect();
    if allowed.is_empty() {
        return Ok(NegentropySyncOutcome::default());
    }
    let batch: Vec<&str> = allowed.iter().copied().take(256).collect();
    let mut storage = NegentropyStorageVector::new();
    for (owner, kind, rev) in graph.get_list_revisions() {
        if !rev.complete || !matches!(kind, 3 | 10_000) || !allowed.contains(owner.as_str()) {
            continue;
        }
        if let Ok(raw) = hex::decode(&rev.id)
            && let Ok(id_bytes) = <[u8; 32]>::try_from(raw.as_slice())
        {
            let _ = storage.insert(rev.created_at, NegId::from_byte_array(id_bytes));
        }
    }
    storage
        .seal()
        .map_err(|e| anyhow::anyhow!("seal negentropy storage: {e}"))?;
    let mut neg = Negentropy::owned(storage, 16_384)
        .map_err(|e| anyhow::anyhow!("init negentropy: {e}"))?;
    let init_msg = neg
        .initiate()
        .map_err(|e| anyhow::anyhow!("initiate negentropy: {e}"))?;

    tokio::time::timeout(NEGENTROPY_TIMEOUT, async {
        let config = WebSocketConfig::default()
            .max_frame_size(Some(NEGENTROPY_MAX_FRAME_BYTES))
            .max_message_size(Some(NEGENTROPY_MAX_FRAME_BYTES));
        let (mut socket, _) = connect_async_with_config(relay, Some(config), false).await?;
        let mut outcome = NegentropySyncOutcome::default();
        let sub_id = "g1";
        let open_frame = json!([
            "NEG-OPEN",
            sub_id,
            { "kinds": [3, 10000], "authors": batch },
            hex::encode(init_msg)
        ])
        .to_string();
        outcome.wire_bytes = outcome.wire_bytes.saturating_add(open_frame.len());
        if outcome.wire_bytes > max_bytes {
            bail!("negentropy byte budget exhausted");
        }
        socket.send(Message::Text(open_frame.into())).await?;

        let mut needed: Vec<String> = Vec::new();
        let mut needed_set: HashSet<String> = HashSet::new();
        let mut rounds = 0usize;
        loop {
            let Some(Ok(frame)) = socket.next().await else {
                bail!("negentropy relay closed");
            };
            let Message::Text(raw) = frame else { continue };
            outcome.wire_bytes = outcome.wire_bytes.saturating_add(raw.len());
            if outcome.wire_bytes > max_bytes {
                bail!("negentropy byte budget exhausted");
            }
            let Ok(Value::Array(parts)) = serde_json::from_str(&raw) else {
                continue;
            };
            match parts.first().and_then(Value::as_str) {
                Some("NEG-ERR") if parts.get(1).and_then(Value::as_str) == Some(sub_id) => {
                    bail!("negentropy rejected by relay");
                }
                Some("NOTICE") => {
                    if let Some(msg) = parts.get(1).and_then(Value::as_str) {
                        let lower = msg.to_ascii_lowercase();
                        if (lower.contains("neg") || lower.contains("nip-77") || lower.contains("nip77"))
                            && (lower.contains("unsupported")
                                || lower.contains("not supported")
                                || lower.contains("unknown")
                                || lower.contains("disabled"))
                        {
                            bail!("negentropy unsupported by relay");
                        }
                    }
                }
                Some("NEG-MSG") if parts.get(1).and_then(Value::as_str) == Some(sub_id) => {
                    rounds += 1;
                    if rounds > 64 {
                        bail!("negentropy round limit exceeded");
                    }
                    let Some(payload_hex) = parts.get(2).and_then(Value::as_str) else {
                        bail!("malformed NEG-MSG");
                    };
                    if payload_hex.len() > 65_536 {
                        bail!("oversized NEG-MSG");
                    }
                    let payload = hex::decode(payload_hex).context("invalid NEG-MSG hex")?;
                    let mut have_ids = Vec::new();
                    let mut need_ids = Vec::new();
                    let next = neg
                        .reconcile_with_ids(&payload, &mut have_ids, &mut need_ids)
                        .map_err(|e| anyhow::anyhow!("negentropy reconcile: {e}"))?;
                    for id in need_ids {
                        let hex_id = hex::encode(id.to_bytes());
                        if needed_set.insert(hex_id.clone()) {
                            needed.push(hex_id);
                            if needed.len() > 2048 {
                                bail!("too many missing negentropy revisions");
                            }
                        }
                    }
                    if let Some(reply) = next {
                        let msg = json!(["NEG-MSG", sub_id, hex::encode(reply)]).to_string();
                        outcome.wire_bytes = outcome.wire_bytes.saturating_add(msg.len());
                        if outcome.wire_bytes > max_bytes {
                            bail!("negentropy byte budget exhausted");
                        }
                        socket.send(Message::Text(msg.into())).await?;
                    } else {
                        let close = json!(["NEG-CLOSE", sub_id]).to_string();
                        outcome.wire_bytes = outcome.wire_bytes.saturating_add(close.len());
                        let _ = socket.send(Message::Text(close.into())).await;
                        break;
                    }
                }
                _ => {}
            }
        }

        for (chunk_idx, chunk) in needed.chunks(64).enumerate() {
            let req_id = format!("r{chunk_idx}");
            let mut pending: HashSet<&str> = chunk.iter().map(String::as_str).collect();
            let req = json!(["REQ", req_id, { "ids": chunk }]).to_string();
            outcome.wire_bytes = outcome.wire_bytes.saturating_add(req.len());
            if outcome.wire_bytes > max_bytes {
                bail!("negentropy byte budget exhausted");
            }
            socket.send(Message::Text(req.into())).await?;

            loop {
                let Some(Ok(frame)) = socket.next().await else {
                    bail!("relay closed during negentropy body fetch");
                };
                let Message::Text(raw) = frame else { continue };
                outcome.wire_bytes = outcome.wire_bytes.saturating_add(raw.len());
                if outcome.wire_bytes > max_bytes {
                    bail!("negentropy byte budget exhausted");
                }
                let Ok(Value::Array(mut parts)) = serde_json::from_str(&raw) else {
                    continue;
                };
                if parts.get(1).and_then(Value::as_str) != Some(req_id.as_str()) {
                    continue;
                }
                match parts.first().and_then(Value::as_str) {
                    Some("CLOSED") => bail!("negentropy event request rejected"),
                    Some("EOSE") => break,
                    Some("EVENT") if parts.len() == 3 => {
                        outcome.received_events += 1;
                        if let Ok(ev) = serde_json::from_value::<Event>(parts.swap_remove(2)) {
                            let id_hex = ev.id.to_hex();
                            let pk_hex = ev.pubkey.to_hex();
                            if matches!(ev.kind.as_u16(), 3 | 10_000)
                                && allowed.contains(pk_hex.as_str())
                                && needed_set.contains(&id_hex)
                                && ev.tags.len() <= 8192
                                && ev.verify().is_ok()
                            {
                                pending.remove(id_hex.as_str());
                                let converted = to_graph_event(&ev);
                                let before = graph.get_list_revision(&pk_hex, converted.kind);
                                graph.handle_event(&converted, true, OVERMUTE_THRESHOLD);
                                if graph.get_list_revision(&pk_hex, converted.kind) != before {
                                    outcome.applied_events += 1;
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            let close = json!(["CLOSE", req_id]).to_string();
            let _ = socket.send(Message::Text(close.into())).await;
            if !pending.is_empty() {
                bail!("negentropy relay omitted requested revisions");
            }
        }
        Ok(outcome)
    })
    .await
    .context("negentropy graph sync timed out")?
}

async fn fetch_public_snapshot_if_newer(
    root: &str,
    known_completed_at: u64,
    known_event_id: &str,
) -> Result<SnapshotFetchOutcome> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .context("clock error")?
        .as_secs();
    let publisher = PublicKey::parse(SNAPSHOT_PUBLISHER).context("invalid snapshot publisher")?;
    tokio::time::timeout(Duration::from_secs(8), async {
        let requests = SNAPSHOT_RELAYS
            .iter()
            .map(|relay| Box::pin(query_snapshot_root(relay, publisher, now)));
        let ((cid, event_id), _) = select_ok(requests).await?;
        if !known_event_id.is_empty() && event_id == known_event_id {
            return Ok(SnapshotFetchOutcome::UpToDate {
                completed_at: known_completed_at,
                event_id,
            });
        }
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(8))
            .build()?;
        let store = Arc::new(SnapshotBlocks {
            client,
            requests: AtomicUsize::new(0),
            bytes: AtomicUsize::new(0),
        });
        read_snapshot_mobile_if_newer(store, cid, event_id, now, root, known_completed_at).await
    })
    .await
    .context("social graph snapshot timed out")?
}

async fn query_snapshot_root(relay: &str, publisher: PublicKey, now: u64) -> Result<(Cid, String)> {
    let config = WebSocketConfig::default()
        .max_frame_size(Some(MAX_FRAME_BYTES))
        .max_message_size(Some(MAX_FRAME_BYTES));
    let (mut socket, _) = connect_async_with_config(relay, Some(config), false).await?;
    let request = json!([
        "REQ",
        "graph-name",
        {
            "authors": [publisher.to_hex()],
            "kinds": [30064],
            "#d": [SNAPSHOT_DIRECTORY],
            "#l": ["hashtree"],
            "limit": 1
        }
    ]);
    socket
        .send(Message::Text(request.to_string().into()))
        .await?;
    for _ in 0..16 {
        let Some(Ok(frame)) = socket.next().await else {
            break;
        };
        let Message::Text(raw) = frame else { continue };
        let Ok(Value::Array(mut frame)) = serde_json::from_str(&raw) else {
            continue;
        };
        if frame.get(1).and_then(Value::as_str) != Some("graph-name") {
            continue;
        }
        match frame.first().and_then(Value::as_str) {
            Some("EOSE" | "CLOSED") => break,
            Some("EVENT") if frame.len() == 3 => {
                if let Ok(event) = serde_json::from_value::<Event>(frame.swap_remove(2))
                    && let Some(cid) = parse_snapshot_cid(&event, publisher, now)
                {
                    return Ok((cid, event.id.to_hex()));
                }
            }
            _ => {}
        }
    }
    bail!("no valid signed social graph directory")
}

fn parse_snapshot_cid(event: &Event, publisher: PublicKey, now: u64) -> Option<Cid> {
    if event.pubkey != publisher
        || event.kind.as_u16() != 30064
        || event.created_at.as_secs() > now.saturating_add(300)
        || event.verify().is_err()
    {
        return None;
    }
    let mut name = None;
    let mut hash = None;
    let mut key = None;
    let mut labeled = false;
    for tag in event.tags.iter().map(|t| t.as_slice()) {
        match tag.first()?.as_str() {
            "d" if name.is_none() => name = Some(tag.get(1)?.as_str()),
            "hash" if hash.is_none() => hash = Some(from_hex(tag.get(1)?).ok()?),
            "key" if key.is_none() && tag.get(1)?.len() == 64 => {
                key = Some(ObjectKey::from_hex(tag.get(1)?).ok()?)
            }
            "d" | "hash" | "key" | "selfEncryptedKey" | "encryptedKey" | "encrypted_key" => {
                return None;
            }
            "l" if tag.get(1).map(String::as_str) == Some("hashtree") => labeled = true,
            _ => {}
        }
    }
    if name != Some(SNAPSHOT_DIRECTORY) || !labeled {
        return None;
    }
    Some(Cid {
        hash: hash?,
        key: Some(key?),
    })
}

async fn read_snapshot_mobile_if_newer<S: Store>(
    store: Arc<S>,
    cid: Cid,
    event_id: String,
    now: u64,
    root: &str,
    known_completed_at: u64,
) -> Result<SnapshotFetchOutcome> {
    let tree = HashTree::new(HashTreeConfig::new(store).public());
    let mut entries = HashMap::new();
    for entry in tree.list_directory_required(&cid).await? {
        if entries.insert(entry.name.clone(), entry).is_some() {
            bail!("duplicate snapshot directory entry");
        }
    }
    let manifest_entry = entries
        .get("manifest.json")
        .context("missing snapshot manifest")?;
    let manifest: SnapshotManifest =
        serde_json::from_slice(&read_tree_entry(&tree, manifest_entry, MAX_MANIFEST_BYTES).await?)?;
    if manifest.version != 1
        || !is_valid_pubkey(&manifest.root)
        || manifest.graph_completed_at == 0
        || manifest.graph_since > manifest.graph_completed_at
        || manifest.graph_completed_at > manifest.generated_at
        || manifest.generated_at > now.saturating_add(300)
    {
        bail!("invalid snapshot manifest");
    }
    if known_completed_at > 0 && manifest.graph_completed_at <= known_completed_at {
        return Ok(SnapshotFetchOutcome::UpToDate {
            completed_at: manifest.graph_completed_at,
            event_id,
        });
    }
    let (name, file) = if root == manifest.root {
        let info = manifest
            .files
            .get("mobile.bin")
            .context("missing mobile.bin in manifest")?;
        ("mobile.bin", info)
    } else {
        let alt = manifest
            .mobile_roots
            .get(root)
            .context("missing root projection in manifest")?;
        (alt.file.as_str(), &alt.info)
    };
    if file.size > MOBILE_MAX_BYTES as u64 || !is_valid_pubkey(&file.sha256) {
        bail!("invalid mobile snapshot metadata");
    }
    let entry = entries.get(name).context("missing mobile snapshot entry")?;
    if entry.size != file.size {
        bail!("mobile snapshot size mismatch");
    }
    let bytes = read_tree_entry(&tree, entry, MOBILE_MAX_BYTES as u64).await?;
    if to_hex(&sha256(&bytes)) != file.sha256 {
        bail!("mobile snapshot digest mismatch");
    }
    let graph = SocialGraph::from_mobile_binary(root, &bytes, 1)
        .map_err(|e| anyhow::anyhow!("invalid mobile social graph: {e}"))?;
    Ok(SnapshotFetchOutcome::Updated {
        graph,
        bytes,
        completed_at: manifest.graph_completed_at,
        event_id,
    })
}

async fn read_tree_entry<S: Store>(
    tree: &HashTree<S>,
    entry: &TreeEntry,
    limit: u64,
) -> Result<Vec<u8>> {
    if !matches!(entry.link_type, LinkType::File | LinkType::Blob) || entry.size > limit {
        bail!("invalid snapshot entry size or type");
    }
    let bytes = tree
        .get(
            &Cid {
                hash: entry.hash,
                key: entry.key,
            },
            Some(entry.size),
        )
        .await?
        .context("missing snapshot file")?;
    if bytes.len() as u64 != entry.size {
        bail!("snapshot file length mismatch");
    }
    Ok(bytes)
}

struct SnapshotBlocks {
    client: reqwest::Client,
    requests: AtomicUsize,
    bytes: AtomicUsize,
}

#[async_trait]
impl Store for SnapshotBlocks {
    async fn get(&self, hash: &Hash) -> std::result::Result<Option<Vec<u8>>, StoreError> {
        if self.requests.fetch_add(1, Ordering::Relaxed) >= MAX_BLOCK_READS {
            return Err(StoreError::Other(
                "snapshot request budget exhausted".into(),
            ));
        }
        let url = format!("{SNAPSHOT_BLOCKS}/{}.bin", to_hex(hash));
        let mut response = self
            .client
            .get(url)
            .send()
            .await
            .map_err(|e| StoreError::Other(e.to_string()))?;
        if !response.status().is_success() {
            return Ok(None);
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_BLOCK_BYTES as u64)
        {
            return Err(StoreError::Other("oversized snapshot block".into()));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| StoreError::Other(e.to_string()))?
        {
            if bytes.len() + chunk.len() > MAX_BLOCK_BYTES
                || self
                    .bytes
                    .fetch_add(chunk.len(), Ordering::Relaxed)
                    .saturating_add(chunk.len())
                    > MAX_WIRE_BYTES
            {
                return Err(StoreError::Other("snapshot byte budget exhausted".into()));
            }
            bytes.extend_from_slice(&chunk);
        }
        if sha256(&bytes) != *hash {
            return Err(StoreError::Other("snapshot block digest mismatch".into()));
        }
        Ok(Some(bytes))
    }

    async fn put(&self, _hash: Hash, _data: Vec<u8>) -> std::result::Result<bool, StoreError> {
        Ok(false)
    }

    async fn has(&self, _hash: &Hash) -> std::result::Result<bool, StoreError> {
        Ok(false)
    }

    async fn delete(&self, _hash: &Hash) -> std::result::Result<bool, StoreError> {
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::{EventBuilder, Keys, Kind, Tag, Timestamp, nips::nip19::FromBech32};

    fn signed_list(keys: &Keys, kind: u16, at: u64, targets: &[PublicKey]) -> Event {
        EventBuilder::new(Kind::from(kind), "")
            .allow_self_tagging()
            .custom_created_at(Timestamp::from_secs(at))
            .tags(
                targets
                    .iter()
                    .map(|pk| Tag::parse(["p", &pk.to_hex()]).unwrap()),
            )
            .sign_with_keys(keys)
            .unwrap()
    }

    #[test]
    fn game_snapshot_includes_indirect_and_incoming_follows_but_no_mutes() {
        let me = Keys::generate();
        let a = Keys::generate();
        let b = Keys::generate();
        let muted = Keys::generate();
        let events = [
            signed_list(&me, 3, 10, &[a.public_key()]),
            signed_list(&a, 3, 10, &[b.public_key(), muted.public_key()]),
            signed_list(&b, 3, 10, &[me.public_key()]),
            signed_list(&me, 10000, 11, &[muted.public_key()]),
        ];
        let root = me.public_key().to_hex();
        let filter =
            StoreSocialFilter::from_graph(SocialGraph::new(&root), Some(me.public_key()), &events);
        let (bytes, members) = graph_snapshot(&filter, &root).unwrap();
        assert_eq!(members.len(), u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize);
        let word = |at| u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
        assert_eq!(bytes[..4], [2, 0, 0, 0]);
        assert_eq!((word(4), word(8), word(12)), (bytes.len(), 3, 3));
        let mut pos = 16;
        let mut records = Vec::new();
        for _ in 0..3 {
            let pk = PublicKey::from_slice(&bytes[pos..pos + 32]).unwrap();
            pos += 33 + bytes[pos + 32] as usize;
            assert_eq!(word(pos), 1);
            records.push((pk, word(pos + 4)));
            pos += 8;
        }
        assert_eq!(pos, bytes.len());
        let mut i = 0;
        for key in [&me, &a, &b] {
            assert_eq!(records[i].0, key.public_key());
            i = records[i].1;
        }
        assert_eq!(i, 0);
    }

    #[test]
    fn official_publisher_matches_npub() {
        let pk = PublicKey::from_bech32(
            "npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag",
        )
        .unwrap();
        assert_eq!(pk.to_hex(), OFFICIAL_PUBLISHER);
    }

    #[test]
    fn filters_strangers_muted_overmuted_and_beyond_max_distance() {
        let now = Timestamp::now().as_secs();
        let viewer = Keys::generate();
        let hop1 = Keys::generate();
        let hop1_b = Keys::generate();
        let hop1_c = Keys::generate();
        let hop2 = Keys::generate();
        let hop3 = Keys::generate();
        let hop4 = Keys::generate();
        let hop5 = Keys::generate();
        let hop6 = Keys::generate();
        let stranger = Keys::generate();
        let muted = Keys::generate();
        let overmuted = Keys::generate();

        let events = vec![
            signed_list(
                &viewer,
                3,
                now,
                &[hop1.public_key(), hop1_b.public_key(), hop1_c.public_key()],
            ),
            signed_list(&viewer, 10000, now, &[muted.public_key()]),
            signed_list(
                &hop1,
                3,
                now,
                &[
                    hop2.public_key(),
                    muted.public_key(),
                    overmuted.public_key(),
                ],
            ),
            signed_list(&hop1, 10000, now, &[overmuted.public_key()]),
            signed_list(
                &hop1_b,
                10000,
                now,
                &[overmuted.public_key(), hop1.public_key()],
            ),
            signed_list(&hop1_c, 10000, now, &[overmuted.public_key()]),
            signed_list(&hop2, 3, now, &[hop3.public_key()]),
            signed_list(&hop3, 3, now, &[hop4.public_key()]),
            signed_list(&hop4, 3, now, &[hop5.public_key()]),
            signed_list(&hop5, 3, now, &[hop6.public_key()]),
        ];

        let filter = StoreSocialFilter::from_graph(
            SocialGraph::new(PUBLIC_SOCIAL_ROOT),
            Some(viewer.public_key()),
            &events,
        );

        assert!(filter.is_store_author_allowed(viewer.public_key()));
        assert!(filter.is_store_author_allowed(PublicKey::from_hex(OFFICIAL_PUBLISHER).unwrap()));
        assert!(filter.is_store_author_allowed(hop1.public_key()));
        assert!(filter.is_store_author_allowed(hop2.public_key()));
        assert!(filter.is_store_author_allowed(hop5.public_key()));
        assert!(!filter.is_store_author_allowed(hop6.public_key()));
        assert!(!filter.is_store_author_allowed(stranger.public_key()));
        assert!(!filter.is_store_author_allowed(muted.public_key()));
        assert!(!filter.is_store_author_allowed(overmuted.public_key()));

        assert!(filter.is_discovery_liker(&hop1.public_key().to_hex()));
        assert!(filter.is_discovery_liker(&hop2.public_key().to_hex()));
        assert!(!filter.is_discovery_liker(&hop3.public_key().to_hex()));
        assert!(filter.is_like_author_allowed_hex(&hop3.public_key().to_hex()));
        assert!(!filter.is_discovery_liker(&muted.public_key().to_hex()));
        assert!(!filter.is_discovery_liker(&overmuted.public_key().to_hex()));
        assert!(!filter.can_discover_by_like(&muted.public_key().to_hex()));
        assert!(!filter.can_discover_by_like(&overmuted.public_key().to_hex()));
        assert!(filter.can_discover_by_like(&stranger.public_key().to_hex()));
        assert!(filter.can_discover_by_like(&hop6.public_key().to_hex()));

        assert_eq!(filter.like_weight_hex(&viewer.public_key().to_hex()), LIKE_WEIGHT_DIRECT);
        assert_eq!(filter.like_weight_hex(&hop1.public_key().to_hex()), LIKE_WEIGHT_DIRECT);
        assert_eq!(filter.like_weight_hex(&hop2.public_key().to_hex()), LIKE_WEIGHT_FOF);
        assert_eq!(filter.like_weight_hex(&hop3.public_key().to_hex()), LIKE_WEIGHT_HOP3);
        assert_eq!(filter.like_weight_hex(&hop4.public_key().to_hex()), LIKE_WEIGHT_DISTANT);
        assert_eq!(filter.like_weight_hex(&hop5.public_key().to_hex()), LIKE_WEIGHT_DISTANT);
        assert_eq!(filter.like_weight_hex(&hop6.public_key().to_hex()), 0.0);
        assert_eq!(filter.like_weight_hex(&stranger.public_key().to_hex()), 0.0);
        assert_eq!(filter.like_weight_hex(&muted.public_key().to_hex()), 0.0);
        assert_eq!(filter.like_weight_hex(&overmuted.public_key().to_hex()), 0.0);

        set_cached_social_filter_for_tests(Some(filter));
        assert_eq!(
            cached_game_author_in_graph(hop5.public_key(), Some(viewer.public_key())),
            Some(true)
        );
        assert_eq!(
            cached_game_author_in_graph(hop6.public_key(), Some(viewer.public_key())),
            Some(false)
        );
        assert_eq!(cached_game_author_in_graph(hop5.public_key(), None), None);
        assert!(is_overmuted_cached(&overmuted.public_key().to_hex()));
        assert!(!is_overmuted_cached(&viewer.public_key().to_hex()));
        assert!(!is_overmuted_cached(&hop1.public_key().to_hex()));
        set_cached_social_filter_for_tests(None);
    }

    #[test]
    fn diversify_prevents_single_publisher_from_dominating_catalog() {
        let mut rows = Vec::new();
        for i in 0..15 {
            rows.push((
                format!("spammer-{i}"),
                "spammer".to_owned(),
                format!("Spammer Game {i}"),
                10.0_f64,
                2000 - i as u64,
            ));
        }
        rows.push((
            "indie-a".into(),
            "indie-a".into(),
            "Indie A".into(),
            6.0,
            1500,
        ));
        rows.push((
            "indie-b".into(),
            "indie-b".into(),
            "Indie B".into(),
            5.5,
            1400,
        ));
        rows.push((
            "indie-c".into(),
            "indie-c".into(),
            "Indie C".into(),
            5.0,
            1300,
        ));

        let ordered = diversify_by_publisher(
            rows,
            |r| r.1.clone(),
            |r| r.2.clone(),
            |r| r.3,
            |_| 0.0,
            |r| r.4,
        );
        let top6: Vec<&str> = ordered.iter().take(6).map(|r| r.0.as_str()).collect();
        assert!(
            top6.contains(&"indie-a"),
            "expected indie-a in top 6: {top6:?}"
        );
        assert!(
            top6.contains(&"indie-b"),
            "expected indie-b in top 6: {top6:?}"
        );
        assert!(
            top6.contains(&"indie-c"),
            "expected indie-c in top 6: {top6:?}"
        );
    }

    #[test]
    fn diversify_sinks_duplicate_titles() {
        let rows = vec![
            ("orig", "pub-a", "Quake", 9.0_f64, 2000_u64),
            ("clone-1", "pub-b", "Quake!", 8.9, 1999),
            ("other", "pub-c", "Doom", 7.0, 1998),
        ];
        let ordered = diversify_by_publisher(
            rows,
            |r| r.1.to_owned(),
            |r| r.2.to_owned(),
            |r| r.3,
            |_| 0.0,
            |r| r.4,
        );
        let ids: Vec<&str> = ordered.into_iter().map(|r| r.0).collect();
        assert_eq!(ids, vec!["orig", "other", "clone-1"]);
    }

    #[test]
    fn matches_shared_web_native_parity_vectors() {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Constants {
            public_social_root: String,
            official_publisher: String,
            official_npub: String,
            max_graph_keys: usize,
            max_graph_links: usize,
            overmute_threshold: f64,
            max_visible_follow_distance: u32,
            max_discovery_like_distance: u32,
            publisher_diversity_decay: f64,
            duplicate_title_factor: f64,
            like_score_weight: f64,
            like_score_cap: f64,
            like_weight_direct: f64,
            like_weight_fof: f64,
            like_weight_hop3: f64,
            like_weight_distant: f64,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct PopularityLiftCase {
            likes: f64,
            expected: f64,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ValidLink {
            input: String,
            path: String,
            play: bool,
            pin: Option<String>,
            session: Option<String>,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ShareInvite {
            base: String,
            key: String,
            value: String,
            expected: String,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct SessionWire {
            game_link: String,
            game_query: String,
            title: String,
            peer: String,
            secret: String,
            expected_join_url: String,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct DiversityItem {
            id: String,
            author: String,
            title: String,
            score: f64,
            #[serde(default)]
            endorsement: f64,
            updated_at: u64,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct DiversityCase {
            items: Vec<DiversityItem>,
            expected_order: Vec<String>,
        }
        #[derive(Deserialize)]
        struct FeaturedGame {
            name: String,
            hero: Option<String>,
        }
        #[derive(Deserialize)]
        struct FeaturedCase {
            now: u64,
            expected: Vec<String>,
        }
        #[derive(Deserialize)]
        struct Featured {
            hot: Vec<FeaturedGame>,
            cases: Vec<FeaturedCase>,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct SessionChatVector {
            tag_hex: String,
            id: String,
            peer_id: u16,
            raw_name: String,
            expected_name: String,
            raw_text: String,
            expected_text: String,
            expected_type: u8,
            expected_ack_type: u8,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct SessionVoiceVector {
            tag_hex: String,
            peer_id: u16,
            seq: u32,
            timestamp_ms: u32,
            opus_hex: String,
            expected_packet_hex: String,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct VoiceMeshVector {
            port: u16,
            peer_directory_type: u8,
            tag_hex: String,
            peer_id: u16,
            addr_hex: String,
            expected_peer_directory_hex: String,
            expected_room_tag8_hex: String,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct HostResumeVector {
            rejoin_type: u8,
            session_ttl_ms: u64,
            silence_reconnect_ms: u64,
            tag_hex: String,
            expected_rejoin_packet_hex: String,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Vectors {
            constants: Constants,
            valid_links: Vec<ValidLink>,
            invalid_links: Vec<String>,
            share_invites: Vec<ShareInvite>,
            session_wire: SessionWire,
            diversity: DiversityCase,
            endorsed_diversity: DiversityCase,
            featured: Featured,
            popularity_lift: Vec<PopularityLiftCase>,
            session_chat: SessionChatVector,
            session_voice: SessionVoiceVector,
            voice_mesh: VoiceMeshVector,
            host_resume: HostResumeVector,
        }

        let vectors: Vectors =
            serde_json::from_str(include_str!("../../tests/parity-vectors.json")).unwrap();
        assert_eq!(PUBLIC_SOCIAL_ROOT, vectors.constants.public_social_root);
        assert_eq!(OFFICIAL_PUBLISHER, vectors.constants.official_publisher);
        assert_eq!(
            PublicKey::from_bech32(&vectors.constants.official_npub)
                .unwrap()
                .to_hex(),
            OFFICIAL_PUBLISHER
        );
        assert_eq!(MAX_GRAPH_KEYS, vectors.constants.max_graph_keys);
        assert_eq!(MAX_GRAPH_LINKS, vectors.constants.max_graph_links);
        assert_eq!(OVERMUTE_THRESHOLD, vectors.constants.overmute_threshold);
        assert_eq!(
            MAX_VISIBLE_FOLLOW_DISTANCE,
            vectors.constants.max_visible_follow_distance
        );
        assert_eq!(
            MAX_DISCOVERY_LIKE_DISTANCE,
            vectors.constants.max_discovery_like_distance
        );
        assert_eq!(
            PUBLISHER_DIVERSITY_DECAY,
            vectors.constants.publisher_diversity_decay
        );
        assert_eq!(
            DUPLICATE_TITLE_FACTOR,
            vectors.constants.duplicate_title_factor
        );
        assert_eq!(LIKE_SCORE_WEIGHT, vectors.constants.like_score_weight);
        assert_eq!(LIKE_SCORE_CAP, vectors.constants.like_score_cap);
        assert_eq!(LIKE_WEIGHT_DIRECT, vectors.constants.like_weight_direct);
        assert_eq!(LIKE_WEIGHT_FOF, vectors.constants.like_weight_fof);
        assert_eq!(LIKE_WEIGHT_HOP3, vectors.constants.like_weight_hop3);
        assert_eq!(LIKE_WEIGHT_DISTANT, vectors.constants.like_weight_distant);
        for row in &vectors.popularity_lift {
            assert!(
                (popularity_lift(row.likes) - row.expected).abs() < 1e-9,
                "likes={}",
                row.likes
            );
        }

        for row in &vectors.valid_links {
            let parsed = crate::address::Address::parse(&row.input)
                .unwrap_or_else(|e| panic!("expected valid {}: {e}", row.input));
            assert_eq!(parsed.path(), row.path, "{}", row.input);
            assert_eq!(parsed.play, row.play, "{}", row.input);
            assert_eq!(parsed.pin, row.pin, "{}", row.input);
            assert_eq!(parsed.session, row.session, "{}", row.input);
        }
        for bad in &vectors.invalid_links {
            assert!(
                crate::address::Address::parse(bad).is_err(),
                "expected invalid: {bad}"
            );
        }

        for row in &vectors.share_invites {
            let token = format!("#{}={}", row.key, row.value);
            let formatted = crate::address::format_share_invite(&row.base, &token);
            assert_eq!(formatted, row.expected, "{}", row.base);
            let invite = crate::address::parse_invite(&formatted, Some(&row.base)).unwrap();
            assert_eq!(invite.token, token);
            assert!(invite.same_game);
        }

        let wire = &vectors.session_wire;
        let now = nostr::Timestamp::now().as_secs();
        let publisher = crate::net::announce::Publisher::new(
            &crate::net::HostOptions {
                access: crate::net::Access::Open,
                max_players: 16,
                title: wire.title.clone(),
                game_link: Some(wire.game_link.clone()),
                keys: Some(Keys::generate()),
                ..crate::net::HostOptions::default()
            },
            wire.peer.clone(),
            wire.secret.clone(),
        )
        .unwrap()
        .unwrap();
        let event = publisher.build_event(1, 16, false, now).unwrap();
        let game_tag = event
            .tags
            .iter()
            .find(|t| t.as_slice().first().is_some_and(|k| k == "game"))
            .and_then(|t| t.as_slice().get(1))
            .map(String::as_str);
        assert_eq!(game_tag, Some(wire.game_query.as_str()));
        assert_eq!(
            crate::activity::session_url(&event, now + 1).as_deref(),
            Some(wire.expected_join_url.as_str())
        );

        for vector in [vectors.diversity, vectors.endorsed_diversity] {
            let ordered = diversify_by_publisher(
                vector.items,
                |r| r.author.clone(),
                |r| r.title.clone(),
                |r| r.score,
                |r| r.endorsement,
                |r| r.updated_at,
            );
            let ids: Vec<String> = ordered.into_iter().map(|r| r.id).collect();
            assert_eq!(ids, vector.expected_order);
        }

        let hot = &vectors.featured.hot;
        for case in vectors.featured.cases {
            let picks = featured_indices(
                hot.iter().map(|g| (g.name.as_str(), g.hero.is_some())),
                case.now,
            );
            let names: Vec<_> = picks.iter().map(|&i| hot[i].name.as_str()).collect();
            assert_eq!(names, case.expected);
        }

        let c = &vectors.session_chat;
        let chat_tag: [u8; 16] = hex::decode(&c.tag_hex).unwrap().try_into().unwrap();
        let chat_pkt = crate::net::chat::encode_chat_packet(
            &chat_tag,
            &crate::net::chat::ChatWireMessage {
                id: c.id.clone(),
                text: c.raw_text.clone(),
                peer_id: Some(c.peer_id),
                name: Some(c.raw_name.clone()),
            },
        )
        .unwrap();
        assert_eq!(chat_pkt[16], crate::net::chat::TYPE_CHAT);
        assert_eq!(crate::net::chat::TYPE_CHAT, c.expected_type);
        let chat_dec = crate::net::chat::decode_chat_packet(&chat_pkt[17..]).unwrap();
        assert_eq!(chat_dec.id, c.id);
        assert_eq!(chat_dec.peer_id, Some(c.peer_id));
        assert_eq!(chat_dec.name.as_deref(), Some(c.expected_name.as_str()));
        assert_eq!(chat_dec.text, c.expected_text);
        let ack = crate::net::chat::encode_chat_ack(&chat_tag, &c.id).unwrap();
        assert_eq!(ack[16], crate::net::chat::TYPE_CHAT_ACK);
        assert_eq!(crate::net::chat::TYPE_CHAT_ACK, c.expected_ack_type);
        assert_eq!(
            crate::net::chat::decode_chat_ack(&ack[17..]).as_deref(),
            Some(c.id.as_str())
        );

        let v = &vectors.session_voice;
        let voice_tag: [u8; 16] = hex::decode(&v.tag_hex).unwrap().try_into().unwrap();
        let opus = hex::decode(&v.opus_hex).unwrap();
        let vpkt = crate::net::voice::encode_voice_packet(
            &voice_tag,
            v.peer_id,
            v.seq,
            v.timestamp_ms,
            &opus,
        )
        .unwrap();
        assert_eq!(vpkt[16], crate::net::voice::TYPE_VOICE);
        assert_eq!(hex::encode(&vpkt), v.expected_packet_hex);
        let vdec = crate::net::voice::decode_voice_packet(&vpkt[17..]).unwrap();
        assert_eq!(vdec.peer_id, v.peer_id);
        assert_eq!(vdec.seq, v.seq);
        assert_eq!(vdec.timestamp_ms, v.timestamp_ms);
        assert_eq!(hex::encode(&vdec.bytes), v.opus_hex);

        let m = &vectors.voice_mesh;
        assert_eq!(crate::net::voice_mesh::SESSION_VOICE_PORT, m.port);
        assert_eq!(
            crate::net::voice_mesh::TYPE_PEER_DIRECTORY,
            m.peer_directory_type
        );
        let dir_tag: [u8; 16] = hex::decode(&m.tag_hex).unwrap().try_into().unwrap();
        let addr_bytes: [u8; 32] = hex::decode(&m.addr_hex).unwrap().try_into().unwrap();
        let dir_pkts = crate::net::voice_mesh::encode_peer_directory(
            &dir_tag,
            &[crate::net::voice_mesh::PeerDirectoryEntry {
                peer_id: m.peer_id,
                xonly: addr_bytes,
            }],
            false,
        );
        assert_eq!(dir_pkts.len(), 1);
        assert_eq!(hex::encode(&dir_pkts[0]), m.expected_peer_directory_hex);
        let dir_dec = crate::net::voice_mesh::decode_peer_directory(&dir_pkts[0][17..]).unwrap();
        assert!(!dir_dec.remove);
        assert_eq!(dir_dec.entries.len(), 1);
        assert_eq!(dir_dec.entries[0].peer_id, m.peer_id);
        assert_eq!(dir_dec.entries[0].xonly, addr_bytes);
        assert_eq!(
            hex::encode(crate::net::voice_mesh::compute_room_tag(&m.tag_hex)),
            m.expected_room_tag8_hex
        );

        let hr = &vectors.host_resume;
        assert_eq!(crate::net::TYPE_REJOIN, hr.rejoin_type);
        assert_eq!(
            crate::net::host_session::HOST_SESSION_TTL_MS,
            hr.session_ttl_ms
        );
        assert_eq!(
            crate::net::HOST_SILENCE_RECONNECT_SECS * 1000,
            hr.silence_reconnect_ms
        );
        let hr_tag: [u8; 16] = hex::decode(&hr.tag_hex).unwrap().try_into().unwrap();
        let hr_pkt = crate::net::encode_rejoin_packet(&hr_tag);
        assert_eq!(hex::encode(hr_pkt), hr.expected_rejoin_packet_hex);
    }

    #[tokio::test]
    async fn negentropy_sync_fetches_exact_missing_follow_list_and_skips_unchanged_repeat() {
        let root = Keys::generate();
        let friend = Keys::generate();
        let new_creator = Keys::generate();
        let now = Timestamp::now().as_secs();

        let root_follow = signed_list(&root, 3, now - 10, &[friend.public_key()]);
        let friend_follow = signed_list(&friend, 3, now, &[new_creator.public_key()]);
        let relay_events = Arc::new(vec![root_follow.clone(), friend_follow.clone()]);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_events = Arc::clone(&relay_events);
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let events = Arc::clone(&server_events);
                tokio::spawn(async move {
                    let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                    while let Some(Ok(Message::Text(raw))) = ws.next().await {
                        let Ok(Value::Array(parts)) = serde_json::from_str(&raw) else {
                            continue;
                        };
                        match parts.first().and_then(Value::as_str) {
                            Some("NEG-OPEN") => {
                                let sub = parts[1].as_str().unwrap().to_owned();
                                let authors: HashSet<String> = parts[2]["authors"]
                                    .as_array()
                                    .into_iter()
                                    .flatten()
                                    .filter_map(|v| v.as_str().map(str::to_owned))
                                    .collect();
                                let query = hex::decode(parts[3].as_str().unwrap()).unwrap();
                                let mut storage = NegentropyStorageVector::new();
                                for ev in events.iter() {
                                    if authors.contains(&ev.pubkey.to_hex()) {
                                        let id_bytes: [u8; 32] =
                                            ev.id.to_bytes().try_into().unwrap();
                                        storage
                                            .insert(
                                                ev.created_at.as_secs(),
                                                NegId::from_byte_array(id_bytes),
                                            )
                                            .unwrap();
                                    }
                                }
                                storage.seal().unwrap();
                                let mut ne = Negentropy::owned(storage, 16_384).unwrap();
                                let reply = ne.reconcile(&query).unwrap();
                                let msg =
                                    json!(["NEG-MSG", sub, hex::encode(reply)]).to_string();
                                ws.send(Message::Text(msg.into())).await.unwrap();
                            }
                            Some("REQ") => {
                                let sub = parts[1].as_str().unwrap().to_owned();
                                let ids: HashSet<String> = parts[2]["ids"]
                                    .as_array()
                                    .into_iter()
                                    .flatten()
                                    .filter_map(|v| v.as_str().map(str::to_owned))
                                    .collect();
                                for ev in events.iter() {
                                    if ids.contains(&ev.id.to_hex()) {
                                        let msg = json!(["EVENT", sub, ev]).to_string();
                                        ws.send(Message::Text(msg.into())).await.unwrap();
                                    }
                                }
                                let eose = json!(["EOSE", sub]).to_string();
                                ws.send(Message::Text(eose.into())).await.unwrap();
                            }
                            _ => {}
                        }
                    }
                });
            }
        });

        let root_hex = root.public_key().to_hex();
        let friend_hex = friend.public_key().to_hex();
        let creator_hex = new_creator.public_key().to_hex();
        let mut graph = SocialGraph::new(&root_hex);
        graph.set_ppr_min_rank_ratio(0.0);
        graph.handle_event(&to_graph_event(&root_follow), true, OVERMUTE_THRESHOLD);
        assert!(!graph.is_following(&friend_hex, &creator_hex));

        let authors = select_negentropy_authors(&graph, NEGENTROPY_MAX_AUTHORS);
        assert_eq!(authors.first().map(String::as_str), Some(root_hex.as_str()));
        assert!(authors.contains(&friend_hex));

        let url = format!("ws://{addr}");
        let first = sync_graph_lists_negentropy(&mut graph, &url, &authors, NEGENTROPY_MAX_BYTES)
            .await
            .unwrap();
        assert_eq!(first.received_events, 1);
        assert_eq!(first.applied_events, 1);
        assert!(graph.is_following(&friend_hex, &creator_hex));
        assert_eq!(graph.get_follow_distance(&creator_hex), 2);

        // Repeat pass fetches zero events and uses minimal bytes.
        let second = sync_graph_lists_negentropy(&mut graph, &url, &authors, NEGENTROPY_MAX_BYTES)
            .await
            .unwrap();
        assert_eq!(second.received_events, 0);
        assert_eq!(second.applied_events, 0);
        assert!(second.wire_bytes < 2048);

        server.abort();
    }

    #[test]
    #[ignore = "Queries live public relays and social-graph snapshot"]
    fn live_store_filters_spam() {
        let dir = tempfile::tempdir().unwrap();
        let lib = dir.path().join("Library");
        std::fs::create_dir_all(&lib).unwrap();
        let res = crate::app::resolve("", &lib).unwrap();
        let games = res["games"].as_array().expect("games array");
        let titles: Vec<&str> = games.iter().filter_map(|g| g["title"].as_str()).collect();
        eprintln!("Live native Store titles ({}): {titles:?}", titles.len());
        assert!(!titles.is_empty(), "expected non-empty live Store");
        assert!(
            titles
                .iter()
                .all(|t| !t.contains("<img") && !t.contains("i72100g")),
            "unexpected spam listing in live Store: {titles:?}"
        );
    }
}
