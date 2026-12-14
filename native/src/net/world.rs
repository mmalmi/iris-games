//! Shared world discovery. Relays see a room-specific key and encrypted,
//! short-lived presence only. Game traffic stays on authenticated FIPS links.
use super::{MAX_MESH_PEERS, MAX_PEERS};
use anyhow::{Context, Result, ensure};
use fips_core::PeerIdentity;
use futures_util::{SinkExt, StreamExt};
use nostr::{Event, EventBuilder, Keys, Kind, SecretKey, Tag, Timestamp, nips::nip44};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, VecDeque};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::protocol::{Message, WebSocketConfig},
};

const KIND: u16 = 20078;
const FRESH: Duration = Duration::from_millis(7500);

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
enum Presence {
    Here {
        v: u8,
        peer: String,
        mode: String,
        epoch: u64,
        rev: u64,
        hosting: bool,
    },
}

struct Candidate {
    key: PeerIdentity,
    epoch: u64,
    rev: u64,
    hosting: bool,
    seen: Instant,
}

pub(super) struct World {
    pub elected: bool,
    pub seed: u32,
    pub tag: [u8; 16],
    pub writer: u32,
    pub invite: String,
    pub local: String,
    pub relays: Vec<String>,
    keys: Keys,
    peers: BTreeMap<String, Candidate>,
    dead: BTreeMap<String, Instant>,
    seen: VecDeque<nostr::EventId>,
    epoch: u64,
    max_epoch: u64,
    last_here: Option<Instant>,
    outgoing: watch::Sender<String>,
    events: mpsc::Sender<Event>,
    incoming: mpsc::Receiver<Event>,
    started: Instant,
}

fn derive(label: &str, secret: &str) -> [u8; 32] {
    Sha256::digest(format!("iris-games/world/{label}/v1/{secret}")).into()
}

impl World {
    pub fn new(fragment: Option<&str>, elected: bool, local: String) -> Result<Self> {
        let invite = fragment
            .map(str::to_owned)
            .unwrap_or_else(|| format!("#world={}", hex::encode(rand::random::<[u8; 32]>())));
        let secret = invite
            .strip_prefix("#world=")
            .context("Expected a world invite.")?;
        ensure!(
            (32..=64).contains(&secret.len())
                && secret
                    .bytes()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
            "Invalid world invite."
        );
        let keys = Keys::new(SecretKey::from_slice(&derive("channel", secret))?);
        let seed = u32::from_le_bytes(derive("seed", secret)[..4].try_into().unwrap());
        let tag = derive("fips", secret)[..16].try_into().unwrap();
        let writer =
            u32::from_le_bytes(derive("writer-id", &local)[..4].try_into().unwrap()).max(1);
        let relays = std::iter::once("wss://temp.iris.to")
            .chain(crate::store::RELAYS)
            .map(str::to_owned)
            .collect();
        let (events, incoming) = mpsc::channel(64);
        Ok(Self {
            elected,
            writer,
            local,
            invite,
            tag,
            keys,
            seed: if seed == 0 { 1337 } else { seed },
            relays,
            peers: BTreeMap::new(),
            dead: BTreeMap::new(),
            seen: VecDeque::new(),
            epoch: 0,
            max_epoch: 0,
            last_here: None,
            started: Instant::now(),
            outgoing: watch::channel(String::new()).0,
            events,
            incoming,
        })
    }

    pub fn start(&mut self) -> Result<()> {
        // Endpoint initialization can itself take seconds. Start the discovery
        // window when we actually subscribe to encrypted presence.
        self.started = Instant::now();
        let public = self.keys.public_key().to_hex();
        for url in &self.relays {
            tokio::spawn(relay(
                url.clone(),
                public.clone(),
                self.outgoing.subscribe(),
                self.events.clone(),
            ));
        }
        self.publish(false, false)
    }

    fn mode(&self) -> &'static str {
        if self.elected { "elected" } else { "mesh" }
    }

    pub fn publish(&mut self, hosting: bool, leaving: bool) -> Result<()> {
        let now = Timestamp::now();
        let packet = json!({"v":1,"t":if leaving {"bye"}else{"here"},"peer":self.local,
            "sentAt":now.as_secs()*1000,"epoch":self.epoch,"rev":0,"hosting":hosting,"mode":self.mode()});
        let pk = self.keys.public_key();
        let ciphertext = nip44::encrypt(
            self.keys.secret_key(),
            &pk,
            packet.to_string(),
            nip44::Version::V2,
        )?;
        let event = EventBuilder::new(Kind::from(KIND), ciphertext)
            .allow_self_tagging()
            .tags([
                Tag::public_key(pk),
                Tag::expiration(now + Duration::from_secs(60)),
            ])
            .sign_with_keys(&self.keys)?;
        self.outgoing
            .send_replace(json!(["EVENT", event]).to_string());
        self.last_here = Some(Instant::now());
        Ok(())
    }

    fn read(&mut self, event: Event) -> Option<Presence> {
        let pk = self.keys.public_key();
        if event.pubkey != pk
            || event.kind != Kind::from(KIND)
            || event
                .created_at
                .as_secs()
                .abs_diff(Timestamp::now().as_secs())
                > 15
            || event.content.len() > 2048
            || self.seen.contains(&event.id)
            || !event.tags.iter().any(|tag| *tag == Tag::public_key(pk))
            || event.verify().is_err()
        {
            return None;
        }
        self.seen.push_back(event.id);
        if self.seen.len() > 2048 {
            self.seen.pop_front();
        }
        let message = nip44::decrypt(self.keys.secret_key(), &pk, event.content).ok()?;
        serde_json::from_str(&message).ok()
    }

    fn peer_limit(&self) -> usize {
        if self.elected {
            MAX_PEERS
        } else {
            MAX_MESH_PEERS
        }
    }

    pub fn lost(&mut self, key: PeerIdentity) {
        let addr = key.pubkey_full().to_string();
        self.peers.remove(&addr);
        if self.dead.len() < self.peer_limit() * 2 {
            self.dead.insert(addr, Instant::now());
        }
    }

    // A room key is shared. Any member could write a "bye" for a different
    // player. Only an authenticated FIPS LEAVE or heartbeat timeout evicts
    // an admitted peer. Nonmembers of the live session age out here.
    pub fn poll(&mut self, hosting: bool) -> Result<()> {
        self.peers.retain(|_, p| p.seen.elapsed() < FRESH);
        self.dead
            .retain(|_, t| t.elapsed() < Duration::from_secs(10));
        let mut reply = false;
        for _ in 0..16 {
            let Ok(event) = self.incoming.try_recv() else {
                break;
            };
            let decoded = self.read(event);
            match decoded {
                Some(Presence::Here {
                    v: 1,
                    peer,
                    mode,
                    epoch,
                    rev,
                    hosting: announced,
                }) if peer != self.local
                    && mode == self.mode()
                    && !self.dead.contains_key(&peer)
                    && epoch <= (1 << 52)
                    && rev <= (1 << 52) =>
                {
                    let Some(key) = parse_peer(&peer) else {
                        continue;
                    };
                    if !self.peers.contains_key(&peer) {
                        if self.peers.len() >= self.peer_limit() {
                            continue;
                        }
                        reply = true;
                    }
                    self.max_epoch = self.max_epoch.max(epoch);
                    self.peers.insert(
                        peer,
                        Candidate {
                            key,
                            epoch,
                            rev,
                            hosting: announced,
                            seen: Instant::now(),
                        },
                    );
                }
                _ => {}
            }
        }
        if self
            .last_here
            .is_none_or(|t| t.elapsed() >= Duration::from_millis(if reply { 400 } else { 2200 }))
        {
            self.publish(hosting, false)?;
        }
        Ok(())
    }

    pub fn dial(&self) -> impl Iterator<Item = PeerIdentity> + '_ {
        self.peers.values().map(|p| p.key)
    }

    // Hosts outrank candidates, then highest epoch and revision, then lowest
    // compressed key. Retain a live FIPS host through relay interruptions.
    pub fn winner(
        &self,
        current: Option<PeerIdentity>,
        hosting: bool,
    ) -> Option<Option<PeerIdentity>> {
        let announced = self.peers.values().any(|p| p.hosting);
        // The relay is ephemeral and need not replay the current host. Give an
        // existing host a full 2.2 s heartbeat plus time to connect and deliver.
        if !announced && self.started.elapsed() < Duration::from_millis(3600) {
            return None;
        }
        if !announced && current.is_some() {
            return Some(current);
        }
        let mut best = (
            hosting,
            if hosting { self.epoch } else { 0 },
            0,
            std::cmp::Reverse(self.local.as_str()),
        );
        let mut winner = None;
        for (addr, p) in &self.peers {
            let order = (
                p.hosting,
                if p.hosting { p.epoch } else { 0 },
                if p.hosting { p.rev } else { 0 },
                std::cmp::Reverse(addr.as_str()),
            );
            if order > best {
                best = order;
                winner = Some(p.key);
            }
        }
        Some(winner)
    }

    pub fn transition(&mut self, hosting: bool) -> Result<()> {
        if hosting {
            self.epoch = self.max_epoch + 1;
            self.max_epoch = self.epoch;
        }
        self.publish(hosting, false)
    }
}

pub(super) fn parse_peer(peer: &str) -> Option<PeerIdentity> {
    if peer.len() != 66
        || !(peer.starts_with("02") || peer.starts_with("03"))
        || !peer
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    {
        return None;
    }
    Some(PeerIdentity::from_pubkey_full(peer.parse().ok()?))
}

async fn relay(
    url: String,
    public: String,
    mut outgoing: watch::Receiver<String>,
    incoming: mpsc::Sender<Event>,
) {
    while !incoming.is_closed() {
        let config = WebSocketConfig::default()
            .max_frame_size(Some(65536))
            .max_message_size(Some(65536));
        let run = async {
            let (mut client, _) = tokio::time::timeout(
                Duration::from_secs(6),
                connect_async_with_config(&url, Some(config), false),
            )
            .await??;
            let filter = json!({"authors":[public],"kinds":[KIND],"#p":[public],"since":Timestamp::now().as_secs().saturating_sub(10)});
            client
                .send(Message::Text(
                    json!(["REQ", "world", filter]).to_string().into(),
                ))
                .await?;
            outgoing.mark_changed();
            loop {
                tokio::select! {
                    changed=outgoing.changed()=>{
                        changed?;
                        let message=outgoing.borrow_and_update().clone();
                        if !message.is_empty(){client.send(Message::Text(message.into())).await?;}
                    }
                    packet=client.next()=>{
                        let Some(message)=packet else{break;};
                        let Message::Text(text)=message? else {continue;};
                        let Ok((kind,sub,event))=serde_json::from_str::<(String,String,Event)>(&text) else{continue;};
                        if kind=="EVENT" && sub=="world" && incoming.try_send(event).is_err(){break;}
                    }
                }
            }
            Ok::<_, anyhow::Error>(())
        };
        let _ = run.await;
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fips_core::Identity;

    fn world(invite: Option<&str>) -> World {
        World::new(invite, true, Identity::generate().pubkey_full().to_string()).unwrap()
    }

    fn event(w: &World) -> Event {
        let (_, ev): (String, Event) = serde_json::from_str(&w.outgoing.borrow()).unwrap();
        ev
    }

    #[test]
    fn waits_for_a_full_host_heartbeat_before_self_election() {
        let mut joining = world(None);
        joining.started -= Duration::from_millis(2100);
        assert!(joining.winner(None, false).is_none());
        joining.started -= Duration::from_secs(2);
        assert_eq!(joining.winner(None, false), Some(None));
    }

    #[test]
    fn encrypted_presence_validates_identity_and_ignores_replays() {
        let mut host = world(None);
        let mut peer = world(Some(&host.invite));
        host.transition(true).unwrap();
        let hello = event(&host);
        let mut tampered = hello.clone();
        tampered.content.push('a');
        assert!(peer.read(tampered).is_none());
        assert!(world(None).read(hello.clone()).is_none());
        peer.events.try_send(hello.clone()).unwrap();
        peer.poll(false).unwrap();
        assert!(peer.read(hello).is_none());
        let elected = peer.winner(None, false).unwrap().unwrap();
        assert_eq!(elected.pubkey_full().to_string(), host.local);
        host.publish(false, true).unwrap();
        peer.events.try_send(event(&host)).unwrap();
        peer.poll(false).unwrap();
        assert_eq!(peer.winner(Some(elected), false), Some(Some(elected)));
        peer.lost(elected);
        peer.started -= Duration::from_secs(4);
        assert!(peer.winner(None, false).unwrap().is_none());
        peer.transition(true).unwrap();
        assert_eq!(peer.epoch, 2);
    }
}
