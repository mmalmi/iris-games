use super::codec::{self, Codec, half, packet};
use super::{
    Inbox, MAX_MESH_PEERS, MAX_MESSAGE, MAX_PEERS, PORT, Status,
    world::{World, parse_peer},
};
use anyhow::{Context, Result, bail, ensure};
use fips_core::{
    FipsEndpoint, PeerIdentity,
    config::{ConnectPolicy, PeerConfig},
};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot, watch};

const HELLO: u8 = 1;
const WELCOME: u8 = 2;
const LEAVE: u8 = 3;
const PING: u8 = 4;
const PONG: u8 = 5;
const AUTH_CHALLENGE: u8 = 9;
const AUTH_REJECT: u8 = 11;
const PEER_LEFT: u8 = 15;

struct Peer {
    key: PeerIdentity,
    id: u16,
    seen: Instant,
    codec: Codec,
}

pub(super) struct Room<'a> {
    endpoint: &'a FipsEndpoint,
    status: &'a watch::Sender<Status>,
    inbox: Arc<Mutex<Inbox>>,
    tag: [u8; 16],
    host: Option<PeerIdentity>,
    peers: Vec<Peer>,
    next_id: u16,
    started: Instant,
    last_hello: Option<Instant>,
    last_snapshot: Option<Instant>,
    world: Option<World>,
    last_dial: Option<Instant>,
}

impl<'a> Room<'a> {
    pub fn new(
        endpoint: &'a FipsEndpoint,
        status: &'a watch::Sender<Status>,
        inbox: Arc<Mutex<Inbox>>,
        host: Option<PeerIdentity>,
        tag: [u8; 16],
        world: Option<World>,
    ) -> Self {
        Self {
            endpoint,
            status,
            inbox,
            host,
            tag,
            peers: Vec::new(),
            next_id: 1,
            started: Instant::now(),
            last_hello: None,
            last_snapshot: None,
            world,
            last_dial: None,
        }
    }

    pub async fn run(
        &mut self,
        mut outgoing: mpsc::Receiver<Vec<u8>>,
        mut stop: oneshot::Receiver<()>,
    ) -> Result<()> {
        let receiver = self.endpoint.register_service_receiver(PORT).await?;
        if let Some(world) = self.world.as_mut() {
            world.start()?;
            if !world.elected {
                self.status.send_modify(|s| {
                    s.connected = true;
                    s.detail = "Mesh".into();
                });
            }
        } else if let Some(host) = self.host {
            self.endpoint.register_peer_identity(host).await?;
        } else {
            self.status.send_modify(|s| {
                s.connected = true;
                s.detail = "Hosting".into();
            });
        }
        let mut batch = Vec::new();
        let mut timer = tokio::time::interval(Duration::from_millis(100));
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = &mut stop => break,
                _ = timer.tick() => self.tick().await?,
                frame = outgoing.recv() => match frame {
                    None => break,
                    Some(bytes) => self.send(&bytes).await?,
                },
                n = receiver.recv_batch_into(&mut batch, 32) => {
                    n.context("Multiplayer service stopped.")?;
                    for message in batch.drain(..) {
                        if message.source_port==PORT && message.destination_port==PORT {
                            self.dispatch(message.source_peer,message.data.as_slice()).await?;
                        }
                    }
                }
            }
        }
        Ok(())
    }

    async fn dispatch(&mut self, key: PeerIdentity, data: &[u8]) -> Result<()> {
        if data.len() < 17 || data[..16] != self.tag {
            return Ok(());
        }
        let kind = data[16];
        let body = &data[17..];
        let mut index = self
            .peers
            .iter()
            .position(|p| p.key.pubkey_bytes() == key.pubkey_bytes());
        let role = self.status.borrow().role;
        if role == 0 {
            return Ok(());
        }
        if let Some(world) = &self.world
            && (kind == HELLO || (kind == WELCOME && role == 3))
        {
            let from = std::str::from_utf8(body).ok().and_then(parse_peer);
            if from.is_none_or(|p| p.pubkey_bytes() != key.pubkey_bytes()) {
                return Ok(());
            }
            if !world.elected {
                let local = world.local.clone();
                if let Some(i) = index {
                    self.peers[i].seen = Instant::now();
                } else {
                    if self.peers.len() >= MAX_MESH_PEERS || self.next_id == u16::MAX {
                        return Ok(());
                    }
                    self.add(from.unwrap(), self.next_id)?;
                    self.next_id += 1;
                    self.try_direct().await;
                }
                if kind == HELLO || index.is_none() {
                    self.control(key, WELCOME, local.as_bytes()).await;
                }
                return Ok(());
            }
        }
        if let Some(host) = self.host {
            if key.pubkey_bytes() != host.pubkey_bytes() {
                return Ok(());
            }
            if index.is_none() {
                match kind {
                    AUTH_CHALLENGE => {
                        bail!("This host requires sign-in. Choose a link-only session.")
                    }
                    AUTH_REJECT => bail!("The host declined this session."),
                    WELCOME if body.len() == 6 && !matches!(half(body), 0 | u16::MAX) => {
                        let seed = u32::from_le_bytes(body[2..6].try_into().unwrap());
                        if self.world.as_ref().is_some_and(|w| w.seed != seed) {
                            return Ok(());
                        }
                        self.add(host, 0)?;
                        self.status.send_modify(|s| {
                            s.peer_id = half(body) as u32;
                            s.seed = seed;
                            s.connected = true;
                            s.detail = "Connected".into();
                        });
                        // Offer a direct path only to an authenticated host, after admission.
                        self.try_direct().await;
                    }
                    _ => {}
                }
                return Ok(());
            }
        } else if kind == HELLO && (body.is_empty() || self.world.is_some()) {
            if index.is_none() {
                if self.peers.len() >= MAX_PEERS || self.next_id == u16::MAX {
                    self.control(key, AUTH_REJECT, b"This session is full.")
                        .await;
                    return Ok(());
                }
                index = Some(self.peers.len());
                self.add(key, self.next_id)?;
                self.next_id += 1;
                self.try_direct().await;
            }
            let peer = &mut self.peers[index.unwrap()];
            peer.seen = Instant::now();
            let mut welcome = [0; 6];
            welcome[..2].copy_from_slice(&peer.id.to_le_bytes());
            welcome[2..].copy_from_slice(&self.status.borrow().seed.to_le_bytes());
            self.control(key, WELCOME, &welcome).await;
            return Ok(());
        }
        let Some(index) = index else { return Ok(()) };
        let peer = &mut self.peers[index];
        peer.seen = Instant::now();
        match kind {
            LEAVE => self.remove(index).await?,
            PING if self.host.is_none() => self.control(key, PONG, &[]).await,
            codec::DATA if (1..=901).contains(&body.len()) => {
                self.inbox
                    .lock()
                    .unwrap()
                    .push_unreliable(peer.id, 0, body[0], &body[1..]);
            }
            codec::ACK => peer.codec.ack(body),
            codec::FRAGMENT => {
                if let Some((ack, message)) = peer.codec.accept(body) {
                    if let Some((channel, payload)) = message {
                        self.inbox
                            .lock()
                            .unwrap()
                            .push(peer.id, 0, channel, &payload)?;
                    }
                    self.control(key, codec::ACK, &ack).await;
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn add(&mut self, key: PeerIdentity, id: u16) -> Result<()> {
        self.inbox.lock().unwrap().push(id, 1, 0, &[])?;
        self.peers.push(Peer {
            key,
            id,
            seen: Instant::now(),
            codec: Codec::default(),
        });
        self.status
            .send_modify(|s| s.peer_count = self.peers.len() as u32);
        Ok(())
    }

    async fn remove(&mut self, index: usize) -> Result<()> {
        let peer = self.peers.swap_remove(index);
        self.inbox.lock().unwrap().push(peer.id, 2, 0, &[])?;
        self.status
            .send_modify(|s| s.peer_count = self.peers.len() as u32);
        self.try_direct().await;
        if let Some(world) = &mut self.world {
            world.lost(peer.key);
            if self.host.take().is_some() {
                self.status.send_modify(|s| {
                    s.role = 0;
                    s.connected = false;
                    s.peer_id = 0;
                    s.detail = "Electing host…".into();
                });
            }
            return Ok(());
        }
        ensure!(self.host.is_none(), "Disconnected from host.");
        for other in &self.peers {
            self.control(other.key, PEER_LEFT, &peer.id.to_le_bytes())
                .await;
        }
        Ok(())
    }

    async fn send(&mut self, mut frame: &[u8]) -> Result<()> {
        let mut count = 0;
        while !frame.is_empty() {
            count += 1;
            ensure!(
                frame.len() >= 8 && count <= 1024,
                "Invalid multiplayer frame."
            );
            let target = half(frame);
            let len = half(&frame[4..]) as usize;
            let size = (8 + len).next_multiple_of(4);
            ensure!(
                len <= MAX_MESSAGE && size <= frame.len(),
                "Invalid game packet length."
            );
            let reliable = frame[2] != 0;
            let channel = frame[3];
            let payload = &frame[8..8 + len];
            let shared_unrel = if !reliable && target == u16::MAX && payload.len() <= 900 {
                Some([self.tag.as_slice(), &[codec::DATA, channel], payload].concat())
            } else {
                None
            };
            for peer in &mut self.peers {
                if self.host.is_some() || target == u16::MAX || target == peer.id {
                    if let Some(ref pkt) = shared_unrel {
                        let _ = self
                            .endpoint
                            .send_datagram(peer.key, PORT, PORT, pkt.clone())
                            .await;
                    } else {
                        for packet in peer.codec.encode(&self.tag, reliable, channel, payload)? {
                            // Datagram send is best effort. Reliable frames remain in the codec until ACK.
                            let _ = self
                                .endpoint
                                .send_datagram(peer.key, PORT, PORT, packet)
                                .await;
                        }
                    }
                }
            }
            frame = &frame[size..];
        }
        Ok(())
    }

    async fn control(&self, to: PeerIdentity, kind: u8, body: &[u8]) {
        let _ = self
            .endpoint
            .send_datagram(to, PORT, PORT, packet(&self.tag, kind, body))
            .await;
    }

    async fn try_direct(&self) {
        let links = self.endpoint.peers().await.unwrap_or_default();
        let peers = self
            .peers
            .iter()
            .map(|peer| {
                let direct_udp = links.iter().any(|link| {
                    link.connected
                        && link.pubkey_bytes() == peer.key.pubkey_bytes()
                        && link.transport_type.as_deref() == Some("udp")
                });
                let full = peer.key.pubkey_full().to_string();
                let initiate = self.host.is_some()
                    || self
                        .world
                        .as_ref()
                        .is_some_and(|w| !w.elected && w.local < full);
                let mut config = PeerConfig::new(peer.key.npub(), "webrtc", full);
                // Both ends authorize UDP traversal. Only one should make an
                // outbound WebRTC offer, and a live UDP path needs none.
                if !initiate || direct_udp {
                    config.connect_policy = ConnectPolicy::Manual;
                    config.auto_reconnect = false;
                }
                config
            })
            .collect::<Vec<_>>();
        // Removing a world peer must also stop background direct retries.
        let _ = self.endpoint.update_peers(peers).await;
    }

    async fn tick_world(&mut self) -> Result<()> {
        let role = self.status.borrow().role;
        let Some(world) = self.world.as_mut() else {
            return Ok(());
        };
        world.poll(role == 1)?;
        if !world.elected {
            if self
                .last_dial
                .is_none_or(|t| t.elapsed() >= Duration::from_millis(700))
            {
                self.last_dial = Some(Instant::now());
                let peers: Vec<_> = world.dial().collect();
                let local = world.local.clone();
                for peer in peers {
                    if !self
                        .peers
                        .iter()
                        .any(|p| p.key.pubkey_bytes() == peer.pubkey_bytes())
                    {
                        self.control(peer, HELLO, local.as_bytes()).await;
                    }
                }
            }
            if self
                .last_hello
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(2))
            {
                self.last_hello = Some(Instant::now());
                for peer in &self.peers {
                    self.control(peer.key, PING, &[]).await;
                }
            }
            return Ok(());
        }
        if let Some(host) = self.host
            && self.peers.is_empty()
            && self.started.elapsed() > Duration::from_millis(4500)
        {
            world.lost(host);
            self.host = None;
        }
        let Some(winner) = world.winner(self.host, role == 1) else {
            return Ok(());
        };
        if winner == self.host && role == if winner.is_some() { 2 } else { 1 } {
            return Ok(());
        }
        let hosting = winner.is_none();
        world.transition(hosting)?;
        for peer in self.peers.drain(..) {
            let _ = self
                .endpoint
                .send_datagram(peer.key, PORT, PORT, packet(&self.tag, LEAVE, &[]))
                .await;
            self.inbox.lock().unwrap().push(peer.id, 2, 0, &[])?;
        }
        self.try_direct().await;
        self.next_id = 1;
        self.host = winner;
        self.last_hello = None;
        self.started = Instant::now();
        self.status.send_modify(|s| {
            s.role = if hosting { 1 } else { 2 };
            s.connected = hosting;
            s.peer_id = 0;
            s.peer_count = 0;
            s.detail = if hosting {
                "Hosting world".into()
            } else {
                "Joining world…".into()
            };
        });
        Ok(())
    }

    async fn tick(&mut self) -> Result<()> {
        self.tick_world().await?;
        if let Some(host) = self.host {
            let waiting = self.peers.is_empty();
            ensure!(
                !waiting || self.started.elapsed() < Duration::from_secs(22),
                "Could not reach the host."
            );
            let interval = Duration::from_millis(if waiting { 500 } else { 2000 });
            if self.last_hello.is_none_or(|t| t.elapsed() >= interval) {
                self.last_hello = Some(Instant::now());
                let body = if waiting {
                    self.world
                        .as_ref()
                        .map(|w| w.local.as_bytes())
                        .unwrap_or_default()
                } else {
                    &[]
                };
                self.control(host, if waiting { HELLO } else { PING }, body)
                    .await;
            }
        }
        for i in (0..self.peers.len()).rev() {
            let peer = &mut self.peers[i];
            let timeout = match &self.world {
                Some(w) if !w.elected => 12,
                Some(_) if self.host.is_some() => 7,
                Some(_) => 10,
                None => 14,
            };
            if peer.seen.elapsed() > Duration::from_secs(timeout) {
                self.remove(i).await?;
                continue;
            }
            let Ok(retries) = peer.codec.poll() else {
                self.control(self.peers[i].key, LEAVE, &[]).await;
                self.remove(i).await?;
                continue;
            };
            for packet in retries {
                let _ = self
                    .endpoint
                    .send_datagram(peer.key, PORT, PORT, packet)
                    .await;
            }
        }
        if !self.peers.is_empty()
            && self
                .last_snapshot
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(2))
        {
            self.last_snapshot = Some(Instant::now());
            if let Ok(links) = self.endpoint.peers().await {
                let mut routes = Vec::new();
                for peer in &self.peers {
                    let transport = links
                        .iter()
                        .find(|p| p.connected && p.pubkey_bytes() == peer.key.pubkey_bytes())
                        .and_then(|p| p.transport_type.as_deref());
                    let label = match transport {
                        Some("webrtc") => "WebRTC",
                        Some("udp") => "UDP",
                        Some("tcp") => "TCP",
                        _ => "FIPS mesh",
                    };
                    if !routes.contains(&label) {
                        routes.push(label);
                    }
                }
                self.status.send_modify(|s| s.detail = routes.join(" + "));
            }
        }
        Ok(())
    }

    pub async fn close(&mut self) {
        if let Some(world) = self.world.as_mut() {
            let _ = world.publish(false, true);
        }
        for peer in &self.peers {
            self.control(peer.key, LEAVE, &[]).await;
        }
        // send_datagram queues frames. Let the FIPS node service them before shutdown.
        if !self.peers.is_empty() || self.world.is_some() {
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }
}
