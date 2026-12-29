//! Nostr session announcements (kind 30078), social-graph admission (kind 3),
//! and signed FIPS auth/identity proofs (kind 22242). Wire-compatible with
//! src/sandbox/lobby.ts and src/sandbox/net.ts.
use crate::address::Address;
use anyhow::{Context, Result, bail, ensure};
use futures_util::{SinkExt, StreamExt, stream::FuturesUnordered};
use nostr::{Event, EventBuilder, Filter, Keys, Kind, PublicKey, Tag, Timestamp};
use nostr_pubsub::{EventBus, EventSource, VerifiedEvent};
use nostr_pubsub_fips::FipsPubsubClient;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::time::{Duration, timeout};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::protocol::{Message, WebSocketConfig},
};

pub const AUTH_KIND: u16 = 22242;
pub const AUTH_APP: &str = "iris-games/p2p-auth/v1";
const SESSION_KIND: u16 = 30078;
const SESSION_TAG: &str = "iris-game-session";
const SESSION_EXPIRY_SEC: u64 = 180;
const SESSION_ENDED_EXPIRY_SEC: u64 = 60;
const MAX_RELAY_FRAME: usize = 256 * 1024;
const MAX_FOF_AUTHORS: usize = 48;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Access {
    #[default]
    Link,
    Open,
    Follows,
    Fof,
}

impl Access {
    pub fn parse(value: &str) -> Result<Self> {
        match value.trim() {
            "" | "link" => Ok(Self::Link),
            "open" => Ok(Self::Open),
            "follows" => Ok(Self::Follows),
            "fof" => Ok(Self::Fof),
            _ => bail!("Unknown multiplayer access mode."),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Link => "link",
            Self::Open => "open",
            Self::Follows => "follows",
            Self::Fof => "fof",
        }
    }

    pub fn requires_auth(self) -> bool {
        matches!(self, Self::Follows | Self::Fof)
    }

    pub fn challenge_byte(self) -> u8 {
        match self {
            Self::Follows => 1,
            Self::Fof => 2,
            _ => 0,
        }
    }
}

#[derive(Clone, Debug)]
pub struct HostResumeCredentials {
    pub fips_secret_key: [u8; 32],
    pub room_secret: String,
    pub anon_publisher_secret: Option<[u8; 32]>,
    pub started_at: u64,
}

#[derive(Clone, Debug)]
pub struct HostOptions {
    pub access: Access,
    pub max_players: u16,
    pub title: String,
    pub game_link: Option<String>,
    pub keys: Option<Keys>,
    pub resume: Option<HostResumeCredentials>,
    pub preserve_on_drop: bool,
    pub voice_enabled: bool,
}

impl Default for HostOptions {
    fn default() -> Self {
        Self {
            access: Access::Link,
            max_players: 64,
            title: String::new(),
            game_link: None,
            keys: None,
            resume: None,
            preserve_on_drop: false,
            voice_enabled: true,
        }
    }
}

#[derive(Clone, Debug)]
pub struct JoinOptions {
    pub keys: Option<Keys>,
    pub game_link: Option<String>,
    pub voice_enabled: bool,
    pub host_config: Option<Vec<u8>>,
}

impl Default for JoinOptions {
    fn default() -> Self {
        Self {
            keys: None,
            game_link: None,
            voice_enabled: true,
            host_config: None,
        }
    }
}

impl JoinOptions {
    pub fn for_settings(settings: &crate::settings::Settings) -> Self {
        let keys = match settings.signing_keys() {
            Ok(keys) => keys,
            Err(e) => {
                eprintln!("iris-games: signing_keys unavailable for session: {e}");
                None
            }
        };
        Self {
            keys,
            game_link: None,
            voice_enabled: settings.prefs.voice_listen || settings.prefs.voice_speak,
            host_config: None,
        }
    }
}

pub(crate) fn single_tag<'a>(event: &'a Event, key: &str) -> Option<&'a str> {
    let mut hits = event
        .tags
        .iter()
        .map(|t| t.as_slice())
        .filter(|t| t.first().is_some_and(|k| k == key));
    let first = hits.next()?;
    if hits.next().is_some() {
        return None;
    }
    first.get(1).map(String::as_str)
}

fn clean_title(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|c| {
            if c.is_control()
                || matches!(
                    c,
                    '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{200E}' | '\u{200F}'
                )
            {
                ' '
            } else {
                c
            }
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let truncated: String = collapsed.chars().take(80).collect();
    if truncated.is_empty() {
        "Iris Game".into()
    } else {
        truncated
    }
}

pub fn sign_auth_proof(
    keys: &Keys,
    nonce: &str,
    host_addr: &str,
    local_addr: &str,
) -> Result<Vec<u8>> {
    let event = EventBuilder::new(Kind::from(AUTH_KIND), "")
        .tags([
            Tag::parse(["challenge", nonce])?,
            Tag::parse(["host", host_addr])?,
            Tag::parse(["peer", local_addr])?,
            Tag::parse(["app", AUTH_APP])?,
        ])
        .sign_with_keys(keys)?;
    Ok(serde_json::to_vec(&event)?)
}

pub fn verify_auth_proof(
    body: &[u8],
    expected_nonce: &str,
    host_addr: &str,
    peer_addr: &str,
) -> Result<String> {
    ensure!(
        !body.is_empty() && body.len() <= 2048,
        "Invalid authentication proof."
    );
    let event: Event = serde_json::from_slice(body).context("Invalid authentication proof.")?;
    let now = Timestamp::now().as_secs();
    ensure!(
        event.kind == Kind::from(AUTH_KIND)
            && event.content.is_empty()
            && event.tags.len() <= 8
            && now.abs_diff(event.created_at.as_secs()) <= 180
            && single_tag(&event, "challenge") == Some(expected_nonce)
            && single_tag(&event, "host") == Some(host_addr)
            && single_tag(&event, "peer") == Some(peer_addr)
            && single_tag(&event, "app") == Some(AUTH_APP)
            && event.verify().is_ok(),
        "Could not verify sign-in."
    );
    Ok(event.pubkey.to_hex())
}

pub fn sign_identity_proof(
    keys: &Keys,
    room_tag_hex: &str,
    role: &str,
    local_addr: &str,
    host_addr: Option<&str>,
) -> Result<Event> {
    let mut tags = vec![
        Tag::parse(["app", AUTH_APP])?,
        Tag::parse(["room", room_tag_hex])?,
        Tag::parse(["role", role])?,
        Tag::parse(["peer", local_addr])?,
    ];
    if let Some(host) = host_addr {
        tags.push(Tag::parse(["host", host])?);
    }
    Ok(EventBuilder::new(Kind::from(AUTH_KIND), "")
        .tags(tags)
        .sign_with_keys(keys)?)
}

pub fn encode_peer_proof(peer_id: u16, event: &Event) -> Result<Vec<u8>> {
    let json = serde_json::to_vec(event)?;
    let mut out = Vec::with_capacity(2 + json.len());
    out.extend_from_slice(&peer_id.to_le_bytes());
    out.extend_from_slice(&json);
    Ok(out)
}

pub fn decode_peer_proof(
    body: &[u8],
    room_tag_hex: &str,
    expected_role: &str,
    expected_peer_addr: Option<&str>,
    expected_host_addr: Option<&str>,
) -> Option<(u16, String, Event)> {
    if !(4..=2050).contains(&body.len()) {
        return None;
    }
    let peer_id = u16::from_le_bytes([body[0], body[1]]);
    let event: Event = serde_json::from_slice(&body[2..]).ok()?;
    let now = Timestamp::now().as_secs();
    let ok = event.kind == Kind::from(AUTH_KIND)
        && event.content.is_empty()
        && event.tags.len() <= 8
        && now.abs_diff(event.created_at.as_secs()) <= 3600
        && single_tag(&event, "app") == Some(AUTH_APP)
        && single_tag(&event, "room") == Some(room_tag_hex)
        && single_tag(&event, "role") == Some(expected_role)
        && expected_peer_addr.is_none_or(|p| single_tag(&event, "peer") == Some(p))
        && expected_host_addr.is_none_or(|h| single_tag(&event, "host") == Some(h))
        && event.verify().is_ok();
    ok.then(|| (peer_id, event.pubkey.to_hex(), event))
}

#[derive(Clone, Debug)]
pub struct AllowedPeers {
    host: String,
    access: Access,
    direct: HashSet<String>,
    fof: HashSet<String>,
}

impl AllowedPeers {
    pub fn check(&self, guest_pubkey: &str) -> Result<(), &'static str> {
        if guest_pubkey == self.host || self.direct.contains(guest_pubkey) {
            return Ok(());
        }
        if self.access == Access::Fof && self.fof.contains(guest_pubkey) {
            return Ok(());
        }
        Err(match self.access {
            Access::Follows => "Only people the host follows can join this session.",
            Access::Fof => "Only friends of friends can join this session.",
            _ => "Access denied.",
        })
    }

    pub async fn load(host: PublicKey, access: Access) -> Self {
        let host_hex = host.to_hex();
        let mut direct = HashSet::new();
        let mut fof = HashSet::new();
        let first = query_contact_lists(&[host]).await;
        if let Some(ev) = first.get(&host_hex) {
            for pk in extract_follows(ev) {
                direct.insert(pk);
            }
        }
        if access == Access::Fof && !direct.is_empty() {
            let batch: Vec<PublicKey> = direct
                .iter()
                .filter_map(|hex| PublicKey::from_hex(hex).ok())
                .take(MAX_FOF_AUTHORS)
                .collect();
            if !batch.is_empty() {
                let second = query_contact_lists(&batch).await;
                for ev in second.values() {
                    for pk in extract_follows(ev) {
                        fof.insert(pk);
                    }
                }
            }
        }
        Self {
            host: host_hex,
            access,
            direct,
            fof,
        }
    }
}

pub(crate) fn extract_follows(event: &Event) -> Vec<String> {
    let mut out = Vec::new();
    for tag in event.tags.iter().take(4000) {
        let slice = tag.as_slice();
        if slice.first().is_some_and(|k| k == "p")
            && let Some(pk) = slice.get(1)
            && pk.len() == 64
            && pk
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            out.push(pk.clone());
        }
    }
    out
}

pub(crate) async fn query_social_lists(authors: &[PublicKey], kinds: &[u16]) -> Vec<Event> {
    let mut winners: HashMap<(String, u16), Event> = HashMap::new();
    if authors.is_empty() || kinds.is_empty() {
        return Vec::new();
    }
    let kind_set: HashSet<u16> = kinds.iter().copied().collect();
    let filter = Filter::new()
        .kinds(kinds.iter().map(|&k| Kind::from(k)))
        .authors(authors.to_vec())
        .limit((authors.len() * kinds.len() * 4).clamp(4, 128));
    let mut tasks = FuturesUnordered::new();
    let max_per_relay = (authors.len() * kinds.len() * 4 + 4).min(128);
    for url in crate::store::relays(false) {
        tasks.push(query_relay_events(url, &filter, max_per_relay));
    }
    let allowed_authors: HashSet<String> = authors.iter().map(PublicKey::to_hex).collect();
    while let Some(events) = tasks.next().await {
        for ev in events {
            let author = ev.pubkey.to_hex();
            let kind = ev.kind.as_u16();
            if !kind_set.contains(&kind)
                || !allowed_authors.contains(&author)
                || ev.tags.len() > 4096
                || ev.content.len() > 65_536
                || ev.verify().is_err()
            {
                continue;
            }
            let key = (author, kind);
            let replace = winners.get(&key).is_none_or(|prev| {
                ev.created_at > prev.created_at
                    || (ev.created_at == prev.created_at && ev.id < prev.id)
            });
            if replace {
                winners.insert(key, ev);
            }
        }
    }
    winners.into_values().collect()
}

pub(crate) async fn query_presence_channels(channel_pks: &[PublicKey]) -> Vec<Event> {
    if channel_pks.is_empty() {
        return Vec::new();
    }
    let filter = Filter::new()
        .kind(Kind::from(30315))
        .authors(channel_pks.to_vec())
        .identifier("p")
        .limit((channel_pks.len() * 2).clamp(4, 128));
    let allowed: HashSet<String> = channel_pks.iter().map(PublicKey::to_hex).collect();
    let mut tasks = FuturesUnordered::new();
    let max_per_relay = (channel_pks.len() * 2 + 4).min(128);
    for url in crate::store::relays(false) {
        tasks.push(query_relay_events(url, &filter, max_per_relay));
    }
    let mut winners: HashMap<String, Event> = HashMap::new();
    while let Some(events) = tasks.next().await {
        for ev in events {
            let author = ev.pubkey.to_hex();
            if ev.kind.as_u16() != 30315
                || !allowed.contains(&author)
                || single_tag(&ev, "d") != Some("p")
                || ev.tags.len() > 8
                || ev.content.len() > 4096
                || ev.verify().is_err()
            {
                continue;
            }
            let replace = winners.get(&author).is_none_or(|prev| {
                ev.created_at > prev.created_at
                    || (ev.created_at == prev.created_at && ev.id < prev.id)
            });
            if replace {
                winners.insert(author, ev);
            }
        }
    }
    winners.into_values().collect()
}

pub(crate) async fn query_friend_wraps(recipient: PublicKey, since_sec: u64) -> Vec<Event> {
    let filter = Filter::new()
        .kind(Kind::from(1059))
        .pubkey(recipient)
        .since(Timestamp::from_secs(since_sec))
        .limit(128);
    let mut tasks = FuturesUnordered::new();
    for url in crate::store::relays(false) {
        tasks.push(query_relay_events(url, &filter, 128));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    while let Some(events) = tasks.next().await {
        for ev in events {
            if ev.kind.as_u16() != 1059
                || ev.tags.len() > 8
                || ev.content.is_empty()
                || ev.content.len() > 16_384
                || !seen.insert(ev.id)
                || ev.verify().is_err()
            {
                continue;
            }
            out.push(ev);
            if out.len() >= 128 {
                return out;
            }
        }
    }
    out
}

async fn query_contact_lists(authors: &[PublicKey]) -> HashMap<String, Event> {
    query_social_lists(authors, &[3])
        .await
        .into_iter()
        .map(|ev| (ev.pubkey.to_hex(), ev))
        .collect()
}

async fn query_relay_events(url: &str, filter: &Filter, max_events: usize) -> Vec<Event> {
    let mut out = Vec::new();
    let _ = timeout(Duration::from_millis(3800), async {
        let cfg = WebSocketConfig::default()
            .max_message_size(Some(MAX_RELAY_FRAME))
            .max_frame_size(Some(MAX_RELAY_FRAME));
        let Ok((mut ws, _)) = connect_async_with_config(url, Some(cfg), false).await else {
            return;
        };
        let req = json!(["REQ", "iris-auth", filter]);
        if ws
            .send(Message::Text(req.to_string().into()))
            .await
            .is_err()
        {
            return;
        }
        let max_frames = (max_events * 4 + 32).min(512);
        for _ in 0..max_frames {
            let Some(Ok(msg)) = ws.next().await else {
                break;
            };
            let Message::Text(text) = msg else { continue };
            let Ok(mut row) = serde_json::from_str::<serde_json::Value>(&text) else {
                continue;
            };
            if row.get(1) != Some(&json!("iris-auth")) {
                continue;
            }
            if row.get(0) == Some(&json!("EOSE")) {
                break;
            }
            if row.get(0) == Some(&json!("EVENT"))
                && let Some(val) = row.get_mut(2)
                && let Ok(ev) = serde_json::from_value::<Event>(val.take())
            {
                out.push(ev);
                if out.len() >= max_events {
                    break;
                }
            }
        }
        let _ = ws.close(None).await;
    })
    .await;
    out
}

#[derive(Clone)]
pub struct Publisher {
    pub(super) peers: Option<Arc<FipsPubsubClient>>,
    pub(super) installed: Option<(std::path::PathBuf, String)>,
    keys: Keys,
    anonymous: bool,
    access: Access,
    title: String,
    pub(super) game_key: String,
    game_query: String,
    peer: String,
    secret: String,
    started_at: u64,
}

impl Publisher {
    pub fn new(options: &HostOptions, peer: String, secret: String) -> Result<Option<Self>> {
        if options.access == Access::Link {
            return Ok(None);
        }
        let (keys, anonymous) = match &options.keys {
            Some(k) => (k.clone(), false),
            None => {
                ensure!(
                    options.access == Access::Open,
                    "Sign in in Settings to host a follows or friends-of-friends session."
                );
                let reused = options
                    .resume
                    .as_ref()
                    .and_then(|r| r.anon_publisher_secret)
                    .and_then(|bytes| nostr::SecretKey::from_slice(&bytes).ok())
                    .map(Keys::new);
                (reused.unwrap_or_else(Keys::generate), true)
            }
        };
        let Some(link) = options.game_link.as_deref().filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        let normalized = crate::address::normalize_stored_link(link);
        let Ok(addr) = Address::parse(normalized.as_deref().unwrap_or(link)) else {
            return Ok(None);
        };
        let (Some(author), Some(name)) = (addr.author, addr.name.as_deref()) else {
            return Ok(None);
        };
        let game_key = format!("{}/{name}", author.to_hex());
        let game_query = format!("?game={}", addr.path());
        let started_at = options
            .resume
            .as_ref()
            .map(|r| r.started_at)
            .filter(|&ts| ts > 0)
            .unwrap_or_else(|| Timestamp::now().as_secs());
        Ok(Some(Self {
            peers: None,
            installed: None,
            keys,
            anonymous,
            access: options.access,
            title: clean_title(&options.title),
            game_key,
            game_query,
            peer,
            secret,
            started_at,
        }))
    }

    pub fn anon_secret_hex(&self) -> Option<String> {
        self.anonymous
            .then(|| self.keys.secret_key().to_secret_hex())
    }

    pub fn started_at(&self) -> u64 {
        self.started_at
    }

    pub fn build_event(
        &self,
        players: u16,
        max_players: u16,
        ended: bool,
        now: u64,
    ) -> Result<Event> {
        let max_p = max_players.clamp(2, 64);
        let cur_p = players.clamp(1, max_p);
        let expiry = now
            + if ended {
                SESSION_ENDED_EXPIRY_SEC
            } else {
                SESSION_EXPIRY_SEC
            };
        let mut tags = vec![
            Tag::parse(["d", &format!("{SESSION_TAG}:{}", self.peer)])?,
            Tag::parse(["t", SESSION_TAG])?,
            Tag::parse(["t", &format!("iris-game:{}", self.game_key)])?,
            Tag::parse(["title", &self.title])?,
            Tag::parse(["status", if ended { "ended" } else { "open" }])?,
            Tag::parse(["access", self.access.as_str()])?,
            Tag::parse(["players", &cur_p.to_string(), &max_p.to_string()])?,
            Tag::parse(["game", &self.game_query])?,
            Tag::parse(["peer", &self.peer])?,
            Tag::parse(["secret", &self.secret])?,
            Tag::parse(["starts", &self.started_at.to_string()])?,
            Tag::parse(["expiration", &expiry.to_string()])?,
        ];
        if self.anonymous {
            tags.push(Tag::parse(["anon", "1"])?);
        }
        Ok(EventBuilder::new(Kind::from(SESSION_KIND), "")
            .tags(tags)
            .custom_created_at(Timestamp::from(now))
            .sign_with_keys(&self.keys)?)
    }

    pub async fn publish(&self, players: u16, max_players: u16, ended: bool) -> bool {
        let now = Timestamp::now().as_secs();
        let Ok(event) = self.build_event(players, max_players, ended, now) else {
            return false;
        };
        if let Some(peers) = &self.peers
            && let Ok(verified) = VerifiedEvent::try_from(event.clone())
        {
            // Publish before waiting for relays. Keep only the current listing
            // in memory for peers whose subscription arrives after this heartbeat.
            let _ = peers
                .publish(verified, EventSource::local_index("games"))
                .await;
        }
        publish_event_to_relays(&event).await
    }
}

pub(crate) async fn publish_event_to_relays(event: &Event) -> bool {
    let payload = json!(["EVENT", event]).to_string();
    let id = event.id.to_hex();
    let mut tasks = FuturesUnordered::new();
    for url in crate::store::relays(false) {
        tasks.push(publish_one(url, payload.clone(), id.clone()));
    }
    let mut accepted = false;
    while let Some(ok) = tasks.next().await {
        if ok {
            accepted = true;
        }
    }
    accepted
}

async fn publish_one(url: &str, payload: String, event_id: String) -> bool {
    timeout(Duration::from_millis(3000), async {
        let cfg = WebSocketConfig::default()
            .max_message_size(Some(64 * 1024))
            .max_frame_size(Some(64 * 1024));
        let Ok((mut ws, _)) = connect_async_with_config(url, Some(cfg), false).await else {
            return false;
        };
        if ws.send(Message::Text(payload.into())).await.is_err() {
            return false;
        }
        let mut accepted = false;
        for _ in 0..8 {
            let Some(Ok(msg)) = ws.next().await else {
                break;
            };
            let Message::Text(text) = msg else { continue };
            let Ok(row) = serde_json::from_str::<serde_json::Value>(&text) else {
                continue;
            };
            if row.get(0) == Some(&json!("OK")) && row.get(1) == Some(&json!(event_id)) {
                accepted = row.get(2) == Some(&json!(true));
                break;
            }
        }
        let _ = ws.close(None).await;
        accepted
    })
    .await
    .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::nips::nip19::ToBech32;

    #[test]
    fn auth_proof_roundtrip_and_tamper_checks() {
        let keys = Keys::generate();
        let nonce = "a".repeat(64);
        let host = "b".repeat(64);
        let peer = "c".repeat(64);
        let bytes = sign_auth_proof(&keys, &nonce, &host, &peer).unwrap();
        assert_eq!(
            verify_auth_proof(&bytes, &nonce, &host, &peer).unwrap(),
            keys.public_key().to_hex()
        );
        assert!(verify_auth_proof(&bytes, &"d".repeat(64), &host, &peer).is_err());
        assert!(verify_auth_proof(&bytes, &nonce, &"e".repeat(64), &peer).is_err());
        assert!(verify_auth_proof(&bytes, &nonce, &host, &"f".repeat(64)).is_err());
    }

    #[test]
    fn identity_proof_roundtrip_for_host_and_peer() {
        let keys = Keys::generate();
        let room = "1".repeat(32);
        let local = "2".repeat(64);
        let host = "3".repeat(64);
        let ev = sign_identity_proof(&keys, &room, "peer", &local, Some(&host)).unwrap();
        let pkt = encode_peer_proof(7, &ev).unwrap();
        let (pid, pk, _) =
            decode_peer_proof(&pkt, &room, "peer", Some(&local), Some(&host)).unwrap();
        assert_eq!(pid, 7);
        assert_eq!(pk, keys.public_key().to_hex());
        assert!(decode_peer_proof(&pkt, &room, "host", Some(&local), None).is_none());
    }

    #[test]
    fn allowed_peers_enforces_follows_and_fof() {
        let set = AllowedPeers {
            host: "h".repeat(64),
            access: Access::Follows,
            direct: HashSet::from(["d".repeat(64)]),
            fof: HashSet::from(["f".repeat(64)]),
        };
        assert!(set.check(&"h".repeat(64)).is_ok());
        assert!(set.check(&"d".repeat(64)).is_ok());
        assert!(set.check(&"f".repeat(64)).is_err());

        let fof_set = AllowedPeers {
            access: Access::Fof,
            ..set
        };
        assert!(fof_set.check(&"f".repeat(64)).is_ok());
        assert!(fof_set.check(&"x".repeat(64)).is_err());
    }

    #[test]
    fn link_only_and_local_games_have_no_session_publisher() -> Result<()> {
        let npub = Keys::generate().public_key().to_bech32()?;
        let mut opts = HostOptions {
            access: Access::Link,
            game_link: Some(format!("https://games.iris.to/{npub}/arena/play")),
            ..Default::default()
        };
        let publisher = |opts: &HostOptions| {
            Publisher::new(opts, format!("02{}", "a".repeat(64)), "b".repeat(48))
        };
        assert!(publisher(&opts)?.is_none());
        opts.access = Access::Open;
        assert!(publisher(&opts)?.is_some());
        opts.game_link = None;
        assert!(publisher(&opts)?.is_none());
        Ok(())
    }

    #[test]
    fn publisher_builds_valid_open_and_ended_session_events() {
        let author = Keys::generate();
        let npub = author.public_key().to_bech32().unwrap();
        let peer = format!("02{}", "a".repeat(64));
        let secret = "b".repeat(48);
        let opts = HostOptions {
            access: Access::Open,
            max_players: 16,
            title: "Quake".into(),
            game_link: Some(format!("https://games.iris.to/{npub}/quake/play")),
            keys: None,
            ..HostOptions::default()
        };
        let pub_ = Publisher::new(&opts, peer.clone(), secret.clone())
            .unwrap()
            .unwrap();
        assert!(pub_.anonymous);
        let now = Timestamp::now().as_secs();
        let open = pub_.build_event(2, 16, false, now).unwrap();
        assert_eq!(open.kind, Kind::from(SESSION_KIND));
        assert!(open.verify().is_ok());
        assert_eq!(single_tag(&open, "status"), Some("open"));
        assert_eq!(single_tag(&open, "access"), Some("open"));
        assert_eq!(single_tag(&open, "anon"), Some("1"));
        assert_eq!(single_tag(&open, "peer"), Some(peer.as_str()));
        assert_eq!(single_tag(&open, "secret"), Some(secret.as_str()));
        assert_eq!(
            single_tag(&open, "game"),
            Some(format!("?game={npub}/quake").as_str())
        );

        // Legacy stored link with ?nhash= normalizes cleanly without leaking &nhash= into the announcement.
        let pin = crate::haps::manifest_hash(&"ab".repeat(32)).unwrap();
        let legacy_opts = HostOptions {
            game_link: Some(format!(
                "https://games.iris.to/#/{npub}/quake/play?nhash={pin}"
            )),
            ..opts.clone()
        };
        let legacy_pub = Publisher::new(&legacy_opts, peer.clone(), secret.clone())
            .unwrap()
            .unwrap();
        let legacy_open = legacy_pub.build_event(2, 16, false, now).unwrap();
        assert_eq!(
            single_tag(&legacy_open, "game"),
            Some(format!("?game={npub}/quake").as_str())
        );

        let ended = pub_.build_event(1, 16, true, now).unwrap();
        assert_eq!(single_tag(&ended, "status"), Some("ended"));

        let needs_signin = HostOptions {
            access: Access::Follows,
            ..opts
        };
        assert!(Publisher::new(&needs_signin, peer, secret).is_err());
    }
}
