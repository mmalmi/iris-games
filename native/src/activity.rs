//! Public, short-lived Iris Games announcements. The store verifies signatures
//! and filters. No relay-provided URL, FIPS endpoint or private room is followed.
use crate::{address::Address, package::label, social::PUBLIC_SOCIAL_ROOT, store::Reader};
use anyhow::Result;
use nostr::{
    Alphabet, Event, Filter, Kind, PublicKey, SingleLetterTag, Timestamp, nips::nip19::ToBech32,
};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

const ORIGIN: &str = "https://games.iris.to/";
const GAMES: &str = "iris-games";
const SESSION: &str = "iris-game-session";
const MAX_FOF_AUTHORS: usize = 48;
const LIVE_TTL: u64 = 720;
const CHAT: u16 = 1311;
const REACTION: u16 = 7;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    kind: &'static str,
    title: String,
    detail: String,
    url: String,
    expires: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    host: Option<String>,
    #[serde(skip)]
    host_key: Option<PublicKey>,
    #[serde(skip_serializing_if = "Option::is_none")]
    host_pubkey: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    host_avatar: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    host_badge: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    access: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    players: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_players: Option<u8>,
}

fn named<'a>(e: &'a Event, key: &'a str) -> impl Iterator<Item = &'a [String]> {
    e.tags
        .iter()
        .map(|t| t.as_slice())
        .filter(move |t| t.first().is_some_and(|k| k == key))
}

fn one<'a>(e: &'a Event, key: &'static str) -> Option<&'a [String]> {
    let mut matching = named(e, key);
    let first = matching.next()?;
    matching.next().is_none().then_some(first)
}

fn tag<'a>(e: &'a Event, key: &'static str) -> Option<&'a str> {
    Some(one(e, key)?.get(1)?.as_str())
}

fn topic(e: &Event, name: &str) -> bool {
    named(e, "t").any(|t| t.get(1).is_some_and(|s| s == name))
}

fn expires(e: &Event, now: u64, ttl: u64) -> Option<u64> {
    let at = e.created_at.as_secs();
    if at > now.saturating_add(60) {
        return None;
    }
    let mut end = at.saturating_add(ttl);
    if named(e, "expiration").next().is_some() {
        let until = tag(e, "expiration")?;
        if !until.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        end = end.min(until.parse().ok()?);
    }
    (end > now).then_some(end)
}

fn lower_hex(s: &str) -> bool {
    s.bytes()
        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn peer(s: &str) -> bool {
    s.len() == 66 && (s.starts_with("02") || s.starts_with("03")) && lower_hex(s)
}

fn uuid(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() == 36
        && bytes[8] == b'-'
        && bytes[13] == b'-'
        && bytes[18] == b'-'
        && bytes[23] == b'-'
        && bytes.iter().enumerate().all(|(i, b)| {
            matches!(i, 8 | 13 | 18 | 23) || (b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
}

fn stream_id(s: &str) -> bool {
    peer(s) || uuid(s)
}

// Reader returns newest first with lower event IDs first on ties. Resolve
// replaceable events before filtering clears, full sessions and expired rows.
fn latest(mut events: Vec<Event>, kind: u16, now: u64) -> Vec<Event> {
    if kind == 30311 {
        // Like the web directory, an end announcement wins a same-second race.
        events.sort_by_key(|e| {
            (
                std::cmp::Reverse(e.created_at),
                tag(e, "status") != Some("ended"),
            )
        });
    }
    let mut seen = HashSet::new();
    events
        .into_iter()
        .filter(|e| {
            e.kind.as_u16() == kind
                && e.created_at.as_secs() <= now.saturating_add(60)
                && tag(e, "d")
                    .is_some_and(|d| d.len() <= 96 && seen.insert((e.pubkey, d.to_owned())))
        })
        .collect()
}

fn session(e: &Event, now: u64) -> Option<(PublicKey, Row)> {
    if !topic(e, SESSION)
        || e.tags.len() > 24
        || !e.content.is_empty()
        || tag(e, "status")? != "open"
    {
        return None;
    }
    let host = tag(e, "peer")?;
    if !peer(host) || tag(e, "d")? != format!("{SESSION}:{host}") {
        return None;
    }
    let secret = tag(e, "secret")?;
    if !(32..=64).contains(&secret.len()) || !secret.len().is_multiple_of(2) || !lower_hex(secret) {
        return None;
    }
    let anonymous = named(e, "anon").next().is_some();
    let access = match tag(e, "access")? {
        "open" => "Open",
        "follows" if !anonymous => "Follows",
        "fof" if !anonymous => "Friends of friends",
        _ => return None,
    };
    let slots = one(e, "players")?;
    let players = slots.get(1)?.parse::<u8>().ok()?;
    let capacity = slots.get(2)?.parse::<u8>().ok()?;
    if !(2..=64).contains(&capacity) || !(1..capacity).contains(&players) {
        return None;
    }
    let raw = tag(e, "game")?;
    let game = Address::parse(raw).ok()?;
    if !raw.starts_with("?game=")
        || game.name.is_none()
        || game.session.is_some()
        || game.version.is_some()
    {
        return None;
    }
    let title = tag(e, "title")
        .filter(|s| label(s, 80))
        .unwrap_or("Iris Game");
    // The secret is public only for explicitly advertised sessions. Put it
    // exclusively in the fragment, never in the query sent to the server.
    let token = crate::address::encode_join_token(host, secret).ok()?;
    crate::store::routed::observe_session_peer_hex(host);
    let url = format!("{ORIGIN}{}/play#join={token}", game.path());
    let row = Row {
        kind: "session",
        title: title.into(),
        detail: format!("{access} · {players}/{capacity} players"),
        url,
        expires: expires(e, now, 150)?,
        host: Some(crate::names::fallback(e.pubkey)),
        host_key: (!anonymous).then_some(e.pubkey),
        host_pubkey: (!anonymous).then(|| e.pubkey.to_hex()),
        host_avatar: None,
        host_badge: None,
        access: Some(access),
        players: Some(players),
        max_players: Some(capacity),
    };
    Some((game.author?, row))
}

#[cfg(test)]
pub(crate) fn session_url(e: &Event, now: u64) -> Option<String> {
    session(e, now).map(|(_, row)| row.url)
}

fn stream(e: &Event, now: u64) -> Option<(String, Row)> {
    let id = tag(e, "d")?;
    if !stream_id(id)
        || e.tags.len() > 32
        || !e.content.is_empty()
        || !topic(e, GAMES)
        || tag(e, "status")? != "live"
    {
        return None;
    }
    let host = e.pubkey.to_hex();
    let host_npub = e.pubkey.to_bech32().ok()?;
    let raw = tag(e, "title").unwrap_or("");
    let title = raw.strip_suffix(" · Iris Games").unwrap_or(raw);
    let title = if label(title, 80) {
        title
    } else {
        "Iris Games"
    };
    Some((
        format!("30311:{host}:{id}"),
        Row {
            kind: "stream",
            title: title.into(),
            detail: "Live now".into(),
            url: format!("{ORIGIN}#watch={host_npub}.{id}"),
            expires: expires(e, now, LIVE_TTL)?,
            host: None,
            host_key: None,
            host_pubkey: None,
            host_avatar: None,
            host_badge: None,
            access: None,
            players: None,
            max_players: None,
        },
    ))
}

fn chat_filter(streams: &BTreeMap<String, Row>, now: u64) -> Option<Filter> {
    if streams.is_empty() {
        return None;
    }
    Some(
        Filter::new()
            .kinds([Kind::from(CHAT), Kind::from(REACTION)])
            .custom_tags(
                SingleLetterTag::lowercase(Alphabet::A),
                streams.keys().cloned(),
            )
            .since(Timestamp::from_secs(now.saturating_sub(LIVE_TTL)))
            .limit(40),
    )
}

fn chat(streams: &BTreeMap<String, Row>, events: &[Event], now: u64) -> Vec<Row> {
    let mut rows = Vec::new();
    let mut messages = HashMap::new();
    let mut votes = HashSet::new();
    // Public reactions are meaningful only on a visible message in that stream.
    // Read messages before votes even if relays deliver the votes first.
    for kind in [CHAT, REACTION] {
        for event in events.iter().filter(|e| e.kind.as_u16() == kind) {
            let Some(room) = tag(event, "a") else {
                continue;
            };
            let Some(stream) = streams.get(room) else {
                continue;
            };
            let Some(mut end) = expires(event, now, LIVE_TTL) else {
                continue;
            };
            if event.tags.len() > 16
                || event.tags.iter().any(|tag| {
                    tag.as_slice().len() > 6 || tag.as_slice().iter().any(|s| s.len() > 512)
                })
            {
                continue;
            }
            let (kind, detail) = if kind == CHAT {
                if event.content.encode_utf16().count() > 2000 {
                    continue;
                }
                let line = event
                    .content
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                if !label(&line, 2000) {
                    continue;
                }
                let mut text = line.chars().take(120).collect::<String>();
                if line.len() > text.len() {
                    text.push('…');
                }
                messages.insert(
                    event.id.to_hex(),
                    (room, event.pubkey.to_hex(), end, text.clone()),
                );
                ("chat", text)
            } else {
                let Some(id) = tag(event, "e") else { continue };
                let Some((address, author, message_end, message)) = messages.get(id) else {
                    continue;
                };
                if *address != room
                    || named(event, "p").next().is_some() && tag(event, "p") != Some(author)
                    || named(event, "k").next().is_some() && tag(event, "k") != Some("1311")
                {
                    continue;
                }
                let emoji = match event.content.as_str() {
                    "" | "+" | "❤" | "❤️" => "❤️",
                    s @ ("😂" | "👏" | "😮") => s,
                    _ => continue,
                };
                if !votes.insert((id, event.pubkey, emoji)) {
                    continue;
                }
                end = end.min(*message_end);
                ("reaction", format!("{emoji} · {message}"))
            };
            rows.push(Row {
                kind,
                title: stream.title.clone(),
                detail,
                url: stream.url.clone(),
                expires: end.min(stream.expires),
                host: None,
                host_key: None,
                host_pubkey: None,
                host_avatar: None,
                host_badge: None,
                access: None,
                players: None,
                max_players: None,
            });
            if rows.len() == 40 {
                return rows;
            }
        }
    }
    rows
}

fn extract_p_keys(event: &Event) -> Vec<PublicKey> {
    let mut out = Vec::new();
    for tag in event.tags.iter().take(4000) {
        let slice = tag.as_slice();
        if slice.first().is_some_and(|k| k == "p")
            && let Some(pk) = slice.get(1)
            && pk.len() == 64
            && lower_hex(pk)
            && let Ok(key) = PublicKey::from_hex(pk)
        {
            out.push(key);
        }
    }
    out
}

struct SocialRanker {
    viewer: Option<PublicKey>,
    root: PublicKey,
    follows: HashSet<PublicKey>,
    muted: HashSet<PublicKey>,
    friends_count: HashMap<PublicKey, usize>,
}

impl SocialRanker {
    fn from_events(viewer: Option<PublicKey>, events: &[Event]) -> Self {
        let public_root =
            PublicKey::from_hex(PUBLIC_SOCIAL_ROOT).expect("valid public social root");
        let mut latest_lists: HashMap<(PublicKey, u16), &Event> = HashMap::new();
        for ev in events {
            let kind = ev.kind.as_u16();
            if kind != 3 && kind != 10000 {
                continue;
            }
            let key = (ev.pubkey, kind);
            let replace = latest_lists.get(&key).is_none_or(|prev| {
                ev.created_at > prev.created_at
                    || (ev.created_at == prev.created_at && ev.id < prev.id)
            });
            if replace {
                latest_lists.insert(key, ev);
            }
        }
        let follows_of = |owner: PublicKey| -> HashSet<PublicKey> {
            latest_lists
                .get(&(owner, 3))
                .map(|ev| {
                    extract_p_keys(ev)
                        .into_iter()
                        .filter(|&pk| pk != owner)
                        .collect()
                })
                .unwrap_or_default()
        };
        let viewer_follows = viewer.map(follows_of).unwrap_or_default();
        let (root, follows) = match viewer {
            Some(v) if v == public_root || !viewer_follows.is_empty() => (v, viewer_follows),
            _ => (public_root, follows_of(public_root)),
        };
        let mute_owner = viewer.unwrap_or(root);
        let muted: HashSet<PublicKey> = latest_lists
            .get(&(mute_owner, 10000))
            .map(|ev| {
                extract_p_keys(ev)
                    .into_iter()
                    .filter(|&pk| Some(pk) != viewer)
                    .collect()
            })
            .unwrap_or_default();
        let mut friends_count: HashMap<PublicKey, usize> = HashMap::new();
        for &friend in &follows {
            if muted.contains(&friend) {
                continue;
            }
            for target in follows_of(friend) {
                if target == root || Some(target) == viewer || target == friend {
                    continue;
                }
                *friends_count.entry(target).or_insert(0) += 1;
            }
        }
        Self {
            viewer,
            root,
            follows,
            muted,
            friends_count,
        }
    }

    fn fof_candidates(&self) -> Vec<PublicKey> {
        let mut list: Vec<PublicKey> = self
            .follows
            .iter()
            .copied()
            .filter(|pk| !self.muted.contains(pk))
            .collect();
        list.sort();
        list.truncate(MAX_FOF_AUTHORS);
        list
    }

    fn tier(&self, pubkey: PublicKey, anonymous: bool) -> u8 {
        if anonymous {
            return 5;
        }
        if Some(pubkey) == self.viewer {
            return 0;
        }
        if pubkey == self.root {
            return 1;
        }
        if self.follows.contains(&pubkey) {
            return 2;
        }
        if self.friends_count.get(&pubkey).copied().unwrap_or(0) > 0 {
            return 3;
        }
        4
    }

    fn game_in_graph(&self, author: PublicKey) -> bool {
        if self.muted.contains(&author) {
            return false;
        }
        if Some(author) == self.viewer || author == self.root || self.follows.contains(&author) {
            return true;
        }
        crate::social::cached_game_author_in_graph(author, self.viewer)
            .unwrap_or_else(|| self.friends_count.contains_key(&author))
    }

    fn rank_sessions(&self, events: &[Event], now: u64) -> Vec<Row> {
        let mut ranked: Vec<_> = events
            .iter()
            .filter_map(|e| {
                let (author, mut row) = session(e, now)?;
                let anonymous = row.host_key.is_none();
                if !anonymous && Some(e.pubkey) != self.viewer && self.muted.contains(&e.pubkey) {
                    return None;
                }
                let tier = self.tier(e.pubkey, anonymous);
                let friends = if anonymous {
                    0
                } else {
                    self.friends_count.get(&e.pubkey).copied().unwrap_or(0)
                };
                row.host_badge = match tier {
                    0 => Some("You"),
                    1 => Some("Public graph root"),
                    2 if Some(self.root) == self.viewer => Some("Following"),
                    2 => Some("Direct connection in the public graph"),
                    3 if Some(self.root) == self.viewer => Some("Followed by people you follow"),
                    3 => Some("Second-degree connection in the public graph"),
                    _ => None,
                };
                // A heartbeat extends expiry, but should not move the room.
                let updated = e.created_at.as_secs();
                let started = tag(e, "starts")
                    .and_then(|s| s.parse::<u64>().ok())
                    .filter(|&t| t > 0 && t <= updated)
                    .unwrap_or(updated);
                // Publisher membership affects order only. A host never inherits a badge.
                Some(((!self.game_in_graph(author), tier), friends, started, row))
            })
            .collect();
        ranked.sort_by(|a, b| {
            a.0.cmp(&b.0)
                .then_with(|| b.1.cmp(&a.1))
                .then_with(|| b.2.cmp(&a.2))
                .then_with(|| a.3.title.cmp(&b.3.title))
                .then_with(|| a.3.url.cmp(&b.3.url))
        });
        ranked
            .into_iter()
            .take(20)
            .map(|(_, _, _, row)| row)
            .collect()
    }
}

pub async fn load(r: &Reader, viewer: Option<PublicKey>) -> Result<Value> {
    load_with_progress(r, viewer, None).await
}

pub async fn load_with_progress(
    r: &Reader,
    viewer: Option<PublicKey>,
    control: Option<&crate::app::LoadControl>,
) -> Result<Value> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let now = Timestamp::now().as_secs();
    let recent = |kind: u16, ttl| {
        Filter::new()
            .kind(Kind::from(kind))
            .since(Timestamp::from_secs(now.saturating_sub(ttl)))
            .limit(40)
    };
    let public_root = PublicKey::from_hex(PUBLIC_SOCIAL_ROOT).expect("valid public social root");
    let mut social_authors = vec![public_root];
    if let Some(v) = viewer
        && v != public_root
    {
        social_authors.push(v);
    }
    let done = AtomicUsize::new(0);
    let bump = |detail: &str| {
        let n = done.fetch_add(1, Ordering::Relaxed) + 1;
        if let Some(c) = control {
            let frac = 0.22 + 0.48 * (n.min(3) as f32 / 3.0);
            c.set_fraction("Loading activity…", detail, frac);
        }
    };
    let (sessions, live, mut social_events) = tokio::join!(
        async {
            let res = r.query(recent(30078, 180).hashtag(SESSION)).await;
            bump("Checking open sessions & live streams");
            res
        },
        async {
            let res = r.query(recent(30311, LIVE_TTL).hashtag(GAMES)).await;
            bump("Checking open sessions & live streams");
            res
        },
        async {
            let res = crate::net::announce::query_social_lists(&social_authors, &[3, 10000]).await;
            bump("Checking open sessions & live streams");
            res
        },
    );
    let now = Timestamp::now().as_secs();
    let latest_sessions = latest(sessions, 30078, now);
    let mut ranker = SocialRanker::from_events(viewer, &social_events);
    let needs_fof = !ranker.follows.is_empty()
        && latest_sessions.iter().any(|e| {
            named(e, "anon").next().is_none()
                && Some(e.pubkey) != ranker.viewer
                && e.pubkey != ranker.root
                && !ranker.follows.contains(&e.pubkey)
                && !ranker.muted.contains(&e.pubkey)
                && session(e, now).is_some()
        });
    if needs_fof {
        let fof_authors = ranker.fof_candidates();
        if !fof_authors.is_empty() {
            if let Some(c) = control {
                c.set_fraction("Loading activity…", "Checking social graph", 0.76);
            }
            social_events
                .extend(crate::net::announce::query_social_lists(&fof_authors, &[3]).await);
            ranker = SocialRanker::from_events(viewer, &social_events);
        }
    }
    if let Some(c) = control {
        c.set_fraction("Loading activity…", "Loading host profiles", 0.84);
    }
    let mut activity: Vec<_> = ranker.rank_sessions(&latest_sessions, now);
    let streams: BTreeMap<_, _> = latest(live, 30311, now)
        .iter()
        .filter_map(|e| stream(e, now))
        .take(12)
        .collect();
    let hosts = activity.iter().filter_map(|row| row.host_key).collect();
    // Slow metadata relays should not hold up joining an available room.
    let metas = tokio::time::timeout(
        std::time::Duration::from_millis(1600),
        crate::names::profile_metas(r, hosts),
    );
    let (profiles, messages) = tokio::join!(metas, async {
        if let Some(filter) = chat_filter(&streams, now) {
            chat(&streams, &r.query(filter).await, now)
        } else {
            Vec::new()
        }
    });
    if let Ok(profiles) = profiles {
        let mut picture_targets: Vec<(PublicKey, String)> = Vec::new();
        let mut seen_hosts = HashSet::new();
        for row in &mut activity {
            if let Some(key) = row.host_key
                && let Some(meta) = profiles.get(&key)
            {
                row.host = Some(meta.name.clone());
                if seen_hosts.insert(key)
                    && let Some(url) = meta
                        .picture
                        .as_deref()
                        .and_then(crate::net::roster::proxy_url)
                {
                    picture_targets.push((key, url));
                }
            }
        }
        if !picture_targets.is_empty()
            && !control.is_some_and(crate::app::LoadControl::is_cancelled)
            && let Some(client) = crate::net::roster::avatar_http_client()
        {
            use futures_util::{StreamExt, stream};
            let mut avatars: HashMap<PublicKey, String> = HashMap::new();
            let mut requests = stream::iter(picture_targets)
                .map(|(key, url)| {
                    let client = &client;
                    async move {
                        let avatar = crate::net::roster::download_avatar(client, &url).await?;
                        Some((key, avatar.png().to_owned()))
                    }
                })
                .buffer_unordered(4);
            let _ = tokio::time::timeout(std::time::Duration::from_millis(1200), async {
                while let Some(res) = requests.next().await {
                    if control.is_some_and(crate::app::LoadControl::is_cancelled) {
                        break;
                    }
                    if let Some((key, png)) = res {
                        avatars.insert(key, png);
                    }
                }
            })
            .await;
            for row in &mut activity {
                if let Some(png) = row.host_key.and_then(|key| avatars.get(&key)) {
                    row.host_avatar = Some(png.clone());
                }
            }
        }
    }
    activity.extend(streams.into_values());
    activity.extend(messages);
    let now = Timestamp::now().as_secs();
    activity.retain(|row| row.expires > now);
    Ok(json!({"title":"Activity","games":[],"activity":activity}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::{EventBuilder, Keys, Tag};

    const NOW: u64 = 1_800_000_000;

    fn signed(keys: &Keys, kind: u16, at: u64, content: &str, tags: &[&[&str]]) -> Event {
        EventBuilder::new(Kind::from(kind), content)
            .allow_self_tagging()
            .custom_created_at(Timestamp::from_secs(at))
            .tags(tags.iter().map(|t| Tag::parse(t.iter().copied()).unwrap()))
            .sign_with_keys(keys)
            .unwrap()
    }

    #[test]
    fn sessions_emit_clean_play_url_with_join_fragment_and_reject_unverified_pins() {
        let keys = Keys::generate();
        let host = format!("02{}", "c".repeat(64));
        let secret = "a".repeat(48);
        let pin = crate::haps::manifest_hash(&"ab".repeat(32)).unwrap();
        let path = format!("{}/star-catch", keys.public_key().to_bech32().unwrap());
        let query = format!("?game={path}");
        let announce = |status: &str, access: &str, count: &str, game: &str, secret: &str| {
            signed(
                &keys,
                30078,
                NOW,
                "",
                &[
                    &["t", SESSION],
                    &["d", &format!("{SESSION}:{host}")],
                    &["peer", &host],
                    &["status", status],
                    &["access", access],
                    &["players", count, "4"],
                    &["game", game],
                    &["secret", secret],
                    &["title", "Star Catch"],
                ],
            )
        };
        let open = announce("open", "open", "1", &query, &secret);
        let (_, row) = session(&open, NOW).unwrap();
        let token = crate::address::encode_join_token(&host, &secret).unwrap();
        assert_eq!(row.url, format!("{ORIGIN}{path}/play#join={token}"));
        let parsed = Address::parse(&row.url).unwrap();
        assert_eq!(parsed.path(), path);
        assert_eq!(parsed.pin, None);
        assert_eq!(parsed.session, Some(format!("#join={token}")));
        assert!(session(&open, NOW + 150).is_none());
        for invalid in [
            announce("ended", "open", "1", &query, &secret),
            announce("open", "link", "1", &query, &secret),
            announce("open", "open", "4", &query, &secret),
            announce(
                "open",
                "open",
                "1",
                &format!("{query}&nhash={pin}"),
                &secret,
            ),
            announce(
                "open",
                "open",
                "1",
                &format!("{query}&relay=wss://example.org"),
                &secret,
            ),
            announce(
                "open",
                "open",
                "1",
                &query,
                &format!("{secret}&nhash={pin}"),
            ),
        ] {
            assert!(session(&invalid, NOW).is_none());
        }
    }

    #[test]
    fn chat_is_scoped_to_announced_live_streams_and_visible_messages() {
        let keys = Keys::generate();
        let id = format!("03{}", "b".repeat(64));
        let broadcast = |status: &str| {
            signed(
                &keys,
                30311,
                NOW,
                "",
                &[
                    &["d", &id],
                    &["t", GAMES],
                    &["status", status],
                    &["title", "Star Catch · Iris Games"],
                    &["r", "https://example.org"],
                ],
            )
        };
        let live = broadcast("live");
        let (room, row) = stream(&live, NOW).unwrap();
        let url = format!(
            "{ORIGIN}#watch={}.{id}",
            keys.public_key().to_bech32().unwrap()
        );
        assert_eq!(row.url, url);
        assert_eq!(row.title, "Star Catch");
        assert!(stream(&live, NOW + LIVE_TTL).is_none());

        let uuid_id = "6dfa2dee-1c45-44bc-9ae0-e4017c328cdf";
        let uuid_live = signed(
            &keys,
            30311,
            NOW,
            "",
            &[
                &["d", uuid_id],
                &["t", GAMES],
                &["status", "live"],
                &["title", "Star Catch · Iris Games"],
                &["streaming", "https://games.iris.to/live/x/y/index.m3u8"],
            ],
        );
        let (uuid_room, uuid_row) = stream(&uuid_live, NOW).unwrap();
        assert_eq!(
            uuid_room,
            format!("30311:{}:{uuid_id}", keys.public_key().to_hex())
        );
        assert_eq!(
            uuid_row.url,
            format!(
                "{ORIGIN}#watch={}.{uuid_id}",
                keys.public_key().to_bech32().unwrap()
            )
        );
        let latest = latest(vec![live, broadcast("ended")], 30311, NOW);
        assert!(latest.iter().all(|e| stream(e, NOW).is_none()));
        assert!(chat_filter(&BTreeMap::new(), NOW).is_none());

        let rooms = BTreeMap::from([(room.clone(), row)]);
        let filter = chat_filter(&rooms, NOW).unwrap();
        let msg = signed(
            &keys,
            CHAT,
            NOW,
            "Great\njump!",
            &[&["a", &room], &["expiration", "1800000010"]],
        );
        let reaction = |id: &str, content: &str| {
            signed(
                &keys,
                REACTION,
                NOW,
                content,
                &[
                    &["a", &room],
                    &["e", id],
                    &["k", "1311"],
                    &["p", &keys.public_key().to_hex()],
                ],
            )
        };
        let id = msg.id.to_hex();
        let vote = reaction(&id, "+");
        let unrelated = signed(
            &keys,
            CHAT,
            NOW,
            "other stream",
            &[&["a", "30311:elsewhere"]],
        );
        let private = signed(&keys, 1059, NOW, "gift wrap", &[&["a", &room]]);
        assert!(filter.match_event(&msg, Default::default()));
        assert!(filter.match_event(&vote, Default::default()));
        assert!(!filter.match_event(&unrelated, Default::default()));
        assert!(!filter.match_event(&private, Default::default()));
        let rows = chat(
            &rooms,
            &[
                vote,
                reaction(&id, "❤️"),
                reaction(&id, "other"),
                reaction(&"0".repeat(64), "👏"),
                unrelated,
                private,
                msg,
            ],
            NOW,
        );
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].detail, "Great jump!");
        assert_eq!(rows[1].detail, "❤️ · Great jump!");
        assert!(
            rows.iter()
                .all(|row| row.url == url && row.expires == NOW + 10)
        );
    }

    #[test]
    fn sessions_rank_graph_games_then_hosts_then_start_times() {
        let vectors: Value =
            serde_json::from_str(include_str!("../../tests/parity-vectors.json")).unwrap();
        let wire = &vectors["sessionWire"];
        let peer = wire["peer"].as_str().unwrap();
        let viewer = Keys::generate();
        let followed = Keys::generate().public_key();
        let outside = Keys::generate().public_key();
        let follows = signed(&viewer, 3, NOW, "", &[&["p", &followed.to_hex()]]);
        let cases = vectors["sessionOrder"].as_array().unwrap();
        let events: Vec<_> = cases
            .iter()
            .map(|case| {
                let author = if case["inGraph"] == true {
                    followed
                } else {
                    outside
                };
                let game = format!("?game={}/game", author.to_bech32().unwrap());
                let d = format!("{SESSION}:{peer}");
                let starts = (NOW - case["startedAgo"].as_u64().unwrap()).to_string();
                let tags: &[&[&str]] = &[
                    &["t", SESSION],
                    &["d", &d],
                    &["peer", peer],
                    &["status", "open"],
                    &["access", "open"],
                    &["players", "1", "4"],
                    &["game", &game],
                    &["secret", wire["secret"].as_str().unwrap()],
                    &["title", case["title"].as_str().unwrap()],
                    &["starts", &starts],
                ];
                let mut tags = tags.to_vec();
                if case["anonymous"] == true {
                    tags.push(&["anon", "1"]);
                }
                signed(
                    &Keys::generate(),
                    30078,
                    NOW - case["updatedAgo"].as_u64().unwrap(),
                    "",
                    &tags,
                )
            })
            .collect();
        let ranker = SocialRanker::from_events(Some(viewer.public_key()), &[follows]);
        let rows = ranker.rank_sessions(&events, NOW);
        assert_eq!(
            rows.iter().map(|r| r.title.as_str()).collect::<Vec<_>>(),
            cases
                .iter()
                .map(|c| c["title"].as_str().unwrap())
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn sessions_sort_by_social_graph_and_hide_muted_hosts() {
        let viewer = Keys::generate();
        let follow_a = Keys::generate();
        let follow_b = Keys::generate();
        let fof_strong = Keys::generate();
        let fof_weak = Keys::generate();
        let stranger = Keys::generate();
        let anon_host = Keys::generate();
        let muted = Keys::generate();

        let game = format!(
            "?game={}/star-catch",
            viewer.public_key().to_bech32().unwrap()
        );
        let make_session = |keys: &Keys, ch: char, title: &str, at: u64, anon: bool| {
            let peer_id = format!("02{}", ch.to_string().repeat(64));
            let d = format!("{SESSION}:{peer_id}");
            let secret = "a".repeat(48);
            let mut tags: Vec<Vec<String>> = vec![
                vec!["t".into(), SESSION.into()],
                vec!["d".into(), d],
                vec!["peer".into(), peer_id],
                vec!["status".into(), "open".into()],
                vec!["access".into(), "open".into()],
                vec!["players".into(), "1".into(), "4".into()],
                vec!["game".into(), game.clone()],
                vec!["secret".into(), secret],
                vec!["title".into(), title.into()],
            ];
            if anon {
                tags.push(vec!["anon".into(), "1".into()]);
            }
            EventBuilder::new(Kind::from(30078), "")
                .allow_self_tagging()
                .custom_created_at(Timestamp::from_secs(at))
                .tags(tags.into_iter().map(|t| Tag::parse(t).unwrap()))
                .sign_with_keys(keys)
                .unwrap()
        };

        let follow_a_hex = follow_a.public_key().to_hex();
        let follow_b_hex = follow_b.public_key().to_hex();
        let fof_strong_hex = fof_strong.public_key().to_hex();
        let fof_weak_hex = fof_weak.public_key().to_hex();
        let muted_hex = muted.public_key().to_hex();

        let graph_events = vec![
            signed(
                &viewer,
                3,
                NOW,
                "",
                &[&["p", &follow_a_hex], &["p", &follow_b_hex]],
            ),
            signed(&viewer, 10000, NOW, "", &[&["p", &muted_hex]]),
            signed(
                &follow_a,
                3,
                NOW,
                "",
                &[&["p", &fof_strong_hex], &["p", &fof_weak_hex]],
            ),
            signed(&follow_b, 3, NOW, "", &[&["p", &fof_strong_hex]]),
        ];

        // Give lower-trust hosts newer timestamps so sorting must come from social graph.
        let sessions = latest(
            vec![
                make_session(&anon_host, '1', "Anon Newest", NOW - 1, true),
                make_session(&stranger, '2', "Stranger", NOW - 2, false),
                make_session(&muted, '3', "Muted Host", NOW - 3, false),
                make_session(&fof_weak, '4', "FoF Weak", NOW - 4, false),
                make_session(&fof_strong, '5', "FoF Strong", NOW - 5, false),
                make_session(&follow_a, '6', "Direct Follow", NOW - 6, false),
                make_session(&viewer, '7', "Self Host", NOW - 7, false),
            ],
            30078,
            NOW,
        );

        let ranker = SocialRanker::from_events(Some(viewer.public_key()), &graph_events);
        let rows = ranker.rank_sessions(&sessions, NOW);
        assert_eq!(rows[0].host_pubkey, Some(viewer.public_key().to_hex()));
        assert_eq!(rows[1].host_badge, Some("Following"));
        assert_eq!(rows[1].host_pubkey, Some(follow_a.public_key().to_hex()));
        let guest = rows.last().unwrap();
        assert_eq!(
            guest.host,
            Some(crate::names::fallback(anon_host.public_key()))
        );
        assert!(
            guest.host_key.is_none()
                && guest.host_pubkey.is_none()
                && guest.host_avatar.is_none()
                && guest.host_badge.is_none()
        );
        let titles: Vec<&str> = rows.iter().map(|r| r.title.as_str()).collect();
        assert_eq!(
            titles,
            vec![
                "Self Host",
                "Direct Follow",
                "FoF Strong",
                "FoF Weak",
                "Stranger",
                "Anon Newest",
            ]
        );
    }
}
