//! One public-only cache per installation. The same admission rules apply to
//! incoming FIPS events, durable replay and results loaded back from disk.
use async_trait::async_trait;
use nostr::{Alphabet, Event, Filter, Kind, SingleLetterTag, Timestamp};
use nostr_pubsub::{
    EventBus, EventPolicyContext, EventRetentionPolicy, EventSource, FileEventBus, PolicyDecision,
    PubsubPolicy, QueryOptions, RetainedEvents, SourcePolicyContext, retained_event_is_current,
};
use std::path::Path;
use std::sync::Arc;

const MAX_RETAINED: usize = 192;
const MAX_SEEDED_BYTES: usize = 16 * 1024;
pub(super) const MAX_FRAME: usize = 48 * 1024;
pub(super) const MAX_RESULTS: usize = 80;
const INDEX_AUTHOR: &str = "2431b9cfad1ed9d0e5fb6204931784fab5eb7e77110e29c07a243e772cd34041";

pub(super) async fn open(root: &Path) -> nostr_pubsub::Result<Arc<FileEventBus>> {
    let filters = vec![
        Filter::new().kind(Kind::from(32267)).hashtag("iris-game"),
        Filter::new().kind(Kind::from(30311)).hashtag("iris-games"),
        Filter::new()
            .kind(Kind::from(30078))
            .hashtag("iris-game-session"),
        Filter::new()
            .kind(Kind::from(30064))
            .identifier("nostr-event-index"),
        Filter::new().kinds([0, 3, 7, 1311, 10000, 10063].map(Kind::from)),
    ];
    let policy = EventRetentionPolicy::new(MAX_RETAINED, filters);
    FileEventBus::open(root.join("public-v1.json"), policy)
        .await
        .map(Arc::new)
}

fn private_id(value: &str) -> bool {
    value.starts_with("iris-games/save/v1/") || value.starts_with("crdt:")
}

fn hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn peer(value: &str) -> bool {
    (value.starts_with("02") || value.starts_with("03")) && hex(value, 66)
}

fn uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes[8] == b'-'
        && bytes[13] == b'-'
        && bytes[18] == b'-'
        && bytes[23] == b'-'
        && bytes.iter().enumerate().all(|(i, b)| {
            matches!(i, 8 | 13 | 18 | 23) || (b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
}

fn stream_id(value: &str) -> bool {
    peer(value) || uuid(value)
}

fn stream_address(value: &str) -> bool {
    value
        .strip_prefix("30311:")
        .and_then(|v| v.split_once(':'))
        .is_some_and(|(host, key)| hex(host, 64) && stream_id(key))
}

pub(crate) fn game_address(addr: &str) -> Option<(&str, &str)> {
    let (author, name) = addr.strip_prefix("32267:")?.split_once(':')?;
    (hex(author, 64) && name.len() <= 100 && crate::package::valid_name(name))
        .then_some((author, name))
}

// NIP-25 uses the last matching address, as in parseGameLike on web.
pub(crate) fn game_like_target(event: &Event) -> Option<(&str, &str)> {
    event
        .tags
        .iter()
        .rev()
        .filter(|t| t.as_slice().first().is_some_and(|k| k == "a"))
        .filter_map(|t| t.content())
        .find_map(|addr| game_address(addr).map(|(publisher, _)| (addr, publisher)))
}

fn tag<'a>(event: &'a Event, key: &str) -> Option<&'a str> {
    let mut tags = event
        .tags
        .iter()
        .filter(|t| t.as_slice().first().is_some_and(|s| s == key));
    let value = tags.next()?.content()?;
    tags.next().is_none().then_some(value)
}

fn hashtag(event: &Event, name: &str) -> bool {
    event
        .tags
        .iter()
        .any(|t| t.as_slice().first().is_some_and(|s| s == "t") && t.content() == Some(name))
}

pub(super) fn allowed_filter(filter: &Filter) -> bool {
    let values = |k| filter.generic_tags.get(&SingleLetterTag::lowercase(k));
    let tagged = |k, v: &str| values(k).is_some_and(|t| t.contains(v));
    let authored = filter
        .authors
        .as_ref()
        .is_some_and(|a| !a.is_empty() && a.len() <= 100);
    filter.search.is_none()
        && !values(Alphabet::D).is_some_and(|ds| ds.iter().any(|d| private_id(d)))
        && filter.kinds.as_ref().is_some_and(|kinds| {
            !kinds.is_empty()
                && kinds.iter().all(|kind| match kind.as_u16() {
                    0 | 3 | 10000 | 10063 => authored,
                    5 => {
                        authored
                            && values(Alphabet::E).is_some_and(|ids| {
                                !ids.is_empty()
                                    && ids.len() <= MAX_RESULTS
                                    && ids.iter().all(|id| hex(id, 64))
                            })
                    }
                    7 if values(Alphabet::A).is_none() => {
                        values(Alphabet::K).is_some_and(|k| k.len() == 1 && k.contains("32267"))
                            && filter.limit.is_some_and(|n| n <= MAX_RESULTS)
                    }
                    7 | 1311 => values(Alphabet::A).is_some_and(|a| {
                        !a.is_empty()
                            && a.len() <= MAX_RESULTS
                            && a.iter().all(|addr| {
                                stream_address(addr)
                                    || (kind.as_u16() == 7 && game_address(addr).is_some())
                            })
                    }),
                    30064 => tagged(Alphabet::D, "nostr-event-index"),
                    30078 => tagged(Alphabet::T, "iris-game-session"),
                    30311 => tagged(Alphabet::T, "iris-games"),
                    32267 => authored || tagged(Alphabet::T, "iris-game"),
                    _ => false,
                })
        })
}

pub(super) fn live(filter: &Filter) -> bool {
    filter.kinds.as_ref().is_some_and(|kinds| {
        kinds
            .iter()
            .any(|k| matches!(k.as_u16(), 7 | 1311 | 30078 | 30311))
    })
}

fn admissible(event: &Event, now: u64) -> bool {
    if !retained_event_is_current(event, now)
        || event.created_at.as_secs() > now + 60
        || event.content.len() > 16384
        || event.tags.len() > 100
        || event.tags.iter().any(|t| {
            t.as_slice().first().is_some_and(|n| n == "d") && t.content().is_none_or(private_id)
        })
    {
        return false;
    }
    let age = now.saturating_sub(event.created_at.as_secs());
    let d = tag(event, "d");
    let expires = tag(event, "expiration").and_then(|t| t.parse::<u64>().ok());
    match event.kind.as_u16() {
        0 | 3 | 10063 => true,
        10000 => event.content.is_empty(),
        5 => {
            event.content.len() <= 1024
                && event.tags.iter().any(|t| {
                    t.as_slice().first().is_some_and(|k| k == "e")
                        && t.content().is_some_and(|id| hex(id, 64))
                })
        }
        7 if game_like_target(event).is_some() => {
            event.content.len() <= 64 && event.tags.len() <= 64
        }
        7 | 1311 => {
            age <= 12 * 60
                && tag(event, "a").is_some_and(stream_address)
                && event.content.len() <= 8000
        }
        30064 => d == Some("nostr-event-index") && event.pubkey.to_hex() == INDEX_AUTHOR,
        // A public lobby announcement includes its own published passcode.
        // Never derive an announcement from an invite supplied by a player.
        30078 => {
            age <= 150
                && expires.is_some()
                && hashtag(event, "iris-game-session")
                && tag(event, "peer").is_some_and(|key| {
                    peer(key) && d.and_then(|v| v.strip_prefix("iris-game-session:")) == Some(key)
                })
                && matches!(tag(event, "status"), Some("open" | "ended"))
                && matches!(tag(event, "access"), Some("open" | "follows" | "fof"))
        }
        30311 => {
            age <= 12 * 60
                && d.is_some_and(stream_id)
                && event.content.is_empty()
                && matches!(tag(event, "status"), Some("live" | "ended"))
                && hashtag(event, "iris-games")
        }
        32267 => d.is_some_and(|name| !name.is_empty() && name.len() <= 100),
        _ => false,
    }
}

fn seedable(event: &Event, now: u64) -> bool {
    admissible(event, now)
        // Game reactions and their scoped deletions are checked together on each
        // store load. Never replay a cached like without its possible deletion.
        && event.kind.as_u16() != 5
        && (event.kind.as_u16() != 7 || tag(event, "a").is_some_and(stream_address))
        && (event.kind.as_u16() != 32267 || hashtag(event, "iris-game"))
        && serde_json::to_vec(event).is_ok_and(|bytes| bytes.len() <= MAX_SEEDED_BYTES)
}

pub(super) struct PublicGames;

#[async_trait]
impl PubsubPolicy for PublicGames {
    async fn check_event(
        &self,
        cx: EventPolicyContext<'_>,
    ) -> nostr_pubsub::Result<PolicyDecision> {
        Ok(
            if seedable(cx.event.as_event(), Timestamp::now().as_secs()) {
                PolicyDecision::allow_with_priority(cx.source.kind.default_priority())
            } else {
                PolicyDecision::drop("Outside public game feed")
            },
        )
    }

    async fn check_source(
        &self,
        cx: SourcePolicyContext<'_>,
    ) -> nostr_pubsub::Result<PolicyDecision> {
        Ok(PolicyDecision::allow_with_priority(cx.candidate.priority))
    }
}

pub(super) async fn query_cached(bus: Option<&FileEventBus>, filter: Filter) -> Vec<Event> {
    let Some(bus) = bus else {
        return Vec::new();
    };
    let opts = QueryOptions {
        limit: Some(MAX_RESULTS),
    };
    let Ok(cached) = bus.query(vec![filter.clone()], opts).await else {
        return Vec::new();
    };
    let now = Timestamp::now().as_secs();
    let mut merged =
        RetainedEvents::new(EventRetentionPolicy::new(MAX_RESULTS, vec![filter.clone()])).unwrap();
    merged.restore(
        cached
            .events
            .into_iter()
            .map(|e| e.event.into_event())
            .filter(|e| admissible(e, now)),
        now,
    );
    merged
        .query(&[filter], opts, now)
        .into_iter()
        .map(|verified| verified.into_event())
        .collect()
}

pub(super) async fn merge(
    bus: Option<&FileEventBus>,
    filter: Filter,
    mut events: Vec<Event>,
) -> Vec<Event> {
    let opts = QueryOptions {
        limit: Some(MAX_RESULTS),
    };
    if let Some(bus) = bus
        && let Ok(cached) = bus.query(vec![filter.clone()], opts).await
    {
        events.extend(cached.events.into_iter().map(|e| e.event.into_event()));
    }
    let now = Timestamp::now().as_secs();
    // Verify complete signed bodies and select one NIP-01 winner per coordinate
    // across the relay, FIPS and cache, including lower-ID timestamp ties.
    let mut merged =
        RetainedEvents::new(EventRetentionPolicy::new(MAX_RESULTS, vec![filter.clone()])).unwrap();
    merged.restore(events.into_iter().filter(|e| admissible(e, now)), now);
    let mut result = Vec::new();
    for verified in merged.query(&[filter], opts, now) {
        if let Some(bus) = bus
            && seedable(verified.as_event(), now)
        {
            // FileEventBus writes only on change. A local cache failure must
            // not prevent opening a freshly verified result.
            let _ = bus
                .publish(verified.clone(), EventSource::local_index("games"))
                .await;
        }
        result.push(verified.into_event());
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::{EventBuilder, Keys, Tag};
    use std::fs;

    fn signed(keys: &Keys, kind: u16, tags: &[(&str, &str)], content: &str, time: u64) -> Event {
        EventBuilder::new(Kind::from(kind), content)
            .tags(tags.iter().map(|&(k, v)| Tag::parse([k, v]).unwrap()))
            .custom_created_at(Timestamp::from(time))
            .sign_with_keys(keys)
            .unwrap()
    }

    #[tokio::test]
    async fn durable_listing_reverifies_on_reload_and_uses_nip01_winners() {
        let temp = tempfile::tempdir().unwrap();
        let cache = open(temp.path()).await.unwrap();
        let keys = Keys::generate();
        let filter = Filter::new().kind(Kind::from(32267)).hashtag("iris-game");
        let now = Timestamp::now().as_secs();
        let head =
            |text: &str, at| signed(&keys, 32267, &[("t", "iris-game"), ("d", "game")], text, at);
        let mut latest = [head("alpha", now), head("beta", now)];
        latest.sort_by_key(|e| e.id);
        let mut forged = head("future", now + 1);
        forged.content = "forged".into();
        let older = head("old", now - 1);
        let first = merge(
            Some(&cache),
            filter.clone(),
            vec![older.clone(), latest[1].clone(), forged],
        )
        .await;
        assert_eq!(first, latest[1..]);
        let second = merge(
            Some(&cache),
            filter.clone(),
            vec![latest[0].clone(), older.clone()],
        )
        .await;
        assert_eq!(second, latest[..1]);
        cache.close().await;
        let cache = open(temp.path()).await.unwrap();
        assert_eq!(
            merge(Some(&cache), filter.clone(), vec![older]).await,
            second
        );
        cache.close().await;
        let file = temp.path().join("public-v1.json");
        let mut contents: serde_json::Value =
            serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        contents["events"][0]["content"] = "modified".into();
        fs::write(file, serde_json::to_vec(&contents).unwrap()).unwrap();
        let cache = open(temp.path()).await.unwrap();
        assert!(merge(Some(&cache), filter, vec![]).await.is_empty());
        cache.close().await;
    }

    #[tokio::test]
    async fn game_reactions_are_verified_and_deletions_are_scoped_to_likes() {
        let keys = Keys::generate();
        let now = Timestamp::now().as_secs();
        let address = format!("32267:{}:sky-glider", Keys::generate().public_key());
        let like = signed(
            &keys,
            7,
            &[("k", "32267"), ("a", &address)],
            "+",
            now - 3600,
        );
        let discovery = crate::catalog::recent_game_likes();
        let reactions = Filter::new().kind(Kind::from(7));
        let by_address = reactions
            .clone()
            .custom_tag(SingleLetterTag::lowercase(Alphabet::A), &address);
        assert!(allowed_filter(&discovery));
        assert!(allowed_filter(&by_address));
        assert!(!allowed_filter(&reactions));
        assert!(!allowed_filter(&reactions.custom_tag(
            SingleLetterTag::lowercase(Alphabet::A),
            "32267:bad:../secret"
        )));
        let mut forged = like.clone();
        forged.content = "❤️".to_string();
        for filter in [discovery, by_address] {
            let result = merge(None, filter, vec![like.clone(), forged.clone()]).await;
            assert_eq!(result, [like.clone()]);
        }
        let id = like.id.to_hex();
        let deletion = signed(&keys, 5, &[("e", &id), ("k", "7")], "", now);
        let filter = Filter::new().kind(Kind::from(5)).author(keys.public_key());
        assert!(!allowed_filter(&filter));
        let filter = filter.custom_tag(SingleLetterTag::lowercase(Alphabet::E), id);
        assert!(allowed_filter(&filter));
        assert_eq!(
            merge(None, filter, vec![deletion.clone()]).await,
            [deletion.clone()]
        );
        assert!(!seedable(&deletion, now));
        assert!(!seedable(&like, now));
    }

    #[test]
    fn public_replay_rejects_private_or_expired_events() {
        let keys = Keys::generate();
        let now = Timestamp::now().as_secs();
        let make = |kind, tags: &[(&str, &str)]| signed(&keys, kind, tags, "", now);
        let peer = format!("02{}", keys.public_key());
        let addr = format!("30311:{}:{peer}", keys.public_key());
        let expires = (now + 180).to_string();
        let stream = make(
            30311,
            &[("d", &peer), ("t", "iris-games"), ("status", "live")],
        );
        assert!(seedable(&stream, now));
        assert!(!seedable(&stream, now + 721));
        let session = make(
            30078,
            &[
                ("d", &format!("iris-game-session:{peer}")),
                ("peer", &peer),
                ("t", "iris-game-session"),
                ("status", "open"),
                ("access", "open"),
                ("expiration", &expires),
            ],
        );
        assert!(seedable(&session, now));
        assert!(!seedable(&session, now + 151));
        assert!(seedable(&make(1311, &[("a", &addr)]), now));
        let chats = Filter::new()
            .kinds([7, 1311].map(Kind::from))
            .custom_tag(SingleLetterTag::lowercase(Alphabet::A), &addr);
        assert!(allowed_filter(&chats));
        assert!(!allowed_filter(&chats.kind(Kind::from(1059))));
        for protected in [
            make(1059, &[]),
            make(20078, &[]),
            make(4, &[]),
            make(1311, &[("a", "private")]),
            make(
                30078,
                &[("d", "iris-games/save/v1/a"), ("t", "iris-game-session")],
            ),
            make(30078, &[("d", "crdt:secret")]),
            make(32267, &[("d", "other")]),
            make(30315, &[("d", "p"), ("expiration", &expires)]),
            make(30315, &[("d", "iris-games"), ("expiration", &expires)]),
        ] {
            assert!(!seedable(&protected, now));
        }
    }

    #[tokio::test]
    async fn authenticated_loopback_can_replay_a_signed_public_listing() {
        use crate::store::Peers;
        use fips_core::{
            Config, FipsEndpoint, UdpConfig,
            config::{PeerConfig, TransportInstances},
        };
        use tokio::time::{Duration, timeout};
        let loopback = || {
            let mut cfg = Config::new();
            cfg.node.control.enabled = false;
            cfg.node.strict_client_only = true;
            cfg.node.discovery.local.enabled = false;
            cfg.node.discovery.lan.enabled = false;
            cfg.node.discovery.nostr.enabled = false;
            cfg.transports.udp = TransportInstances::Single(UdpConfig {
                bind_addr: Some("127.0.0.1:0".into()),
                public: Some(false),
                accept_connections: Some(true),
                advertise_on_nostr: Some(false),
                ..Default::default()
            });
            cfg
        };
        let temp = tempfile::tempdir().unwrap();
        let cache = open(temp.path()).await.unwrap();
        let event = signed(
            &Keys::generate(),
            32267,
            &[("d", "game"), ("t", "iris-game")],
            "{}",
            Timestamp::now().as_secs(),
        );
        let filter = Filter::new().kind(Kind::from(32267)).hashtag("iris-game");
        merge(Some(&cache), filter.clone(), vec![event.clone()]).await;
        let host = Arc::new(
            FipsEndpoint::builder()
                .config(loopback())
                .without_system_tun()
                .bind()
                .await
                .unwrap(),
        );
        let mut cfg = loopback();
        let addr = host.bound_udp_listen_addrs().await.unwrap()[0];
        cfg.peers.push(PeerConfig::for_peer_with_address(
            host.identity(),
            "udp",
            addr.to_string(),
        ));
        let server = Peers::bind(host, Some(cache.clone())).await.unwrap();
        assert!(server.pubsub.is_some());
        let guest = Arc::new(
            FipsEndpoint::builder()
                .config(cfg)
                .without_system_tun()
                .bind()
                .await
                .unwrap(),
        );
        let client = Peers::bind(guest, None).await.unwrap();
        let mut sub = client
            .pubsub
            .as_ref()
            .unwrap()
            .subscribe(vec![filter])
            .await
            .unwrap();
        let got = timeout(Duration::from_secs(8), sub.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.event.as_event(), &event);
        sub.close();
        for p in [client, server] {
            p.pubsub.unwrap().shutdown().await;
            p.blobs.shutdown().await.unwrap();
            p.endpoint.shutdown().await.unwrap();
        }
        cache.close().await;
    }
}
