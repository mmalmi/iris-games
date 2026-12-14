//! Link-only multiplayer. Only the player opens a session. Guests see opaque
//! numeric peer IDs, never a socket, a transport address or an identity key.
use anyhow::{Context, Result, bail, ensure};
use fips_core::config::{
    NostrDiscoveryPolicy, NostrPeerfindingSource, TransportInstances, WebSocketConfig,
};
use fips_core::{
    Config, FipsEndpoint, Identity, PeerIdentity, UdpConfig, WebRtcConfig, encode_nsec,
};
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, watch};

mod codec;
mod room;
mod world;
use world::World;
#[cfg(test)]
mod tests;

const PORT: u16 = 39514;
const MAX_PEERS: usize = 63;
const MAX_MESH_PEERS: usize = 8;
/// Native `fips_core` reserves 4 candidate sockets per STUN URL per WebRTC connection (cap 96),
/// allowing 8 direct WebRTC peers with the 3 default STUN URLs while native UDP and WebSocket
/// routed links serve all `MAX_PEERS` (63) remote players.
const MAX_WEBRTC_CONNECTIONS: usize = 8;
const MAX_FRAME: usize = 256 * 1024;
const MAX_MESSAGE: usize = 65_000;
const MAX_INBOX_PACKETS: usize = 4096;
const SEEDS: [&str; 2] = ["wss://fips2.iris.to/fips", "wss://fips1.iris.to/fips"];

#[derive(Clone, Debug)]
pub struct Status {
    pub role: u32,
    pub peer_id: u32,
    pub peer_count: u32,
    pub connected: bool,
    pub seed: u32,
    pub invite: String,
    pub detail: String,
    pub error: Option<String>,
}

pub struct Session {
    status: watch::Receiver<Status>,
    inbox: Arc<Mutex<Inbox>>,
    outbox: mpsc::Sender<Vec<u8>>,
    _stop: tokio::sync::oneshot::Sender<()>,
}

#[derive(Default)]
struct Inbox {
    packets: VecDeque<Vec<u8>>,
    bytes: usize,
}

impl Inbox {
    fn push(&mut self, peer: u16, kind: u8, channel: u8, body: &[u8]) -> Result<()> {
        let size = (8 + body.len()).next_multiple_of(4);
        ensure!(
            body.len() <= MAX_MESSAGE
                && self.bytes + size <= 4 * MAX_FRAME
                && self.packets.len() < MAX_INBOX_PACKETS,
            "Multiplayer inbox exceeded its limit."
        );
        self.push_unchecked(peer, kind, channel, body, size);
        Ok(())
    }

    fn push_unreliable(&mut self, peer: u16, kind: u8, channel: u8, body: &[u8]) {
        if body.len() > MAX_MESSAGE {
            return;
        }
        let size = (8 + body.len()).next_multiple_of(4);
        if self.bytes + size > 4 * MAX_FRAME || self.packets.len() >= MAX_INBOX_PACKETS {
            return;
        }
        self.push_unchecked(peer, kind, channel, body, size);
    }

    fn push_unchecked(&mut self, peer: u16, kind: u8, channel: u8, body: &[u8], size: usize) {
        let mut bytes = vec![0; size];
        bytes[..2].copy_from_slice(&peer.to_le_bytes());
        bytes[2] = kind;
        bytes[3] = channel;
        bytes[4..6].copy_from_slice(&(body.len() as u16).to_le_bytes());
        bytes[8..8 + body.len()].copy_from_slice(body);
        self.bytes += size;
        self.packets.push_back(bytes);
    }

    fn drain(&mut self, capacity: usize) -> Vec<u8> {
        let mut out = Vec::new();
        while let Some(packet) = self.packets.front() {
            if packet.len() > capacity {
                // A packet too large for this title must not starve smaller ones.
            } else if out.len() + packet.len() > capacity {
                break;
            } else {
                out.extend_from_slice(packet);
            }
            self.bytes -= packet.len();
            self.packets.pop_front();
        }
        out
    }
}

fn parse_invite(fragment: &str) -> Result<(PeerIdentity, &str)> {
    let (key, secret) = fragment
        .strip_prefix("#join=")
        .and_then(|s| s.split_once('.'))
        .context("Expected an Iris Games multiplayer invite.")?;
    ensure!(
        key.len() == 66
            && (32..=64).contains(&secret.len())
            && key
                .bytes()
                .chain(secret.bytes())
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "Invalid multiplayer invite."
    );
    let peer = PeerIdentity::from_pubkey_full(key.parse().context("Invalid host key.")?);
    Ok((peer, secret))
}

impl Session {
    pub fn host(seed: u32) -> Result<Self> {
        Self::start(seed, None, game_config())
    }

    pub fn join(fragment: &str) -> Result<Self> {
        Self::start(0, Some(fragment), game_config())
    }

    pub fn world(fragment: Option<&str>, elected: bool) -> Result<Self> {
        let identity = Identity::generate();
        let world = World::new(fragment, elected, identity.pubkey_full().to_string())?;
        Self::start_world(identity, world, game_config())
    }

    fn start_world(identity: Identity, world: World, config: Config) -> Result<Self> {
        let status = Status {
            role: if world.elected { 0 } else { 3 },
            peer_id: if world.elected { 0 } else { world.writer },
            peer_count: 0,
            seed: world.seed,
            invite: world.invite.clone(),
            connected: false,
            detail: "Finding world peers…".into(),
            error: None,
        };
        Self::launch(identity, status, None, world.tag, Some(world), config)
    }

    fn start(seed: u32, fragment: Option<&str>, config: Config) -> Result<Self> {
        let identity = Identity::generate();
        let host;
        let invite = match fragment {
            Some(link) => {
                host = Some(parse_invite(link)?.0);
                link.to_owned()
            }
            None => {
                host = None;
                let mut secret = [0; 24];
                rand::rngs::OsRng.fill_bytes(&mut secret);
                format!("#join={}.{}", identity.pubkey_full(), hex::encode(secret))
            }
        };
        let secret = parse_invite(&invite)?.1;
        let digest = Sha256::digest(format!("iris-games/p2p/v1/{secret}"));
        let mut tag = [0; 16];
        tag.copy_from_slice(&digest[..16]);
        let status = Status {
            role: if host.is_some() { 2 } else { 1 },
            peer_id: 0,
            peer_count: 0,
            seed,
            invite,
            connected: false,
            detail: "Connecting…".to_string(),
            error: None,
        };
        Self::launch(identity, status, host, tag, None, config)
    }

    fn launch(
        identity: Identity,
        initial: Status,
        host: Option<PeerIdentity>,
        tag: [u8; 16],
        world: Option<World>,
        config: Config,
    ) -> Result<Self> {
        let (sender, status) = watch::channel(initial);
        let (outbox, outgoing) = mpsc::channel(64);
        let (stop, closed) = tokio::sync::oneshot::channel();
        let inbox = Arc::new(Mutex::new(Inbox::default()));
        let received = inbox.clone();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        std::thread::Builder::new()
            .name("iris-session".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let result = runtime.block_on(async {
                    let endpoint = bind(identity, config)
                        .await
                        .context("Could not start multiplayer.")?;
                    let mut room = room::Room::new(&endpoint, &sender, received, host, tag, world);
                    let result = room.run(outgoing, closed).await;
                    room.close().await;
                    let _ = endpoint.shutdown().await;
                    result
                });
                if let Err(error) = result {
                    sender.send_modify(|s| {
                        s.connected = false;
                        s.peer_count = 0;
                        s.error = Some(error.to_string());
                    });
                }
            })?;
        Ok(Self {
            status,
            inbox,
            outbox,
            _stop: stop,
        })
    }

    pub fn status(&self) -> Status {
        self.status.borrow().clone()
    }

    pub fn receive(&mut self, capacity: usize) -> Vec<u8> {
        self.inbox.lock().unwrap().drain(capacity.min(MAX_FRAME))
    }

    pub fn send(&mut self, bytes: &[u8]) -> Result<()> {
        if bytes.is_empty() || !self.status.borrow().connected {
            return Ok(());
        }
        ensure!(bytes.len() <= MAX_FRAME, "Multiplayer frame too large.");
        if self.outbox.try_send(bytes.to_vec()).is_err() {
            bail!("Multiplayer send queue unavailable.");
        }
        Ok(())
    }
}

fn base_config() -> Config {
    let mut config = Config::new();
    config.node.control.enabled = false;
    config.node.strict_client_only = true;
    config.node.limits.max_peers = 64;
    config.node.limits.max_links = 64;
    config.node.limits.max_connections = 64;
    config.node.limits.max_pending_inbound = 64;
    config.node.discovery.local.enabled = false;
    config.node.discovery.lan.enabled = false;
    config.node.discovery.nostr.enabled = false;
    config.node.discovery.nostr.advertise = false;
    config.node.discovery.nostr.policy = NostrDiscoveryPolicy::Open;
    config
}

fn game_config() -> Config {
    let mut config = base_config();
    config.node.discovery.lan.enabled = true;
    config.node.discovery.lan.scope = Some("iris-games-v1".to_string());
    // Let authenticated FIPS peers negotiate native UDP paths. We supply the
    // peer identities ourselves, without public FIPS adverts or relay lookups.
    let discovery = &mut config.node.discovery.nostr;
    discovery.enabled = true;
    discovery.peerfinding_source = NostrPeerfindingSource::External;
    discovery.advert_relays.clear();
    discovery.open_discovery_max_pending = 64;
    if config.node.limits.max_peers < 64 {
        config.node.limits.max_peers = 64;
    }
    config.transports.tcp = TransportInstances::Single(Default::default());
    config.transports.udp = TransportInstances::Single(UdpConfig {
        bind_addr: Some("0.0.0.0:0".to_string()),
        advertise_on_nostr: Some(false),
        public: Some(false),
        accept_connections: Some(true),
        ..Default::default()
    });
    config.transports.websocket = TransportInstances::Single(WebSocketConfig {
        seed_urls: SEEDS.iter().map(|s| s.to_string()).collect(),
        ..Default::default()
    });
    config.transports.webrtc = TransportInstances::Single(WebRtcConfig {
        advertise_on_nostr: Some(false),
        auto_connect: Some(true),
        accept_connections: Some(true),
        max_connections: Some(MAX_WEBRTC_CONNECTIONS),
        ordered: Some(false),
        max_retransmits: Some(0),
        ..Default::default()
    });
    config
}

async fn bind(identity: Identity, config: Config) -> Result<FipsEndpoint> {
    Ok(FipsEndpoint::builder()
        .config(config)
        .identity_nsec(encode_nsec(&identity.keypair().secret_key()))
        .without_system_tun()
        .packet_channel_capacity(512)
        .bind()
        .await?)
}

/// Store traffic uses a fresh identity separate from game invites.
pub(crate) async fn store_endpoint() -> Result<FipsEndpoint> {
    let mut config = game_config();
    config.node.discovery.lan.scope = Some("fips-overlay-v1".to_string());
    config.node.discovery.local.enabled = true;
    bind(Identity::generate(), config).await
}
