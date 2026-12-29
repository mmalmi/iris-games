use super::{
    Link, now,
    protocol::{
        DecryptedPresenceResult, FRIEND_WRAP_JITTER_SEC, FRIEND_WRAP_TTL_SEC, FriendPresenceGrant,
        OpenedFriendWrap, PresenceChannel, build_encrypted_presence, decrypt_presence,
        open_friend_wrap,
    },
};
use crate::net::{
    self,
    announce::{publish_event_to_relays, query_friend_wraps, query_presence_channels},
};
use anyhow::{Context, Result};
use fips_core::{
    FipsEndpoint, Identity, PeerIdentity,
    config::{TransportInstances, WebSocketConfig},
};
use nostr::{Event, Keys, PublicKey};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use tokio::{
    sync::{mpsc, watch},
    time::{Duration, Instant, MissedTickBehavior, interval, sleep_until},
};

const PORT: u16 = 39521;
const LIMIT: usize = 1280;
const MAX_PEERS: usize = 128;

#[derive(Clone)]
pub(super) struct TransportConfig {
    pub online: bool,
    pub channel: PresenceChannel,
    pub grants: Vec<FriendPresenceGrant>,
}

pub(super) enum Send {
    Text(String, String, String),
    Ack(String, String),
    ClearChannel(PresenceChannel),
    PublishWrap(Event),
}

pub(super) enum Update {
    Online(bool),
    Presence(Vec<DecryptedPresenceResult>),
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

pub(super) fn start(keys: Keys, initial: TransportConfig) -> Result<Link> {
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
    directory: HashMap<String, Route>,
}

impl Routes {
    fn set_grants(&mut self, grants: &[FriendPresenceGrant]) {
        self.grants = grants
            .iter()
            .filter(|g| g.is_valid())
            .map(|g| (g.channel_pk.clone(), g.clone()))
            .collect();
        let allowed: HashSet<&str> = grants.iter().map(|g| g.pubkey.as_str()).collect();
        self.directory.retain(|pk, _| allowed.contains(pk.as_str()));
    }

    fn lookup(&self, key: &str, at: u64) -> Option<PeerIdentity> {
        self.directory
            .get(key)
            .filter(|r| r.expires > at)
            .map(|r| r.peer)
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

    fn sender(
        &mut self,
        packet: &Value,
        source: PeerIdentity,
        owner: PublicKey,
        at: u64,
    ) -> Option<String> {
        if let Some(value) = packet.get("proof") {
            let event: Event = serde_json::from_value(value.clone()).ok()?;
            let grant = self.grants.get(&event.pubkey.to_hex())?;
            let DecryptedPresenceResult::Presence(p) = decrypt_presence(grant, &event, at)? else {
                return None;
            };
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
            return Some(p.pubkey);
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

async fn run(
    keys: Keys,
    mut out: mpsc::Receiver<Send>,
    updates: mpsc::Sender<Update>,
    mut config_rx: watch::Receiver<TransportConfig>,
) -> Result<()> {
    let identity = Identity::generate();
    let local = identity.pubkey_full().to_string();
    let mut config = net::base_config();
    config.transports.websocket = TransportInstances::Single(WebSocketConfig {
        seed_urls: net::SEEDS.iter().map(|s| s.to_string()).collect(),
        ..Default::default()
    });
    let endpoint = net::bind(identity, config).await?;
    let rx = endpoint.register_service_receiver(PORT).await?;
    let (tx, mut directory) = mpsc::channel(4);
    let directory_task = tokio::spawn(poll_directory(keys.clone(), config_rx.clone(), tx));

    let mut cfg = config_rx.borrow().clone();
    let mut routes = Routes::default();
    routes.set_grants(&cfg.grants);

    let mut proof: Option<Event> = None;
    let mut published_channel: Option<PresenceChannel> = None;
    let mut last_created_at: u64 = 0;
    let mut ticker = interval(Duration::from_secs(90));
    ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut publishing: Option<tokio::task::JoinHandle<()>> = None;
    let mut pending = Vec::<Pending>::new();
    let mut batch = Vec::new();
    let mut quota = (now(), 0);

    loop {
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
                let prev_ch = cfg.channel.clone();
                cfg = next_cfg;
                routes.set_grants(&cfg.grants);
                if (!cfg.online && was_online) || (was_online && prev_ch.channel_pk != cfg.channel.channel_pk) {
                    if let Some(old_ch) = published_channel.take() {
                        let ts = now().max(last_created_at + 1);
                        last_created_at = ts;
                        if let Ok(clear) = build_encrypted_presence(&old_ch, true, None, None, ts) {
                            tokio::spawn(async move {
                                let _ = publish_event_to_relays(&clear).await;
                            });
                        }
                    }
                    proof = None;
                    if !cfg.online {
                        let _ = updates.try_send(Update::Online(false));
                    }
                }
                if cfg.online {
                    let ts = now().max(last_created_at + 1);
                    last_created_at = ts;
                    if let Ok(event) = build_encrypted_presence(&cfg.channel, false, Some(&local), None, ts) {
                        proof = Some(event.clone());
                        published_channel = Some(cfg.channel.clone());
                        let updates = updates.clone();
                        publishing = Some(tokio::spawn(async move {
                            let ok = publish_event_to_relays(&event).await;
                            let _ = updates.send(Update::Online(ok)).await;
                        }));
                    }
                }
            }
            _ = ticker.tick(), if cfg.online => {
                let ts = now().max(last_created_at + 1);
                last_created_at = ts;
                if let Ok(event) = build_encrypted_presence(&cfg.channel, false, Some(&local), None, ts) {
                    proof = Some(event.clone());
                    published_channel = Some(cfg.channel.clone());
                    let updates = updates.clone();
                    publishing = Some(tokio::spawn(async move {
                        let ok = publish_event_to_relays(&event).await;
                        let _ = updates.send(Update::Online(ok)).await;
                    }));
                }
            }
            Some((presence_results, wraps)) = directory.recv() => {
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
                let Some(i) = pending.iter().position(|p| p.deadline() <= Instant::now()) else {
                    continue;
                };
                let item = &mut pending[i];
                if item.attempt < 2 && routes.lookup(&item.key, now()).is_some_and(|p| same(p, item.peer)) {
                    item.attempt += 1;
                    item.transmit(&endpoint, proof.as_ref()).await;
                } else {
                    let item = pending.swap_remove(i);
                    let _ = updates.try_send(Update::Delivery(item.key, item.id, false));
                }
            }
            command = out.recv() => {
                match command {
                    None => break,
                    Some(Send::ClearChannel(ch)) => {
                        let ts = now().max(last_created_at + 1);
                        last_created_at = ts;
                        if let Ok(clear) = build_encrypted_presence(&ch, true, None, None, ts) {
                            tokio::spawn(async move {
                                let _ = publish_event_to_relays(&clear).await;
                            });
                        }
                    }
                    Some(Send::PublishWrap(wrap)) => {
                        tokio::spawn(async move {
                            let _ = publish_event_to_relays(&wrap).await;
                        });
                    }
                    Some(Send::Ack(key, id)) => {
                        if let Some(peer) = routes.lookup(&key, now()) {
                            send(&endpoint, peer, json!({"v":1,"type":"ack","id":id})).await;
                        }
                    }
                    Some(Send::Text(key, id, text)) => {
                        if !cfg.online {
                            let _ = updates.try_send(Update::Delivery(key, id, false));
                            continue;
                        }
                        let Some(peer) = routes.lookup(&key, now()).filter(|_| pending.len() < 32) else {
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
                if !cfg.online {
                    batch.clear();
                    continue;
                }
                let at = now();
                if quota.0 != at { quota = (at, 0); }
                for frame in batch.drain(..) {
                    if frame.destination_port != PORT || frame.source_port != PORT || frame.data.len() > LIMIT || quota.1 >= 48 {
                        continue;
                    }
                    quota.1 += 1;
                    let peer = frame.source_peer;
                    let Ok(packet) = serde_json::from_slice::<Value>(&frame.data) else { continue; };
                    if packet["v"] != 1 { continue; }
                    match packet["type"].as_str() {
                        Some("hello") if packet.get("proof").is_some() => {
                            if routes.sender(&packet, peer, keys.public_key(), at).is_some() {
                                crate::store::bandwidth::set_verified_friend_peers(
                                    routes.verified_friend_peers(at),
                                );
                            }
                        }
                        Some("msg") => {
                            let Some(id) = message_id(&packet) else { continue; };
                            let Some(text) = incoming_text(&packet) else { continue; };
                            if let Some(key) = routes.sender(&packet, peer, keys.public_key(), at) {
                                crate::store::bandwidth::set_verified_friend_peers(
                                    routes.verified_friend_peers(at),
                                );
                                let _ = updates.try_send(Update::Message(key, id.into(), text));
                            } else if packet.get("proof").is_none() {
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
                                pending[i].transmit(&endpoint, proof.as_ref()).await;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    crate::store::bandwidth::set_verified_friend_peers(HashSet::new());
    directory_task.abort();
    if let Some(task) = publishing {
        task.abort();
    }
    let _ = endpoint.shutdown().await;
    if let Some(ch) = published_channel {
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
    async fn encrypted_local_dm_reaches_the_authenticated_friend_and_returns_an_ack() -> Result<()> {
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
        routes.set_grants(&[FriendPresenceGrant {
            pubkey: alice.public_key().to_hex(),
            channel_pk: alice_channel.channel_pk.clone(),
            read_sk: alice_channel.read_sk.clone(),
            epoch: alice_channel.epoch,
        }]);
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
}
