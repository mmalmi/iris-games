use super::{Link, now};
use crate::net::{
    self,
    announce::{extract_follows, publish_event_to_relays, query_social_lists, single_tag},
};
use anyhow::{Context, Result};
use fips_core::{
    FipsEndpoint, Identity, PeerIdentity,
    config::{TransportInstances, WebSocketConfig},
};
use nostr::{Event, EventBuilder, Keys, Kind, PublicKey, Tag, Timestamp};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use tokio::{
    sync::{mpsc, watch},
    time::{Duration, Instant, MissedTickBehavior, interval, sleep_until},
};

const PORT: u16 = 39521;
const KIND: u16 = 30315;
const LIMIT: usize = 1280;
const TTL: u64 = 180;
const MAX_PEERS: usize = 384;

pub(super) enum Send {
    Text(String, String, String),
    Ack(String, String),
}
pub(super) enum Update {
    Online(bool),
    Contacts(HashSet<String>, HashSet<String>),
    Message(String, String, String),
    Delivery(String, String, bool),
}

pub(super) fn clean(raw: &str) -> String {
    raw.trim().chars().filter(|c| !c.is_control() && !matches!(c,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')).take(500).collect()
}

fn presence(keys: &Keys, peer: Option<&str>, at: u64) -> Result<Event> {
    let expiry = at + if peer.is_some() { TTL } else { 60 };
    let mut tags = vec![
        Tag::parse(["d", "iris-games"])?,
        Tag::parse(["expiration", &expiry.to_string()])?,
    ];
    if let Some(key) = peer {
        tags.push(Tag::parse(["fips", key])?);
    }
    Ok(
        EventBuilder::new(Kind::from(KIND), if peer.is_some() { "Online" } else { "" })
            .tags(tags)
            .custom_created_at(Timestamp::from(at))
            .sign_with_keys(keys)?,
    )
}

#[derive(Clone, Copy)]
struct Route {
    peer: PeerIdentity,
    expires: u64,
    created: u64,
}
fn verified(event: &Event, source: Option<PeerIdentity>, at: u64) -> Option<Route> {
    let created = event.created_at.as_secs();
    if event.kind != Kind::from(KIND)
        || event.tags.len() > 16
        || event.content.trim().is_empty()
        || event.content.chars().count() > 160
        || single_tag(event, "d") != Some("iris-games")
        || created > at + 120
        || at.saturating_sub(created) > TTL * 3
    {
        return None;
    }
    let expires = single_tag(event, "expiration")?
        .parse::<u64>()
        .ok()?
        .min(created + TTL * 3);
    if expires <= at {
        return None;
    }
    let key = single_tag(event, "fips")?;
    if key.len() != 66 || !key.starts_with("02") && !key.starts_with("03") {
        return None;
    }
    let peer = PeerIdentity::from_pubkey_full(key.parse().ok()?);
    if source.is_some_and(|p| p.pubkey_bytes() != peer.pubkey_bytes()) || event.verify().is_err() {
        return None;
    }
    Some(Route {
        peer,
        expires,
        created,
    })
}

pub(super) fn start(keys: Keys) -> Result<Link> {
    let (send, out) = mpsc::channel(32);
    let (updates, events) = mpsc::channel(64);
    let (targets, watch) = watch::channel(Vec::new());
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    std::thread::Builder::new()
        .name("iris-friends".into())
        .stack_size(4 * 1024 * 1024)
        .spawn(move || {
            let _ = rt.block_on(run(keys, out, updates, watch));
        })?;
    Ok(Link {
        send,
        events,
        targets,
    })
}

async fn send(endpoint: &FipsEndpoint, peer: PeerIdentity, value: Value) {
    if let Ok(bytes) = serde_json::to_vec(&value)
        && bytes.len() <= LIMIT
    {
        let _ = endpoint.send_datagram(peer, PORT, PORT, bytes).await;
    }
}

async fn contacts(
    owner: PublicKey,
    mut extra: watch::Receiver<Vec<String>>,
    tx: mpsc::Sender<(HashSet<String>, Vec<Event>)>,
) {
    let mut follows = HashSet::new();
    let mut tick = interval(Duration::from_secs(60));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _=tick.tick()=>{
                if let Some(e)=query_social_lists(&[owner],&[3]).await.first(){
                    follows=extract_follows(e).into_iter().collect();
                }
            },
            result=extra.changed()=>if result.is_err(){break;},
        }
        let mut keys: Vec<_> = extra.borrow_and_update().clone();
        keys.extend(follows.iter().cloned());
        let mut seen = HashSet::new();
        let authors = keys
            .iter()
            .filter_map(|s| PublicKey::from_hex(s).ok())
            .filter(|&key| key != owner && seen.insert(key))
            .take(MAX_PEERS)
            .collect::<Vec<_>>();
        let mut events = vec![];
        for batch in authors.chunks(96) {
            events.extend(query_social_lists(batch, &[KIND]).await);
        }
        if tx.send((follows.clone(), events)).await.is_err() {
            break;
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
}

// Keep short-lived proofs from unsolicited peers separate from the directory.
// A forged association must never evict a friend's published route.
#[derive(Default)]
struct Routes {
    directory: HashMap<String, Route>,
    proofs: HashMap<String, Route>,
}

impl Routes {
    fn lookup(&self, key: &str, at: u64) -> Option<PeerIdentity> {
        [self.directory.get(key), self.proofs.get(key)]
            .into_iter()
            .flatten()
            .filter(|r| r.expires > at)
            .max_by_key(|r| r.created)
            .map(|r| r.peer)
    }

    fn refresh(&mut self, events: Vec<Event>, at: u64) -> HashSet<String> {
        self.directory.retain(|_, r| r.expires > at);
        self.proofs.retain(|_, r| r.expires > at);
        for event in events {
            let key = event.pubkey.to_hex();
            if let Some(route) = verified(&event, None, at) {
                if self
                    .directory
                    .get(&key)
                    .is_some_and(|r| r.created > route.created)
                {
                    continue;
                }
                if self.directory.len() < MAX_PEERS || self.directory.contains_key(&key) {
                    self.directory.insert(key, route);
                }
            } else if event.content.is_empty() && single_tag(&event, "d") == Some("iris-games") {
                for set in [&mut self.directory, &mut self.proofs] {
                    if set
                        .get(&key)
                        .is_some_and(|r| r.created <= event.created_at.as_secs())
                    {
                        set.remove(&key);
                    }
                }
            }
        }
        self.directory
            .keys()
            .chain(self.proofs.keys())
            .cloned()
            .collect()
    }

    fn verified_friend_peers(&self, follows: &HashSet<String>, at: u64) -> HashSet<[u8; 32]> {
        follows
            .iter()
            .filter_map(|key| self.lookup(key, at))
            .map(|peer| peer.pubkey_bytes())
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
            let route = verified(&event, Some(source), at)?;
            if event.pubkey == owner {
                return None;
            }
            let key = event.pubkey.to_hex();
            self.proofs.retain(|_, r| r.expires > at);
            if self
                .proofs
                .get(&key)
                .is_none_or(|r| r.created <= route.created)
                && (self.proofs.len() < 64 || self.proofs.contains_key(&key))
            {
                self.proofs.insert(key.clone(), route);
            }
            return self
                .lookup(&key, at)
                .filter(|p| same(*p, source))
                .map(|_| key);
        }
        // Never guess who a sender is when two accounts claim the same address.
        let mut matches = self
            .directory
            .iter()
            .chain(&self.proofs)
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

    async fn transmit(&self, endpoint: &FipsEndpoint, proof: &Event) {
        let mut packet = message(&self.id, &self.text);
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
    extra: watch::Receiver<Vec<String>>,
) -> Result<()> {
    let identity = Identity::generate();
    let local = identity.pubkey_full().to_string();
    let mut config = net::base_config();
    // Routed messages never require granting arbitrary senders a direct IP path.
    config.transports.websocket = TransportInstances::Single(WebSocketConfig {
        seed_urls: net::SEEDS.iter().map(|s| s.to_string()).collect(),
        ..Default::default()
    });
    let endpoint = net::bind(identity, config).await?;
    let rx = endpoint.register_service_receiver(PORT).await?;
    let (tx, mut directory) = mpsc::channel(2);
    let directory_task = tokio::spawn(contacts(keys.public_key(), extra, tx));
    let mut proof = presence(&keys, Some(&local), now())?;
    let mut ticker = interval(Duration::from_secs(90));
    ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut publishing: Option<tokio::task::JoinHandle<()>> = None;
    let mut routes = Routes::default();
    let mut known_follows = HashSet::new();
    let mut pending = Vec::<Pending>::new();
    let mut batch = Vec::new();
    let mut quota = (now(), 0);
    loop {
        let next = pending.iter().map(Pending::deadline).min();
        tokio::select! {
            biased;
            _=updates.closed()=>break,
            _=ticker.tick()=>{
                proof=presence(&keys,Some(&local),now())?;
                let event=proof.clone();
                let updates=updates.clone();
                publishing=Some(tokio::spawn(async move{
                    let published=publish_event_to_relays(&event).await;
                    let _=updates.send(Update::Online(published)).await;
                }));
            },
            Some((follows, events)) = directory.recv() => {
                let at = now();
                let online = routes.refresh(events, at);
                known_follows = follows.clone();
                crate::store::bandwidth::set_verified_friend_peers(
                    routes.verified_friend_peers(&known_follows, at),
                );
                let _ = updates.try_send(Update::Contacts(follows, online));
            },
            _ = sleep_until(next.unwrap_or_else(Instant::now)), if next.is_some() => {
                let Some(i) = pending.iter().position(|p|p.deadline()<=Instant::now()) else {continue;};
                let item = &mut pending[i];
                if item.attempt < 2 && routes.lookup(&item.key,now()).is_some_and(|p|same(p,item.peer)) {
                    item.attempt += 1;
                    item.transmit(&endpoint,&proof).await;
                } else {
                    let item = pending.swap_remove(i);
                    let _ = updates.try_send(Update::Delivery(item.key,item.id,false));
                }
            },
            command = out.recv() => {
                match command {
                    None => break,
                    Some(Send::Ack(key,id)) => {
                        if let Some(peer)=routes.lookup(&key,now()){
                            send(&endpoint,peer,json!({"v":1,"type":"ack","id":id})).await;
                        }
                    }
                    Some(Send::Text(key,id,text)) => {
                        let Some(peer) = routes.lookup(&key,now()).filter(|_|pending.len()<32) else {
                            let _ = updates.try_send(Update::Delivery(key,id,false));
                            continue;
                        };
                        endpoint.register_peer_identity(peer).await.ok();
                        let item=Pending{key,id,peer,text,attempt:0,sent:Instant::now()};
                        item.transmit(&endpoint,&proof).await;
                        pending.push(item);
                    }
                }
            },
            result=rx.recv_batch_into(&mut batch,16)=>{
                result.context("Direct messages stopped")?;
                let at=now();
                if quota.0!=at{quota=(at,0);}
                for frame in batch.drain(..){
                    if frame.destination_port!=PORT || frame.source_port!=PORT || frame.data.len()>LIMIT || quota.1>=48 {continue;}
                    quota.1+=1;
                    let peer=frame.source_peer;
                    let Ok(packet)=serde_json::from_slice::<Value>(&frame.data) else {continue;};
                    if packet["v"]!=1 {continue;}
                    match packet["type"].as_str() {
                        Some("hello") if packet.get("proof").is_some() => {
                            if routes.sender(&packet,peer,keys.public_key(),at).is_some() {
                                crate::store::bandwidth::set_verified_friend_peers(
                                    routes.verified_friend_peers(&known_follows, at),
                                );
                            }
                        }
                        Some("msg") => {
                            let Some(id) = message_id(&packet) else {continue;};
                            let Some(text) = incoming_text(&packet) else {continue;};
                            if let Some(key)=routes.sender(&packet,peer,keys.public_key(),at) {
                                crate::store::bandwidth::set_verified_friend_peers(
                                    routes.verified_friend_peers(&known_follows, at),
                                );
                                let _ = updates.try_send(Update::Message(key,id.into(),text));
                            } else if packet.get("proof").is_none() {
                                send(&endpoint,peer,json!({"v":1,"type":"need_proof","id":id})).await;
                            }
                        }
                        Some(kind @ ("ack"|"need_proof")) => {
                            let Some(id) = message_id(&packet) else {continue;};
                            let Some(i)=pending.iter().position(|p|p.id==id && same(p.peer,peer)) else {continue;};
                            if kind=="ack" {
                                let item=pending.swap_remove(i);
                                let _ = updates.try_send(Update::Delivery(item.key,item.id,true));
                            } else if pending[i].attempt==0 {
                                pending[i].attempt=1;
                                pending[i].transmit(&endpoint,&proof).await;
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
    if let Ok(clear) = presence(&keys, None, now().max(proof.created_at.as_secs() + 1)) {
        publish_event_to_relays(&clear).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compatible_presence_is_signed_short_lived_and_bound_to_the_actual_transport() -> Result<()> {
        let keys = Keys::generate();
        let addr = Identity::generate().pubkey_full();
        let other = PeerIdentity::from_pubkey_full(Identity::generate().pubkey_full());
        let peer = PeerIdentity::from_pubkey_full(addr);
        let at = now();
        let mut event = presence(&keys, Some(&addr.to_string()), at)?;
        assert_eq!(event.kind.as_u16(), 30315);
        assert!(verified(&event, Some(peer), at).is_some());
        assert!(verified(&event, Some(other), at).is_none());
        assert!(verified(&event, Some(peer), at + TTL).is_none());
        assert!(verified(&presence(&keys, None, at)?, Some(peer), at).is_none());
        event.content = "forged".into();
        assert!(verified(&event, Some(peer), at).is_none());
        Ok(())
    }
    #[tokio::test]
    async fn encrypted_local_dm_reaches_the_signed_peer_and_returns_an_ack() -> Result<()> {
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
        let proof = presence(&alice, Some(&sender.pubkey_full().to_string()), now())?;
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
        let mut batch = Vec::new();
        timeout(Duration::from_secs(15), async {
            loop {
                item.transmit(&source, &proof).await;
                tokio::select! {
                    _=sleep(Duration::from_millis(300))=>continue,
                    result=rx.recv_batch_into(&mut batch,1)=>{result.unwrap();}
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
