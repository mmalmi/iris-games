//! Public, short-lived Iris Games announcements. The store verifies signatures
//! and filters. No relay-provided URL, FIPS endpoint or private room is followed.
use crate::{address::Address, package::label, store::Reader};
use anyhow::Result;
use nostr::{Alphabet, Event, Filter, Kind, SingleLetterTag, Timestamp, nips::nip19::ToBech32};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

const ORIGIN: &str = "https://games.iris.to/";
const GAMES: &str = "iris-games";
const SESSION: &str = "iris-game-session";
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

fn presence(e: &Event, now: u64) -> Option<Row> {
    if tag(e, "d")? != GAMES || e.tags.len() > 16 || !label(&e.content, 80) {
        return None;
    }
    let npub = e.pubkey.to_bech32().ok()?;
    let title = if e.content.eq_ignore_ascii_case("online") {
        "Online".into()
    } else {
        format!("Playing {}", e.content.trim())
    };
    Some(Row {
        kind: "presence",
        title,
        detail: crate::names::fallback(e.pubkey),
        url: format!("{ORIGIN}#/{npub}"),
        expires: expires(e, now, 180)?,
        host: None,
        access: None,
        players: None,
        max_players: None,
    })
}

fn session(e: &Event, now: u64) -> Option<Row> {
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
    if !(32..=64).contains(&secret.len()) || !lower_hex(secret) {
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
    let params = game
        .pin
        .as_ref()
        .map_or_else(String::new, |p| format!("nhash={p}&"));
    let url = format!(
        "{ORIGIN}#/{}/play?{params}join={host}.{secret}",
        game.path()
    );
    let host_label = if anonymous {
        "Anonymous host".into()
    } else {
        crate::names::fallback(e.pubkey)
    };
    Some(Row {
        kind: "session",
        title: title.into(),
        detail: format!("{access} · {players}/{capacity} players"),
        url,
        expires: expires(e, now, 150)?,
        host: Some(host_label),
        access: Some(access),
        players: Some(players),
        max_players: Some(capacity),
    })
}

fn stream(e: &Event, now: u64) -> Option<(String, Row)> {
    let id = tag(e, "d")?;
    if !peer(id)
        || e.tags.len() > 20
        || !e.content.is_empty()
        || !topic(e, GAMES)
        || tag(e, "status")? != "live"
    {
        return None;
    }
    let host = e.pubkey.to_hex();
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
            url: format!("{ORIGIN}#watch={host}.{id}"),
            expires: expires(e, now, LIVE_TTL)?,
            host: None,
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

pub async fn load(r: &Reader) -> Result<Value> {
    let now = Timestamp::now().as_secs();
    let recent = |kind: u16, ttl| {
        Filter::new()
            .kind(Kind::from(kind))
            .since(Timestamp::from_secs(now.saturating_sub(ttl)))
            .limit(40)
    };
    let (sessions, live, players) = tokio::join!(
        r.query(recent(30078, 180).hashtag(SESSION)),
        r.query(recent(30311, LIVE_TTL).hashtag(GAMES)),
        r.query(recent(30315, 180).identifier(GAMES)),
    );
    let now = Timestamp::now().as_secs();
    let mut activity: Vec<_> = latest(sessions, 30078, now)
        .iter()
        .filter_map(|e| session(e, now))
        .take(20)
        .collect();
    let streams: BTreeMap<_, _> = latest(live, 30311, now)
        .iter()
        .filter_map(|e| stream(e, now))
        .take(12)
        .collect();
    let messages = if let Some(filter) = chat_filter(&streams, now) {
        chat(&streams, &r.query(filter).await, now)
    } else {
        Vec::new()
    };
    activity.extend(streams.into_values());
    activity.extend(
        latest(players, 30315, now)
            .iter()
            .filter_map(|e| presence(e, now))
            .take(20),
    );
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
    fn presence_ignores_external_links_and_honors_clears_and_expiry() {
        let keys = Keys::generate();
        let base: &[&[&str]] = &[
            &["d", GAMES],
            &["r", "https://example.org"],
            &["fips", "peer"],
        ];
        let playing = signed(&keys, 30315, NOW - 1, "Star Catch", base);
        let row = presence(&playing, NOW).unwrap();
        assert_eq!(row.title, "Playing Star Catch");
        assert_eq!(
            row.url,
            format!("{ORIGIN}#/{}", keys.public_key().to_bech32().unwrap())
        );
        assert!(presence(&playing, NOW + 179).is_none());
        let cleared = signed(&keys, 30315, NOW, "", base);
        let current = latest(vec![cleared, playing], 30315, NOW);
        assert!(current.iter().all(|e| presence(e, NOW).is_none()));
        for invalid in [
            signed(&keys, 30315, NOW + 61, "Online", base),
            signed(&keys, 30315, NOW, "Online", &[&["d", "elsewhere"]]),
            signed(
                &keys,
                30315,
                NOW,
                "Online",
                &[&["d", GAMES], &["expiration", "1"]],
            ),
            signed(
                &keys,
                30315,
                NOW,
                "Online",
                &[
                    &["d", GAMES],
                    &["expiration", "1800000020"],
                    &["expiration", "1800000020"],
                ],
            ),
            signed(&keys, 30315, NOW, "bad\u{202e}name", base),
        ] {
            assert!(presence(&invalid, NOW).is_none());
        }
    }

    #[test]
    fn sessions_keep_the_pin_and_only_the_explicit_public_join_fragment() {
        let keys = Keys::generate();
        let host = format!("02{}", "c".repeat(64));
        let secret = "a".repeat(48);
        let pin = crate::haps::manifest_hash(&"ab".repeat(32)).unwrap();
        let path = format!("{}/star-catch", keys.public_key().to_bech32().unwrap());
        let query = format!("?game={path}&nhash={pin}");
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
        let row = session(&open, NOW).unwrap();
        assert_eq!(
            row.url,
            format!("{ORIGIN}#/{path}/play?nhash={pin}&join={host}.{secret}")
        );
        let parsed = Address::parse(&row.url).unwrap();
        assert_eq!(parsed.pin, Some(pin.clone()));
        assert!(session(&open, NOW + 150).is_none());
        for invalid in [
            announce("ended", "open", "1", &query, &secret),
            announce("open", "link", "1", &query, &secret),
            announce("open", "open", "4", &query, &secret),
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
                &format!("?game={path}"),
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
        let url = format!("{ORIGIN}#watch={}.{id}", keys.public_key().to_hex());
        assert_eq!(row.url, url);
        assert_eq!(row.title, "Star Catch");
        assert!(stream(&live, NOW + LIVE_TTL).is_none());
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
}
