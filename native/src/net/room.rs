use super::announce::{
    Access, AllowedPeers, Publisher, decode_peer_proof, encode_peer_proof, sign_auth_proof,
    sign_identity_proof, verify_auth_proof,
};
use super::chat::{
    ChatLog, ChatMessage, ChatWireMessage, SessionChatQueue, TYPE_CHAT, TYPE_CHAT_ACK,
    decode_chat_ack, decode_chat_packet, encode_chat_ack, encode_chat_packet,
};
use super::codec::{self, Codec, half, packet};
use super::voice::{MAX_VOICE_INBOX, VoicePacket};
use super::voice_mesh::{
    PeerDirectoryEntry, SESSION_VOICE_PORT, TYPE_PEER_DIRECTORY, VoiceAction, VoiceMesh,
    decode_peer_directory, encode_peer_directory, is_voice_media_packet, peer_identity_from_xonly,
};
use super::{
    ControlOut, HOST_RESTARTED_MSG, HOST_SILENCE_RECONNECT_SECS, Inbox, MAX_MESH_PEERS,
    MAX_MESSAGE, MAX_PEERS, PORT, PeerInfo, Status, TYPE_REJOIN,
    world::{World, parse_peer},
};
use anyhow::{Context, Result, bail, ensure};
use fips_core::{
    FipsEndpoint, PeerIdentity,
    config::{ConnectPolicy, PeerConfig},
};
use nostr::{Event, Keys, PublicKey};
use rand::RngCore;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU16, Ordering},
};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot, watch};

const HELLO: u8 = 1;
const WELCOME: u8 = 2;
const LEAVE: u8 = 3;
const PING: u8 = 4;
const PONG: u8 = 5;
const AUTH_CHALLENGE: u8 = 9;
const AUTH_PROOF: u8 = 10;
const AUTH_REJECT: u8 = 11;
const PEER_PROOF: u8 = 12;
const PEER_LEFT: u8 = 15;
const ROSTER: u8 = 16;

const AUTH_NONCE_TTL: Duration = Duration::from_secs(30);
const MAX_PENDING_AUTH: usize = 64;
const REJOIN_COOLDOWN: Duration = Duration::from_secs(1);
const REJOIN_STALE: Duration = Duration::from_secs(5);
const MAX_REJOIN_TRACKED: usize = 64;
const ANNOUNCE_HEARTBEAT: Duration = Duration::from_secs(45);
const ANNOUNCE_DEBOUNCE: Duration = Duration::from_millis(500);
const SPEAKING_BADGE_TTL: Duration = Duration::from_millis(380);

pub(super) struct RoomOptions {
    pub access: Access,
    pub max_players: Arc<AtomicU16>,
    pub keys: Option<Keys>,
    pub publisher: Option<Publisher>,
    pub preserve_on_drop: Arc<AtomicBool>,
    pub voice_enabled: bool,
}

struct Peer {
    key: PeerIdentity,
    id: u16,
    seen: Instant,
    codec: Codec,
    pubkey: Option<String>,
    proof: Option<Event>,
    rtt_ms: Option<u32>,
    direct: Option<bool>,
    ping_seq: u32,
    pending_ping: Option<(u32, Instant)>,
    last_ping: Option<Instant>,
    proof_sync_at: Instant,
    proof_sync_remaining: u8,
}

fn xonly_addr(key: PeerIdentity) -> String {
    let full = key.pubkey_full().to_string();
    full.get(2..).unwrap_or(&full).to_owned()
}

fn peer_display_name(peer_id: u16, pubkey: Option<&str>, is_host: bool) -> String {
    if let Some(hex) = pubkey
        && let Ok(pk) = PublicKey::from_hex(hex)
    {
        return crate::names::fallback(pk);
    }
    if is_host {
        "Host".into()
    } else {
        format!("Guest {peer_id}")
    }
}

fn clean_reason(body: &[u8]) -> String {
    let raw = std::str::from_utf8(&body[..body.len().min(160)]).unwrap_or("");
    let cleaned: String = raw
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
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "The host declined this session.".into()
    } else {
        trimmed.to_owned()
    }
}

pub(super) struct Room<'a> {
    endpoint: &'a FipsEndpoint,
    status: &'a watch::Sender<Status>,
    inbox: Arc<Mutex<Inbox>>,
    chat_log: Arc<Mutex<ChatLog>>,
    voice_inbox: Arc<Mutex<VecDeque<VoicePacket>>>,
    chat_queue: SessionChatQueue,
    voice_mesh: VoiceMesh,
    voice_peer_ids: HashMap<u16, [u8; 32]>,
    voice_direct_targets: Vec<PeerIdentity>,
    last_voice_tick: Instant,
    game_pressure_until: Option<Instant>,
    game_heavy_until: Option<Instant>,
    speaking_peers: HashMap<u16, Instant>,
    epoch_start: Instant,
    tag: [u8; 16],
    tag_hex: String,
    local_addr: String,
    local_xonly: [u8; 32],
    host: Option<PeerIdentity>,
    peers: Vec<Peer>,
    next_id: u16,
    started: Instant,
    last_hello: Option<Instant>,
    last_host_refresh: Option<Instant>,
    last_snapshot: Option<Instant>,
    world: Option<World>,
    last_dial: Option<Instant>,
    access: Access,
    max_players: Arc<AtomicU16>,
    last_max_players: u16,
    keys: Option<Keys>,
    host_proof: Option<Event>,
    host_proof_at: Option<Instant>,
    own_peer_proof: Option<(Vec<u8>, Instant, u8)>,
    own_peer_proof_at: Option<Instant>,
    allowed: Option<AllowedPeers>,
    pending_auth: HashMap<[u8; 32], (String, Instant)>,
    rejoin_sent: HashMap<[u8; 32], Instant>,
    last_auth_proof: Option<Vec<u8>>,
    client_roster: BTreeMap<u16, PeerInfo>,
    publisher: Option<Publisher>,
    preserve_on_drop: Arc<AtomicBool>,
    last_announce: Option<Instant>,
    announce_dirty: Option<Instant>,
    multiplayer_slot: crate::store::bandwidth::ActiveMultiplayerSlot,
}

impl<'a> Room<'a> {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        endpoint: &'a FipsEndpoint,
        status: &'a watch::Sender<Status>,
        inbox: Arc<Mutex<Inbox>>,
        chat_log: Arc<Mutex<ChatLog>>,
        voice_inbox: Arc<Mutex<VecDeque<VoicePacket>>>,
        host: Option<PeerIdentity>,
        tag: [u8; 16],
        local_addr: String,
        local_secret: [u8; 32],
        local_xonly: [u8; 32],
        world: Option<World>,
        options: RoomOptions,
        allowed: Option<AllowedPeers>,
    ) -> Self {
        let tag_hex = hex::encode(tag);
        let is_mobile = cfg!(target_os = "android") || cfg!(target_os = "ios");
        let is_game_host = host.is_none() && world.as_ref().is_none_or(|w| w.elected);
        let mut voice_mesh =
            VoiceMesh::new(&tag_hex, local_secret, local_xonly, is_game_host, is_mobile);
        voice_mesh.set_initial_active(options.voice_enabled, false);
        let host_proof = if host.is_none() && world.as_ref().is_none_or(|w| w.elected) {
            options
                .keys
                .as_ref()
                .and_then(|k| sign_identity_proof(k, &tag_hex, "host", &local_addr, None).ok())
        } else {
            None
        };
        let last_max_players = options.max_players.load(Ordering::Relaxed).clamp(2, 64);
        Self {
            endpoint,
            status,
            inbox,
            chat_log,
            voice_inbox,
            chat_queue: SessionChatQueue::default(),
            voice_mesh,
            voice_peer_ids: HashMap::new(),
            voice_direct_targets: Vec::new(),
            last_voice_tick: Instant::now(),
            game_pressure_until: None,
            game_heavy_until: None,
            speaking_peers: HashMap::new(),
            epoch_start: Instant::now(),
            tag,
            tag_hex,
            local_addr,
            local_xonly,
            host,
            peers: Vec::new(),
            next_id: 1,
            started: Instant::now(),
            last_hello: None,
            last_host_refresh: None,
            last_snapshot: None,
            world,
            last_dial: None,
            access: options.access,
            max_players: options.max_players,
            last_max_players,
            keys: options.keys,
            host_proof_at: host_proof.as_ref().map(|_| Instant::now()),
            host_proof,
            own_peer_proof: None,
            own_peer_proof_at: None,
            allowed,
            pending_auth: HashMap::new(),
            rejoin_sent: HashMap::new(),
            last_auth_proof: None,
            client_roster: BTreeMap::new(),
            publisher: options.publisher,
            preserve_on_drop: options.preserve_on_drop,
            last_announce: None,
            announce_dirty: None,
            multiplayer_slot: Default::default(),
        }
    }

    fn max_peers(&self) -> usize {
        usize::from(self.max_players.load(Ordering::Relaxed).clamp(2, 64) - 1).min(MAX_PEERS)
    }

    fn spawn_announce(&mut self, ended: bool) {
        let Some(publisher) = self.publisher.clone() else {
            return;
        };
        let players = (self.peers.len() + 1).min(64) as u16;
        let max_players = self.max_players.load(Ordering::Relaxed).clamp(2, 64);
        let status = self.status.clone();
        self.last_announce = Some(Instant::now());
        self.announce_dirty = None;
        tokio::spawn(async move {
            let ok = publisher.publish(players, max_players, ended).await;
            if !ended && ok {
                status.send_modify(|s| s.listed = true);
            }
        });
    }

    fn sync_roster(&self) {
        let host_rtt = self.peers.first().and_then(|p| p.rtt_ms);
        let host_direct = self.peers.first().and_then(|p| p.direct);
        let peers = if self.host.is_some() {
            self.client_roster
                .values()
                .cloned()
                .map(|mut info| {
                    if info.peer_id == 0 {
                        info.rtt_ms = host_rtt;
                        info.direct = host_direct;
                    }
                    info
                })
                .collect()
        } else {
            self.peers
                .iter()
                .map(|p| PeerInfo {
                    peer_id: p.id,
                    name: peer_display_name(p.id, p.pubkey.as_deref(), false),
                    pubkey: p.pubkey.clone(),
                    is_host: false,
                    rtt_ms: p.rtt_ms,
                    direct: p.direct,
                })
                .collect()
        };
        let count = self.peers.len() as u32;
        self.multiplayer_slot.set_active(count > 0);
        let (rtt_ms, direct) = if self.peers.is_empty() {
            (None, None)
        } else {
            let max_rtt = self.peers.iter().filter_map(|p| p.rtt_ms).max();
            let all_direct = self
                .peers
                .iter()
                .all(|p| p.direct.is_some())
                .then(|| self.peers.iter().all(|p| p.direct == Some(true)));
            (max_rtt, all_direct)
        };
        self.status.send_modify(|s| {
            s.peer_count = count;
            s.rtt_ms = rtt_ms;
            s.direct = direct;
            s.peers = peers;
        });
    }

    async fn send_ping(&mut self, index: usize) {
        let now = Instant::now();
        let (key, seq) = {
            let peer = &mut self.peers[index];
            peer.ping_seq = peer.ping_seq.wrapping_add(1);
            peer.pending_ping = Some((peer.ping_seq, now));
            peer.last_ping = Some(now);
            (peer.key, peer.ping_seq)
        };
        self.control(key, PING, &seq.to_le_bytes()).await;
    }

    fn accept_pong(&mut self, index: usize, body: &[u8]) -> bool {
        let peer = &mut self.peers[index];
        let Some((expected_seq, sent_at)) = peer.pending_ping else {
            return false;
        };
        if body.len() >= 4 {
            let seq = u32::from_le_bytes(body[..4].try_into().unwrap());
            if seq != expected_seq {
                return false;
            }
        }
        let next = (sent_at.elapsed().as_secs_f64() * 1000.0)
            .round()
            .clamp(0.0, 9999.0) as u32;
        peer.pending_ping = None;
        if peer.rtt_ms == Some(next) {
            return false;
        }
        peer.rtt_ms = Some(next);
        true
    }

    async fn send_roster_to(&self, to: PeerIdentity) {
        if let Some(proof) = &self.host_proof
            && let Ok(pkt) = encode_peer_proof(0, proof)
        {
            self.control(to, PEER_PROOF, &pkt).await;
        }
        for other in &self.peers {
            if other.key.pubkey_bytes() != to.pubkey_bytes()
                && let Some(proof) = &other.proof
                && let Ok(pkt) = encode_peer_proof(other.id, proof)
            {
                self.control(to, PEER_PROOF, &pkt).await;
            }
        }
    }

    async fn broadcast_roster(&self) {
        let mut ids = Vec::with_capacity(self.peers.len() * 2);
        for p in &self.peers {
            ids.extend_from_slice(&p.id.to_le_bytes());
        }
        for p in &self.peers {
            self.control(p.key, ROSTER, &ids).await;
        }
    }

    async fn send_peer_directory_to(&self, to: PeerIdentity) {
        let to_xonly = to.pubkey_bytes();
        let mut entries = Vec::with_capacity(self.peers.len() + 1);
        entries.push(PeerDirectoryEntry {
            peer_id: 0,
            xonly: self.local_xonly,
        });
        for p in &self.peers {
            if p.key.pubkey_bytes() != to_xonly {
                entries.push(PeerDirectoryEntry {
                    peer_id: p.id,
                    xonly: p.key.pubkey_bytes(),
                });
            }
        }
        for pkt in encode_peer_directory(&self.tag, &entries, false) {
            let _ = self.endpoint.send_datagram(to, PORT, PORT, pkt).await;
        }
    }

    async fn broadcast_peer_directory_entry(&self, peer_id: u16, xonly: [u8; 32], remove: bool) {
        let packets = encode_peer_directory(&self.tag, &[PeerDirectoryEntry { peer_id, xonly }], remove);
        for p in &self.peers {
            if p.key.pubkey_bytes() != xonly {
                for pkt in &packets {
                    let _ = self
                        .endpoint
                        .send_datagram(p.key, PORT, PORT, pkt.clone())
                        .await;
                }
            }
        }
    }

    fn sync_voice_congestion(&mut self, now: Instant) {
        let level = if self.game_heavy_until.is_some_and(|until| now < until) {
            2
        } else if self.game_pressure_until.is_some_and(|until| now < until) {
            1
        } else {
            0
        };
        self.voice_mesh.set_congestion_level(level);
    }

    fn note_game_pressure(&mut self, heavy: bool, now: Instant) {
        let until = now + Duration::from_secs(2);
        self.game_pressure_until = Some(until);
        if heavy {
            self.game_heavy_until = Some(until);
        }
        self.sync_voice_congestion(now);
    }

    async fn execute_voice_actions_prioritized(
        &mut self,
        actions: Vec<VoiceAction>,
        game_waiting: impl Fn() -> bool,
    ) {
        let mut need_direct_update = false;
        let mut shed_media = 0u32;
        for action in actions {
            match action {
                VoiceAction::SendDatagram { to, payload } => {
                    // Gameplay > Voice: shed voice media (`IC04`/`IB01`) immediately when game frames are queued,
                    // while preserving tiny `IV01` voice control/key packets.
                    if is_voice_media_packet(&payload) && game_waiting() {
                        shed_media += 1;
                        continue;
                    }
                    let _ = self
                        .endpoint
                        .send_datagram(to, SESSION_VOICE_PORT, SESSION_VOICE_PORT, payload)
                        .await;
                }
                VoiceAction::DeliverVoice(pkt) => {
                    self.record_speaking(pkt.peer_id);
                    self.push_voice_packet(pkt);
                }
                VoiceAction::TryDirect(peer) => {
                    let _ = self.endpoint.register_peer_identity(peer).await;
                    if !self
                        .voice_direct_targets
                        .iter()
                        .any(|p| p.pubkey_bytes() == peer.pubkey_bytes())
                    {
                        self.voice_direct_targets.push(peer);
                        need_direct_update = true;
                    }
                }
            }
        }
        if shed_media > 0 {
            self.note_game_pressure(shed_media >= 4, Instant::now());
        }
        if need_direct_update {
            self.try_direct().await;
        }
    }

    async fn execute_voice_actions(&mut self, actions: Vec<VoiceAction>) {
        self.execute_voice_actions_prioritized(actions, || false)
            .await;
    }

    async fn admit_host_peer(&mut self, key: PeerIdentity, pubkey: Option<String>) -> Result<()> {
        self.rejoin_sent.remove(&key.pubkey_bytes());
        let existing = self
            .peers
            .iter()
            .position(|p| p.key.pubkey_bytes() == key.pubkey_bytes());
        let idx = if let Some(i) = existing {
            let peer = &mut self.peers[i];
            peer.seen = Instant::now();
            if peer.pubkey.is_none() && pubkey.is_some() {
                peer.pubkey = pubkey;
                self.sync_roster();
            }
            i
        } else {
            if self.peers.len() >= self.max_peers() || self.next_id == u16::MAX {
                self.control(key, AUTH_REJECT, b"This session is full.")
                    .await;
                return Ok(());
            }
            let i = self.peers.len();
            self.add(key, self.next_id, pubkey)?;
            self.next_id += 1;
            self.try_direct().await;
            self.announce_dirty = Some(Instant::now());
            i
        };
        let peer_id = self.peers[idx].id;
        let mut welcome = [0; 6];
        welcome[..2].copy_from_slice(&peer_id.to_le_bytes());
        welcome[2..].copy_from_slice(&self.status.borrow().seed.to_le_bytes());
        self.control(key, WELCOME, &welcome).await;
        if existing.is_none() {
            self.send_ping(idx).await;
            let now_ms = self.now_ms();
            let acts = self.voice_mesh.admit_peer(peer_id, key.pubkey_bytes(), now_ms);
            self.execute_voice_actions(acts).await;
            self.broadcast_peer_directory_entry(peer_id, key.pubkey_bytes(), false)
                .await;
        }
        self.send_peer_directory_to(key).await;
        if self.world.as_ref().is_none_or(|w| w.elected) {
            self.send_roster_to(key).await;
            self.broadcast_roster().await;
        }
        Ok(())
    }

    pub async fn run(
        &mut self,
        mut outgoing: mpsc::Receiver<Vec<u8>>,
        mut control_rx: mpsc::Receiver<ControlOut>,
        mut stop: oneshot::Receiver<()>,
    ) -> Result<()> {
        let receiver = self.endpoint.register_service_receiver(PORT).await?;
        let voice_receiver = self
            .endpoint
            .register_service_receiver(SESSION_VOICE_PORT)
            .await?;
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
            self.spawn_announce(false);
        }
        let mut batch = Vec::new();
        let mut voice_batch = Vec::new();
        // Only shed voice media when game TX is genuinely backlogged (not for 1 normal 60 Hz frame).
        const VOICE_SHED_GAME_QUEUE_DEPTH: usize = 8;
        let mut timer = tokio::time::interval(Duration::from_millis(100));
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            // Strict gameplay > audio precedence via `biased;` select order:
            // 1. Shutdown
            // 2. Outbound WASM game frames (draining queued game frames before yielding)
            // 3. Inbound multiplayer game packets on PORT
            // 4. Session timer (heartbeats, reliable game acks/retransmits, voice liveness)
            // 5. Outbound chat / local voice TX
            // 6. Inbound voice datagrams on SESSION_VOICE_PORT (batched & bundled, preempted by game TX)
            tokio::select! {
                biased;
                _ = &mut stop => break,
                frame = outgoing.recv() => match frame {
                    None => break,
                    Some(bytes) => {
                        let t0 = Instant::now();
                        self.send(&bytes).await?;
                        let mut burst = 1usize;
                        while burst < 16 {
                            match outgoing.try_recv() {
                                Ok(more) => {
                                    self.send(&more).await?;
                                    burst += 1;
                                }
                                Err(_) => break,
                            }
                        }
                        let elapsed_ms = t0.elapsed().as_millis();
                        if elapsed_ms >= 25 {
                            self.note_game_pressure(true, Instant::now());
                        } else if elapsed_ms >= 12 || burst >= 8 {
                            self.note_game_pressure(false, Instant::now());
                        }
                    }
                },
                n = receiver.recv_batch_into(&mut batch, 32) => {
                    n.context("Multiplayer service stopped.")?;
                    for message in batch.drain(..) {
                        if message.source_port == PORT && message.destination_port == PORT {
                            self.dispatch(message.source_peer, message.data.as_slice()).await?;
                        }
                    }
                },
                _ = timer.tick() => self.tick().await?,
                cmd = control_rx.recv() => match cmd {
                    None => {}
                    Some(cmd) => self.handle_control_out(cmd).await,
                },
                vn = voice_receiver.recv_batch_into(&mut voice_batch, 16) => {
                    vn.context("Voice mesh service stopped.")?;
                    if !self.voice_mesh.is_active() {
                        voice_batch.clear();
                        continue;
                    }
                    let now_ms = self.now_ms();
                    let mut refs: Vec<([u8; 32], &[u8])> = Vec::with_capacity(voice_batch.len());
                    for message in &voice_batch {
                        if message.source_port == SESSION_VOICE_PORT
                            && message.destination_port == SESSION_VOICE_PORT
                        {
                            // Drop stale voice media only when outbound game frames are genuinely backlogged.
                            if outgoing.len() >= VOICE_SHED_GAME_QUEUE_DEPTH
                                && is_voice_media_packet(message.data.as_slice())
                            {
                                self.note_game_pressure(false, Instant::now());
                                continue;
                            }
                            refs.push((message.source_peer.pubkey_bytes(), message.data.as_slice()));
                        }
                    }
                    let acts = self.voice_mesh.on_datagram_batch(&refs, now_ms);
                    voice_batch.clear();
                    self.execute_voice_actions_prioritized(acts, || {
                        outgoing.len() >= VOICE_SHED_GAME_QUEUE_DEPTH
                    })
                    .await;
                }
            }
        }
        Ok(())
    }

    fn now_ms(&self) -> u64 {
        self.epoch_start.elapsed().as_millis() as u64
    }

    fn sync_speaking(&self) {
        let mut ids: Vec<u16> = self.speaking_peers.keys().copied().collect();
        ids.sort_unstable();
        if self.status.borrow().speaking_peers != ids {
            self.status.send_modify(|s| s.speaking_peers = ids);
        }
    }

    fn record_speaking(&mut self, peer_id: u16) {
        let inserted = self
            .speaking_peers
            .insert(peer_id, Instant::now())
            .is_none();
        if inserted {
            self.sync_speaking();
        }
    }

    fn push_voice_packet(&self, pkt: VoicePacket) {
        let mut inbox = self.voice_inbox.lock().unwrap();
        while inbox.len() >= MAX_VOICE_INBOX {
            inbox.pop_front();
        }
        inbox.push_back(pkt);
    }

    async fn send_chat_tracked(&mut self, to: PeerIdentity, id: &str, pkt: Vec<u8>) {
        let target_key = xonly_addr(to);
        let now_ms = self.now_ms();
        self.chat_queue
            .track_send(&target_key, id, pkt.clone(), now_ms);
        let _ = self.endpoint.send_datagram(to, PORT, PORT, pkt).await;
    }

    async fn handle_control_out(&mut self, cmd: ControlOut) {
        let now_ms = self.now_ms();
        match cmd {
            ControlOut::VoiceListen(enabled) => {
                let was_active = self.voice_mesh.is_active();
                let acts = self.voice_mesh.set_listen_enabled(enabled, now_ms);
                self.execute_voice_actions(acts).await;
                let now_active = self.voice_mesh.is_active();
                if !now_active && !self.voice_direct_targets.is_empty() {
                    self.voice_direct_targets.clear();
                }
                if was_active != now_active {
                    self.try_direct().await;
                }
                return;
            }
            ControlOut::VoiceSpeakArmed(armed) => {
                let was_active = self.voice_mesh.is_active();
                let acts = self.voice_mesh.set_speak_armed(armed, now_ms);
                self.execute_voice_actions(acts).await;
                let now_active = self.voice_mesh.is_active();
                if !now_active && !self.voice_direct_targets.is_empty() {
                    self.voice_direct_targets.clear();
                }
                if was_active != now_active {
                    self.try_direct().await;
                }
                return;
            }
            ControlOut::KickPeer(peer_id) => {
                if self.host.is_none()
                    && self.world.is_none()
                    && peer_id > 0
                    && let Some(index) = self.peers.iter().position(|p| p.id == peer_id)
                {
                    let peer_key = self.peers[index].key;
                    self.pending_auth.remove(&peer_key.pubkey_bytes());
                    self.control(peer_key, LEAVE, &[]).await;
                    let _ = self.remove(index).await;
                }
                return;
            }
            _ => {}
        }
        if self.peers.is_empty() {
            return;
        }
        let status = self.status.borrow().clone();
        if !status.connected {
            return;
        }
        match cmd {
            ControlOut::Chat { id, text, name } => {
                let peer_id = if status.role == 1 {
                    Some(0)
                } else {
                    Some((status.peer_id & 0xffff) as u16)
                };
                let Some(pkt) = encode_chat_packet(
                    &self.tag,
                    &ChatWireMessage {
                        id: id.clone(),
                        text,
                        peer_id,
                        name,
                    },
                ) else {
                    return;
                };
                if let Some(host) = self.host {
                    self.send_chat_tracked(host, &id, pkt).await;
                } else {
                    let targets: Vec<PeerIdentity> = self.peers.iter().map(|p| p.key).collect();
                    for target in targets {
                        self.send_chat_tracked(target, &id, pkt.clone()).await;
                    }
                }
            }
            ControlOut::Voice {
                bytes,
                timestamp_ms,
            } => {
                let acts = self.voice_mesh.send_voice(&bytes, timestamp_ms, now_ms);
                self.execute_voice_actions(acts).await;
            }
            ControlOut::VoiceListen(_)
            | ControlOut::VoiceSpeakArmed(_)
            | ControlOut::KickPeer(_) => {}
        }
    }

    async fn dispatch(&mut self, key: PeerIdentity, data: &[u8]) -> Result<()> {
        if data.len() < 17 || data[..16] != self.tag {
            return Ok(());
        }
        let kind = data[16];
        let body = &data[17..];
        let index = self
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
                    let idx = self.peers.len();
                    let assigned = self.next_id;
                    self.add(from.unwrap(), assigned, None)?;
                    self.next_id += 1;
                    self.send_ping(idx).await;
                    let now_ms = self.now_ms();
                    let acts = self
                        .voice_mesh
                        .admit_peer(assigned, from.unwrap().pubkey_bytes(), now_ms);
                    self.execute_voice_actions(acts).await;
                    self.try_direct().await;
                }
                if kind == HELLO || index.is_none() {
                    self.control(key, WELCOME, local.as_bytes()).await;
                    if let Some(keys) = &self.keys
                        && let Ok(ev) =
                            sign_identity_proof(keys, &self.tag_hex, "peer", &self.local_addr, None)
                        && let Ok(pkt) = encode_peer_proof(0, &ev)
                    {
                        self.control(key, PEER_PROOF, &pkt).await;
                    }
                }
                return Ok(());
            }
        }
        if let Some(host) = self.host {
            if key.pubkey_bytes() != host.pubkey_bytes() {
                return Ok(());
            }
            let host_addr = xonly_addr(host);
            if index.is_none() {
                match kind {
                    AUTH_CHALLENGE if body.len() == 65 => {
                        if self.last_auth_proof.is_some() {
                            return Ok(());
                        }
                        let access_label = if body[0] == 1 {
                            "follows-only"
                        } else {
                            "friends-of-friends"
                        };
                        let Ok(nonce) = std::str::from_utf8(&body[1..]) else {
                            return Ok(());
                        };
                        if !nonce
                            .bytes()
                            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                        {
                            return Ok(());
                        }
                        let Some(keys) = &self.keys else {
                            bail!(
                                "Sign in with Nostr in Settings to join this {access_label} session."
                            );
                        };
                        let proof = sign_auth_proof(keys, nonce, &host_addr, &self.local_addr)?;
                        self.control(host, AUTH_PROOF, &proof).await;
                        self.last_auth_proof = Some(proof);
                        self.last_hello = Some(Instant::now());
                    }
                    AUTH_REJECT => bail!("{}", clean_reason(body)),
                    WELCOME if body.len() == 6 && !matches!(half(body), 0 | u16::MAX) => {
                        let seed = u32::from_le_bytes(body[2..6].try_into().unwrap());
                        if self.world.as_ref().is_some_and(|w| w.seed != seed) {
                            return Ok(());
                        }
                        let assigned = half(body);
                        self.last_auth_proof = None;
                        self.client_roster.clear();
                        self.client_roster.insert(
                            0,
                            PeerInfo {
                                peer_id: 0,
                                name: "Host".into(),
                                pubkey: None,
                                is_host: true,
                                rtt_ms: None,
                                direct: None,
                            },
                        );
                        self.add(host, 0, None)?;
                        self.send_ping(0).await;
                        self.status.send_modify(|s| {
                            s.peer_id = assigned as u32;
                            s.seed = seed;
                            s.connected = true;
                            s.detail = "Connected".into();
                        });
                        let now_ms = self.now_ms();
                        let mut acts = self.voice_mesh.set_local_role(false, assigned, now_ms);
                        acts.extend(self.voice_mesh.admit_peer(0, host.pubkey_bytes(), now_ms));
                        self.voice_peer_ids.insert(0, host.pubkey_bytes());
                        self.execute_voice_actions(acts).await;
                        if let Some(keys) = &self.keys
                            && let Ok(ev) = sign_identity_proof(
                                keys,
                                &self.tag_hex,
                                "peer",
                                &self.local_addr,
                                Some(&host_addr),
                            )
                            && let Ok(pkt) = encode_peer_proof(assigned, &ev)
                        {
                            self.control(host, PEER_PROOF, &pkt).await;
                            let now = Instant::now();
                            self.own_peer_proof = Some((pkt, now, 3));
                            self.own_peer_proof_at = Some(now);
                        }
                        // Offer a direct path only to an authenticated host, after admission.
                        self.try_direct().await;
                    }
                    _ => {}
                }
                return Ok(());
            }
        } else if kind == HELLO && (body.is_empty() || self.world.is_some()) {
            if index.is_some() {
                return self.admit_host_peer(key, None).await;
            }
            if self.world.is_none() && self.access.requires_auth() {
                if self.peers.len() >= self.max_peers() || self.next_id == u16::MAX {
                    self.control(key, AUTH_REJECT, b"This session is full.")
                        .await;
                    return Ok(());
                }
                let raw_key = key.pubkey_bytes();
                let nonce = match self.pending_auth.get(&raw_key) {
                    Some((n, at)) if at.elapsed() < AUTH_NONCE_TTL - Duration::from_secs(5) => {
                        n.clone()
                    }
                    _ => {
                        if self.pending_auth.len() >= MAX_PENDING_AUTH {
                            self.pending_auth
                                .retain(|_, (_, at)| at.elapsed() <= AUTH_NONCE_TTL);
                            if self.pending_auth.len() >= MAX_PENDING_AUTH
                                && let Some(&oldest) = self
                                    .pending_auth
                                    .iter()
                                    .min_by_key(|(_, (_, at))| *at)
                                    .map(|(k, _)| k)
                            {
                                self.pending_auth.remove(&oldest);
                            }
                        }
                        let mut bytes = [0u8; 32];
                        rand::rngs::OsRng.fill_bytes(&mut bytes);
                        let n = hex::encode(bytes);
                        self.pending_auth
                            .insert(raw_key, (n.clone(), Instant::now()));
                        n
                    }
                };
                let mut payload = Vec::with_capacity(65);
                payload.push(self.access.challenge_byte());
                payload.extend_from_slice(nonce.as_bytes());
                self.control(key, AUTH_CHALLENGE, &payload).await;
                return Ok(());
            }
            return self.admit_host_peer(key, None).await;
        } else if kind == AUTH_PROOF && self.world.is_none() {
            if index.is_some() {
                return self.admit_host_peer(key, None).await;
            }
            let raw_key = key.pubkey_bytes();
            let Some((nonce, created)) = self.pending_auth.remove(&raw_key) else {
                self.control(
                    key,
                    AUTH_REJECT,
                    b"Authentication expired. Try joining again.",
                )
                .await;
                return Ok(());
            };
            if created.elapsed() > AUTH_NONCE_TTL {
                self.control(
                    key,
                    AUTH_REJECT,
                    b"Authentication expired. Try joining again.",
                )
                .await;
                return Ok(());
            }
            let peer_addr = xonly_addr(key);
            let pubkey = match verify_auth_proof(body, &nonce, &self.local_addr, &peer_addr) {
                Ok(pk) => pk,
                Err(e) => {
                    self.control(key, AUTH_REJECT, e.to_string().as_bytes())
                        .await;
                    return Ok(());
                }
            };
            let allowed = match &self.allowed {
                Some(set) => set.check(&pubkey),
                None => Err("Host social graph unavailable."),
            };
            if let Err(reason) = allowed {
                self.control(key, AUTH_REJECT, reason.as_bytes()).await;
                return Ok(());
            }
            return self.admit_host_peer(key, Some(pubkey)).await;
        }
        let Some(index) = index else {
            if self.host.is_none()
                && self.world.is_none()
                && matches!(kind, PING | codec::DATA | codec::FRAGMENT | TYPE_CHAT)
            {
                let raw = key.pubkey_bytes();
                let should_send = self
                    .rejoin_sent
                    .get(&raw)
                    .is_none_or(|t| t.elapsed() >= REJOIN_COOLDOWN);
                if should_send {
                    if self.rejoin_sent.len() >= MAX_REJOIN_TRACKED {
                        self.rejoin_sent.retain(|_, t| t.elapsed() <= REJOIN_STALE);
                        if self.rejoin_sent.len() >= MAX_REJOIN_TRACKED
                            && let Some(&oldest) = self
                                .rejoin_sent
                                .iter()
                                .min_by_key(|(_, t)| **t)
                                .map(|(k, _)| k)
                        {
                            self.rejoin_sent.remove(&oldest);
                        }
                    }
                    self.rejoin_sent.insert(raw, Instant::now());
                    self.control(key, TYPE_REJOIN, &[]).await;
                }
            }
            return Ok(());
        };
        self.peers[index].seen = Instant::now();
        match kind {
            LEAVE => self.remove(index).await?,
            TYPE_REJOIN if self.host.is_some() && self.world.is_none() => {
                self.peers.clear();
                bail!("{HOST_RESTARTED_MSG}");
            }
            PING => {
                let echo = &body[..body.len().min(8)];
                self.control(key, PONG, echo).await;
            }
            PONG => {
                if self.accept_pong(index, body) {
                    self.sync_roster();
                }
            }
            ROSTER
                if self.host.is_some()
                    && body.len() <= MAX_PEERS * 2
                    && body.len().is_multiple_of(2) =>
            {
                let my_id = self.status.borrow().peer_id as u16;
                for &chunk in body.as_chunks::<2>().0 {
                    let pid = u16::from_le_bytes(chunk);
                    if pid != 0 && pid != my_id && self.client_roster.len() < MAX_PEERS {
                        self.client_roster.entry(pid).or_insert_with(|| PeerInfo {
                            peer_id: pid,
                            name: format!("Guest {pid}"),
                            pubkey: None,
                            is_host: false,
                            rtt_ms: None,
                            direct: None,
                        });
                    }
                }
                self.sync_roster();
            }
            TYPE_PEER_DIRECTORY if self.host.is_some() => {
                if let Some(dir) = decode_peer_directory(body) {
                    let now_ms = self.now_ms();
                    let mut acts = Vec::new();
                    for entry in dir.entries {
                        if entry.xonly == self.local_xonly {
                            continue;
                        }
                        if dir.remove {
                            self.voice_peer_ids.remove(&entry.peer_id);
                            self.voice_direct_targets
                                .retain(|p| p.pubkey_bytes() != entry.xonly);
                            acts.extend(self.voice_mesh.remove_peer(&entry.xonly, now_ms));
                        } else {
                            if let Some(pid) = peer_identity_from_xonly(&entry.xonly) {
                                let _ = self.endpoint.register_peer_identity(pid).await;
                            }
                            self.voice_peer_ids.insert(entry.peer_id, entry.xonly);
                            acts.extend(self.voice_mesh.admit_peer(entry.peer_id, entry.xonly, now_ms));
                        }
                    }
                    self.execute_voice_actions(acts).await;
                }
            }
            PEER_LEFT if self.host.is_some() && body.len() >= 2 => {
                let pid = half(body);
                if let Some(xonly) = self.voice_peer_ids.remove(&pid) {
                    self.voice_direct_targets
                        .retain(|p| p.pubkey_bytes() != xonly);
                    let now_ms = self.now_ms();
                    let acts = self.voice_mesh.remove_peer(&xonly, now_ms);
                    self.execute_voice_actions(acts).await;
                }
                if self.client_roster.remove(&pid).is_some() {
                    self.sync_roster();
                }
            }
            PEER_PROOF => {
                if let Some(host) = self.host {
                    let host_addr = xonly_addr(host);
                    let pid = if body.len() >= 2 {
                        half(body)
                    } else {
                        return Ok(());
                    };
                    let is_host = pid == 0;
                    if let Some((_, pk, _)) = decode_peer_proof(
                        body,
                        &self.tag_hex,
                        if is_host { "host" } else { "peer" },
                        is_host.then_some(host_addr.as_str()),
                        (!is_host).then_some(host_addr.as_str()),
                    ) {
                        let unchanged = self.client_roster.get(&pid).is_some_and(|existing| {
                            existing.pubkey.as_deref() == Some(pk.as_str())
                        });
                        if !unchanged {
                            self.client_roster.insert(
                                pid,
                                PeerInfo {
                                    peer_id: pid,
                                    name: peer_display_name(pid, Some(&pk), is_host),
                                    pubkey: Some(pk),
                                    is_host,
                                    rtt_ms: None,
                                    direct: None,
                                },
                            );
                            self.sync_roster();
                        }
                    }
                } else {
                    let is_mesh = self.world.as_ref().is_some_and(|w| !w.elected);
                    let peer_addr = xonly_addr(key);
                    let expected_host = (!is_mesh).then_some(self.local_addr.as_str());
                    if let Some((_, pk, ev)) = decode_peer_proof(
                        body,
                        &self.tag_hex,
                        "peer",
                        Some(&peer_addr),
                        expected_host,
                    ) {
                        let peer = &mut self.peers[index];
                        if peer
                            .pubkey
                            .as_deref()
                            .is_some_and(|existing| existing != pk)
                        {
                            return Ok(());
                        }
                        let changed = peer.proof.as_ref().is_none_or(|prev| prev.id != ev.id);
                        let pid = peer.id;
                        peer.pubkey = Some(pk);
                        peer.proof = Some(ev.clone());
                        if changed {
                            self.sync_roster();
                            if !is_mesh {
                                if let Some(host_proof) = &self.host_proof
                                    && let Ok(hpkt) = encode_peer_proof(0, host_proof)
                                {
                                    self.control(key, PEER_PROOF, &hpkt).await;
                                }
                                let now = Instant::now();
                                for other in &mut self.peers {
                                    if other.key.pubkey_bytes() != key.pubkey_bytes() {
                                        other.proof_sync_at = now;
                                        other.proof_sync_remaining = other.proof_sync_remaining.max(1);
                                    }
                                }
                                if let Ok(pkt) = encode_peer_proof(pid, &ev) {
                                    for other in &self.peers {
                                        if other.key.pubkey_bytes() != key.pubkey_bytes() {
                                            self.control(other.key, PEER_PROOF, &pkt).await;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            TYPE_CHAT_ACK => {
                if let Some(id) = decode_chat_ack(body) {
                    self.chat_queue.ack(&xonly_addr(key), &id);
                }
            }
            TYPE_CHAT => {
                let Some(decoded) = decode_chat_packet(body) else {
                    return Ok(());
                };
                let from_addr = xonly_addr(key);
                let now_ms = self.now_ms();
                if let Some(ack) = encode_chat_ack(&self.tag, &decoded.id) {
                    let _ = self.endpoint.send_datagram(key, PORT, PORT, ack).await;
                }
                let created_at = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64;
                if self.host.is_some() {
                    let my_id = (self.status.borrow().peer_id & 0xffff) as u16;
                    let sender_id = decoded.peer_id.unwrap_or(0);
                    if sender_id == my_id {
                        return Ok(());
                    }
                    let dedup_key = format!("{from_addr}:{sender_id}");
                    if self.chat_queue.is_duplicate(&dedup_key, &decoded.id) {
                        return Ok(());
                    }
                    if !self.chat_queue.allow_inbound(&dedup_key, now_ms) {
                        return Ok(());
                    }
                    self.chat_queue.mark_seen(&dedup_key, &decoded.id);
                    let is_host = sender_id == 0;
                    let roster_entry = self.client_roster.get(&sender_id);
                    let pubkey = roster_entry.and_then(|r| r.pubkey.clone());
                    let fallback = roster_entry.map(|r| r.name.clone()).unwrap_or_else(|| {
                        peer_display_name(sender_id, pubkey.as_deref(), is_host)
                    });
                    let msg = ChatMessage {
                        id: decoded.id,
                        peer_id: sender_id,
                        pubkey,
                        is_host,
                        name: decoded.name.unwrap_or(fallback),
                        text: decoded.text,
                        mine: false,
                        created_at,
                    };
                    let seq = self.chat_log.lock().unwrap().push(msg);
                    self.status.send_modify(|s| s.chat_seq = seq);
                } else {
                    if self.chat_queue.is_duplicate(&from_addr, &decoded.id) {
                        return Ok(());
                    }
                    if !self.chat_queue.allow_inbound(&from_addr, now_ms) {
                        return Ok(());
                    }
                    self.chat_queue.mark_seen(&from_addr, &decoded.id);
                    let peer_id = self.peers[index].id;
                    let pubkey = self.peers[index].pubkey.clone();
                    let is_mesh = self.world.as_ref().is_some_and(|w| !w.elected);
                    let fallback = if is_mesh {
                        format!("Player {peer_id}")
                    } else {
                        peer_display_name(peer_id, pubkey.as_deref(), false)
                    };
                    let msg = ChatMessage {
                        id: decoded.id.clone(),
                        peer_id,
                        pubkey,
                        is_host: false,
                        name: decoded.name.clone().unwrap_or(fallback),
                        text: decoded.text.clone(),
                        mine: false,
                        created_at,
                    };
                    let seq = self.chat_log.lock().unwrap().push(msg);
                    self.status.send_modify(|s| s.chat_seq = seq);
                    if !is_mesh
                        && self.peers.len() > 1
                        && let Some(relay_pkt) = encode_chat_packet(
                            &self.tag,
                            &ChatWireMessage {
                                id: decoded.id.clone(),
                                text: decoded.text,
                                peer_id: Some(peer_id),
                                name: decoded.name,
                            },
                        )
                    {
                        let targets: Vec<PeerIdentity> = self
                            .peers
                            .iter()
                            .filter(|p| p.key.pubkey_bytes() != key.pubkey_bytes())
                            .map(|p| p.key)
                            .collect();
                        for target in targets {
                            self.send_chat_tracked(target, &decoded.id, relay_pkt.clone())
                                .await;
                        }
                    }
                }
            }
            codec::DATA if (1..=901).contains(&body.len()) => {
                let peer_id = self.peers[index].id;
                self.inbox
                    .lock()
                    .unwrap()
                    .push_unreliable(peer_id, 0, body[0], &body[1..]);
            }
            codec::ACK => self.peers[index].codec.ack(body),
            codec::FRAGMENT => {
                // Apply backpressure when the game inbox is saturated: do not accept or ACK the
                // fragment so the peer retransmits once the game drains, instead of crashing the room.
                if !self.inbox.lock().unwrap().has_room(MAX_MESSAGE) {
                    return Ok(());
                }
                let peer_id = self.peers[index].id;
                if let Some((ack, messages)) = self.peers[index].codec.accept(body) {
                    for (channel, payload) in messages {
                        let _ = self.inbox.lock().unwrap().push(peer_id, 0, channel, &payload);
                    }
                    self.control(key, codec::ACK, &ack).await;
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn add(&mut self, key: PeerIdentity, id: u16, pubkey: Option<String>) -> Result<()> {
        if self.inbox.lock().unwrap().push(id, 1, 0, &[]).is_err() {
            return Ok(());
        }
        let now = Instant::now();
        self.peers.push(Peer {
            key,
            id,
            seen: now,
            codec: Codec::default(),
            pubkey,
            proof: None,
            rtt_ms: None,
            direct: None,
            ping_seq: 0,
            pending_ping: None,
            last_ping: None,
            proof_sync_at: now,
            proof_sync_remaining: if self.host.is_none() { 2 } else { 0 },
        });
        self.sync_roster();
        Ok(())
    }

    async fn remove(&mut self, index: usize) -> Result<()> {
        let peer = self.peers.swap_remove(index);
        let addr = xonly_addr(peer.key);
        self.chat_queue.drop_peer(&addr);
        self.voice_direct_targets
            .retain(|p| p.pubkey_bytes() != peer.key.pubkey_bytes());
        let now_ms = self.now_ms();
        let acts = self.voice_mesh.remove_peer(&peer.key.pubkey_bytes(), now_ms);
        self.execute_voice_actions(acts).await;
        if self.speaking_peers.remove(&peer.id).is_some() {
            self.sync_speaking();
        }
        let _ = self.inbox.lock().unwrap().push(peer.id, 2, 0, &[]);
        self.sync_roster();
        self.try_direct().await;
        let elected_host = self.host.is_none() && self.world.as_ref().is_some_and(|w| w.elected);
        if elected_host {
            self.broadcast_peer_directory_entry(peer.id, peer.key.pubkey_bytes(), true)
                .await;
            for other in &self.peers {
                self.control(other.key, PEER_LEFT, &peer.id.to_le_bytes())
                    .await;
            }
        }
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
        self.announce_dirty = Some(Instant::now());
        self.broadcast_peer_directory_entry(peer.id, peer.key.pubkey_bytes(), true)
            .await;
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
                    } else if let Ok(packets) =
                        peer.codec.encode(&self.tag, reliable, channel, payload)
                    {
                        for packet in packets {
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
        let mut peers = self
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
        // Authorize direct paths for admitted voice-mesh peers/helpers without duplicating game peers.
        if self.voice_mesh.is_active() {
            for vp in self.voice_mesh.peer_identities() {
                if self
                    .peers
                    .iter()
                    .any(|p| p.key.pubkey_bytes() == vp.pubkey_bytes())
                {
                    continue;
                }
                let direct_udp = links.iter().any(|link| {
                    link.connected
                        && link.pubkey_bytes() == vp.pubkey_bytes()
                        && link.transport_type.as_deref() == Some("udp")
                });
                let initiate = self
                    .voice_direct_targets
                    .iter()
                    .any(|t| t.pubkey_bytes() == vp.pubkey_bytes());
                let mut config = PeerConfig::new(vp.npub(), "webrtc", vp.pubkey_full().to_string());
                if !initiate || direct_udp {
                    config.connect_policy = ConnectPolicy::Manual;
                    config.auto_reconnect = false;
                }
                peers.push(config);
            }
        }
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
            for i in 0..self.peers.len() {
                if self.peers[i]
                    .last_ping
                    .is_none_or(|t| t.elapsed() >= Duration::from_secs(2))
                {
                    self.send_ping(i).await;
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
        let now_ms = self.now_ms();
        let mut stale_voice_acts = Vec::new();
        for peer in self.peers.drain(..) {
            let addr = xonly_addr(peer.key);
            self.chat_queue.drop_peer(&addr);
            stale_voice_acts.extend(self.voice_mesh.remove_peer(&peer.key.pubkey_bytes(), now_ms));
            let _ = self
                .endpoint
                .send_datagram(peer.key, PORT, PORT, packet(&self.tag, LEAVE, &[]))
                .await;
            let _ = self.inbox.lock().unwrap().push(peer.id, 2, 0, &[]);
        }
        self.voice_peer_ids.clear();
        self.voice_direct_targets.clear();
        if !self.speaking_peers.is_empty() {
            self.speaking_peers.clear();
            self.sync_speaking();
        }
        if !stale_voice_acts.is_empty() {
            self.execute_voice_actions(stale_voice_acts).await;
        }
        if let Some(h) = winner {
            let _ = self.endpoint.register_peer_identity(h).await;
        }
        self.try_direct().await;
        self.next_id = 1;
        self.host = winner;
        self.client_roster.clear();
        self.own_peer_proof = None;
        self.own_peer_proof_at = None;
        self.host_proof = if hosting {
            self.keys.as_ref().and_then(|k| {
                sign_identity_proof(k, &self.tag_hex, "host", &self.local_addr, None).ok()
            })
        } else {
            None
        };
        self.host_proof_at = self.host_proof.as_ref().map(|_| Instant::now());
        let mut acts = self.voice_mesh.set_local_role(hosting, 0, now_ms);
        if let Some(h) = winner {
            acts.extend(self.voice_mesh.admit_peer(0, h.pubkey_bytes(), now_ms));
            self.voice_peer_ids.insert(0, h.pubkey_bytes());
        }
        self.execute_voice_actions(acts).await;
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
        let now_ms = self.now_ms();
        if self.voice_mesh.is_active() {
            self.sync_voice_congestion(Instant::now());
            if self.last_voice_tick.elapsed() >= Duration::from_millis(1500) {
                self.last_voice_tick = Instant::now();
                let acts = self.voice_mesh.tick(now_ms);
                self.execute_voice_actions(acts).await;
            }
        }
        let chat_retries = self.chat_queue.poll_retransmits(now_ms);
        for (target_addr, pkt) in chat_retries {
            if let Some(peer) = self.peers.iter().find(|p| xonly_addr(p.key) == target_addr) {
                let _ = self.endpoint.send_datagram(peer.key, PORT, PORT, pkt).await;
            }
        }
        let before_speaking = self.speaking_peers.len();
        self.speaking_peers
            .retain(|_, seen| seen.elapsed() <= SPEAKING_BADGE_TTL);
        if self.speaking_peers.len() != before_speaking {
            self.sync_speaking();
        }
        let current_max = self.max_players.load(Ordering::Relaxed).clamp(2, 64);
        if current_max != self.last_max_players {
            self.last_max_players = current_max;
            self.status.send_modify(|s| s.max_players = current_max);
            self.announce_dirty = Some(Instant::now());
        }
        if self.host.is_none() && self.world.is_none() {
            self.rejoin_sent.retain(|_, t| t.elapsed() <= REJOIN_STALE);
        }
        if self.host.is_none() && self.world.is_none() && self.publisher.is_some() {
            let dirty_ready = self
                .announce_dirty
                .is_some_and(|t| t.elapsed() >= ANNOUNCE_DEBOUNCE);
            let heartbeat_due = self
                .last_announce
                .is_some_and(|t| t.elapsed() >= ANNOUNCE_HEARTBEAT);
            if dirty_ready || heartbeat_due {
                self.spawn_announce(false);
            }
        }
        if let Some(host) = self.host {
            let waiting = self.peers.is_empty();
            ensure!(
                !waiting || self.started.elapsed() < Duration::from_secs(22),
                "Host is not reachable anymore. The session may have ended."
            );
            if waiting {
                if self
                    .last_hello
                    .is_none_or(|t| t.elapsed() >= Duration::from_millis(500))
                {
                    self.last_hello = Some(Instant::now());
                    if let Some(proof) = self.last_auth_proof.clone() {
                        self.control(host, AUTH_PROOF, &proof).await;
                    } else {
                        let body = self
                            .world
                            .as_ref()
                            .map(|w| w.local.as_bytes())
                            .unwrap_or_default();
                        self.control(host, HELLO, body).await;
                    }
                }
            } else {
                if let Some((pkt, sent_at, remaining)) = self.own_peer_proof.clone() {
                    let delay_ms = match remaining {
                        3 => 800,
                        2 => 1600,
                        _ => 2400,
                    };
                    if sent_at.elapsed() >= Duration::from_millis(delay_ms) {
                        self.control(host, PEER_PROOF, &pkt).await;
                        if remaining <= 1 {
                            self.own_peer_proof = None;
                        } else {
                            self.own_peer_proof = Some((pkt, Instant::now(), remaining - 1));
                        }
                    }
                }
                if self
                    .own_peer_proof_at
                    .is_some_and(|t| t.elapsed() >= Duration::from_secs(1800))
                {
                    let assigned = u16::try_from(self.status.borrow().peer_id).ok();
                    let host_addr = xonly_addr(host);
                    if let Some(assigned) = assigned
                        && let Some(keys) = &self.keys
                        && let Ok(ev) = sign_identity_proof(
                            keys,
                            &self.tag_hex,
                            "peer",
                            &self.local_addr,
                            Some(&host_addr),
                        )
                        && let Ok(pkt) = encode_peer_proof(assigned, &ev)
                    {
                        self.control(host, PEER_PROOF, &pkt).await;
                        let now = Instant::now();
                        self.own_peer_proof = Some((pkt, now, 3));
                        self.own_peer_proof_at = Some(now);
                    }
                }
                if self.peers[0]
                    .last_ping
                    .is_none_or(|t| t.elapsed() >= Duration::from_secs(2))
                {
                    self.send_ping(0).await;
                }
                if self.world.is_none()
                    && self.peers[0].seen.elapsed() >= Duration::from_secs(3)
                    && self
                        .last_host_refresh
                        .is_none_or(|t| t.elapsed() >= Duration::from_secs(3))
                {
                    self.last_host_refresh = Some(Instant::now());
                    let _ = self.endpoint.refresh_peer_paths(vec![host]).await;
                }
            }
        } else if self.world.as_ref().is_none_or(|w| w.elected) {
            if self
                .host_proof_at
                .is_some_and(|t| t.elapsed() >= Duration::from_secs(1800))
                && let Some(keys) = &self.keys
                && let Ok(ev) =
                    sign_identity_proof(keys, &self.tag_hex, "host", &self.local_addr, None)
            {
                self.host_proof = Some(ev.clone());
                self.host_proof_at = Some(Instant::now());
                if let Ok(hpkt) = encode_peer_proof(0, &ev) {
                    for peer in &self.peers {
                        self.control(peer.key, PEER_PROOF, &hpkt).await;
                    }
                }
            }
            for i in 0..self.peers.len() {
                if self.peers[i]
                    .last_ping
                    .is_none_or(|t| t.elapsed() >= Duration::from_secs(2))
                {
                    self.send_ping(i).await;
                }
                if self.peers[i].proof_sync_remaining > 0
                    && self.peers[i].proof_sync_at.elapsed() >= Duration::from_millis(1200)
                {
                    let peer_key = self.peers[i].key;
                    self.peers[i].proof_sync_at = Instant::now();
                    self.peers[i].proof_sync_remaining -= 1;
                    self.send_roster_to(peer_key).await;
                }
            }
        }
        for i in (0..self.peers.len()).rev() {
            let peer = &mut self.peers[i];
            if self.host.is_some()
                && self.world.is_none()
                && peer.seen.elapsed() > Duration::from_secs(HOST_SILENCE_RECONNECT_SECS)
            {
                self.peers.clear();
                bail!("{HOST_RESTARTED_MSG}");
            }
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
            let (retries, delivered) = peer.codec.poll();
            let peer_id = peer.id;
            for packet in retries {
                let _ = self
                    .endpoint
                    .send_datagram(peer.key, PORT, PORT, packet)
                    .await;
            }
            for (channel, payload) in delivered {
                let _ = self.inbox.lock().unwrap().push(peer_id, 0, channel, &payload);
            }
        }
        if !self.peers.is_empty()
            && self
                .last_snapshot
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(1))
        {
            self.last_snapshot = Some(Instant::now());
            if let Ok(links) = self.endpoint.peers().await {
                let mut routes = Vec::new();
                let mut changed = Vec::new();
                for (i, peer) in self.peers.iter_mut().enumerate() {
                    let transport = links
                        .iter()
                        .find(|p| p.connected && p.pubkey_bytes() == peer.key.pubkey_bytes())
                        .and_then(|p| p.transport_type.as_deref());
                    let is_direct = matches!(transport, Some("webrtc" | "udp" | "tcp"));
                    if peer.direct != Some(is_direct) {
                        let had_direct = peer.direct.is_some();
                        peer.direct = Some(is_direct);
                        changed.push((i, had_direct));
                    }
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
                let any_direct = self.peers.iter().any(|p| p.direct == Some(true))
                    || links.iter().any(|l| {
                        l.connected
                            && matches!(l.transport_type.as_deref(), Some("webrtc" | "udp" | "tcp"))
                    });
                let now_ms = self.now_ms();
                let acts = self.voice_mesh.set_local_direct(any_direct, now_ms);
                self.execute_voice_actions(acts).await;
                let detail = routes.join(" + ");
                self.status.send_modify(|s| s.detail = detail);
                if !changed.is_empty() {
                    self.sync_roster();
                    for (i, had_direct) in changed {
                        if had_direct {
                            self.send_ping(i).await;
                        }
                    }
                }
            }
        }
        Ok(())
    }

    pub async fn close(&mut self) {
        let preserve_host = self.host.is_none()
            && self.world.is_none()
            && self.preserve_on_drop.load(Ordering::Relaxed);
        if preserve_host {
            // Preserve the persisted host session across app restart without
            // kicking guests or marking the Nostr open listing ended.
            self.publisher.take();
            return;
        }
        let now_ms = self.now_ms();
        let leave_acts = self.voice_mesh.close_packets(now_ms);
        self.execute_voice_actions(leave_acts).await;
        if let Some(world) = self.world.as_mut() {
            let _ = world.publish(false, true);
        }
        if let Some(publisher) = self.publisher.take() {
            let max_p = self.max_players.load(Ordering::Relaxed).clamp(2, 64);
            let _ = tokio::time::timeout(
                Duration::from_millis(1800),
                publisher.publish(1, max_p, true),
            )
            .await;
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
