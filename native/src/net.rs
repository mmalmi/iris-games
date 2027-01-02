//! Native multiplayer. Only the player opens a session. Guests see opaque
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
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU16, Ordering},
};
use tokio::sync::{mpsc, watch};

pub mod announce;
pub mod chat;
mod codec;
pub mod host_session;
pub(crate) mod lan;
mod room;
pub mod roster;
pub mod voice;
pub mod voice_mesh;
mod world;
pub mod world_sync;
pub use announce::{Access, HostOptions, HostResumeCredentials, JoinOptions};
pub use chat::ChatMessage;
pub use voice::VoicePacket;
use world::World;
#[cfg(test)]
mod tests;

pub const TYPE_REJOIN: u8 = 21;
pub const HOST_SILENCE_RECONNECT_SECS: u64 = 10;
pub const HOST_RESTARTED_MSG: &str = "Host restarted. Reconnecting…";

pub fn encode_rejoin_packet(tag: &[u8; 16]) -> [u8; 17] {
    let mut out = [0u8; 17];
    out[..16].copy_from_slice(tag);
    out[16] = TYPE_REJOIN;
    out
}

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
pub(crate) const SEEDS: [&str; 2] = ["wss://fips2.iris.to/fips", "wss://fips1.iris.to/fips"];

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerInfo {
    pub peer_id: u16,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pubkey: Option<String>,
    pub is_host: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rtt_ms: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direct: Option<bool>,
}

#[derive(Clone, Debug)]
pub struct Status {
    pub role: u32,
    pub peer_id: u32,
    pub peer_count: u32,
    pub max_players: u16,
    pub access: String,
    pub listed: bool,
    pub world: bool,
    pub world_mode: String,
    pub connected: bool,
    pub seed: u32,
    pub invite: String,
    pub detail: String,
    pub rtt_ms: Option<u32>,
    pub direct: Option<bool>,
    pub peers: Vec<PeerInfo>,
    pub speaking_peers: Vec<u16>,
    pub chat_seq: u64,
    pub error: Option<String>,
}

impl Status {
    /// Session invite fragment (`#join=` or `#world=`) when this session is connected.
    pub fn shareable_invite(&self) -> Option<&str> {
        (self.connected && !self.invite.is_empty()).then_some(self.invite.as_str())
    }
}

pub(crate) enum ControlOut {
    Chat {
        id: String,
        text: String,
        name: Option<String>,
    },
    Voice {
        bytes: Vec<u8>,
        timestamp_ms: u32,
    },
    VoiceListen(bool),
    VoiceSpeakArmed(bool),
    KickPeer(u16),
}

#[derive(Clone, Debug)]
pub(crate) struct HostCredentialsSnapshot {
    pub fips_secret_key: String,
    pub room_secret: String,
    pub anon_publisher_secret: Option<String>,
    pub started_at: u64,
}

pub struct Session {
    #[cfg(test)]
    endpoint: Arc<std::sync::OnceLock<std::sync::Weak<FipsEndpoint>>>,
    pub(crate) roster: roster::Roster,
    pub(crate) host_credentials: Option<HostCredentialsSnapshot>,
    preserve_on_drop: Arc<AtomicBool>,
    status: watch::Receiver<Status>,
    status_tx: watch::Sender<Status>,
    inbox: Arc<Mutex<Inbox>>,
    chat_log: Arc<Mutex<chat::ChatLog>>,
    voice_inbox: Arc<Mutex<VecDeque<VoicePacket>>>,
    outbox: mpsc::Sender<Vec<u8>>,
    control_tx: mpsc::Sender<ControlOut>,
    max_players: Arc<AtomicU16>,
    _stop: tokio::sync::oneshot::Sender<()>,
}

#[derive(Default)]
struct Inbox {
    packets: VecDeque<(bool, Vec<u8>)>,
    bytes: usize,
    unreliable_packets: usize,
    unreliable_bytes: usize,
}

impl Inbox {
    fn evict_oldest_unreliable(&mut self) -> bool {
        if let Some(pos) = self.packets.iter().position(|(reliable, _)| !*reliable)
            && let Some((_, removed)) = self.packets.remove(pos)
        {
            self.bytes -= removed.len();
            self.unreliable_bytes -= removed.len();
            self.unreliable_packets -= 1;
            return true;
        }
        false
    }

    fn has_room(&self, body_len: usize) -> bool {
        if body_len > MAX_MESSAGE {
            return false;
        }
        let size = (8 + body_len).next_multiple_of(4);
        let reliable_bytes = self.bytes.saturating_sub(self.unreliable_bytes);
        let reliable_packets = self.packets.len().saturating_sub(self.unreliable_packets);
        reliable_bytes + size <= 4 * MAX_FRAME && reliable_packets < MAX_INBOX_PACKETS
    }

    fn push(&mut self, peer: u16, kind: u8, channel: u8, body: &[u8]) -> Result<()> {
        let size = (8 + body.len()).next_multiple_of(4);
        ensure!(
            body.len() <= MAX_MESSAGE,
            "Multiplayer inbox exceeded its limit."
        );
        while (self.bytes + size > 4 * MAX_FRAME || self.packets.len() >= MAX_INBOX_PACKETS)
            && self.evict_oldest_unreliable()
        {}
        ensure!(
            self.bytes + size <= 4 * MAX_FRAME && self.packets.len() < MAX_INBOX_PACKETS,
            "Multiplayer inbox exceeded its limit."
        );
        self.push_unchecked(true, peer, kind, channel, body, size);
        Ok(())
    }

    fn push_unreliable(&mut self, peer: u16, kind: u8, channel: u8, body: &[u8]) {
        if body.len() > MAX_MESSAGE {
            return;
        }
        let size = (8 + body.len()).next_multiple_of(4);
        // Reserve half of the inbox budget for reliable messages and join/leave events.
        if self.unreliable_bytes + size > 2 * MAX_FRAME
            || self.unreliable_packets >= MAX_INBOX_PACKETS / 2
            || self.bytes + size > 4 * MAX_FRAME
            || self.packets.len() >= MAX_INBOX_PACKETS
        {
            return;
        }
        self.push_unchecked(false, peer, kind, channel, body, size);
    }

    fn push_unchecked(
        &mut self,
        reliable: bool,
        peer: u16,
        kind: u8,
        channel: u8,
        body: &[u8],
        size: usize,
    ) {
        let mut bytes = vec![0; size];
        bytes[..2].copy_from_slice(&peer.to_le_bytes());
        bytes[2] = kind;
        bytes[3] = channel;
        bytes[4..6].copy_from_slice(&(body.len() as u16).to_le_bytes());
        bytes[8..8 + body.len()].copy_from_slice(body);
        self.bytes += size;
        if !reliable {
            self.unreliable_bytes += size;
            self.unreliable_packets += 1;
        }
        self.packets.push_back((reliable, bytes));
    }

    fn drain(&mut self, capacity: usize) -> Vec<u8> {
        let mut out = Vec::new();
        while let Some((_, packet)) = self.packets.front() {
            if packet.len() > capacity {
                // A packet too large for this title must not starve smaller ones.
            } else if out.len() + packet.len() > capacity {
                break;
            } else {
                out.extend_from_slice(packet);
            }
            let (reliable, removed) = self.packets.pop_front().unwrap();
            self.bytes -= removed.len();
            if !reliable {
                self.unreliable_bytes -= removed.len();
                self.unreliable_packets -= 1;
            }
        }
        out
    }
}

fn parse_invite(fragment: &str) -> Result<(PeerIdentity, String)> {
    let raw = fragment
        .strip_prefix("#join=")
        .context("Expected an Iris Games multiplayer invite.")?;
    let (key, secret) =
        crate::address::decode_join_token(raw).context("Invalid multiplayer invite.")?;
    let peer = PeerIdentity::from_pubkey_full(key.parse().context("Invalid host key.")?);
    Ok((peer, secret))
}

pub(crate) fn parse_invite_peer(fragment: &str) -> Option<PeerIdentity> {
    parse_invite(fragment).ok().map(|(peer, _)| peer)
}

impl Session {
    pub fn host(seed: u32) -> Result<Self> {
        Self::host_with(seed, HostOptions::default())
    }

    pub fn host_with(seed: u32, options: HostOptions) -> Result<Self> {
        Self::start_host(seed, options, game_config())
    }

    pub fn join(fragment: &str) -> Result<Self> {
        Self::join_with(fragment, JoinOptions::default())
    }

    pub fn join_with(fragment: &str, options: JoinOptions) -> Result<Self> {
        Self::start_join(fragment, options, game_config())
    }

    pub fn world(fragment: Option<&str>, elected: bool) -> Result<Self> {
        Self::world_with(fragment, elected, JoinOptions::default())
    }

    pub fn world_with(fragment: Option<&str>, elected: bool, options: JoinOptions) -> Result<Self> {
        let identity = Identity::generate();
        let world = World::new(fragment, elected, identity.pubkey_full().to_string())?;
        Self::start_world(identity, world, options, game_config())
    }

    pub fn set_max_players(&self, limit: u16) {
        let clamped = limit.clamp(2, 64);
        self.max_players.store(clamped, Ordering::Relaxed);
        self.status_tx.send_modify(|s| s.max_players = clamped);
    }

    pub fn stop_explicit(&self) {
        self.preserve_on_drop.store(false, Ordering::Relaxed);
    }

    fn start_world(
        identity: Identity,
        world: World,
        options: JoinOptions,
        config: Config,
    ) -> Result<Self> {
        let max_players = if world.elected { 64 } else { 9 };
        let status = Status {
            role: if world.elected { 0 } else { 3 },
            peer_id: if world.elected { 0 } else { world.writer },
            peer_count: 0,
            max_players,
            access: "link".into(),
            listed: false,
            world: true,
            world_mode: if world.elected {
                "elected".into()
            } else {
                "mesh".into()
            },
            seed: world.seed,
            invite: world.invite.clone(),
            connected: false,
            detail: "Finding world peers…".into(),
            rtt_ms: None,
            direct: None,
            peers: Vec::new(),
            speaking_peers: Vec::new(),
            chat_seq: 0,
            error: None,
        };
        let room_opts = room::RoomOptions {
            access: Access::Link,
            max_players: Arc::new(AtomicU16::new(max_players)),
            keys: options.keys,
            publisher: None,
            preserve_on_drop: Arc::new(AtomicBool::new(false)),
            voice_enabled: options.voice_enabled,
        };
        Self::launch(
            identity,
            status,
            None,
            world.tag,
            Some(world),
            room_opts,
            None,
            config,
        )
    }

    #[cfg(test)]
    fn start(seed: u32, fragment: Option<&str>, config: Config) -> Result<Self> {
        match fragment {
            Some(link) => Self::start_join(link, JoinOptions::default(), config),
            None => Self::start_host(seed, HostOptions::default(), config),
        }
    }

    fn start_host(seed: u32, options: HostOptions, config: Config) -> Result<Self> {
        Self::host_game(seed, options, config, None)
    }

    pub(crate) fn host_installed(
        seed: u32,
        options: HostOptions,
        root: Option<&std::path::Path>,
        id: &str,
    ) -> Result<Self> {
        Self::host_game(
            seed,
            options,
            game_config(),
            root.map(|p| (p.to_owned(), id.to_owned())),
        )
    }

    fn host_game(
        seed: u32,
        options: HostOptions,
        config: Config,
        installed: Option<(std::path::PathBuf, String)>,
    ) -> Result<Self> {
        if options.access.requires_auth() && options.keys.is_none() {
            bail!("Sign in in Settings to host a follows or friends-of-friends session.");
        }
        let identity = options
            .resume
            .as_ref()
            .and_then(|r| Identity::from_secret_bytes(&r.fips_secret_key).ok())
            .unwrap_or_else(Identity::generate);
        let secret = options
            .resume
            .as_ref()
            .map(|r| r.room_secret.as_str())
            .filter(|s| {
                (32..=64).contains(&s.len())
                    && s.len().is_multiple_of(2)
                    && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            })
            .map(str::to_owned)
            .unwrap_or_else(|| {
                let mut secret_bytes = [0; 24];
                rand::rngs::OsRng.fill_bytes(&mut secret_bytes);
                hex::encode(secret_bytes)
            });
        let peer_full = identity.pubkey_full().to_string();
        let token = crate::address::encode_join_token(&peer_full, &secret)?;
        let invite = format!("#join={token}");
        let mut publisher = announce::Publisher::new(&options, peer_full, secret.clone())?;
        if let Some(publisher) = &mut publisher {
            publisher.installed = installed;
        }
        let started_at = publisher
            .as_ref()
            .map(announce::Publisher::started_at)
            .or_else(|| {
                options
                    .resume
                    .as_ref()
                    .map(|r| r.started_at)
                    .filter(|&t| t > 0)
            })
            .unwrap_or_else(|| nostr::Timestamp::now().as_secs());
        let host_credentials = HostCredentialsSnapshot {
            fips_secret_key: hex::encode(identity.keypair().secret_key().secret_bytes()),
            room_secret: secret.clone(),
            anon_publisher_secret: publisher
                .as_ref()
                .and_then(announce::Publisher::anon_secret_hex),
            started_at,
        };
        let digest = Sha256::digest(format!("iris-games/p2p/v1/{secret}"));
        let mut tag = [0; 16];
        tag.copy_from_slice(&digest[..16]);
        let max_players = options.max_players.clamp(2, 64);
        let status = Status {
            role: 1,
            peer_id: 0,
            peer_count: 0,
            max_players,
            access: options.access.as_str().into(),
            listed: false,
            world: false,
            world_mode: String::new(),
            seed,
            invite,
            connected: false,
            detail: if options.access.requires_auth() {
                "Checking follows…".into()
            } else {
                "Connecting…".into()
            },
            rtt_ms: None,
            direct: None,
            peers: Vec::new(),
            speaking_peers: Vec::new(),
            chat_seq: 0,
            error: None,
        };
        let room_opts = room::RoomOptions {
            access: options.access,
            max_players: Arc::new(AtomicU16::new(max_players)),
            keys: options.keys,
            publisher,
            preserve_on_drop: Arc::new(AtomicBool::new(options.preserve_on_drop)),
            voice_enabled: options.voice_enabled,
        };
        Self::launch(
            identity,
            status,
            None,
            tag,
            None,
            room_opts,
            Some(host_credentials),
            config,
        )
    }

    fn start_join(fragment: &str, options: JoinOptions, config: Config) -> Result<Self> {
        let identity = Identity::generate();
        let (host_peer, secret) = parse_invite(fragment)?;
        let digest = Sha256::digest(format!("iris-games/p2p/v1/{secret}"));
        let mut tag = [0; 16];
        tag.copy_from_slice(&digest[..16]);
        let status = Status {
            role: 2,
            peer_id: 0,
            peer_count: 0,
            max_players: 64,
            access: "link".into(),
            listed: false,
            world: false,
            world_mode: String::new(),
            seed: 0,
            invite: fragment.to_owned(),
            connected: false,
            detail: "Connecting…".to_string(),
            rtt_ms: None,
            direct: None,
            peers: Vec::new(),
            speaking_peers: Vec::new(),
            chat_seq: 0,
            error: None,
        };
        let room_opts = room::RoomOptions {
            access: Access::Link,
            max_players: Arc::new(AtomicU16::new(64)),
            keys: options.keys,
            publisher: None,
            preserve_on_drop: Arc::new(AtomicBool::new(false)),
            voice_enabled: options.voice_enabled,
        };
        Self::launch(
            identity,
            status,
            Some(host_peer),
            tag,
            None,
            room_opts,
            None,
            config,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn launch(
        identity: Identity,
        initial: Status,
        host: Option<PeerIdentity>,
        tag: [u8; 16],
        world: Option<World>,
        room_opts: room::RoomOptions,
        host_credentials: Option<HostCredentialsSnapshot>,
        config: Config,
    ) -> Result<Self> {
        let max_players = room_opts.max_players.clone();
        let preserve_on_drop = room_opts.preserve_on_drop.clone();
        let local_secret = identity.keypair().secret_key().secret_bytes();
        let local_xonly = identity.pubkey_bytes();
        let local_full = identity.pubkey_full().to_string();
        let local_addr = local_full.get(2..).unwrap_or(&local_full).to_owned();
        let (sender, status) = watch::channel(initial);
        let status_tx = sender.clone();
        let (outbox, outgoing) = mpsc::channel(256);
        let (control_tx, control_rx) = mpsc::channel(128);
        let (stop, closed) = tokio::sync::oneshot::channel();
        let inbox = Arc::new(Mutex::new(Inbox::default()));
        let received = inbox.clone();
        let chat_log = Arc::new(Mutex::new(chat::ChatLog::default()));
        let room_chat = chat_log.clone();
        let voice_inbox = Arc::new(Mutex::new(VecDeque::new()));
        let room_voice = voice_inbox.clone();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let roster = roster::Roster::new(
            room_opts.keys.as_ref().map(|k| k.public_key()),
            runtime.handle().clone(),
        );
        #[cfg(test)]
        let observed = Arc::new(std::sync::OnceLock::new());
        #[cfg(test)]
        let observed_endpoint = observed.clone();
        std::thread::Builder::new()
            .name("iris-session".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let result = runtime.block_on(async {
                    let allowed = if host.is_none() && room_opts.access.requires_auth() {
                        let keys = room_opts.keys.as_ref().context(
                            "Sign in in Settings to host a follows or friends-of-friends session.",
                        )?;
                        let set =
                            announce::AllowedPeers::load(keys.public_key(), room_opts.access).await;
                        sender.send_modify(|s| s.detail = "Connecting…".into());
                        Some(set)
                    } else {
                        None
                    };
                    let mut room_opts = room_opts;
                    let (endpoint, services) = lan::bind_session(
                        identity,
                        config,
                        host,
                        world.is_some(),
                        room_opts.publisher.as_mut(),
                    )
                    .await
                    .context("Could not start multiplayer.")?;
                    let (session_blobs, owned_blobs) =
                        match services.as_ref().and_then(lan::Services::blobs) {
                            Some(existing) => (Some(existing), None),
                            None => match hashtree_fips_transport::TcpBlobTransport::bind(
                                endpoint.clone(),
                                Arc::new(hashtree_core::MemoryStore::new()),
                            )
                            .await
                            {
                                Ok(bound) => {
                                    let shared = Arc::new(bound);
                                    (Some(shared.clone()), Some(shared))
                                }
                                Err(_) => (None, None),
                            },
                        };
                    let session_route_guard = session_blobs.as_ref().and_then(|blobs| {
                        crate::store::routed::register_session_peer_route(
                            tokio::runtime::Handle::current(),
                            endpoint.clone(),
                            blobs.clone(),
                        )
                    });
                    #[cfg(test)]
                    let _ = observed_endpoint.set(Arc::downgrade(&endpoint));
                    let mut room = room::Room::new(
                        &endpoint,
                        &sender,
                        received,
                        room_chat,
                        room_voice,
                        host,
                        tag,
                        local_addr,
                        local_secret,
                        local_xonly,
                        world,
                        room_opts,
                        allowed,
                    );
                    let result = room.run(outgoing, control_rx, closed).await;
                    room.close().await;
                    drop(session_route_guard);
                    drop(session_blobs);
                    drop(services);
                    if let Some(owned) = owned_blobs
                        && let Ok(transport) = Arc::try_unwrap(owned)
                    {
                        let _ = transport.shutdown().await;
                    }
                    let _ = endpoint.shutdown().await;
                    result
                });
                if let Err(error) = result {
                    sender.send_modify(|s| {
                        s.connected = false;
                        s.peer_count = 0;
                        s.listed = false;
                        s.error = Some(error.to_string());
                    });
                }
            })?;
        Ok(Self {
            #[cfg(test)]
            endpoint: observed,
            roster,
            host_credentials,
            preserve_on_drop,
            status,
            status_tx,
            inbox,
            chat_log,
            voice_inbox,
            outbox,
            control_tx,
            max_players,
            _stop: stop,
        })
    }

    pub fn status(&self) -> Status {
        let mut status = self.status.borrow().clone();
        if status.chat_seq > 0 {
            status.chat_seq = status
                .chat_seq
                .saturating_add(self.roster.profile_revision());
        }
        status
    }

    pub fn receive(&mut self, capacity: usize) -> Vec<u8> {
        self.inbox.lock().unwrap().drain(capacity.min(MAX_FRAME))
    }

    pub fn send(&mut self, bytes: &[u8]) -> Result<()> {
        if bytes.is_empty() || !self.status.borrow().connected {
            return Ok(());
        }
        ensure!(bytes.len() <= MAX_FRAME, "Multiplayer frame too large.");
        match self.outbox.try_send(bytes.to_vec()) {
            Ok(()) | Err(mpsc::error::TrySendError::Full(_)) => Ok(()),
            Err(mpsc::error::TrySendError::Closed(_)) => {
                bail!("Multiplayer send queue unavailable.")
            }
        }
    }

    pub fn send_chat(&self, text: &str, display_name: Option<&str>) -> Option<ChatMessage> {
        let status = self.status.borrow().clone();
        if !status.connected || status.peer_count == 0 {
            return None;
        }
        let clean_text = chat::sanitize_chat_text(text);
        if clean_text.is_empty() {
            return None;
        }
        let clean_name = self
            .roster
            .own_name(&status)
            .map(|s| chat::sanitize_chat_name(&s))
            .filter(|s| !s.is_empty())
            .or_else(|| {
                display_name
                    .map(chat::sanitize_chat_name)
                    .filter(|s| !s.is_empty())
            })
            .or_else(|| {
                self.roster
                    .own_fallback()
                    .map(|s| chat::sanitize_chat_name(&s))
                    .filter(|s| !s.is_empty())
            });
        let id = chat::random_chat_id();
        let created_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        self.control_tx
            .try_send(ControlOut::Chat {
                id: id.clone(),
                text: clean_text.clone(),
                name: clean_name.clone(),
            })
            .ok()?;
        let is_host = status.role == 1;
        let peer_id = if is_host {
            0
        } else {
            (status.peer_id & 0xffff) as u16
        };
        let fallback = if is_host {
            "Host".to_owned()
        } else if status.role == 3 {
            "You".to_owned()
        } else {
            format!("Guest {peer_id}")
        };
        let msg = ChatMessage {
            id,
            peer_id,
            pubkey: self.roster.own_hex(),
            is_host,
            name: clean_name.unwrap_or(fallback),
            text: clean_text,
            mine: true,
            created_at,
        };
        let seq = self.chat_log.lock().unwrap().push(msg.clone());
        self.status_tx.send_modify(|s| s.chat_seq = seq);
        Some(msg)
    }

    pub fn resolve_hud(&self, hud: &mut [crate::frame::Hud]) {
        self.roster.resolve_hud(&self.status.borrow(), hud);
    }

    pub fn chat_messages(&self) -> (u64, Vec<ChatMessage>) {
        let (seq, mut messages) = self.chat_log.lock().unwrap().snapshot();
        self.roster
            .enrich_chat(&self.status.borrow(), &mut messages);
        let effective_seq = if seq > 0 {
            seq.saturating_add(self.roster.profile_revision())
        } else {
            0
        };
        (effective_seq, messages)
    }

    pub fn send_voice(&self, opus_bytes: &[u8], _seq: u32, timestamp_ms: u32) {
        if opus_bytes.is_empty() || opus_bytes.len() > voice::MAX_VOICE_BYTES {
            return;
        }
        let status = self.status.borrow();
        if !status.connected || status.peer_count == 0 {
            return;
        }
        let _ = self.control_tx.try_send(ControlOut::Voice {
            bytes: opus_bytes.to_vec(),
            timestamp_ms,
        });
    }

    pub fn drain_voice(&self) -> Vec<VoicePacket> {
        let mut inbox = self.voice_inbox.lock().unwrap();
        inbox.drain(..).collect()
    }

    pub fn set_voice_listen(&self, enabled: bool) {
        let _ = self.control_tx.try_send(ControlOut::VoiceListen(enabled));
    }

    pub fn set_voice_speak_armed(&self, armed: bool) {
        let _ = self.control_tx.try_send(ControlOut::VoiceSpeakArmed(armed));
    }

    pub fn kick_peer(&self, peer_id: u16) -> Result<()> {
        ensure!(peer_id > 0, "Cannot kick host.");
        let status = self.status.borrow();
        ensure!(
            status.role == 1 && !status.world && status.connected,
            "Only the host can kick players."
        );
        self.control_tx
            .try_send(ControlOut::KickPeer(peer_id))
            .map_err(|_| anyhow::anyhow!("Multiplayer control queue unavailable."))?;
        Ok(())
    }
}

pub(crate) fn base_config() -> Config {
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
    #[cfg(test)]
    if std::env::var_os("IRIS_GAMES_TEST_LAN").is_some() {
        // Isolated discovery scope, UDP only. No seeds, STUN, or relay discovery.
        let mut offline = base_config();
        offline.node.discovery.lan = config.node.discovery.lan;
        offline.node.discovery.nostr.stun_servers.clear();
        offline.transports.udp = config.transports.udp;
        return offline;
    }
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

pub(crate) async fn bind(identity: Identity, config: Config) -> Result<FipsEndpoint> {
    Ok(FipsEndpoint::builder()
        .config(config)
        .identity_nsec(encode_nsec(&identity.keypair().secret_key()))
        .without_system_tun()
        .packet_channel_capacity(512)
        .bind()
        .await?)
}

pub(crate) fn store_endpoint_config() -> Config {
    let mut config = game_config();
    #[cfg(test)]
    let test_lan = std::env::var_os("IRIS_GAMES_TEST_LAN").is_some();
    #[cfg(not(test))]
    let test_lan = false;
    if test_lan {
        config.node.discovery.lan.enabled = false;
        config.node.discovery.local.enabled = false;
    } else {
        // Automatically discover and connect over direct UDP to same-LAN Iris Games,
        // Iris Drive, and Hashtree peers on the standard FIPS overlay scope.
        config.node.discovery.lan.enabled = true;
        config.node.discovery.lan.scope =
            Some(hashtree_fips_transport::DEFAULT_FIPS_DISCOVERY_SCOPE.to_string());
        config.node.discovery.local.enabled = true;
    }
    config
}

/// Store traffic uses a fresh identity separate from game invites.
pub(crate) async fn store_endpoint() -> Result<FipsEndpoint> {
    bind(Identity::generate(), store_endpoint_config()).await
}
