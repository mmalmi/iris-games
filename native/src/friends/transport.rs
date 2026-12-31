use super::{
    Link, now,
    protocol::{
        DecryptedPresenceResult, FRIEND_WRAP_JITTER_SEC, FRIEND_WRAP_KIND, FRIEND_WRAP_TTL_SEC,
        FriendPresenceGrant, LAN_PRESENCE_D_TAG, LanPresenceResult, OpenedFriendWrap,
        PRESENCE_D_TAG, PRESENCE_KIND, PresenceChannel, build_encrypted_presence,
        build_lan_presence, decrypt_presence, open_friend_wrap, verify_lan_presence,
    },
};
use crate::{
    net::{
        self,
        announce::{publish_event_to_relays, query_friend_wraps, query_presence_channels},
    },
    store::bandwidth::is_lan_transport,
};
use anyhow::{Context, Result};
use async_trait::async_trait;
use fips_core::{
    FipsEndpoint, Identity, PeerIdentity, UdpConfig,
    config::{PeerConfig, TransportInstances, WebSocketConfig},
};
use nostr::{Event, Filter, Keys, Kind, PublicKey};
use nostr_pubsub::{
    EventBus, EventPolicyContext, EventSource, MeshPeer, MeshPeerPolicy, PolicyDecision,
    PubsubPolicy, SOURCE_PRIORITY_FIPS_ENDPOINT, SourcePolicyContext, VerifiedEvent,
};
use nostr_pubsub_fips::{
    FipsPubsubClient, FipsPubsubClientOptions, FipsPubsubClientPolicies, FipsPubsubSubscription,
    lan::{Advertisement, discover},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, RwLock},
};
use tokio::{
    sync::{mpsc, watch},
    time::{Duration, Instant, MissedTickBehavior, interval, sleep_until},
};

const PORT: u16 = 39521;
const LIMIT: usize = 1280;
const MAX_PEERS: usize = 128;
const MAX_LAN_PEERS: usize = 32;
const LAN_BROWSE_BUDGET: Duration = Duration::from_millis(1400);
const LAN_BROWSE_ACTIVE_INTERVAL: Duration = Duration::from_secs(8);
const LAN_BROWSE_IDLE_INTERVAL: Duration = Duration::from_secs(60);

fn lan_scope() -> String {
    #[cfg(test)]
    if let Ok(scope) = std::env::var("IRIS_GAMES_TEST_LAN") {
        return format!("{scope}-friends");
    }
    "iris-games-friends-v1".into()
}

fn offline_lan_test() -> bool {
    #[cfg(test)]
    {
        std::env::var_os("IRIS_GAMES_TEST_LAN").is_some()
    }
    #[cfg(not(test))]
    {
        false
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct DiscoveredLanPeer {
    pub pubkey: String,
    pub name: String,
    pub expires_at: u64,
}

#[derive(Clone)]
pub(super) struct TransportConfig {
    pub online: bool,
    pub show_on_lan: bool,
    pub lan_enabled: bool,
    pub browsing: bool,
    pub display_name: Option<String>,
    pub channel: Option<PresenceChannel>,
    pub grants: Vec<FriendPresenceGrant>,
    pub friend_keys: HashSet<String>,
}

impl TransportConfig {
    fn should_advertise(&self, has_keys: bool) -> bool {
        has_keys && self.online && self.show_on_lan && self.lan_enabled
    }
}

pub(super) enum Send {
    Text(String, String, String),
    Ack(String, String),
    ClearChannel(PresenceChannel),
    PublishWrap(Event),
    RefreshLan,
}

pub(super) enum Update {
    Online(bool),
    LanAdvertising(bool),
    Presence(Vec<DecryptedPresenceResult>),
    LanPeers(Vec<DiscoveredLanPeer>),
    LanFriends(HashSet<String>),
    Wrap(OpenedFriendWrap),
    Message {
        key: String,
        id: String,
        text: String,
        from_lan: bool,
    },
    Delivery(String, String, bool),
}

pub(super) fn clean(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(
                    c,
                    '\u{061c}'
                        | '\u{200e}'
                        | '\u{200f}'
                        | '\u{202a}'..='\u{202e}'
                        | '\u{2066}'..='\u{2069}'
                )
        })
        .take(500)
        .collect()
}

/// Restricts LAN pubsub strictly to verified local-network FIPS peers (never WebSocket seeds).
struct LanOnlyPeerPolicy {
    allowed: Arc<RwLock<HashSet<String>>>,
}

impl MeshPeerPolicy for LanOnlyPeerPolicy {
    fn select_mesh_peer(&self, peer_id: &str) -> nostr_pubsub::Result<Option<MeshPeer>> {
        let allowed = self.allowed.read().is_ok_and(|set| set.contains(peer_id));
        Ok(allowed.then(|| MeshPeer::observed(peer_id, 100)))
    }
}

/// Admits only bounded LAN/friend presence (`kind 30315`) and NIP-59 friend wraps (`kind 1059`).
struct LanFriendsEventPolicy;

#[async_trait]
impl PubsubPolicy for LanFriendsEventPolicy {
    async fn check_source(
        &self,
        _ctx: SourcePolicyContext<'_>,
    ) -> nostr_pubsub::Result<PolicyDecision> {
        Ok(PolicyDecision::allow_with_priority(
            SOURCE_PRIORITY_FIPS_ENDPOINT,
        ))
    }

    async fn check_event(
        &self,
        ctx: EventPolicyContext<'_>,
    ) -> nostr_pubsub::Result<PolicyDecision> {
        let ev = ctx.event.as_event();
        let ok = match ev.kind.as_u16() {
            PRESENCE_KIND => {
                ev.content.len() <= 4096
                    && ev.tags.len() <= 8
                    && ev.tags.iter().any(|t| {
                        let s = t.as_slice();
                        s.len() >= 2
                            && s[0] == "d"
                            && (s[1] == PRESENCE_D_TAG || s[1] == LAN_PRESENCE_D_TAG)
                    })
            }
            FRIEND_WRAP_KIND => ev.content.len() <= 16_384 && ev.tags.len() <= 8,
            _ => false,
        };
        Ok(if ok {
            PolicyDecision::allow_with_priority(SOURCE_PRIORITY_FIPS_ENDPOINT)
        } else {
            PolicyDecision::Drop {
                reason: "unsupported LAN friends event".into(),
            }
        })
    }
}

#[derive(Clone, Copy)]
struct Route {
    peer: PeerIdentity,
    expires: u64,
    created: u64,
}

pub(super) fn start(keys: Option<Keys>, initial: TransportConfig) -> Result<Link> {
    let (send, out) = mpsc::channel(256);
    let (updates, events) = mpsc::channel(512);
    let (config_tx, config_rx) = watch::channel(initial);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    std::thread::Builder::new()
        .name("iris-friends".into())
        .stack_size(4 * 1024 * 1024)
        .spawn(move || {
            let _ = rt.block_on(run(keys, out, updates, config_rx));
        })?;
    Ok(Link {
        send,
        events,
        config: config_tx,
    })
}

async fn send(endpoint: &FipsEndpoint, peer: PeerIdentity, value: Value) {
    if let Ok(bytes) = serde_json::to_vec(&value)
        && bytes.len() <= LIMIT
    {
        let _ = endpoint.send_datagram(peer, PORT, PORT, bytes).await;
    }
}

async fn publish_to_pubsub(pubsub: Option<&FipsPubsubClient>, local_hex: &str, event: &Event) {
    if let Some(client) = pubsub
        && let Ok(verified) = VerifiedEvent::try_from(event.clone())
    {
        let _ = client
            .publish(verified, EventSource::fips_endpoint(local_hex))
            .await;
    }
}

fn build_pubsub_filters(keys: Option<&Keys>, grants: &[FriendPresenceGrant]) -> Vec<Filter> {
    let mut filters = vec![
        Filter::new()
            .kind(Kind::from(PRESENCE_KIND))
            .identifier(LAN_PRESENCE_D_TAG),
    ];
    if let Some(keys) = keys {
        filters.push(
            Filter::new()
                .kind(Kind::from(FRIEND_WRAP_KIND))
                .pubkey(keys.public_key()),
        );
        let mut channel_pks: Vec<PublicKey> = grants
            .iter()
            .filter(|g| g.is_valid())
            .filter_map(|g| PublicKey::from_hex(&g.channel_pk).ok())
            .take(MAX_PEERS)
            .collect();
        channel_pks.sort();
        channel_pks.dedup();
        if !channel_pks.is_empty() {
            filters.push(
                Filter::new()
                    .kind(Kind::from(PRESENCE_KIND))
                    .authors(channel_pks)
                    .identifier(PRESENCE_D_TAG),
            );
        }
    }
    filters
}

fn grant_set_key(grants: &[FriendPresenceGrant]) -> String {
    let mut pks: Vec<String> = grants
        .iter()
        .filter(|g| g.is_valid())
        .map(|g| format!("{}:{}", g.channel_pk, g.epoch))
        .collect();
    pks.sort();
    pks.join(",")
}

async fn poll_directory(
    keys: Keys,
    mut config_rx: watch::Receiver<TransportConfig>,
    tx: mpsc::Sender<(Vec<DecryptedPresenceResult>, Vec<OpenedFriendWrap>)>,
) {
    let mut tick = interval(Duration::from_secs(30));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut seen_wraps = HashSet::<String>::new();
    let mut last_channel_set = String::new();
    loop {
        let cfg = config_rx.borrow().clone();
        let grants: HashMap<String, FriendPresenceGrant> = cfg
            .grants
            .into_iter()
            .filter(FriendPresenceGrant::is_valid)
            .take(MAX_PEERS)
            .map(|g| (g.channel_pk.clone(), g))
            .collect();
        let mut channel_pks: Vec<PublicKey> = grants
            .keys()
            .filter_map(|hex| PublicKey::from_hex(hex).ok())
            .collect();
        channel_pks.sort();
        let mut presence_results = Vec::new();
        let at = now();
        for batch in channel_pks.chunks(64) {
            for ev in query_presence_channels(batch).await {
                if let Some(grant) = grants.get(&ev.pubkey.to_hex())
                    && let Some(decoded) = decrypt_presence(grant, &ev, at)
                {
                    presence_results.push(decoded);
                }
            }
        }
        let since = at.saturating_sub(FRIEND_WRAP_TTL_SEC + FRIEND_WRAP_JITTER_SEC);
        let wraps = query_friend_wraps(keys.public_key(), since).await;
        let mut opened = Vec::new();
        for wrap in wraps {
            let id = wrap.id.to_hex();
            if !seen_wraps.insert(id) {
                continue;
            }
            if seen_wraps.len() > 512 {
                seen_wraps.clear();
            }
            if let Some(item) = open_friend_wrap(&keys, &wrap, at) {
                opened.push(item);
            }
        }
        if tx.send((presence_results, opened)).await.is_err() {
            break;
        }
        loop {
            tokio::select! {
                _ = tick.tick() => break,
                changed = config_rx.changed() => {
                    if changed.is_err() {
                        return;
                    }
                    let next_key = grant_set_key(&config_rx.borrow().grants);
                    if next_key != last_channel_set {
                        last_channel_set = next_key;
                        break;
                    }
                }
            }
        }
    }
}

#[derive(Default)]
struct Routes {
    grants: HashMap<String, FriendPresenceGrant>,
    friend_keys: HashSet<String>,
    directory: HashMap<String, Route>,
}

impl Routes {
    fn set_friends(&mut self, friend_keys: &HashSet<String>, grants: &[FriendPresenceGrant]) {
        self.friend_keys = friend_keys.clone();
        self.grants = grants
            .iter()
            .filter(|g| g.is_valid())
            .map(|g| (g.channel_pk.clone(), g.clone()))
            .collect();
        self.directory.retain(|pk, _| {
            self.friend_keys.contains(pk) || grants.iter().any(|g| g.pubkey == *pk)
        });
    }

    fn lookup(&self, key: &str, at: u64) -> Option<PeerIdentity> {
        self.directory
            .get(key)
            .filter(|r| r.expires > at)
            .map(|r| r.peer)
    }

    fn apply_lan_friend(&mut self, pubkey: &str, peer: PeerIdentity, expires: u64, created: u64) {
        if !self.friend_keys.contains(pubkey) {
            return;
        }
        let route = Route {
            peer,
            expires,
            created,
        };
        if self
            .directory
            .get(pubkey)
            .is_none_or(|r| r.created <= route.created || r.expires <= created)
        {
            self.directory.insert(pubkey.to_owned(), route);
        }
    }

    fn apply_presence(&mut self, results: &[DecryptedPresenceResult], at: u64) {
        self.directory.retain(|_, r| r.expires > at);
        for item in results {
            match item {
                DecryptedPresenceResult::Presence(p) => {
                    let Some(fips) = p.fips_peer.as_deref() else {
                        continue;
                    };
                    let Ok(pk) = fips.parse() else {
                        continue;
                    };
                    let peer = PeerIdentity::from_pubkey_full(pk);
                    let route = Route {
                        peer,
                        expires: p.expires_at,
                        created: p.updated_at,
                    };
                    if self
                        .directory
                        .get(&p.pubkey)
                        .is_some_and(|r| r.created > route.created)
                    {
                        continue;
                    }
                    self.directory.insert(p.pubkey.clone(), route);
                }
                DecryptedPresenceResult::Clear { pubkey, updated_at } => {
                    if self
                        .directory
                        .get(pubkey)
                        .is_some_and(|r| r.created <= *updated_at)
                    {
                        self.directory.remove(pubkey);
                    }
                }
            }
        }
    }

    fn verified_friend_peers(&self, at: u64) -> HashSet<[u8; 32]> {
        self.directory
            .values()
            .filter(|r| r.expires > at)
            .map(|r| r.peer.pubkey_bytes())
            .collect()
    }

    fn lan_friend_keys(&self, connected_lan_peers: &HashSet<String>, at: u64) -> HashSet<String> {
        if connected_lan_peers.is_empty() {
            return HashSet::new();
        }
        self.directory
            .iter()
            .filter(|(pk, r)| {
                self.friend_keys.contains(*pk)
                    && r.expires > at
                    && connected_lan_peers.contains(&r.peer.pubkey_hex())
            })
            .map(|(pk, _)| pk.clone())
            .collect()
    }

    fn verify_hello(
        &mut self,
        packet: &Value,
        source: PeerIdentity,
        owner: PublicKey,
        at: u64,
    ) -> Option<DecryptedPresenceResult> {
        let value = packet.get("proof")?;
        let event: Event = serde_json::from_value(value.clone()).ok()?;
        let grant = self.grants.get(&event.pubkey.to_hex())?;
        let decoded = decrypt_presence(grant, &event, at)?;
        match decoded {
            DecryptedPresenceResult::Presence(p) => {
                if p.pubkey == owner.to_hex() {
                    return None;
                }
                let fips = p.fips_peer.as_deref()?;
                let peer = PeerIdentity::from_pubkey_full(fips.parse().ok()?);
                if !same(peer, source) {
                    return None;
                }
                let route = Route {
                    peer,
                    expires: p.expires_at,
                    created: p.updated_at,
                };
                if self
                    .directory
                    .get(&p.pubkey)
                    .is_none_or(|r| r.created <= route.created)
                {
                    self.directory.insert(p.pubkey.clone(), route);
                }
                Some(DecryptedPresenceResult::Presence(p))
            }
            DecryptedPresenceResult::Clear { pubkey, updated_at } => {
                if pubkey == owner.to_hex() {
                    return None;
                }
                if self
                    .directory
                    .get(&pubkey)
                    .is_some_and(|r| r.created <= updated_at)
                {
                    self.directory.remove(&pubkey);
                }
                Some(DecryptedPresenceResult::Clear { pubkey, updated_at })
            }
        }
    }

    fn sender(
        &mut self,
        packet: &Value,
        source: PeerIdentity,
        owner: PublicKey,
        at: u64,
    ) -> Option<String> {
        if packet.get("proof").is_some() {
            return match self.verify_hello(packet, source, owner, at)? {
                DecryptedPresenceResult::Presence(p) => Some(p.pubkey),
                DecryptedPresenceResult::Clear { .. } => None,
            };
        }
        let mut matches = self
            .directory
            .iter()
            .filter(|(_, r)| r.expires > at && same(r.peer, source))
            .map(|(key, _)| key);
        let key = matches.next()?;
        matches.all(|other| other == key).then(|| key.clone())
    }
}

fn same(a: PeerIdentity, b: PeerIdentity) -> bool {
    a.pubkey_bytes() == b.pubkey_bytes()
}

fn message(id: &str, text: &str) -> Value {
    json!({"v":1,"type":"msg","id":id,"text":text})
}

pub(super) fn fits(id: &str, text: &str) -> bool {
    message(id, text).to_string().len() <= LIMIT
}

struct Pending {
    key: String,
    id: String,
    peer: PeerIdentity,
    text: String,
    attempt: usize,
    sent: Instant,
}

impl Pending {
    fn deadline(&self) -> Instant {
        self.sent + Duration::from_millis([1200, 3000, 6500][self.attempt])
    }

    async fn transmit(
        &self,
        endpoint: &FipsEndpoint,
        proof: Option<&Event>,
        lan_proof: Option<&Event>,
    ) {
        let mut packet = message(&self.id, &self.text);
        let mut attached = false;
        if let Some(proof) = proof {
            packet["proof"] = json!(proof);
            if packet.to_string().len() <= LIMIT {
                attached = true;
            } else {
                send(
                    endpoint,
                    self.peer,
                    json!({"v":1,"type":"hello","proof":proof}),
                )
                .await;
                packet = message(&self.id, &self.text);
            }
        }
        if !attached && let Some(lan_ev) = lan_proof {
            packet["lan_proof"] = json!(lan_ev);
            if packet.to_string().len() > LIMIT {
                send(
                    endpoint,
                    self.peer,
                    json!({"v":1,"type":"hello","lan_proof":lan_ev}),
                )
                .await;
                packet = message(&self.id, &self.text);
            }
        }
        send(endpoint, self.peer, packet).await;
    }
}

struct LanPeerRecord {
    pubkey: String,
    name: String,
    peer: PeerIdentity,
    updated_at: u64,
    expires_at: u64,
}

#[derive(Default)]
struct LanDirectory {
    configs: HashMap<[u8; 32], (PeerConfig, Instant)>,
    peers: HashMap<String, LanPeerRecord>,
    cleared_at: HashMap<String, u64>,
    last_emitted: Vec<DiscoveredLanPeer>,
}

impl LanDirectory {
    fn merge_discovered(
        &mut self,
        discovered: Vec<PeerConfig>,
        local_bytes: [u8; 32],
    ) -> (Vec<PeerConfig>, Vec<String>) {
        let now_inst = Instant::now();
        self.configs.retain(|bytes, (_, seen)| {
            seen.elapsed() < Duration::from_secs(90)
                || self.peers.values().any(|p| p.peer.pubkey_bytes() == *bytes)
        });
        for cfg in discovered {
            let Ok(peer) = cfg.peer_identity() else {
                continue;
            };
            let bytes = peer.pubkey_bytes();
            if bytes == local_bytes {
                continue;
            }
            if self.configs.len() >= MAX_LAN_PEERS && !self.configs.contains_key(&bytes) {
                continue;
            }
            self.configs.insert(bytes, (cfg, now_inst));
        }
        let mut merged = Vec::new();
        let mut hexes = Vec::new();
        for (cfg, _) in self.configs.values().take(MAX_LAN_PEERS) {
            if let Ok(peer) = cfg.peer_identity() {
                hexes.push(peer.pubkey_hex());
            }
            merged.push(cfg.clone());
        }
        (merged, hexes)
    }

    fn apply_presence(
        &mut self,
        result: LanPresenceResult,
        peer: PeerIdentity,
        own_pubkey: Option<&str>,
    ) {
        match result {
            LanPresenceResult::Online(p) => {
                if own_pubkey == Some(p.pubkey.as_str()) {
                    return;
                }
                if self
                    .cleared_at
                    .get(&p.pubkey)
                    .is_some_and(|&c| p.updated_at <= c)
                {
                    return;
                }
                if self
                    .peers
                    .get(&p.pubkey)
                    .is_some_and(|prev| prev.updated_at > p.updated_at)
                {
                    return;
                }
                self.peers
                    .retain(|k, v| k == &p.pubkey || !same(v.peer, peer));
                if self.peers.len() >= MAX_LAN_PEERS
                    && !self.peers.contains_key(&p.pubkey)
                    && let Some(oldest) = self
                        .peers
                        .iter()
                        .min_by_key(|(_, v)| v.updated_at)
                        .map(|(k, _)| k.clone())
                {
                    self.peers.remove(&oldest);
                }
                self.peers.insert(
                    p.pubkey.clone(),
                    LanPeerRecord {
                        pubkey: p.pubkey,
                        name: p.name,
                        peer,
                        updated_at: p.updated_at,
                        expires_at: p.expires_at,
                    },
                );
            }
            LanPresenceResult::Clear { pubkey, updated_at } => {
                let prev = self.cleared_at.get(&pubkey).copied().unwrap_or(0);
                if updated_at > prev {
                    self.cleared_at.insert(pubkey.clone(), updated_at);
                }
                if self
                    .peers
                    .get(&pubkey)
                    .is_some_and(|r| r.updated_at <= updated_at)
                {
                    self.peers.remove(&pubkey);
                }
            }
        }
    }

    fn peer_for_pubkey(&self, pubkey: &str, at: u64) -> Option<PeerIdentity> {
        self.peers
            .get(pubkey)
            .filter(|r| r.expires_at > at)
            .map(|r| r.peer)
    }

    fn pubkey_for_peer(&self, peer: PeerIdentity, at: u64) -> Option<String> {
        self.peers
            .values()
            .find(|r| same(r.peer, peer) && r.expires_at > at)
            .map(|r| r.pubkey.clone())
    }

    fn snapshot_if_changed(&mut self, at: u64) -> Option<Vec<DiscoveredLanPeer>> {
        self.peers.retain(|_, r| r.expires_at > at);
        let mut out: Vec<DiscoveredLanPeer> = self
            .peers
            .values()
            .map(|r| DiscoveredLanPeer {
                pubkey: r.pubkey.clone(),
                name: r.name.clone(),
                expires_at: r.expires_at,
            })
            .collect();
        out.sort_by(|a, b| {
            a.name
                .to_lowercase()
                .cmp(&b.name.to_lowercase())
                .then_with(|| a.pubkey.cmp(&b.pubkey))
        });
        if out == self.last_emitted {
            return None;
        }
        self.last_emitted = out.clone();
        Some(out)
    }

    fn clear(&mut self) -> bool {
        self.configs.clear();
        self.peers.clear();
        if self.last_emitted.is_empty() {
            false
        } else {
            self.last_emitted.clear();
            true
        }
    }
}

fn message_id(packet: &Value) -> Option<&str> {
    packet["id"].as_str().filter(|id| {
        (12..=32).contains(&id.len())
            && id
                .bytes()
                .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
    })
}

fn incoming_text(packet: &Value) -> Option<String> {
    let text = clean(packet["text"].as_str()?);
    if text.is_empty() {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    if ["npub1", "nsec1", "nhash1", "#join="]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return Some("Private link".into());
    }
    Some(text)
}

fn spawn_lan_scan(
    slot: &mut Option<tokio::task::JoinHandle<()>>,
    tx: &mpsc::Sender<Vec<PeerConfig>>,
) {
    if slot.as_ref().is_some_and(|h| !h.is_finished()) {
        return;
    }
    let tx = tx.clone();
    let scope = lan_scope();
    *slot = Some(tokio::spawn(async move {
        let peers = discover(&scope, None, MAX_LAN_PEERS, LAN_BROWSE_BUDGET)
            .await
            .unwrap_or_default();
        let _ = tx.send(peers).await;
    }));
}

async fn refresh_connected_lan_peers(
    endpoint: &FipsEndpoint,
    allowed: &Arc<RwLock<HashSet<String>>>,
    discovered: &[String],
) -> HashSet<String> {
    let mut connected = HashSet::new();
    if let Ok(peers) = endpoint.peers().await {
        for p in peers {
            if p.connected
                && is_lan_transport(p.transport_type.as_deref(), p.transport_addr.as_deref())
            {
                connected.insert(p.pubkey_hex());
            }
        }
    }
    if let Ok(mut guard) = allowed.write() {
        guard.clear();
        guard.extend(connected.iter().cloned());
        guard.extend(discovered.iter().cloned());
    }
    connected
}

async fn start_lan_pubsub(
    endpoint: Arc<FipsEndpoint>,
    allowed: Arc<RwLock<HashSet<String>>>,
) -> Option<FipsPubsubClient> {
    let options = FipsPubsubClientOptions {
        max_connected_peers: MAX_LAN_PEERS,
        max_active_subscriptions: 8,
        max_filters_per_subscription: 4,
        max_replay_events: 48,
        max_frame_bytes: 24 * 1024,
        fanout: MAX_LAN_PEERS,
        max_hops: 1,
        ..Default::default()
    };
    let policies = FipsPubsubClientPolicies {
        peers: Some(Arc::new(LanOnlyPeerPolicy { allowed })),
        events: Some(Arc::new(LanFriendsEventPolicy)),
        unknown_peer_reserve: 0,
    };
    FipsPubsubClient::start_with_policies(endpoint, options, policies)
        .await
        .ok()
}

async fn run(
    keys: Option<Keys>,
    mut out: mpsc::Receiver<Send>,
    updates: mpsc::Sender<Update>,
    mut config_rx: watch::Receiver<TransportConfig>,
) -> Result<()> {
    let identity = Identity::generate();
    let local = identity.pubkey_full().to_string();
    let local_bytes = identity.pubkey_bytes();
    let local_hex = hex::encode(local_bytes);
    let has_keys = keys.is_some();
    let own_pubkey = keys.as_ref().map(|k| k.public_key().to_hex());

    let mut config = net::base_config();
    config.transports.udp = TransportInstances::Single(UdpConfig {
        bind_addr: Some("0.0.0.0:0".to_string()),
        advertise_on_nostr: Some(false),
        public: Some(false),
        accept_connections: Some(true),
        ..Default::default()
    });
    if has_keys && !offline_lan_test() {
        config.transports.websocket = TransportInstances::Single(WebSocketConfig {
            seed_urls: net::SEEDS.iter().map(|s| s.to_string()).collect(),
            ..Default::default()
        });
    }
    let endpoint = Arc::new(net::bind(identity, config).await?);
    let rx = endpoint.register_service_receiver(PORT).await?;

    let (dir_tx, mut directory) = mpsc::channel(4);
    let directory_task = if let Some(ref k) = keys
        && !offline_lan_test()
    {
        Some(tokio::spawn(poll_directory(
            k.clone(),
            config_rx.clone(),
            dir_tx,
        )))
    } else {
        None
    };
    let directory_open = directory_task.is_some();

    let mut cfg = config_rx.borrow().clone();
    let mut routes = Routes::default();
    routes.set_friends(&cfg.friend_keys, &cfg.grants);

    let mut lan = LanDirectory::default();
    let allowed_lan_peers = Arc::new(RwLock::new(HashSet::<String>::new()));
    let mut discovered_hexes = Vec::<String>::new();
    let mut connected_lan_peers = HashSet::<String>::new();
    let mut lan_pubsub_friends = HashMap::<String, u64>::new();
    let mut last_lan_friends = HashSet::<String>::new();

    let mut pubsub = if cfg.lan_enabled {
        start_lan_pubsub(endpoint.clone(), allowed_lan_peers.clone()).await
    } else {
        None
    };
    let mut last_grant_key = grant_set_key(&cfg.grants);
    let mut pubsub_sub: Option<FipsPubsubSubscription> = if let Some(ref client) = pubsub {
        client
            .subscribe(build_pubsub_filters(keys.as_ref(), &cfg.grants))
            .await
            .ok()
    } else {
        None
    };

    let (lan_tx, mut lan_rx) = mpsc::channel::<Vec<PeerConfig>>(2);
    let mut lan_scan_task: Option<tokio::task::JoinHandle<()>> = None;
    let mut lan_advert: Option<Advertisement> = None;
    let mut lan_proof: Option<Event> = None;
    let mut last_lan_created_at: u64 = 0;

    if cfg.should_advertise(has_keys) {
        lan_advert = Advertisement::start(&endpoint, &lan_scope()).await.ok();
        let _ = updates.try_send(Update::LanAdvertising(lan_advert.is_some()));
        if let Some(ref k) = keys {
            let ts = now().max(last_lan_created_at + 1);
            last_lan_created_at = ts;
            if let Ok(ev) =
                build_lan_presence(k, false, Some(&local), cfg.display_name.as_deref(), ts)
            {
                publish_to_pubsub(pubsub.as_ref(), &local_hex, &ev).await;
                lan_proof = Some(ev);
            }
        }
    }
    let mut last_lan_scan = Instant::now();
    if cfg.lan_enabled && (cfg.browsing || cfg.should_advertise(has_keys)) {
        spawn_lan_scan(&mut lan_scan_task, &lan_tx);
    }

    let mut proof: Option<Event> = None;
    let mut published_channel: Option<PresenceChannel> = None;
    let mut last_created_at: u64 = 0;
    if has_keys
        && cfg.online
        && let Some(ch) = cfg.channel.as_ref()
        && let Ok(ev) = build_encrypted_presence(ch, false, Some(&local), None, now())
    {
        last_created_at = ev.created_at.as_secs();
        publish_to_pubsub(pubsub.as_ref(), &local_hex, &ev).await;
        proof = Some(ev);
        published_channel = Some(ch.clone());
    }

    let mut ticker = interval(Duration::from_secs(90));
    ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut lan_tick = interval(Duration::from_secs(1));
    lan_tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut publishing: Option<tokio::task::JoinHandle<()>> = None;
    let mut pending = Vec::<Pending>::new();
    let mut pending_wraps = std::collections::VecDeque::<OpenedFriendWrap>::new();
    let mut batch = Vec::new();
    let mut quota = (now(), 0);

    loop {
        while let Some(front) = pending_wraps.front() {
            match updates.try_send(Update::Wrap(front.clone())) {
                Ok(()) => {
                    pending_wraps.pop_front();
                }
                Err(mpsc::error::TrySendError::Full(_)) => break,
                Err(mpsc::error::TrySendError::Closed(_)) => return Ok(()),
            }
        }
        let next = pending.iter().map(Pending::deadline).min();
        tokio::select! {
            biased;
            _ = updates.closed() => break,
            changed = config_rx.changed() => {
                if changed.is_err() {
                    break;
                }
                let next_cfg = config_rx.borrow_and_update().clone();
                let was_online = cfg.online;
                let was_advertising = cfg.should_advertise(has_keys);
                let was_browsing = cfg.browsing;
                let was_lan_enabled = cfg.lan_enabled;
                let name_changed = cfg.display_name != next_cfg.display_name;
                let prev_ch = cfg.channel.clone();
                cfg = next_cfg;
                routes.set_friends(&cfg.friend_keys, &cfg.grants);
                let at = now();
                for (pk, rec) in &lan.peers {
                    if cfg.friend_keys.contains(pk) {
                        routes.apply_lan_friend(pk, rec.peer, rec.expires_at, rec.updated_at);
                    }
                }
                if has_keys {
                    crate::store::bandwidth::set_verified_friend_peers(
                        routes.verified_friend_peers(at),
                    );
                }

                if !cfg.lan_enabled && was_lan_enabled {
                    if let Some(ref k) = keys && lan_proof.take().is_some() {
                        let ts = now().max(last_lan_created_at + 1);
                        last_lan_created_at = ts;
                        if let Ok(clear) = build_lan_presence(k, true, None, None, ts) {
                            publish_to_pubsub(pubsub.as_ref(), &local_hex, &clear).await;
                        }
                    }
                    if lan_advert.take().is_some() {
                        let _ = updates.try_send(Update::LanAdvertising(false));
                    }
                    if let Some(task) = lan_scan_task.take() {
                        task.abort();
                    }
                    pubsub_sub = None;
                    if let Some(client) = pubsub.take() {
                        client.shutdown().await;
                    }
                    discovered_hexes.clear();
                    connected_lan_peers.clear();
                    lan_pubsub_friends.clear();
                    if !last_lan_friends.is_empty() {
                        last_lan_friends.clear();
                        let _ = updates.try_send(Update::LanFriends(HashSet::new()));
                    }
                    if let Ok(mut guard) = allowed_lan_peers.write() {
                        guard.clear();
                    }
                    let _ = endpoint.update_peers(Vec::new()).await;
                    if lan.clear() {
                        let _ = updates.try_send(Update::LanPeers(Vec::new()));
                    }
                } else if cfg.lan_enabled {
                    if pubsub.is_none() {
                        pubsub = start_lan_pubsub(endpoint.clone(), allowed_lan_peers.clone()).await;
                        pubsub_sub = if let Some(ref client) = pubsub {
                            client
                                .subscribe(build_pubsub_filters(keys.as_ref(), &cfg.grants))
                                .await
                                .ok()
                        } else {
                            None
                        };
                        last_grant_key = grant_set_key(&cfg.grants);
                    } else {
                        let next_grant_key = grant_set_key(&cfg.grants);
                        if next_grant_key != last_grant_key {
                            last_grant_key = next_grant_key;
                            if let Some(ref client) = pubsub {
                                pubsub_sub = client
                                    .subscribe(build_pubsub_filters(keys.as_ref(), &cfg.grants))
                                    .await
                                    .ok();
                            }
                        }
                    }
                    let now_advertising = cfg.should_advertise(has_keys);
                    if now_advertising && (!was_advertising || name_changed) {
                        if !was_advertising {
                            lan_advert = Advertisement::start(&endpoint, &lan_scope()).await.ok();
                            let _ = updates.try_send(Update::LanAdvertising(lan_advert.is_some()));
                        }
                        if let Some(ref k) = keys {
                            let ts = now().max(last_lan_created_at + 1);
                            last_lan_created_at = ts;
                            if let Ok(ev) = build_lan_presence(
                                k,
                                false,
                                Some(&local),
                                cfg.display_name.as_deref(),
                                ts,
                            ) {
                                publish_to_pubsub(pubsub.as_ref(), &local_hex, &ev).await;
                                lan_proof = Some(ev);
                            }
                        }
                    } else if !now_advertising && was_advertising {
                        if let Some(ref k) = keys {
                            let ts = now().max(last_lan_created_at + 1);
                            last_lan_created_at = ts;
                            if let Ok(clear) = build_lan_presence(k, true, None, None, ts) {
                                publish_to_pubsub(pubsub.as_ref(), &local_hex, &clear).await;
                            }
                        }
                        lan_proof = None;
                        if lan_advert.take().is_some() {
                            let _ = updates.try_send(Update::LanAdvertising(false));
                        }
                    }
                    if (cfg.browsing && !was_browsing)
                        || (!was_lan_enabled && (cfg.browsing || now_advertising))
                    {
                        last_lan_scan = Instant::now();
                        spawn_lan_scan(&mut lan_scan_task, &lan_tx);
                    }
                }

                if has_keys {
                    let channel_changed = prev_ch.as_ref().map(|c| &c.channel_pk)
                        != cfg.channel.as_ref().map(|c| &c.channel_pk);
                    if (!cfg.online && was_online) || (was_online && channel_changed) {
                        if let Some(old_ch) = published_channel.take() {
                            let ts = now().max(last_created_at + 1);
                            last_created_at = ts;
                            if let Ok(clear) =
                                build_encrypted_presence(&old_ch, true, None, None, ts)
                            {
                                publish_to_pubsub(pubsub.as_ref(), &local_hex, &clear).await;
                                if !offline_lan_test() {
                                    tokio::spawn(async move {
                                        let _ = publish_event_to_relays(&clear).await;
                                    });
                                }
                            }
                        }
                        proof = None;
                        if !cfg.online {
                            let _ = updates.try_send(Update::Online(false));
                        }
                    }
                    if cfg.online
                        && let Some(ch) = cfg.channel.as_ref()
                    {
                        let ts = now().max(last_created_at + 1);
                        last_created_at = ts;
                        if let Ok(event) =
                            build_encrypted_presence(ch, false, Some(&local), None, ts)
                        {
                            publish_to_pubsub(pubsub.as_ref(), &local_hex, &event).await;
                            proof = Some(event.clone());
                            published_channel = Some(ch.clone());
                            if !offline_lan_test() {
                                let updates = updates.clone();
                                publishing = Some(tokio::spawn(async move {
                                    let ok = publish_event_to_relays(&event).await;
                                    let _ = updates.send(Update::Online(ok)).await;
                                }));
                            }
                        }
                    }
                }
            }
            _ = ticker.tick(), if has_keys && cfg.online => {
                if cfg.should_advertise(has_keys)
                    && let Some(ref k) = keys
                {
                    let ts = now().max(last_lan_created_at + 1);
                    last_lan_created_at = ts;
                    if let Ok(ev) =
                        build_lan_presence(k, false, Some(&local), cfg.display_name.as_deref(), ts)
                    {
                        publish_to_pubsub(pubsub.as_ref(), &local_hex, &ev).await;
                        lan_proof = Some(ev);
                    }
                }
                if let Some(ch) = cfg.channel.as_ref() {
                    let ts = now().max(last_created_at + 1);
                    last_created_at = ts;
                    if let Ok(event) = build_encrypted_presence(ch, false, Some(&local), None, ts) {
                        publish_to_pubsub(pubsub.as_ref(), &local_hex, &event).await;
                        proof = Some(event.clone());
                        published_channel = Some(ch.clone());
                        if !offline_lan_test() {
                            let updates = updates.clone();
                            publishing = Some(tokio::spawn(async move {
                                let ok = publish_event_to_relays(&event).await;
                                let _ = updates.send(Update::Online(ok)).await;
                            }));
                        }
                    }
                }
            }
            _ = lan_tick.tick() => {
                if cfg.lan_enabled {
                    connected_lan_peers = refresh_connected_lan_peers(
                        &endpoint,
                        &allowed_lan_peers,
                        &discovered_hexes,
                    )
                    .await;
                    let at = now();
                    lan_pubsub_friends.retain(|pk, exp| *exp > at && cfg.friend_keys.contains(pk));
                    if let Some(snapshot) = lan.snapshot_if_changed(at) {
                        let _ = updates.try_send(Update::LanPeers(snapshot));
                    }
                    let mut next_lan_friends = routes.lan_friend_keys(&connected_lan_peers, at);
                    next_lan_friends.extend(lan_pubsub_friends.keys().cloned());
                    if next_lan_friends != last_lan_friends {
                        last_lan_friends = next_lan_friends.clone();
                        let _ = updates.try_send(Update::LanFriends(next_lan_friends));
                    }
                    let period = if cfg.browsing {
                        Some(LAN_BROWSE_ACTIVE_INTERVAL)
                    } else if has_keys && cfg.online && !cfg.friend_keys.is_empty() {
                        Some(LAN_BROWSE_IDLE_INTERVAL)
                    } else {
                        None
                    };
                    if let Some(period) = period
                        && last_lan_scan.elapsed() >= period
                    {
                        last_lan_scan = Instant::now();
                        spawn_lan_scan(&mut lan_scan_task, &lan_tx);
                    }
                }
            }
            Some(discovered) = lan_rx.recv() => {
                if cfg.lan_enabled {
                    let (merged, hexes) = lan.merge_discovered(discovered, local_bytes);
                    discovered_hexes = hexes;
                    connected_lan_peers = refresh_connected_lan_peers(
                        &endpoint,
                        &allowed_lan_peers,
                        &discovered_hexes,
                    )
                    .await;
                    if !merged.is_empty() {
                        let _ = endpoint.update_peers(merged).await;
                    }
                }
            }
            Some(delivery) = async {
                match pubsub_sub.as_mut() {
                    Some(sub) => sub.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                if !cfg.lan_enabled {
                    continue;
                }
                let at = now();
                let source_hex = delivery.source.id.as_str();
                if source_hex == local_hex {
                    continue;
                }
                let ev = delivery.event.as_event();
                match ev.kind.as_u16() {
                    PRESENCE_KIND => {
                        if let Ok(source_peer) = PeerIdentity::from_pubkey_str(source_hex)
                            && let Some(res) = verify_lan_presence(ev, source_hex, at)
                        {
                            let online_pk = match &res {
                                LanPresenceResult::Online(p) => {
                                    Some((p.pubkey.clone(), p.expires_at, p.updated_at))
                                }
                                LanPresenceResult::Clear { .. } => None,
                            };
                            lan.apply_presence(res, source_peer, own_pubkey.as_deref());
                            if let Some((pk, exp, updated)) = online_pk
                                && cfg.friend_keys.contains(&pk)
                            {
                                routes.apply_lan_friend(&pk, source_peer, exp, updated);
                                if has_keys {
                                    crate::store::bandwidth::set_verified_friend_peers(
                                        routes.verified_friend_peers(at),
                                    );
                                }
                            }
                            if let Some(snapshot) = lan.snapshot_if_changed(at) {
                                let _ = updates.try_send(Update::LanPeers(snapshot));
                            }
                        } else if let Some(grant) = routes.grants.get(&ev.pubkey.to_hex()).cloned()
                            && let Some(decoded) = decrypt_presence(&grant, ev, at)
                        {
                            match &decoded {
                                DecryptedPresenceResult::Presence(p)
                                    if cfg.friend_keys.contains(&p.pubkey) && p.expires_at > at =>
                                {
                                    lan_pubsub_friends.insert(p.pubkey.clone(), p.expires_at);
                                }
                                DecryptedPresenceResult::Clear { pubkey, .. } => {
                                    lan_pubsub_friends.remove(pubkey);
                                }
                                _ => {}
                            }
                            routes.apply_presence(std::slice::from_ref(&decoded), at);
                            if has_keys {
                                crate::store::bandwidth::set_verified_friend_peers(
                                    routes.verified_friend_peers(at),
                                );
                            }
                            let mut next_lan_friends =
                                routes.lan_friend_keys(&connected_lan_peers, at);
                            next_lan_friends.extend(lan_pubsub_friends.keys().cloned());
                            if next_lan_friends != last_lan_friends {
                                last_lan_friends = next_lan_friends.clone();
                                let _ = updates.try_send(Update::LanFriends(next_lan_friends));
                            }
                            let _ = updates.try_send(Update::Presence(vec![decoded]));
                        }
                    }
                    FRIEND_WRAP_KIND => {
                        if let Some(ref k) = keys
                            && let Some(opened) = open_friend_wrap(k, ev, at)
                            && pending_wraps.len() < 256
                        {
                            if !pending_wraps.is_empty() {
                                pending_wraps.push_back(opened);
                            } else if let Err(mpsc::error::TrySendError::Full(Update::Wrap(w))) =
                                updates.try_send(Update::Wrap(opened))
                            {
                                pending_wraps.push_back(w);
                            }
                        }
                    }
                    _ => {}
                }
            }
            Some((presence_results, wraps)) = directory.recv(), if directory_open => {
                let at = now();
                routes.apply_presence(&presence_results, at);
                crate::store::bandwidth::set_verified_friend_peers(routes.verified_friend_peers(at));
                if cfg.lan_enabled {
                    let mut next_lan_friends = routes.lan_friend_keys(&connected_lan_peers, at);
                    next_lan_friends.extend(
                        lan_pubsub_friends
                            .iter()
                            .filter(|(_, exp)| **exp > at)
                            .map(|(pk, _)| pk.clone()),
                    );
                    if next_lan_friends != last_lan_friends {
                        last_lan_friends = next_lan_friends.clone();
                        let _ = updates.try_send(Update::LanFriends(next_lan_friends));
                    }
                }
                if !presence_results.is_empty() {
                    let _ = updates.try_send(Update::Presence(presence_results));
                }
                for w in wraps {
                    if !pending_wraps.is_empty() {
                        if pending_wraps.len() < 256 {
                            pending_wraps.push_back(w);
                        }
                    } else if let Err(mpsc::error::TrySendError::Full(Update::Wrap(w))) =
                        updates.try_send(Update::Wrap(w))
                        && pending_wraps.len() < 256
                    {
                        pending_wraps.push_back(w);
                    }
                }
            }
            _ = sleep_until(next.unwrap_or_else(Instant::now)), if next.is_some() => {
                let now_inst = Instant::now();
                let Some(i) = pending.iter().position(|p| p.deadline() <= now_inst) else {
                    continue;
                };
                let item = &mut pending[i];
                let at = now();
                let active_peer = lan
                    .peer_for_pubkey(&item.key, at)
                    .or_else(|| routes.lookup(&item.key, at));
                if item.attempt < 2 && active_peer.is_some_and(|p| same(p, item.peer)) {
                    item.attempt += 1;
                    item.transmit(&endpoint, proof.as_ref(), lan_proof.as_ref())
                        .await;
                } else {
                    let item = pending.swap_remove(i);
                    let _ = updates.try_send(Update::Delivery(item.key, item.id, false));
                }
            }
            command = out.recv() => {
                match command {
                    None => break,
                    Some(Send::RefreshLan) => {
                        if cfg.lan_enabled {
                            last_lan_scan = Instant::now();
                            spawn_lan_scan(&mut lan_scan_task, &lan_tx);
                        }
                    }
                    Some(Send::ClearChannel(ch)) => {
                        let ts = now().max(last_created_at + 1);
                        last_created_at = ts;
                        if let Ok(clear) = build_encrypted_presence(&ch, true, None, None, ts) {
                            publish_to_pubsub(pubsub.as_ref(), &local_hex, &clear).await;
                            if !offline_lan_test() {
                                tokio::spawn(async move {
                                    let _ = publish_event_to_relays(&clear).await;
                                });
                            }
                        }
                    }
                    Some(Send::PublishWrap(wrap)) => {
                        publish_to_pubsub(pubsub.as_ref(), &local_hex, &wrap).await;
                        if !offline_lan_test() {
                            tokio::spawn(async move {
                                let _ = publish_event_to_relays(&wrap).await;
                            });
                        }
                    }
                    Some(Send::Ack(key, id)) => {
                        let at = now();
                        if let Some(peer) = lan
                            .peer_for_pubkey(&key, at)
                            .or_else(|| routes.lookup(&key, at))
                        {
                            send(&endpoint, peer, json!({"v":1,"type":"ack","id":id})).await;
                        }
                    }
                    Some(Send::Text(key, id, text)) => {
                        if !has_keys || !cfg.online {
                            let _ = updates.try_send(Update::Delivery(key, id, false));
                            continue;
                        }
                        let at = now();
                        let Some(peer) = lan
                            .peer_for_pubkey(&key, at)
                            .or_else(|| routes.lookup(&key, at))
                            .filter(|_| pending.len() < 32)
                        else {
                            let _ = updates.try_send(Update::Delivery(key, id, false));
                            continue;
                        };
                        endpoint.register_peer_identity(peer).await.ok();
                        let item = Pending {
                            key,
                            id,
                            peer,
                            text,
                            attempt: 0,
                            sent: Instant::now(),
                        };
                        item.transmit(&endpoint, proof.as_ref(), lan_proof.as_ref())
                            .await;
                        pending.push(item);
                    }
                }
            }
            result = rx.recv_batch_into(&mut batch, 16) => {
                result.context("Direct messages stopped")?;
                let Some(ref k) = keys else {
                    batch.clear();
                    continue;
                };
                if !cfg.online {
                    batch.clear();
                    continue;
                }
                let at = now();
                if quota.0 != at { quota = (at, 0); }
                for frame in batch.drain(..) {
                    if frame.destination_port != PORT || frame.source_port != PORT || frame.data.len() > LIMIT || quota.1 >= 64 {
                        continue;
                    }
                    quota.1 += 1;
                    let peer = frame.source_peer;
                    let peer_hex = peer.pubkey_hex();
                    let Ok(packet) = serde_json::from_slice::<Value>(&frame.data) else { continue; };
                    if packet["v"] != 1 { continue; }
                    if cfg.lan_enabled
                        && !connected_lan_peers.contains(&peer_hex)
                        && lan.pubkey_for_peer(peer, at).is_none()
                    {
                        connected_lan_peers = refresh_connected_lan_peers(
                            &endpoint,
                            &allowed_lan_peers,
                            &discovered_hexes,
                        )
                        .await;
                    }
                    let on_lan = cfg.lan_enabled
                        && (connected_lan_peers.contains(&peer_hex)
                            || lan.pubkey_for_peer(peer, at).is_some());
                    if on_lan
                        && let Some(raw_lan) = packet.get("lan_proof")
                        && let Ok(ev) = serde_json::from_value::<Event>(raw_lan.clone())
                        && let Some(res) = verify_lan_presence(&ev, &peer_hex, at)
                    {
                        lan.apply_presence(res, peer, own_pubkey.as_deref());
                        if let Some(snapshot) = lan.snapshot_if_changed(at) {
                            let _ = updates.try_send(Update::LanPeers(snapshot));
                        }
                    }
                    match packet["type"].as_str() {
                        Some("hello") if packet.get("proof").is_some() => {
                            if let Some(res) = routes.verify_hello(&packet, peer, k.public_key(), at) {
                                crate::store::bandwidth::set_verified_friend_peers(
                                    routes.verified_friend_peers(at),
                                );
                                let _ = updates.try_send(Update::Presence(vec![res]));
                            }
                        }
                        Some("msg") => {
                            let Some(id) = message_id(&packet) else { continue; };
                            let Some(text) = incoming_text(&packet) else { continue; };
                            if let Some(key) = routes.sender(&packet, peer, k.public_key(), at) {
                                crate::store::bandwidth::set_verified_friend_peers(
                                    routes.verified_friend_peers(at),
                                );
                                let _ = updates.try_send(Update::Message {
                                    key,
                                    id: id.into(),
                                    text,
                                    from_lan: on_lan,
                                });
                            } else if on_lan
                                && cfg.show_on_lan
                                && let Some(key) = lan.pubkey_for_peer(peer, at)
                            {
                                let _ = updates.try_send(Update::Message {
                                    key,
                                    id: id.into(),
                                    text,
                                    from_lan: true,
                                });
                            } else if packet.get("proof").is_none()
                                && packet.get("lan_proof").is_none()
                            {
                                send(&endpoint, peer, json!({"v":1,"type":"need_proof","id":id})).await;
                            }
                        }
                        Some(kind @ ("ack" | "need_proof")) => {
                            let Some(id) = message_id(&packet) else { continue; };
                            let Some(i) = pending.iter().position(|p| p.id == id && same(p.peer, peer)) else {
                                continue;
                            };
                            if kind == "ack" {
                                let item = pending.swap_remove(i);
                                let _ = updates.try_send(Update::Delivery(item.key, item.id, true));
                            } else if pending[i].attempt == 0 {
                                pending[i].attempt = 1;
                                pending[i]
                                    .transmit(&endpoint, proof.as_ref(), lan_proof.as_ref())
                                    .await;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    if let Some(ref k) = keys
        && lan_proof.take().is_some()
    {
        let ts = now().max(last_lan_created_at + 1);
        if let Ok(clear) = build_lan_presence(k, true, None, None, ts) {
            publish_to_pubsub(pubsub.as_ref(), &local_hex, &clear).await;
        }
    }
    drop(lan_advert);
    drop(pubsub_sub);
    if let Some(client) = pubsub {
        client.shutdown().await;
    }
    if has_keys {
        crate::store::bandwidth::set_verified_friend_peers(HashSet::new());
    }
    if let Some(task) = lan_scan_task {
        task.abort();
    }
    if let Some(task) = directory_task {
        task.abort();
    }
    if let Some(task) = publishing {
        task.abort();
    }
    let _ = endpoint.shutdown().await;
    if has_keys
        && !offline_lan_test()
        && let Some(ch) = published_channel
    {
        let ts = now().max(last_created_at + 1);
        if let Ok(clear) = build_encrypted_presence(&ch, true, None, None, ts) {
            publish_event_to_relays(&clear).await;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn encrypted_local_dm_reaches_the_authenticated_friend_and_returns_an_ack() -> Result<()>
    {
        use fips_core::{Config, UdpConfig, config::PeerConfig};
        use tokio::time::{sleep, timeout};
        fn local(address: &str) -> Config {
            let mut cfg = net::base_config();
            cfg.transports.udp = TransportInstances::Single(UdpConfig {
                bind_addr: Some(address.into()),
                public: Some(false),
                accept_connections: Some(true),
                advertise_on_nostr: Some(false),
                ..Default::default()
            });
            cfg
        }
        let addr = std::net::UdpSocket::bind("127.0.0.1:0")?
            .local_addr()?
            .to_string();
        let receiver = Identity::generate();
        let peer = PeerIdentity::from_pubkey_full(receiver.pubkey_full());
        let target = net::bind(receiver, local(&addr)).await?;
        let rx = target.register_service_receiver(PORT).await?;
        let mut cfg = local("127.0.0.1:0");
        cfg.peers
            .push(PeerConfig::for_peer_with_address(peer, "udp", addr));
        let sender = Identity::generate();
        let alice = Keys::generate();
        let bob = Keys::generate();
        let alice_channel = PresenceChannel::generate(0, now());
        let proof = build_encrypted_presence(
            &alice_channel,
            false,
            Some(&sender.pubkey_full().to_string()),
            None,
            now(),
        )?;
        let source = net::bind(sender, cfg).await?;
        let replies = source.register_service_receiver(PORT).await?;
        let item = Pending {
            key: bob.public_key().to_hex(),
            id: "aabbccdd12345678".into(),
            peer,
            text: "Hello ✓".into(),
            attempt: 0,
            sent: Instant::now(),
        };
        let mut routes = Routes::default();
        let friend_keys = HashSet::from([alice.public_key().to_hex()]);
        routes.set_friends(
            &friend_keys,
            &[FriendPresenceGrant {
                pubkey: alice.public_key().to_hex(),
                channel_pk: alice_channel.channel_pk.clone(),
                read_sk: alice_channel.read_sk.clone(),
                epoch: alice_channel.epoch,
            }],
        );
        let mut batch = Vec::new();
        timeout(Duration::from_secs(15), async {
            loop {
                item.transmit(&source, Some(&proof), None).await;
                tokio::select! {
                    _ = sleep(Duration::from_millis(300)) => continue,
                    result = rx.recv_batch_into(&mut batch, 1) => { result.unwrap(); }
                }
                let frame = batch.pop().unwrap();
                assert_eq!((frame.source_port, frame.destination_port), (PORT, PORT));
                let packet: Value = serde_json::from_slice(&frame.data).unwrap();
                assert_eq!(
                    routes.sender(&packet, frame.source_peer, bob.public_key(), now()),
                    Some(alice.public_key().to_hex())
                );
                assert_eq!(incoming_text(&packet), Some(item.text.clone()));
                assert_eq!(message_id(&packet), Some(item.id.as_str()));
                send(
                    &target,
                    frame.source_peer,
                    json!({"v":1,"type":"ack","id":item.id}),
                )
                .await;
                replies.recv_batch_into(&mut batch, 1).await.unwrap();
                let ack = batch.pop().unwrap();
                assert!(same(ack.source_peer, item.peer));
                let ack: Value = serde_json::from_slice(&ack.data).unwrap();
                assert_eq!(ack["type"], "ack");
                assert_eq!(message_id(&ack), Some(item.id.as_str()));
                break;
            }
        })
        .await?;
        source.shutdown().await?;
        target.shutdown().await?;
        Ok(())
    }

    #[test]
    fn hidden_private_links_and_oversized_packets_are_never_rendered_or_sent() {
        let id = "1122334455667788";
        assert_eq!(
            incoming_text(&message(id, "\u{202e}Hello\n")).as_deref(),
            Some("Hello")
        );
        assert_eq!(
            incoming_text(&message(id, "npub1abc")).as_deref(),
            Some("Private link")
        );
        assert!(!fits(id, &"💬".repeat(500)));
        assert!(fits(id, "A short reply"));
    }

    #[test]
    fn merge_discovered_accepts_hex_peer_configs_and_skips_self() {
        let local = Identity::generate();
        let remote = Identity::generate();
        let local_peer = PeerIdentity::from_pubkey_full(local.pubkey_full());
        let remote_peer = PeerIdentity::from_pubkey_full(remote.pubkey_full());
        let mut lan = LanDirectory::default();
        let (merged, hexes) = lan.merge_discovered(
            vec![
                PeerConfig::for_peer_with_address(local_peer, "udp", "127.0.0.1:9001"),
                PeerConfig::for_peer_with_address(remote_peer, "udp", "127.0.0.1:9002"),
            ],
            local.pubkey_bytes(),
        );
        assert_eq!(merged.len(), 1);
        assert_eq!(hexes, vec![remote_peer.pubkey_hex()]);
    }
}
