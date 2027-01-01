//! Signed Nostr package heads identify one publisher, name, release and file manifest.
//! Standalone content-addressed builds use `#/<nhash>`; author play routes always resolve
//! the publisher's latest signed release without unverified `?nhash=` pins.
use crate::{
    address::Address,
    haps,
    package::{label, valid_name},
    social,
    store::{Reader, game_address, game_like_target},
};
use anyhow::{Context, Result, bail, ensure};
use nostr::{
    Alphabet, Event, Filter, Kind, PublicKey, SingleLetterTag, Timestamp, nips::nip19::ToBech32,
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::atomic::Ordering,
};

const TARGET: &str = "iris-game-v1";
#[derive(Clone)]
pub(crate) struct Listing {
    pub(crate) event: Event,
    pub(crate) name: String,
    pub(crate) payload: String,
    pub(crate) release: Value,
}
fn tag<'a>(event: &'a Event, key: &str) -> Option<&'a str> {
    let mut tags = event
        .tags
        .iter()
        .filter(|t| t.as_slice().first().is_some_and(|s| s == key));
    let value = tags.next()?.content()?;
    tags.next().is_none().then_some(value)
}
fn images(tags: &nostr::Tags) -> impl Iterator<Item = (&str, hashtree_core::Cid)> {
    let mut seen = HashSet::new();
    tags.iter()
        .filter(|t| t.as_slice().first().is_some_and(|s| s == "image"))
        .filter_map(|t| t.content())
        .filter(move |url| seen.insert(*url))
        .filter_map(|url| Some((url, crate::covers::artwork_cid(url)?)))
        .take(crate::covers::MAX_IMAGES)
}

fn cover(tags: &nostr::Tags) -> Option<hashtree_core::Cid> {
    images(tags).next().map(|(_, cid)| cid)
}

#[test]
fn selects_one_pinned_cover_from_a_gallery() {
    let first = format!("https://cdn.iris.to/{}.png", "ab".repeat(32));
    let next = format!("https://cdn.iris.to/{}.webp", "cd".repeat(32));
    let tags = nostr::Tags::parse([
        ["icon", next.as_str()],
        ["image", "https://example.org/cover.png"],
        ["image", first.as_str()],
        ["image", first.as_str()],
        ["image", next.as_str()],
    ])
    .unwrap();
    assert_eq!(
        images(&tags).map(|(url, _)| url).collect::<Vec<_>>(),
        [first, next]
    );
    assert_eq!(cover(&tags).map(|cid| cid.hash), Some([0xab; 32]));
}

#[test]
fn card_includes_version_and_updated_at() {
    let keys = nostr::Keys::generate();
    let head = json!({
        "schema": "haps.package-head.v1",
        "description": "Catch stars.",
        "payload": "htree://nhash1abc",
        "releases": [{
            "version": "1.2.3",
            "id": "aa".repeat(32),
            "cid": "bb".repeat(32),
            "target": TARGET,
        }]
    });
    let event = nostr::EventBuilder::new(Kind::from(32267), head.to_string())
        .tags([
            nostr::Tag::parse(["d", "star-catch"]).unwrap(),
            nostr::Tag::parse(["name", "Star Catch"]).unwrap(),
            nostr::Tag::parse(["haps_head", "1"]).unwrap(),
        ])
        .custom_created_at(Timestamp::from(1_797_153_200))
        .sign_with_keys(&keys)
        .unwrap();
    let listing = Listing::select(event, "star-catch".into(), None).unwrap();
    let card = listing.card("Iris Games", None);
    assert_eq!(card["version"], "1.2.3");
    assert_eq!(card["updatedAt"], 1_797_153_200u64);
}

pub(crate) fn is_deleted_listing_event(event: &Event) -> bool {
    if event.kind != Kind::from(32267) || event.content.len() > 16_384 || event.tags.len() > 100 {
        return false;
    }
    if tag(event, "d").is_none_or(|d| d.is_empty()) {
        return false;
    }
    if event.tags.iter().any(|t| {
        t.as_slice().first().is_some_and(|k| k == "deleted")
            && t.content().is_none_or(|v| v != "0" && v != "false")
    }) {
        return true;
    }
    let trimmed = event.content.trim();
    if trimmed.is_empty() || trimmed == "null" || trimmed == "{}" {
        return true;
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Null) => true,
        Ok(Value::Object(map)) => {
            map.get("deleted") == Some(&Value::Bool(true))
                || (map.get("schema").and_then(Value::as_str) == Some("haps.package-head.v1")
                    && map
                        .get("releases")
                        .and_then(Value::as_array)
                        .is_some_and(Vec::is_empty))
        }
        _ => false,
    }
}

pub(crate) fn is_newer_addressable(candidate: &Event, current: &Event) -> bool {
    candidate.created_at > current.created_at
        || (candidate.created_at == current.created_at && candidate.id < current.id)
}

fn select_latest_listings(
    events: impl IntoIterator<Item = Event>,
    version: Option<&str>,
    limit: usize,
) -> Vec<Listing> {
    let mut latest: HashMap<(PublicKey, String), Event> = HashMap::new();
    for event in events {
        if event.kind != Kind::from(32267) || event.content.len() > 16_384 || event.tags.len() > 100
        {
            continue;
        }
        let Some(name) = tag(&event, "d").map(ToOwned::to_owned) else {
            continue;
        };
        if name.is_empty() || name.len() > 100 || !valid_name(&name) {
            continue;
        }
        let key = (event.pubkey, name);
        if latest
            .get(&key)
            .is_none_or(|old| is_newer_addressable(&event, old))
        {
            latest.insert(key, event);
        }
    }
    let mut ordered: Vec<(String, Event)> = latest
        .into_iter()
        .map(|((_, name), event)| (name, event))
        .collect();
    ordered.sort_by(|a, b| {
        b.1.created_at
            .cmp(&a.1.created_at)
            .then_with(|| a.1.id.cmp(&b.1.id))
    });
    ordered
        .into_iter()
        .filter_map(|(name, event)| Listing::select(event, name, version))
        .take(limit)
        .collect()
}

impl Listing {
    pub(crate) fn select(event: Event, name: String, version: Option<&str>) -> Option<Self> {
        if is_deleted_listing_event(&event) {
            return None;
        }
        let head: Value = serde_json::from_str(&event.content).ok()?;
        let payload = head["payload"].as_str()?.to_owned();
        let pointers = head["releases"].as_array()?;
        if head["schema"] != "haps.package-head.v1"
            || pointers.len() > 64
            || tag(&event, "haps_head") != Some("1")
            || payload.len() > 190
            || !payload.starts_with("htree://nhash1")
        {
            return None;
        }
        let (_, release) = pointers
            .iter()
            .filter_map(|r| {
                let v = r["version"].as_str()?;
                if version.is_some_and(|want| want != v)
                    || r["target"] != TARGET
                    || r["id"].as_str()?.len() != 64
                    || r["cid"].as_str()?.len() > 132
                {
                    return None;
                }
                Some((semver::Version::parse(v).ok()?, r))
            })
            .max_by(|a, b| a.0.cmp_precedence(&b.0))?;
        Some(Self {
            event,
            name,
            payload,
            release: release.clone(),
        })
    }
    pub(crate) fn title(&self) -> &str {
        tag(&self.event, "name")
            .filter(|s| label(s, 120))
            .unwrap_or(&self.name)
    }
    pub(crate) fn description(&self) -> String {
        let head = serde_json::from_str::<Value>(&self.event.content).ok();
        head.as_ref()
            .and_then(|v| v["description"].as_str())
            .or_else(|| tag(&self.event, "summary"))
            .filter(|s| label(s, 500))
            .unwrap_or("")
            .to_owned()
    }
    pub(crate) fn version(&self) -> &str {
        self.release["version"].as_str().unwrap_or_default()
    }
    pub(crate) fn release_id(&self) -> &str {
        self.release["id"].as_str().unwrap_or_default()
    }
    pub(crate) fn updated_at(&self) -> u64 {
        self.event.created_at.as_secs()
    }
    pub(crate) fn release_meta(&self) -> crate::game_watch::ReleaseMeta {
        crate::game_watch::ReleaseMeta {
            author: self.event.pubkey.to_hex(),
            name: self.name.clone(),
            version: self.version().to_owned(),
            release_id: self.release_id().to_owned(),
            payload: self.payload.clone(),
            head_id: self.event.id.to_hex(),
            updated_at: self.updated_at(),
        }
    }
    pub(crate) fn image_urls(&self) -> Vec<String> {
        images(&self.event.tags)
            .map(|(url, _)| url.to_owned())
            .collect()
    }
    fn card(&self, publisher: &str, cover: Option<String>) -> Value {
        let title = self.title();
        let description = self.description();
        let images = self.image_urls();
        json!({"title":title,"cover":cover,"images":images,"publisher":publisher,"objective":description,"path":format!("{}/{}",self.event.pubkey.to_bech32().unwrap(),self.name),"version":self.release["version"],"updatedAt":self.event.created_at.as_secs()})
    }
    async fn pin(&self, reader: &Reader) -> Result<String> {
        let event: Event = serde_json::from_value(
            haps::json(reader, self.release["cid"].as_str().unwrap(), &self.payload).await?,
        )?;
        ensure!(
            event.kind.as_u16() == 30078
                && event.pubkey == self.event.pubkey
                && event.id.to_hex() == self.release["id"]
                && event.verify().is_ok(),
            "Game release signature mismatch"
        );
        let body: Value = serde_json::from_str(&event.content)?;
        let pkg = &body["package"];
        ensure!(
            body["schema"] == "haps.release.v1"
                && pkg.is_object()
                && pkg["name"] == self.name
                && pkg["version"] == self.release["version"]
                && pkg["target"] == TARGET
                && pkg.get("app").is_none()
                && pkg.get("desktop").is_none()
                && pkg
                    .get("commands")
                    .is_none_or(|v| v.as_object().is_some_and(|m| m.is_empty()))
                && pkg
                    .get("dependencies")
                    .is_none_or(|v| v.as_array().is_some_and(|a| a.is_empty())),
            "Expected a self-contained game release"
        );
        haps::manifest_hash(body["manifest"].as_str().context("Missing game manifest")?)
    }
}

fn discover_filter(a: &Address) -> (Filter, bool, usize) {
    let untargeted = a.author.is_none() && a.name.is_none();
    let limit = if untargeted { 80 } else { 40 };
    let mut filter = Filter::new().kind(Kind::from(32267)).limit(limit);
    if let Some(pk) = a.author {
        filter = filter.author(pk);
    }
    filter = match &a.name {
        Some(name) => filter.identifier(name),
        None => filter.hashtag("iris-game"),
    };
    (filter, untargeted, limit)
}

async fn discover(r: &Reader, a: &Address) -> Vec<Listing> {
    let (filter, untargeted, limit) = discover_filter(a);
    let mut events = r.query(filter).await;
    if !untargeted {
        events.extend(crate::game_watch::cached_verified_heads(
            a.author,
            a.name.as_deref(),
        ));
    }
    let listings = select_latest_listings(events, a.version.as_deref(), limit);
    if !untargeted {
        for listing in &listings {
            crate::game_watch::record_verified_head(
                listing.event.pubkey,
                &listing.name,
                listing.event.clone(),
            );
        }
    }
    listings
}

async fn discover_cached(r: &Reader, a: &Address) -> Vec<Listing> {
    let (filter, untargeted, limit) = discover_filter(a);
    let mut events = r.query_cached(filter).await;
    if !untargeted {
        events.extend(crate::game_watch::cached_verified_heads(
            a.author,
            a.name.as_deref(),
        ));
    }
    select_latest_listings(events, a.version.as_deref(), limit)
}

#[test]
fn newer_null_or_deleted_replacement_hides_older_listing() {
    let keys = nostr::Keys::generate();
    let head = json!({
        "schema": "haps.package-head.v1",
        "description": "Catch stars.",
        "payload": "htree://nhash1abc",
        "releases": [{
            "version": "1.2.3",
            "id": "aa".repeat(32),
            "cid": "bb".repeat(32),
            "target": TARGET,
        }]
    });
    let live = nostr::EventBuilder::new(Kind::from(32267), head.to_string())
        .tags([
            nostr::Tag::parse(["d", "wolfenberg"]).unwrap(),
            nostr::Tag::parse(["name", "Wolfenberg"]).unwrap(),
            nostr::Tag::parse(["haps_head", "1"]).unwrap(),
        ])
        .custom_created_at(Timestamp::from(100))
        .sign_with_keys(&keys)
        .unwrap();

    for (content, extra_tag) in [
        ("", None),
        ("null", None),
        ("{}", None),
        (r#"{"deleted":true}"#, None),
        (r#"{"schema":"haps.package-head.v1","releases":[]}"#, None),
        ("kept", Some(["deleted", "1"])),
    ] {
        let mut tags = vec![nostr::Tag::parse(["d", "wolfenberg"]).unwrap()];
        if let Some(t) = extra_tag {
            tags.push(nostr::Tag::parse(t).unwrap());
        }
        let tombstone = nostr::EventBuilder::new(Kind::from(32267), content)
            .tags(tags)
            .custom_created_at(Timestamp::from(200))
            .sign_with_keys(&keys)
            .unwrap();
        assert!(is_deleted_listing_event(&tombstone));
        // Tombstone hides the older listing regardless of relay arrival order.
        assert!(select_latest_listings([live.clone(), tombstone.clone()], None, 40).is_empty());
        assert!(select_latest_listings([tombstone, live.clone()], None, 40).is_empty());
    }

    // A newer republished listing supersedes an older tombstone.
    let older_tombstone = nostr::EventBuilder::new(Kind::from(32267), "")
        .tags([nostr::Tag::parse(["d", "wolfenberg"]).unwrap()])
        .custom_created_at(Timestamp::from(50))
        .sign_with_keys(&keys)
        .unwrap();
    let recovered = select_latest_listings([older_tombstone, live], None, 40);
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].name, "wolfenberg");
}

fn is_positive_like_content(content: &str) -> bool {
    matches!(
        content.trim(),
        "" | "+" | "❤️" | "❤" | "♥" | "👍" | "🤙" | "🔥"
    )
}

fn game_like_coordinate(author_hex: &str, name: &str) -> String {
    format!("32267:{author_hex}:{name}")
}

pub(crate) fn recent_game_likes() -> Filter {
    Filter::new()
        .kind(Kind::from(7))
        .custom_tag(SingleLetterTag::lowercase(Alphabet::K), "32267")
        .limit(80)
}

fn like_coordinate(event: &Event) -> Option<(&str, &str)> {
    if event.kind.as_u16() != 7 || !is_positive_like_content(&event.content) {
        return None;
    }
    if event
        .tags
        .iter()
        .any(|t| t.as_slice().first().is_some_and(|k| k == "k") && t.content() == Some("1111"))
    {
        return None;
    }
    game_like_target(event)
}

async fn discover_likers(
    r: &Reader,
    games: &[Listing],
    social_filter: &social::StoreSocialFilter,
    recent: Vec<Event>,
) -> HashMap<String, HashSet<String>> {
    let known: HashSet<String> = games
        .iter()
        .map(|g| game_like_coordinate(&g.event.pubkey.to_hex(), &g.name))
        .collect();
    let mut events = recent;
    if !known.is_empty() {
        let filter = Filter::new()
            .kind(Kind::from(7))
            .custom_tags(
                SingleLetterTag::lowercase(Alphabet::A),
                known.iter().cloned(),
            )
            .limit(80);
        events.extend(r.query(filter).await);
    }
    // Reserve room for discoveries ahead of likes used only for ranking. Every
    // counted reaction must be covered by the bounded deletion lookup.
    let mut raw_likes = Vec::new();
    let mut seen = HashSet::new();
    for ev in events {
        let Some((coord, publisher)) = like_coordinate(&ev) else {
            continue;
        };
        let liker = ev.pubkey.to_hex();
        let eligible = if known.contains(coord) {
            social_filter.is_like_author_allowed_hex(&liker)
        } else {
            social_filter.is_discovery_liker(&liker)
                && social_filter.can_discover_by_like(publisher)
        };
        if eligible && seen.insert(ev.id) {
            raw_likes.push((coord.to_owned(), ev));
        }
    }
    if raw_likes.is_empty() {
        return HashMap::new();
    }
    raw_likes.sort_by_key(|(coord, _)| known.contains(coord));
    raw_likes.truncate(80);
    let del_filter = Filter::new()
        .kind(Kind::from(5))
        .authors(raw_likes.iter().map(|(_, ev)| ev.pubkey))
        .custom_tags(
            SingleLetterTag::lowercase(Alphabet::E),
            raw_likes.iter().map(|(_, ev)| ev.id.to_hex()),
        )
        .limit(80);
    active_likers(raw_likes, r.query(del_filter).await)
}

fn active_likers(
    raw_likes: Vec<(String, Event)>,
    deletions: Vec<Event>,
) -> HashMap<String, HashSet<String>> {
    let mut tombstones: HashMap<(String, String), u64> = HashMap::new();
    for ev in deletions {
        if ev.kind.as_u16() != 5 || ev.verify().is_err() {
            continue;
        }
        let author_hex = ev.pubkey.to_hex();
        let at = ev.created_at.as_secs();
        for tag in ev.tags.iter() {
            if tag.as_slice().first().is_some_and(|k| k == "e")
                && let Some(target_id) = tag.content()
            {
                tombstones
                    .entry((author_hex.clone(), target_id.to_owned()))
                    .and_modify(|prev| *prev = (*prev).max(at))
                    .or_insert(at);
            }
        }
    }
    let mut unique: HashMap<String, HashSet<String>> = HashMap::new();
    for (coord, ev) in raw_likes {
        let author_hex = ev.pubkey.to_hex();
        let id_hex = ev.id.to_hex();
        if tombstones
            .get(&(author_hex.clone(), id_hex))
            .is_some_and(|&del_at| del_at >= ev.created_at.as_secs())
        {
            continue;
        }
        unique.entry(coord).or_default().insert(author_hex);
    }
    unique
}

#[test]
fn game_discovery_counts_distinct_likers_and_only_accepts_their_own_unlikes() {
    use nostr::{EventBuilder, Keys, Tag};
    let liker = Keys::generate();
    let coord = game_like_coordinate(&Keys::generate().public_key().to_hex(), "sky-glider");
    let reaction = |kind: &str| {
        EventBuilder::new(Kind::from(7), "+")
            .tags([
                Tag::parse(["a", &coord]).unwrap(),
                Tag::parse(["k", kind]).unwrap(),
            ])
            .sign_with_keys(&liker)
            .unwrap()
    };
    assert!(like_coordinate(&reaction("1111")).is_none());
    let like = reaction("32267");
    assert_eq!(like_coordinate(&like).unwrap().0, coord);
    let unlike = |keys: &Keys| {
        EventBuilder::new(Kind::from(5), "")
            .tags([Tag::parse(["e", &like.id.to_hex()]).unwrap()])
            .sign_with_keys(keys)
            .unwrap()
    };
    let likes = vec![(coord.clone(), like.clone()); 2];
    let likers = active_likers(likes.clone(), vec![unlike(&Keys::generate())]);
    assert_eq!(likers[&coord].len(), 1);
    assert!(active_likers(likes, vec![unlike(&liker)]).is_empty());
}

async fn discover_liked_games(
    r: &Reader,
    likers: &HashMap<String, HashSet<String>>,
    social_filter: &social::StoreSocialFilter,
) -> Vec<Listing> {
    let targets: HashSet<_> = likers
        .keys()
        .filter_map(|coord| game_address(coord))
        .filter(|(author, _)| social_filter.can_discover_by_like(author))
        .filter_map(|(author, name)| Some((PublicKey::from_hex(author).ok()?, name)))
        .collect();
    if targets.is_empty() {
        return Vec::new();
    }
    let filter = Filter::new()
        .kind(Kind::from(32267))
        .authors(targets.iter().map(|(author, _)| *author))
        .identifiers(targets.iter().map(|(_, name)| *name))
        .limit(80);
    let events = r.query(filter).await;
    // The filter matches the cross product. Only resolve exact liked pairs,
    // checking the public hashtag after resolving replacements and deletions.
    let matched = events
        .into_iter()
        .filter(|ev| tag(ev, "d").is_some_and(|name| targets.contains(&(ev.pubkey, name))));
    select_latest_listings(matched, None, 40)
        .into_iter()
        .filter(|g| {
            g.event.tags.iter().any(|t| {
                t.as_slice().first().is_some_and(|k| k == "t") && t.content() == Some("iris-game")
            })
        })
        .collect()
}

/// Resolve a Store, publisher, or listing page purely from local verified Nostr
/// events (`Discovery/public-v1.json`), cached social graph, and cached Hashtree
/// covers (`Blocks/` + `Discovery/Covers/`), with zero network or peer I/O.
pub async fn resolve_cached(
    r: &Reader,
    a: Address,
    viewer: Option<PublicKey>,
    discovery_dir: &Path,
) -> Result<Option<Value>> {
    if a.play || a.pin.is_some() {
        return Ok(None);
    }
    let untargeted_store = a.author.is_none() && a.name.is_none();
    let now = Timestamp::now().as_secs();
    let games = if untargeted_store {
        let (mut found, social_filter) = tokio::join!(
            discover_cached(r, &a),
            social::load_cached_store_filter(r, discovery_dir, viewer)
        );
        found.retain(|g| social_filter.is_store_author_allowed(g.event.pubkey));
        let mut ranked = social::diversify_by_publisher(
            found,
            |g| g.event.pubkey.to_hex(),
            |g| g.title().to_owned(),
            |g| {
                let author_hex = g.event.pubkey.to_hex();
                social_filter.hot_score_with_likes(
                    &author_hex,
                    g.event.created_at.as_secs(),
                    cover(&g.event.tags).is_some(),
                    now,
                    0.0,
                )
            },
            |g| {
                let author_hex = g.event.pubkey.to_hex();
                social_filter.hot_endorsement(&author_hex, 0.0)
            },
            |g| g.event.created_at.as_secs(),
        );
        ranked.truncate(40);
        ranked
    } else {
        discover_cached(r, &a).await
    };
    if games.is_empty() {
        return Ok(None);
    }
    let art: Vec<_> = games.iter().map(|g| cover(&g.event.tags)).collect();
    let featured = if untargeted_store {
        social::featured_indices(
            games
                .iter()
                .zip(&art)
                .map(|(g, img)| (g.title(), img.is_some())),
            now,
        )
    } else {
        Vec::new()
    };
    let names = crate::names::profiles_cached(
        r,
        games
            .iter()
            .map(|g| g.event.pubkey)
            .chain(a.author)
            .collect(),
    )
    .await;
    let covers = crate::covers::load_cached(r, (512, 320), art, &featured);
    let title = if a.name.is_some() {
        "Game details"
    } else if let Some(key) = a.author {
        &names[&key]
    } else {
        "Store"
    };
    Ok(Some(json!({
        "title": title,
        "path": a.path(),
        "featured": featured,
        "games": games
            .iter()
            .zip(covers)
            .map(|(g, c)| g.card(&names[&g.event.pubkey], c))
            .collect::<Vec<_>>()
    })))
}

pub async fn resolve(
    r: &Reader,
    a: Address,
    library: &Path,
    viewer: Option<PublicKey>,
    discovery_dir: &Path,
    control: Option<&crate::app::LoadControl>,
    installed: Option<&str>,
) -> Result<Value> {
    let check_cancel = || -> Result<()> {
        if control.is_some_and(crate::app::LoadControl::is_cancelled) {
            bail!("Cancelled");
        }
        Ok(())
    };
    check_cancel()?;
    let untargeted_store = !a.play && a.author.is_none() && a.name.is_none() && a.pin.is_none();
    let now = Timestamp::now().as_secs();
    if let Some(c) = control {
        if a.play {
            c.set_fraction("Finding game…", "Querying signed releases", 0.08);
        } else if untargeted_store {
            c.set_fraction("Finding games…", "Querying store catalog", 0.16);
        } else {
            c.set_fraction("Loading page…", "Querying publisher listings", 0.18);
        }
    }
    let mut games = if a.pin.is_some() {
        vec![]
    } else if untargeted_store {
        let (mut found, social_filter, recent) = tokio::join!(
            discover(r, &a),
            social::load_store_filter(discovery_dir, viewer, Some(r)),
            r.query(recent_game_likes())
        );
        found.retain(|g| social_filter.is_store_author_allowed(g.event.pubkey));
        let likers_by_coord = discover_likers(r, &found, &social_filter, recent).await;
        found.extend(discover_liked_games(r, &likers_by_coord, &social_filter).await);
        let weighted_likes: HashMap<String, f64> = likers_by_coord
            .iter()
            .map(|(coord, likers)| {
                let weight: f64 = likers
                    .iter()
                    .map(|pk| social_filter.like_weight_hex(pk))
                    .sum();
                (coord.clone(), weight)
            })
            .collect();
        let mut ranked = social::diversify_by_publisher(
            found,
            |g| g.event.pubkey.to_hex(),
            |g| g.title().to_owned(),
            |g| {
                let author_hex = g.event.pubkey.to_hex();
                let coord = game_like_coordinate(&author_hex, &g.name);
                let likes = weighted_likes.get(&coord).copied().unwrap_or(0.0);
                social_filter.hot_score_with_likes(
                    &author_hex,
                    g.event.created_at.as_secs(),
                    cover(&g.event.tags).is_some(),
                    now,
                    likes,
                )
            },
            |g| {
                let author_hex = g.event.pubkey.to_hex();
                let coord = game_like_coordinate(&author_hex, &g.name);
                let likes = weighted_likes.get(&coord).copied().unwrap_or(0.0);
                social_filter.hot_endorsement(&author_hex, likes)
            },
            |g| g.event.created_at.as_secs(),
        );
        ranked.truncate(40);
        ranked
    } else {
        discover(r, &a).await
    };
    check_cancel()?;
    if !a.play {
        if let Some(c) = control {
            c.set_fraction(
                "Loading artwork…",
                format!("Fetching {} game covers & profiles", games.len()),
                0.30,
            );
        }
        let art: Vec<_> = games.iter().map(|g| cover(&g.event.tags)).collect();
        let featured = if untargeted_store {
            social::featured_indices(
                games
                    .iter()
                    .zip(&art)
                    .map(|(g, img)| (g.title(), img.is_some())),
                now,
            )
        } else {
            Vec::new()
        };
        let profiles = crate::names::profiles(
            r,
            games
                .iter()
                .map(|g| g.event.pubkey)
                .chain(a.author)
                .collect(),
        );
        let (names, covers) = tokio::join!(
            profiles,
            crate::covers::load_with_progress(r, (512, 320), art, &featured, control)
        );
        let title = if a.name.is_some() {
            "Game details"
        } else if let Some(key) = a.author {
            &names[&key]
        } else {
            "Store"
        };
        return Ok(
            json!({"title":title,"path":a.path(),"featured":featured,"games":games.iter().zip(covers).map(|(g,c)|g.card(&names[&g.event.pubkey],c)).collect::<Vec<_>>()}),
        );
    }
    let (pkg, link) = if let Some(pin) = &a.pin {
        if let Some(c) = control {
            c.set_fraction("Verifying package…", "Checking file manifest", 0.12);
        }
        let pkg = haps::package_with_progress(r, pin, None, None, control).await?;
        check_cancel()?;
        pkg.install_with_progress(library, control)?;
        (pkg, format!("https://games.iris.to/#/{pin}"))
    } else {
        let Some(game) = games.pop() else {
            bail!("Game release unavailable")
        };
        // The signed head can be older than our install when offline or
        // talking to a lagging relay. Artwork-only changes need no download.
        if let Some(id) = installed
            && let Some(root) = library.parent()
            && let Some(current) =
                crate::game_watch::load_installed_release(root, id, game.event.pubkey, &game.name)
            && !crate::game_watch::is_newer_playable_release(&game.release_meta(), &current)
            && library.join(id).join("game.wasm").is_file()
        {
            return Ok(Value::Null);
        }
        install_listing(r, &game, library, control).await?
    };
    Ok(
        json!({"id":pkg.id,"title":pkg.manifest.title,"manifest":pkg.manifest,"games":[],"link":link,"session":a.session,
        "peerBlocks":r.hits.load(Ordering::Relaxed)}),
    )
}

pub(crate) async fn install_listing(
    r: &Reader,
    game: &Listing,
    library: &Path,
    control: Option<&crate::app::LoadControl>,
) -> Result<(crate::package::Package, String)> {
    let check_cancel = || -> Result<()> {
        if control.is_some_and(crate::app::LoadControl::is_cancelled) {
            bail!("Cancelled");
        }
        Ok(())
    };
    check_cancel()?;
    if let Some(c) = control {
        c.set_fraction(
            format!("Loading {}…", game.title()),
            "Verifying signed release",
            0.12,
        );
    }
    r.load_author_blossom_servers(game.event.pubkey).await;
    let public_head = game
        .event
        .tags
        .iter()
        .any(|t| t.as_slice().first().is_some_and(|k| k == "t") && t.content() == Some("iris-game"))
        .then(|| {
            r.track_release();
            game.event.clone()
        });
    let pin = game.pin(r).await?;
    check_cancel()?;
    if public_head.is_some() {
        r.allow_public_blocks();
    }
    let pkg = haps::package_with_progress(
        r,
        &pin,
        Some(&game.payload),
        Some(game.event.pubkey.to_hex()),
        control,
    )
    .await?;
    check_cancel()?;
    pkg.install_with_progress(library, control)?;
    if let Err(err) =
        crate::game_watch::save_installed_release(library, &pkg.id, &game.release_meta())
    {
        eprintln!("iris-games: could not record installed release metadata: {err}");
    }
    if let Some(head) = public_head
        && r.remember_release(&head, library, &pkg.id).is_err()
    {
        eprintln!("iris-games: could not index public release for sharing");
    }
    let link = format!(
        "https://games.iris.to/{}/{}/play",
        game.event.pubkey.to_bech32()?,
        game.name
    );
    Ok((pkg, link))
}

#[test]
fn resolve_cached_serves_verified_nostr_listings_profiles_and_hashtree_covers_offline() -> Result<()>
{
    let dir = tempfile::tempdir()?;
    let library = dir.path().join("Library");
    let discovery = dir.path().join("Discovery");
    std::fs::create_dir_all(&library)?;
    std::fs::create_dir_all(&discovery)?;

    // Empty cache returns None so first-ever launch falls back to live load.
    assert!(crate::app::resolve_cached("", &library)?.is_none());

    // Seed verified Nostr listing + publisher profile + viewer kind-3 follow list + Hashtree cover block on disk.
    let viewer = nostr::Keys::generate();
    let keys = nostr::Keys::generate();
    let stranger = nostr::Keys::generate();
    let viewer_npub = viewer.public_key().to_bech32()?;
    let mut prefs = crate::settings::Preferences::default();
    prefs.profiles.push(crate::settings::Profile {
        npub: viewer_npub.clone(),
        name: "Viewer".into(),
        picture: String::new(),
    });
    prefs.selected = Some(viewer_npub);
    std::fs::write(dir.path().join("settings.json"), serde_json::to_vec(&prefs)?)?;
    let cover_png = include_bytes!("../../public/icon-192.png");
    let cover_hash = hashtree_core::sha256(cover_png);
    crate::store::write_cached_block_to(&dir.path().join("Blocks"), cover_hash, cover_png);
    let cover_url = format!("https://cdn.iris.to/{}.png", hex::encode(cover_hash));

    let head = json!({
        "schema": "haps.package-head.v1",
        "description": "Explore a full-size world.",
        "payload": "htree://nhash1abc",
        "releases": [{
            "version": "2.0.0",
            "id": "aa".repeat(32),
            "cid": "bb".repeat(32),
            "target": TARGET,
        }]
    });
    let now = Timestamp::now();
    let listing_ev = nostr::EventBuilder::new(Kind::from(32267), head.to_string())
        .tags([
            nostr::Tag::parse(["d", "planet-b"]).unwrap(),
            nostr::Tag::parse(["name", "Planet B"]).unwrap(),
            nostr::Tag::parse(["t", "iris-game"]).unwrap(),
            nostr::Tag::parse(["haps_head", "1"]).unwrap(),
            nostr::Tag::parse(["image", &cover_url]).unwrap(),
        ])
        .custom_created_at(now)
        .sign_with_keys(&keys)?;
    let stranger_ev = nostr::EventBuilder::new(Kind::from(32267), head.to_string())
        .tags([
            nostr::Tag::parse(["d", "spam-game"]).unwrap(),
            nostr::Tag::parse(["name", "Spam Game"]).unwrap(),
            nostr::Tag::parse(["t", "iris-game"]).unwrap(),
            nostr::Tag::parse(["haps_head", "1"]).unwrap(),
        ])
        .custom_created_at(now)
        .sign_with_keys(&stranger)?;
    let follow_ev = nostr::EventBuilder::new(Kind::from(3), "")
        .tags([nostr::Tag::parse(["p", &keys.public_key().to_hex()]).unwrap()])
        .custom_created_at(now)
        .sign_with_keys(&viewer)?;
    let profile_ev =
        nostr::EventBuilder::new(Kind::Metadata, json!({"display_name": "Iris Studio"}).to_string())
            .custom_created_at(now)
            .sign_with_keys(&keys)?;

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    rt.block_on(async {
        let reader = Reader::open_cached(&discovery).await.unwrap();
        reader
            .cache_events(
                Filter::new().kind(Kind::from(32267)).hashtag("iris-game"),
                vec![listing_ev, stranger_ev],
            )
            .await;
        reader
            .cache_events(
                Filter::new().kind(Kind::from(3)).author(viewer.public_key()),
                vec![follow_ev],
            )
            .await;
        reader
            .cache_events(
                Filter::new().kind(Kind::Metadata).author(keys.public_key()),
                vec![profile_ev],
            )
            .await;
        reader.close().await;
    });

    // Cold cached resolve must return immediately with listing, publisher name, and cover.
    let store = crate::app::resolve_cached("", &library)?
        .context("expected cached store response")?;
    assert_eq!(store["title"], "Store");
    let games = store["games"].as_array().context("games array")?;
    assert_eq!(games.len(), 1);
    assert_eq!(games[0]["title"], "Planet B");
    assert_eq!(games[0]["publisher"], "Iris Studio");
    assert_eq!(games[0]["version"], "2.0.0");
    let cover_b64 = games[0]["cover"].as_str().context("expected cached cover")?;
    assert!(!cover_b64.is_empty());

    // Pre-sized thumbnail should now be persisted in Discovery/Covers for instant reuse.
    let thumb = discovery
        .join("Covers")
        .join(format!("{}-512x320.png", hex::encode(cover_hash)));
    assert!(thumb.is_file(), "expected cached thumbnail at {}", thumb.display());

    // Even if raw Blocks entry is evicted, Discovery/Covers still serves the thumbnail instantly.
    std::fs::remove_dir_all(dir.path().join("Blocks"))?;
    let store2 = crate::app::resolve_cached("", &library)?
        .context("expected second cached store response")?;
    assert_eq!(store2["games"][0]["cover"].as_str(), Some(cover_b64));

    // Publisher route also resolves cleanly from disk cache.
    let npub = keys.public_key().to_bech32()?;
    let pub_page = crate::app::resolve_cached(&npub, &library)?
        .context("expected cached publisher page")?;
    assert_eq!(pub_page["title"], "Iris Studio");
    assert_eq!(pub_page["games"].as_array().map(Vec::len), Some(1));
    Ok(())
}
