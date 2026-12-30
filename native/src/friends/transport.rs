use super::{
    Link, now,
    protocol::{
        DecryptedPresence, DecryptedPresenceResult, FRIEND_WRAP_JITTER_SEC, FRIEND_WRAP_TTL_SEC,
        FriendPresenceGrant, FriendSignal, OpenedFriendWrap, PresenceChannel,
        build_direct_friend_signal, build_encrypted_presence, build_lan_card, decrypt_presence,
        open_direct_friend_signal, open_friend_wrap, verify_lan_card,
    },
};
use crate::net::{
    self,
    announce::{publish_event_to_relays, query_friend_wraps, query_presence_channels},
};
use anyhow::{Context, Result};
use fips_core::{
    FipsEndpoint, Identity, PeerIdentity, UdpConfig,
    config::{PeerConfig, TransportInstances, WebSocketConfig},
};
use nostr::{Event, Keys, PublicKey};
use nostr_pubsub_fips::lan::{Advertisement, discover};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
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
const LAN_PEER_STALE: Duration = Duration::from_secs(75);
const LAN_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(25);
const LAN_CARD_REFRESH_INTERVAL: Duration = Duration::from_secs(45);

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
    DirectSignal(String, FriendSignal),
    RefreshLan,
}

pub(super) enum Update {
    Online(bool),
    LanAdvertising(bool),
    Presence(Vec<DecryptedPresenceResult>),
    LanPeers(Vec<DiscoveredLanPeer>),
    Wrap(OpenedFriendWrap),
    Message(String, String, String),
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

#[derive(Clone, Copy)]
struct Route {
    peer: PeerIdentity,
    expires: u64,
    created: u64,
}

pub(super) fn start(keys: Option<Keys>, initial: TransportConfig) -> Result<Link> {
    let (send, out) = mpsc::channel(64);
    let (updates, events) = mpsc::channel(64);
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
                    let mut pks: Vec<String> = config_rx
                        .borrow()
                        .grants
                        .iter()
                        .map(|g| format!("{}:{}", g.channel_pk, g.epoch))
                        .collect();
                    pks.sort();
                    let next_key = pks.join(",");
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

    fn verify_hello_result(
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

    fn verify_hello(
        &mut self,
        packet: &Value,
        source: PeerIdentity,
        owner: PublicKey,
        at: u64,
    ) -> Option<DecryptedPresence> {
        match self.verify_hello_result(packet, source, owner, at)? {
            DecryptedPresenceResult::Presence(p) => Some(p),
            DecryptedPresenceResult::Clear { .. } => None,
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
            return self
                .verify_hello(packet, source, owner, at)
                .map(|p| p.pubkey);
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

    async fn transmit(&self, endpoint: &FipsEndpoint, proof: Option<&Event>) {
        let mut packet = message(&self.id, &self.text);
        if let Some(proof) = proof {
            packet["proof"] = json!(proof);
            if packet.to_string().len() > LIMIT {
                send(
                    endpoint,
                    self.peer,
                    json!({"v":1,"type":"hello","proof":proof}),
                )
                .await;
                packet = message(&self.id, &self.text);
            }
        }
        send(endpoint, self.peer, packet).await;
    }
}

struct PendingSignal {
    id: String,
    peer: PeerIdentity,
    event: Event,
    attempt: usize,
    sent: Instant,
}

impl PendingSignal {
    fn deadline(&self) -> Instant {
        self.sent + Duration::from_millis([600, 1500, 3200][self.attempt])
    }

    async fn transmit(&self, endpoint: &FipsEndpoint) {
        send(
            endpoint,
            self.peer,
            json!({"v":1,"type":"signal","event":self.event}),
        )
        .await;
    }
}

struct PendingProbe {
    peer: PeerIdentity,
    attempt: usize,
    next_at: Instant,
}

struct LanPeerRecord {
    pubkey: String,
    name: String,
    peer: PeerIdentity,
    updated_at: u64,
    expires_at: u64,
    last_seen: Instant,
}

struct LanConfigEntry {
    config: PeerConfig,
    peer: PeerIdentity,
    seen_at: Instant,
}

#[derive(Default)]
struct LanState {
    configs: HashMap<[u8; 32], LanConfigEntry>,
    peers: HashMap<String, LanPeerRecord>,
    probes: Vec<PendingProbe>,
    card_sent: HashMap<[u8; 32], Instant>,
    hello_sent: HashMap<[u8; 32], Instant>,
    cached_card: Option<(Event, Option<String>, Instant)>,
    last_emitted: Vec<DiscoveredLanPeer>,
}

impl LanState {
    fn card(&mut self, keys: &Keys, local_fips: &str, name: Option<&str>) -> Option<Event> {
        let now_inst = Instant::now();
        if let Some((ev, cached_name, created)) = &self.cached_card
            && cached_name.as_deref() == name
            && created.elapsed() < LAN_CARD_REFRESH_INTERVAL
        {
            return Some(ev.clone());
        }
        let ev = build_lan_card(keys, local_fips, name, now()).ok()?;
        self.cached_card = Some((ev.clone(), name.map(str::to_owned), now_inst));
        Some(ev)
    }

    fn invalidate_card(&mut self) {
        self.cached_card = None;
    }

    fn record_card(
        &mut self,
        pubkey: String,
        name: String,
        peer: PeerIdentity,
        updated_at: u64,
        expires_at: u64,
    ) {
        let now_inst = Instant::now();
        // Keep one entry per Nostr pubkey (latest card wins) and drop stale bindings for this FIPS peer.
        self.peers
            .retain(|k, v| k == &pubkey || !same(v.peer, peer));
        if self.peers.len() >= MAX_LAN_PEERS
            && !self.peers.contains_key(&pubkey)
            && let Some(oldest) = self
                .peers
                .iter()
                .min_by_key(|(_, v)| v.last_seen)
                .map(|(k, _)| k.clone())
        {
            self.peers.remove(&oldest);
        }
        if self
            .peers
            .get(&pubkey)
            .is_some_and(|prev| prev.updated_at > updated_at)
        {
            return;
        }
        self.probes.retain(|p| !same(p.peer, peer));
        self.peers.insert(
            pubkey.clone(),
            LanPeerRecord {
                pubkey,
                name,
                peer,
                updated_at,
                expires_at,
                last_seen: now_inst,
            },
        );
    }

    fn remove_by_peer(&mut self, peer: PeerIdentity) {
        let bytes = peer.pubkey_bytes();
        self.peers.retain(|_, v| !same(v.peer, peer));
        self.probes.retain(|p| !same(p.peer, peer));
        self.card_sent.remove(&bytes);
        self.hello_sent.remove(&bytes);
    }

    fn peer_for_pubkey(&self, pubkey: &str, at: u64) -> Option<PeerIdentity> {
        self.peers
            .get(pubkey)
            .filter(|r| r.expires_at > at && r.last_seen.elapsed() <= LAN_PEER_STALE)
            .map(|r| r.peer)
    }

    fn pubkey_for_peer(&self, peer: PeerIdentity, at: u64) -> Option<&str> {
        self.peers
            .values()
            .find(|r| {
                same(r.peer, peer) && r.expires_at > at && r.last_seen.elapsed() <= LAN_PEER_STALE
            })
            .map(|r| r.pubkey.as_str())
    }

    fn all_peer_identities(&self) -> Vec<PeerIdentity> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for rec in self.peers.values() {
            if seen.insert(rec.peer.pubkey_bytes()) {
                out.push(rec.peer);
            }
        }
        for cfg in self.configs.values() {
            if seen.insert(cfg.peer.pubkey_bytes()) {
                out.push(cfg.peer);
            }
        }
        out
    }

    fn merge_discovered(
        &mut self,
        discovered: Vec<PeerConfig>,
        local_bytes: [u8; 32],
    ) -> (Vec<PeerConfig>, Vec<PeerIdentity>) {
        let now_inst = Instant::now();
        self.configs.retain(|bytes, entry| {
            entry.seen_at.elapsed() < Duration::from_secs(90)
                || self.peers.values().any(|p| p.peer.pubkey_bytes() == *bytes)
        });
        let mut to_probe = Vec::new();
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
            let fresh_card = self
                .peers
                .values()
                .any(|p| same(p.peer, peer) && p.last_seen.elapsed() < LAN_KEEPALIVE_INTERVAL);
            self.configs.insert(
                bytes,
                LanConfigEntry {
                    config: cfg,
                    peer,
                    seen_at: now_inst,
                },
            );
            if !fresh_card {
                to_probe.push(peer);
                if !self.probes.iter().any(|p| same(p.peer, peer))
                    && self.probes.len() < MAX_LAN_PEERS
                {
                    self.probes.push(PendingProbe {
                        peer,
                        attempt: 0,
                        next_at: now_inst + Duration::from_millis(350),
                    });
                }
            }
        }
        let merged = self
            .configs
            .values()
            .take(MAX_LAN_PEERS)
            .map(|e| e.config.clone())
            .collect();
        (merged, to_probe)
    }

    fn next_probe_deadline(&self) -> Option<Instant> {
        self.probes.iter().map(|p| p.next_at).min()
    }

    fn pop_due_probes(&mut self) -> Vec<PeerIdentity> {
        let now_inst = Instant::now();
        let mut due = Vec::new();
        let mut i = 0;
        while i < self.probes.len() {
            if self.probes[i].next_at <= now_inst {
                due.push(self.probes[i].peer);
                if self.probes[i].attempt < 2 {
                    self.probes[i].attempt += 1;
                    let delay = if self.probes[i].attempt == 1 {
                        Duration::from_millis(900)
                    } else {
                        Duration::from_millis(1800)
                    };
                    self.probes[i].next_at = now_inst + delay;
                    i += 1;
                } else {
                    self.probes.swap_remove(i);
                }
            } else {
                i += 1;
            }
        }
        due
    }

    fn snapshot_if_changed(&mut self, at: u64) -> Option<Vec<DiscoveredLanPeer>> {
        self.peers
            .retain(|_, r| r.expires_at > at && r.last_seen.elapsed() <= LAN_PEER_STALE);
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
        self.probes.clear();
        self.card_sent.clear();
        self.hello_sent.clear();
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

fn signal_id(packet: &Value) -> Option<&str> {
    packet["id"].as_str().filter(|id| {
        id.len() == 64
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

async fn send_lan_bye_to_all(endpoint: &FipsEndpoint, lan: &LanState) {
    let bye = json!({"v":1,"type":"lan_bye"});
    for peer in lan.all_peer_identities() {
        send(endpoint, peer, bye.clone()).await;
    }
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
    let has_keys = keys.is_some();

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
    let endpoint = net::bind(identity, config).await?;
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

    let mut lan = LanState::default();
    let (lan_tx, mut lan_rx) = mpsc::channel::<Vec<PeerConfig>>(2);
    let mut lan_scan_task: Option<tokio::task::JoinHandle<()>> = None;
    let mut lan_advert: Option<Advertisement> = None;

    if cfg.should_advertise(has_keys) {
        lan_advert = Advertisement::start(&endpoint, &lan_scope()).await.ok();
        let _ = updates.try_send(Update::LanAdvertising(lan_advert.is_some()));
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
        proof = Some(ev);
    }
    let mut ticker = interval(Duration::from_secs(90));
    ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut lan_tick = interval(Duration::from_secs(4));
    lan_tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut publishing: Option<tokio::task::JoinHandle<()>> = None;
    let mut pending = Vec::<Pending>::new();
    let mut pending_signals = Vec::<PendingSignal>::new();
    let mut batch = Vec::new();
    let mut quota = (now(), 0);

    loop {
        let next_msg = pending.iter().map(Pending::deadline).min();
        let next_sig = pending_signals.iter().map(PendingSignal::deadline).min();
        let next_probe = lan.next_probe_deadline();
        let next = [next_msg, next_sig, next_probe].into_iter().flatten().min();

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
                // Promote any already-discovered LAN peers that just became friends.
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

                if name_changed {
                    lan.invalidate_card();
                }

                if !cfg.lan_enabled && was_lan_enabled {
                    if lan_advert.take().is_some() {
                        send_lan_bye_to_all(&endpoint, &lan).await;
                        let _ = updates.try_send(Update::LanAdvertising(false));
                    }
                    if let Some(task) = lan_scan_task.take() {
                        task.abort();
                    }
                    let _ = endpoint.update_peers(Vec::new()).await;
                    if lan.clear() {
                        let _ = updates.try_send(Update::LanPeers(Vec::new()));
                    }
                } else {
                    let now_advertising = cfg.should_advertise(has_keys);
                    if now_advertising && !was_advertising {
                        lan_advert = Advertisement::start(&endpoint, &lan_scope()).await.ok();
                        let _ = updates.try_send(Update::LanAdvertising(lan_advert.is_some()));
                        if let Some(ref k) = keys
                            && let Some(card) = lan.card(k, &local, cfg.display_name.as_deref())
                        {
                            for peer in lan.all_peer_identities() {
                                send(&endpoint, peer, json!({"v":1,"type":"lan_card","card":card})).await;
                                lan.card_sent.insert(peer.pubkey_bytes(), Instant::now());
                            }
                        }
                    } else if !now_advertising && was_advertising {
                        if lan_advert.take().is_some() {
                            send_lan_bye_to_all(&endpoint, &lan).await;
                            let _ = updates.try_send(Update::LanAdvertising(false));
                        }
                    } else if now_advertising && name_changed
                        && let Some(ref k) = keys
                        && let Some(card) = lan.card(k, &local, cfg.display_name.as_deref())
                    {
                        for peer in lan.all_peer_identities() {
                            send(&endpoint, peer, json!({"v":1,"type":"lan_card","card":card})).await;
                            lan.card_sent.insert(peer.pubkey_bytes(), Instant::now());
                        }
                    }
                    if cfg.lan_enabled
                        && ((cfg.browsing && !was_browsing) || (!was_lan_enabled && (cfg.browsing || now_advertising)))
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
                                for (pk, rec) in &lan.peers {
                                    if cfg.friend_keys.contains(pk) {
                                        send(&endpoint, rec.peer, json!({"v":1,"type":"hello","proof":clear})).await;
                                    }
                                }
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
                            proof = Some(event.clone());
                            published_channel = Some(ch.clone());
                            // Share fresh encrypted presence directly with accepted friends on LAN.
                            for (pk, rec) in &lan.peers {
                                if cfg.friend_keys.contains(pk) {
                                    send(&endpoint, rec.peer, json!({"v":1,"type":"hello","proof":event})).await;
                                    lan.hello_sent.insert(rec.peer.pubkey_bytes(), Instant::now());
                                }
                            }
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
                if let Some(ch) = cfg.channel.as_ref() {
                    let ts = now().max(last_created_at + 1);
                    last_created_at = ts;
                    if let Ok(event) = build_encrypted_presence(ch, false, Some(&local), None, ts) {
                        proof = Some(event.clone());
                        published_channel = Some(ch.clone());
                        for (pk, rec) in &lan.peers {
                            if cfg.friend_keys.contains(pk) {
                                send(&endpoint, rec.peer, json!({"v":1,"type":"hello","proof":event})).await;
                                lan.hello_sent.insert(rec.peer.pubkey_bytes(), Instant::now());
                            }
                        }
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
                    let at = now();
                    if let Some(snapshot) = lan.snapshot_if_changed(at) {
                        let _ = updates.try_send(Update::LanPeers(snapshot));
                    }
                    // Keepalive probes for known LAN peers approaching staleness.
                    let stale_peers: Vec<PeerIdentity> = lan
                        .peers
                        .values()
                        .filter(|r| r.last_seen.elapsed() >= LAN_KEEPALIVE_INTERVAL)
                        .map(|r| r.peer)
                        .collect();
                    for peer in stale_peers {
                        send(&endpoint, peer, json!({"v":1,"type":"lan_probe"})).await;
                    }
                    let interval = if cfg.browsing {
                        Some(LAN_BROWSE_ACTIVE_INTERVAL)
                    } else if has_keys && cfg.online && !cfg.friend_keys.is_empty() {
                        Some(LAN_BROWSE_IDLE_INTERVAL)
                    } else {
                        None
                    };
                    if let Some(period) = interval
                        && last_lan_scan.elapsed() >= period
                    {
                        last_lan_scan = Instant::now();
                        spawn_lan_scan(&mut lan_scan_task, &lan_tx);
                    }
                }
            }
            Some(discovered) = lan_rx.recv() => {
                if cfg.lan_enabled {
                    let (merged, to_probe) = lan.merge_discovered(discovered, local_bytes);
                    if !merged.is_empty() {
                        let _ = endpoint.update_peers(merged).await;
                    }
                    let my_card = if cfg.should_advertise(has_keys) {
                        keys.as_ref().and_then(|k| lan.card(k, &local, cfg.display_name.as_deref()))
                    } else {
                        None
                    };
                    for peer in to_probe {
                        send(&endpoint, peer, json!({"v":1,"type":"lan_probe"})).await;
                        if let Some(ref card) = my_card {
                            send(&endpoint, peer, json!({"v":1,"type":"lan_card","card":card})).await;
                            lan.card_sent.insert(peer.pubkey_bytes(), Instant::now());
                        }
                    }
                }
            }
            Some((presence_results, wraps)) = directory.recv(), if directory_open => {
                let at = now();
                routes.apply_presence(&presence_results, at);
                crate::store::bandwidth::set_verified_friend_peers(routes.verified_friend_peers(at));
                if !presence_results.is_empty() {
                    let _ = updates.try_send(Update::Presence(presence_results));
                }
                for w in wraps {
                    let _ = updates.try_send(Update::Wrap(w));
                }
            }
            _ = sleep_until(next.unwrap_or_else(Instant::now)), if next.is_some() => {
                let now_inst = Instant::now();
                if let Some(i) = pending.iter().position(|p| p.deadline() <= now_inst) {
                    let item = &mut pending[i];
                    if item.attempt < 2 && routes.lookup(&item.key, now()).is_some_and(|p| same(p, item.peer)) {
                        item.attempt += 1;
                        item.transmit(&endpoint, proof.as_ref()).await;
                    } else {
                        let item = pending.swap_remove(i);
                        let _ = updates.try_send(Update::Delivery(item.key, item.id, false));
                    }
                }
                if let Some(i) = pending_signals.iter().position(|s| s.deadline() <= now_inst) {
                    if pending_signals[i].attempt < 2 {
                        pending_signals[i].attempt += 1;
                        pending_signals[i].transmit(&endpoint).await;
                    } else {
                        pending_signals.swap_remove(i);
                    }
                }
                for peer in lan.pop_due_probes() {
                    send(&endpoint, peer, json!({"v":1,"type":"lan_probe"})).await;
                    if cfg.should_advertise(has_keys)
                        && let Some(ref k) = keys
                        && let Some(card) = lan.card(k, &local, cfg.display_name.as_deref())
                    {
                        send(&endpoint, peer, json!({"v":1,"type":"lan_card","card":card})).await;
                        lan.card_sent.insert(peer.pubkey_bytes(), Instant::now());
                    }
                }
            }
            command = out.recv() => {
                match command {
                    None => break,
                    Some(Send::RefreshLan) => {
                        if cfg.lan_enabled {
                            last_lan_scan = Instant::now();
                            spawn_lan_scan(&mut lan_scan_task, &lan_tx);
                            for peer in lan.all_peer_identities() {
                                send(&endpoint, peer, json!({"v":1,"type":"lan_probe"})).await;
                            }
                        }
                    }
                    Some(Send::ClearChannel(ch)) => {
                        let ts = now().max(last_created_at + 1);
                        last_created_at = ts;
                        if !offline_lan_test()
                            && let Ok(clear) = build_encrypted_presence(&ch, true, None, None, ts)
                        {
                            tokio::spawn(async move {
                                let _ = publish_event_to_relays(&clear).await;
                            });
                        }
                    }
                    Some(Send::PublishWrap(wrap)) => {
                        if !offline_lan_test() {
                            tokio::spawn(async move {
                                let _ = publish_event_to_relays(&wrap).await;
                            });
                        }
                    }
                    Some(Send::DirectSignal(recipient_hex, signal)) => {
                        if let Some(ref k) = keys
                            && cfg.lan_enabled
                            && pending_signals.len() < 16
                            && let Ok(recipient_pk) = PublicKey::from_hex(&recipient_hex)
                            && let Some(peer) = lan
                                .peer_for_pubkey(&recipient_hex, now())
                                .or_else(|| routes.lookup(&recipient_hex, now()))
                            && let Ok(ev) = build_direct_friend_signal(
                                k,
                                recipient_pk,
                                &local,
                                &signal,
                                now(),
                            )
                        {
                            let item = PendingSignal {
                                id: ev.id.to_hex(),
                                peer,
                                event: ev,
                                attempt: 0,
                                sent: Instant::now(),
                            };
                            item.transmit(&endpoint).await;
                            pending_signals.push(item);
                        }
                    }
                    Some(Send::Ack(key, id)) => {
                        let at = now();
                        if let Some(peer) = lan
                            .peer_for_pubkey(&key, at)
                            .filter(|_| cfg.friend_keys.contains(&key))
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
                            .filter(|_| cfg.friend_keys.contains(&key))
                            .or_else(|| routes.lookup(&key, at))
                            .filter(|_| pending.len() < 32)
                        else {
                            let _ = updates.try_send(Update::Delivery(key, id, false));
                            continue;
                        };
                        endpoint.register_peer_identity(peer).await.ok();
                        let item = Pending { key, id, peer, text, attempt: 0, sent: Instant::now() };
                        item.transmit(&endpoint, proof.as_ref()).await;
                        pending.push(item);
                    }
                }
            }
            result = rx.recv_batch_into(&mut batch, 16) => {
                result.context("Direct messages stopped")?;
                let at = now();
                if quota.0 != at { quota = (at, 0); }
                for frame in batch.drain(..) {
                    if frame.destination_port != PORT || frame.source_port != PORT || frame.data.len() > LIMIT || quota.1 >= 64 {
                        continue;
                    }
                    quota.1 += 1;
                    let peer = frame.source_peer;
                    let peer_full = peer.pubkey_full().to_string();
                    let Ok(packet) = serde_json::from_slice::<Value>(&frame.data) else { continue; };
                    if packet["v"] != 1 { continue; }
                    match packet["type"].as_str() {
                        Some("lan_probe") => {
                            if cfg.should_advertise(has_keys)
                                && let Some(ref k) = keys
                                && let Some(card) = lan.card(k, &local, cfg.display_name.as_deref())
                            {
                                send(&endpoint, peer, json!({"v":1,"type":"lan_card","card":card})).await;
                                lan.card_sent.insert(peer.pubkey_bytes(), Instant::now());
                                if let Some(pk) = lan.pubkey_for_peer(peer, at)
                                    && cfg.friend_keys.contains(pk)
                                    && let Some(ref p) = proof
                                {
                                    send(&endpoint, peer, json!({"v":1,"type":"hello","proof":p})).await;
                                    lan.hello_sent.insert(peer.pubkey_bytes(), Instant::now());
                                }
                            }
                        }
                        Some("lan_card") => {
                            if !cfg.lan_enabled {
                                continue;
                            }
                            let Some(raw) = packet.get("card") else { continue; };
                            let Ok(ev) = serde_json::from_value::<Event>(raw.clone()) else { continue; };
                            let Some(card) = verify_lan_card(&ev, &peer_full, at) else { continue; };
                            if keys.as_ref().is_some_and(|k| k.public_key().to_hex() == card.pubkey) {
                                continue;
                            }
                            let card_pk = card.pubkey.clone();
                            lan.record_card(
                                card.pubkey,
                                card.name,
                                peer,
                                card.updated_at,
                                card.expires_at,
                            );
                            if cfg.friend_keys.contains(&card_pk) {
                                routes.apply_lan_friend(&card_pk, peer, card.expires_at, card.updated_at);
                                if has_keys {
                                    crate::store::bandwidth::set_verified_friend_peers(
                                        routes.verified_friend_peers(at),
                                    );
                                }
                                if cfg.online
                                    && let Some(ref p) = proof
                                    && lan
                                        .hello_sent
                                        .get(&peer.pubkey_bytes())
                                        .is_none_or(|t| t.elapsed() >= Duration::from_secs(15))
                                {
                                    send(&endpoint, peer, json!({"v":1,"type":"hello","proof":p})).await;
                                    lan.hello_sent.insert(peer.pubkey_bytes(), Instant::now());
                                }
                            }
                            if cfg.should_advertise(has_keys)
                                && let Some(ref k) = keys
                                && lan
                                    .card_sent
                                    .get(&peer.pubkey_bytes())
                                    .is_none_or(|t| t.elapsed() >= Duration::from_secs(15))
                                && let Some(my_card) = lan.card(k, &local, cfg.display_name.as_deref())
                            {
                                send(&endpoint, peer, json!({"v":1,"type":"lan_card","card":my_card})).await;
                                lan.card_sent.insert(peer.pubkey_bytes(), Instant::now());
                            }
                            if let Some(snapshot) = lan.snapshot_if_changed(at) {
                                let _ = updates.try_send(Update::LanPeers(snapshot));
                            }
                        }
                        Some("lan_bye") => {
                            if !cfg.lan_enabled {
                                continue;
                            }
                            lan.remove_by_peer(peer);
                            if let Some(snapshot) = lan.snapshot_if_changed(at) {
                                let _ = updates.try_send(Update::LanPeers(snapshot));
                            }
                        }
                        Some("signal") => {
                            let Some(ref k) = keys else { continue; };
                            if !cfg.lan_enabled {
                                continue;
                            }
                            let Some(raw) = packet.get("event") else { continue; };
                            let Ok(ev) = serde_json::from_value::<Event>(raw.clone()) else { continue; };
                            let Some(opened) = open_direct_friend_signal(k, &ev, &peer_full, at) else {
                                continue;
                            };
                            send(&endpoint, peer, json!({"v":1,"type":"signal_ack","id":ev.id.to_hex()})).await;
                            let _ = updates.try_send(Update::Wrap(opened));
                        }
                        Some("signal_ack") => {
                            let Some(id) = signal_id(&packet) else { continue; };
                            if let Some(i) = pending_signals
                                .iter()
                                .position(|s| s.id == id && same(s.peer, peer))
                            {
                                pending_signals.swap_remove(i);
                            }
                        }
                        Some("hello") if packet.get("proof").is_some() => {
                            let Some(ref k) = keys else { continue; };
                            if let Some(result) = routes.verify_hello_result(&packet, peer, k.public_key(), at) {
                                crate::store::bandwidth::set_verified_friend_peers(
                                    routes.verified_friend_peers(at),
                                );
                                let _ = updates.try_send(Update::Presence(vec![result]));
                            }
                        }
                        Some("msg") => {
                            let Some(ref k) = keys else { continue; };
                            if !cfg.online {
                                continue;
                            }
                            let Some(id) = message_id(&packet) else { continue; };
                            let Some(text) = incoming_text(&packet) else { continue; };
                            if let Some(key) = routes.sender(&packet, peer, k.public_key(), at) {
                                crate::store::bandwidth::set_verified_friend_peers(
                                    routes.verified_friend_peers(at),
                                );
                                let _ = updates.try_send(Update::Message(key, id.into(), text));
                            } else if packet.get("proof").is_none() {
                                send(&endpoint, peer, json!({"v":1,"type":"need_proof","id":id})).await;
                            }
                        }
                        Some(kind @ ("ack" | "need_proof")) => {
                            if !has_keys || !cfg.online {
                                continue;
                            }
                            let Some(id) = message_id(&packet) else { continue; };
                            let Some(i) = pending.iter().position(|p| p.id == id && same(p.peer, peer)) else {
                                continue;
                            };
                            if kind == "ack" {
                                let item = pending.swap_remove(i);
                                let _ = updates.try_send(Update::Delivery(item.key, item.id, true));
                            } else if pending[i].attempt == 0 {
                                pending[i].attempt = 1;
                                pending[i].transmit(&endpoint, proof.as_ref()).await;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    if lan_advert.take().is_some() {
        send_lan_bye_to_all(&endpoint, &lan).await;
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
                item.transmit(&source, Some(&proof)).await;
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
        let mut lan = LanState::default();
        let (merged, to_probe) = lan.merge_discovered(
            vec![
                PeerConfig::for_peer_with_address(local_peer, "udp", "127.0.0.1:9001"),
                PeerConfig::for_peer_with_address(remote_peer, "udp", "127.0.0.1:9002"),
            ],
            local.pubkey_bytes(),
        );
        assert_eq!(merged.len(), 1);
        assert_eq!(to_probe.len(), 1);
        assert!(same(to_probe[0], remote_peer));
    }
}
