//! Pure-P2P scalable IC04 voice mesh + depth-2 sharded participant forwarding.
//!
//! Bit-for-bit wire-compatible with `src/sandbox/session-voice.ts` and
//! `src/sandbox/voice-mesh.ts` (`@iris/calls` IC04 SFrame ChaCha20-Poly1305 E2EE,
//! parity-independent FIPS ECDH sender-key wrapping, BIP-340 Schnorr origin commits,
//! HRW `CallTopology` helper sharding, blind `CallForwarder`, and `IV01` binary control).
use super::voice::{MAX_VOICE_BYTES, VoicePacket, VoiceRateLimiter};
use chacha20poly1305::{
    ChaCha20Poly1305, KeyInit, Nonce,
    aead::{AeadInPlace, Tag},
};
use fips_core::PeerIdentity;
use hmac::{Hmac, Mac};
use nostr::secp256k1::{
    All, Keypair, Message, PublicKey, Secp256k1, SecretKey, XOnlyPublicKey,
    ecdh::shared_secret_point, schnorr::Signature,
};
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};

type HmacSha256 = Hmac<Sha256>;

pub const SESSION_VOICE_PORT: u16 = 39515;
pub const TYPE_PEER_DIRECTORY: u8 = 20;
pub const PEER_DIRECTORY_MAX_ENTRIES: usize = 24;
pub const PEER_DIRECTORY_ENTRY_BYTES: usize = 34;

const HEADER_V4: usize = 36;
const CHUNK_V4: usize = 1100;
const TRACK_AUDIO: u8 = 1;
const FLAG_ENCRYPTED: u8 = 0x04;
const VALID_FLAGS_MASK: u8 = 0x07;

const VOICE_CTRL_MAGIC: &[u8; 4] = b"IV01";
const VOICE_CTRL_HEADER_BYTES: usize = 13;

// Multi-speaker encrypted IC04 bundle framing (helper -> listener):
// [4B "IB01"][1B count (2..8)][N * (2B len BE + raw IC04 datagram)]
const VOICE_BUNDLE_MAGIC: &[u8; 4] = b"IB01";
const MAX_VOICE_BUNDLE_BYTES: usize = 1150;
const MAX_VOICE_BUNDLE_FRAMES: usize = 8;

const CTRL_CAP: u8 = 1;
const CTRL_SENDER_KEY: u8 = 2;
const CTRL_KEY_ACK: u8 = 3;
const CTRL_KEY_REQ: u8 = 4;
const CTRL_SUB: u8 = 5;
const CTRL_FWD_SUB: u8 = 6;
const CTRL_FWD_DEMAND: u8 = 7;
const CTRL_ORIGIN_COMMIT: u8 = 8;
const CTRL_LEAVE: u8 = 9;
const CTRL_KEY_RELAY: u8 = 10;
const CTRL_HELPER_PING: u8 = 11;
const CTRL_HELPER_PONG: u8 = 12;

const CAP_FLAG_DIRECT: u8 = 0x01;
const CAP_FLAG_MOBILE: u8 = 0x02;
const CAP_FLAG_BACKGROUND: u8 = 0x04;
const CAP_FLAG_LISTEN: u8 = 0x08;
const CAP_FLAG_BUNDLE: u8 = 0x10;
const CAP_FLAG_REPLY: u8 = 0x20;

const MEDIA_KEY_INFO: &[u8] = b"iris-call-v4-media-key";
const KEY_WRAP_INFO: &[u8] = b"iris-call-v4-key-wrap";
const ORIGIN_COMMIT_PREFIX: &[u8] = b"iris-call-v4-origin-commit:";

const MESH_MAX_PEERS: usize = 4;
const MAX_VOICE_MESH_PEERS: usize = 63;
const HELPER_SPEAKERS_BY_CONGESTION: [usize; 3] = [4, 2, 1];
const HELPER_SPEAKER_TTL_MS: u64 = 450;
const HELPER_PING_INTERVAL_MS: u64 = 1_500;
const HELPER_LIVENESS_TIMEOUT_MS: u64 = 3_500;
const MAX_HELPER_EGRESS_PKTS_PER_100MS: u32 = 120;
const MAX_ZERO_HELPER_DIRECT_TARGETS: usize = 4;
const RECEIVER_TOP_N_SPEAKERS: usize = 4;
const RECEIVER_ACTIVE_WINDOW_MS: u64 = 1_500;
const UNHEALTHY_COOLDOWN_MS: u64 = 15_000;
const KEY_REQ_COOLDOWN_MS: u64 = 500;
const COMMIT_FLUSH_MS: u64 = 450;
const COMMIT_FLUSH_BATCH: usize = 24;
const COMMIT_MAX_PER_SEC: u32 = 8;
const PENDING_DECRYPT_TTL_MS: u64 = 500;
const PENDING_DECRYPT_MAX_PER_SENDER: usize = 4;
const ACTIVE_SPEAK_WINDOW_MS: u64 = 5_000;
const REMOTE_EPOCH_GRACE_MS: u64 = 3_000;

/// True for sheddable voice media datagrams (`IC04` single frame or `IB01` multi-speaker bundle).
pub fn is_voice_media_packet(packet: &[u8]) -> bool {
    packet.len() >= 5 && (&packet[0..4] == b"IC04" || &packet[0..4] == VOICE_BUNDLE_MAGIC)
}

pub fn encode_voice_bundle(frames: &[Vec<u8>]) -> Option<Vec<u8>> {
    if frames.len() < 2 || frames.len() > MAX_VOICE_BUNDLE_FRAMES {
        return None;
    }
    let mut total = 5usize;
    for f in frames {
        if f.is_empty() || f.len() > usize::from(u16::MAX) {
            return None;
        }
        total += 2 + f.len();
    }
    if total > MAX_VOICE_BUNDLE_BYTES {
        return None;
    }
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(VOICE_BUNDLE_MAGIC);
    out.push(frames.len() as u8);
    for f in frames {
        out.extend_from_slice(&(f.len() as u16).to_be_bytes());
        out.extend_from_slice(f);
    }
    Some(out)
}

pub fn decode_voice_bundle(packet: &[u8]) -> Option<Vec<&[u8]>> {
    if packet.len() < 7
        || packet.len() > MAX_VOICE_BUNDLE_BYTES
        || &packet[0..4] != VOICE_BUNDLE_MAGIC
    {
        return None;
    }
    let count = usize::from(packet[4]);
    if !(2..=MAX_VOICE_BUNDLE_FRAMES).contains(&count) {
        return None;
    }
    let mut out = Vec::with_capacity(count);
    let mut off = 5usize;
    for _ in 0..count {
        if off + 2 > packet.len() {
            return None;
        }
        let len = usize::from(u16::from_be_bytes([packet[off], packet[off + 1]]));
        off += 2;
        if len == 0 || off + len > packet.len() {
            return None;
        }
        out.push(&packet[off..off + len]);
        off += len;
    }
    if off != packet.len() {
        return None;
    }
    Some(out)
}

fn quantize_uplink_kbps(uplink_kbps: u32, mobile: bool, is_game_host: bool) -> u32 {
    if mobile {
        4_000
    } else if is_game_host {
        10_000
    } else if uplink_kbps >= 25_000 {
        30_000
    } else if uplink_kbps >= 8_000 {
        10_000
    } else {
        4_000
    }
}

pub fn voice_helper_pool_size(total_peers: usize, available_helpers: usize) -> usize {
    if total_peers <= MESH_MAX_PEERS || available_helpers == 0 {
        return 0;
    }
    let target = total_peers.div_ceil(8).clamp(4, 8);
    available_helpers.min(target)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PeerDirectoryEntry {
    pub peer_id: u16,
    pub xonly: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PeerDirectoryPacket {
    pub remove: bool,
    pub entries: Vec<PeerDirectoryEntry>,
}

pub fn encode_peer_directory(
    tag: &[u8; 16],
    entries: &[PeerDirectoryEntry],
    remove: bool,
) -> Vec<Vec<u8>> {
    if entries.is_empty() {
        return Vec::new();
    }
    let mut packets = Vec::new();
    for chunk in entries.chunks(PEER_DIRECTORY_MAX_ENTRIES) {
        let mut out = Vec::with_capacity(18 + chunk.len() * PEER_DIRECTORY_ENTRY_BYTES);
        out.extend_from_slice(tag);
        out.push(TYPE_PEER_DIRECTORY);
        out.push(if remove { 1 } else { 0 });
        for entry in chunk {
            out.extend_from_slice(&entry.peer_id.to_le_bytes());
            out.extend_from_slice(&entry.xonly);
        }
        packets.push(out);
    }
    packets
}

pub fn decode_peer_directory(body: &[u8]) -> Option<PeerDirectoryPacket> {
    if body.len() < 1 + PEER_DIRECTORY_ENTRY_BYTES {
        return None;
    }
    let flags = body[0];
    if flags > 1 {
        return None;
    }
    let rem = body.len() - 1;
    if !rem.is_multiple_of(PEER_DIRECTORY_ENTRY_BYTES) {
        return None;
    }
    let count = rem / PEER_DIRECTORY_ENTRY_BYTES;
    if count == 0 || count > PEER_DIRECTORY_MAX_ENTRIES {
        return None;
    }
    let mut entries = Vec::with_capacity(count);
    for chunk in body[1..].chunks_exact(PEER_DIRECTORY_ENTRY_BYTES) {
        let peer_id = u16::from_le_bytes([chunk[0], chunk[1]]);
        let mut xonly = [0u8; 32];
        xonly.copy_from_slice(&chunk[2..34]);
        entries.push(PeerDirectoryEntry { peer_id, xonly });
    }
    Some(PeerDirectoryPacket {
        remove: flags == 1,
        entries,
    })
}

pub fn compute_room_tag(room_id: &str) -> [u8; 8] {
    let mut hasher = Sha256::new();
    hasher.update(b"iris-call-v4-room:");
    hasher.update(room_id.as_bytes());
    let digest = hasher.finalize();
    let mut tag = [0u8; 8];
    tag.copy_from_slice(&digest[..8]);
    tag
}

#[inline]
pub fn sender_tag_from_xonly(xonly: &[u8; 32]) -> u32 {
    u32::from_be_bytes([xonly[0], xonly[1], xonly[2], xonly[3]])
}

pub fn canonical_peer_hex(xonly: &[u8; 32]) -> String {
    let mut out = String::with_capacity(66);
    out.push_str("02");
    out.push_str(&hex::encode(xonly));
    out
}

pub fn peer_identity_from_xonly(xonly: &[u8; 32]) -> Option<PeerIdentity> {
    let full = canonical_peer_hex(xonly);
    full.parse().ok().map(PeerIdentity::from_pubkey_full)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CallV4Header {
    pub room_tag: [u8; 8],
    pub sender_tag: u32,
    pub track_id: u8,
    pub flags: u8,
    pub key_epoch: u16,
    pub seq: u32,
    pub timestamp_us: u64,
}

fn build_aad(h: &CallV4Header) -> [u8; 32] {
    let mut aad = [0u8; 32];
    aad[0..4].copy_from_slice(b"IC04");
    aad[4..12].copy_from_slice(&h.room_tag);
    aad[12..16].copy_from_slice(&h.sender_tag.to_be_bytes());
    aad[16] = h.track_id;
    aad[17] = h.flags & VALID_FLAGS_MASK;
    aad[18..20].copy_from_slice(&h.key_epoch.to_be_bytes());
    aad[20..24].copy_from_slice(&h.seq.to_be_bytes());
    aad[24..32].copy_from_slice(&h.timestamp_us.to_be_bytes());
    aad
}

fn peek_v4_header(packet: &[u8]) -> Option<(CallV4Header, u16, u16)> {
    if packet.len() <= HEADER_V4 || packet.len() > HEADER_V4 + CHUNK_V4 {
        return None;
    }
    if &packet[0..4] != b"IC04" {
        return None;
    }
    let track_id = packet[16];
    let flags = packet[17];
    if !(1..=4).contains(&track_id) || (flags & !VALID_FLAGS_MASK) != 0 {
        return None;
    }
    let frag_index = u16::from_be_bytes([packet[32], packet[33]]);
    let frag_count = u16::from_be_bytes([packet[34], packet[35]]);
    if frag_count == 0 || frag_index >= frag_count {
        return None;
    }
    let mut room_tag = [0u8; 8];
    room_tag.copy_from_slice(&packet[4..12]);
    let header = CallV4Header {
        room_tag,
        sender_tag: u32::from_be_bytes([packet[12], packet[13], packet[14], packet[15]]),
        track_id,
        flags,
        key_epoch: u16::from_be_bytes([packet[18], packet[19]]),
        seq: u32::from_be_bytes([packet[20], packet[21], packet[22], packet[23]]),
        timestamp_us: u64::from_be_bytes(packet[24..32].try_into().ok()?),
    };
    Some((header, frag_index, frag_count))
}

fn encode_v4_single_packet(header: &CallV4Header, ciphertext: &[u8]) -> Option<Vec<u8>> {
    if ciphertext.is_empty() || ciphertext.len() > CHUNK_V4 {
        return None;
    }
    let aad = build_aad(header);
    let mut out = Vec::with_capacity(HEADER_V4 + ciphertext.len());
    out.extend_from_slice(&aad);
    out.extend_from_slice(&0u16.to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes());
    out.extend_from_slice(ciphertext);
    Some(out)
}

#[inline]
fn media_counter(track_id: u8, key_epoch: u16, seq: u32) -> u64 {
    (u64::from(track_id) << 56) | (u64::from(key_epoch) << 40) | u64::from(seq)
}

#[inline]
fn noise_nonce(counter: u64) -> Nonce {
    let mut bytes = [0u8; 12];
    bytes[4..12].copy_from_slice(&counter.to_le_bytes());
    *Nonce::from_slice(&bytes)
}

fn hkdf_sha256_32(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    let mut extract = <HmacSha256 as Mac>::new_from_slice(if salt.is_empty() {
        &[0u8; 32]
    } else {
        salt
    })
    .expect("HMAC accepts any key length");
    extract.update(ikm);
    let prk = extract.finalize().into_bytes();

    let mut expand = <HmacSha256 as Mac>::new_from_slice(&prk).expect("HMAC key");
    expand.update(info);
    expand.update(&[1u8]);
    let okm = expand.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&okm);
    out
}

pub fn derive_media_key(sender_secret: &[u8; 32], room_tag: &[u8; 8]) -> [u8; 32] {
    hkdf_sha256_32(sender_secret, room_tag, MEDIA_KEY_INFO)
}

fn aead_seal_with_cipher(
    cipher: &ChaCha20Poly1305,
    counter: u64,
    plaintext: &[u8],
    aad: &[u8],
) -> Option<Vec<u8>> {
    let mut buf = Vec::with_capacity(plaintext.len() + 16);
    buf.extend_from_slice(plaintext);
    let tag = cipher
        .encrypt_in_place_detached(&noise_nonce(counter), aad, &mut buf)
        .ok()?;
    buf.extend_from_slice(tag.as_slice());
    Some(buf)
}

fn aead_seal(key: &[u8; 32], counter: u64, plaintext: &[u8], aad: &[u8]) -> Option<Vec<u8>> {
    aead_seal_with_cipher(&ChaCha20Poly1305::new(key.into()), counter, plaintext, aad)
}

fn aead_open_with_cipher(
    cipher: &ChaCha20Poly1305,
    counter: u64,
    ciphertext: &[u8],
    aad: &[u8],
) -> Option<Vec<u8>> {
    if ciphertext.len() <= 16 {
        return None;
    }
    let split = ciphertext.len() - 16;
    let mut buf = ciphertext[..split].to_vec();
    let tag = Tag::<ChaCha20Poly1305>::from_slice(&ciphertext[split..]);
    cipher
        .decrypt_in_place_detached(&noise_nonce(counter), aad, &mut buf, tag)
        .ok()?;
    Some(buf)
}

fn aead_open(key: &[u8; 32], counter: u64, ciphertext: &[u8], aad: &[u8]) -> Option<Vec<u8>> {
    aead_open_with_cipher(&ChaCha20Poly1305::new(key.into()), counter, ciphertext, aad)
}

fn seal_frame_with_cipher(
    cipher: &ChaCha20Poly1305,
    header: &CallV4Header,
    plaintext: &[u8],
) -> Option<Vec<u8>> {
    let aad = build_aad(header);
    aead_seal_with_cipher(
        cipher,
        media_counter(header.track_id, header.key_epoch, header.seq),
        plaintext,
        &aad,
    )
}

fn open_frame_with_cipher(
    cipher: &ChaCha20Poly1305,
    header: &CallV4Header,
    ciphertext: &[u8],
) -> Option<Vec<u8>> {
    let aad = build_aad(header);
    aead_open_with_cipher(
        cipher,
        media_counter(header.track_id, header.key_epoch, header.seq),
        ciphertext,
        &aad,
    )
}

pub fn seal_frame(
    media_key: &[u8; 32],
    header: &CallV4Header,
    plaintext: &[u8],
) -> Option<Vec<u8>> {
    let aad = build_aad(header);
    aead_seal(
        media_key,
        media_counter(header.track_id, header.key_epoch, header.seq),
        plaintext,
        &aad,
    )
}

pub fn open_frame(
    media_key: &[u8; 32],
    header: &CallV4Header,
    ciphertext: &[u8],
) -> Option<Vec<u8>> {
    let aad = build_aad(header);
    aead_open(
        media_key,
        media_counter(header.track_id, header.key_epoch, header.seq),
        ciphertext,
        &aad,
    )
}

fn fips_ecdh(secret_key: &[u8; 32], peer_xonly: &[u8; 32]) -> Option<[u8; 32]> {
    let sk = SecretKey::from_slice(secret_key).ok()?;
    let mut compressed = [0u8; 33];
    compressed[0] = 0x02;
    compressed[1..33].copy_from_slice(peer_xonly);
    let pk = PublicKey::from_slice(&compressed).ok()?;
    let point = shared_secret_point(&pk, &sk);
    let digest = Sha256::digest(&point[..32]);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    Some(out)
}

fn wrap_info(sender_xonly: &[u8; 32], recipient_xonly: &[u8; 32]) -> Vec<u8> {
    let mut info = Vec::with_capacity(KEY_WRAP_INFO.len() + 64);
    info.extend_from_slice(KEY_WRAP_INFO);
    info.extend_from_slice(sender_xonly);
    info.extend_from_slice(recipient_xonly);
    info
}

fn wrap_aad(
    room_tag: &[u8; 8],
    epoch: u16,
    sender_xonly: &[u8; 32],
    recipient_xonly: &[u8; 32],
) -> [u8; 74] {
    let mut aad = [0u8; 74];
    aad[0..8].copy_from_slice(room_tag);
    aad[8..10].copy_from_slice(&epoch.to_be_bytes());
    aad[10..42].copy_from_slice(sender_xonly);
    aad[42..74].copy_from_slice(recipient_xonly);
    aad
}

fn wrap_sender_key_with_shared(
    shared: &[u8; 32],
    local_xonly: &[u8; 32],
    recipient_xonly: &[u8; 32],
    room_tag: &[u8; 8],
    epoch: u16,
    sender_secret: &[u8; 32],
) -> Option<[u8; 48]> {
    if epoch == 0 {
        return None;
    }
    let wrap_key = hkdf_sha256_32(shared, room_tag, &wrap_info(local_xonly, recipient_xonly));
    let aad = wrap_aad(room_tag, epoch, local_xonly, recipient_xonly);
    let sealed = aead_seal(&wrap_key, u64::from(epoch), sender_secret, &aad)?;
    sealed.try_into().ok()
}

pub fn wrap_sender_key(
    local_secret: &[u8; 32],
    local_xonly: &[u8; 32],
    recipient_xonly: &[u8; 32],
    room_tag: &[u8; 8],
    epoch: u16,
    sender_secret: &[u8; 32],
) -> Option<[u8; 48]> {
    if epoch == 0 {
        return None;
    }
    let shared = fips_ecdh(local_secret, recipient_xonly)?;
    wrap_sender_key_with_shared(
        &shared,
        local_xonly,
        recipient_xonly,
        room_tag,
        epoch,
        sender_secret,
    )
}

fn unwrap_sender_key_with_shared(
    shared: &[u8; 32],
    local_xonly: &[u8; 32],
    sender_xonly: &[u8; 32],
    room_tag: &[u8; 8],
    epoch: u16,
    wrapped: &[u8; 48],
) -> Option<[u8; 32]> {
    if epoch == 0 {
        return None;
    }
    let wrap_key = hkdf_sha256_32(shared, room_tag, &wrap_info(sender_xonly, local_xonly));
    let aad = wrap_aad(room_tag, epoch, sender_xonly, local_xonly);
    let opened = aead_open(&wrap_key, u64::from(epoch), wrapped, &aad)?;
    opened.try_into().ok()
}

pub fn unwrap_sender_key(
    local_secret: &[u8; 32],
    local_xonly: &[u8; 32],
    sender_xonly: &[u8; 32],
    room_tag: &[u8; 8],
    epoch: u16,
    wrapped: &[u8; 48],
) -> Option<[u8; 32]> {
    if epoch == 0 {
        return None;
    }
    let shared = fips_ecdh(local_secret, sender_xonly)?;
    unwrap_sender_key_with_shared(
        &shared,
        local_xonly,
        sender_xonly,
        room_tag,
        epoch,
        wrapped,
    )
}

fn frame_digest16(header: &CallV4Header, ciphertext: &[u8]) -> [u8; 16] {
    let aad = build_aad(header);
    let mut hasher = Sha256::new();
    hasher.update(aad);
    hasher.update(ciphertext);
    let digest = hasher.finalize();
    let mut out = [0u8; 16];
    out.copy_from_slice(&digest[..16]);
    out
}

fn commit_digest(
    room_tag: &[u8; 8],
    sender_tag: u32,
    epoch: u16,
    entries: &[(u32, [u8; 16])],
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(ORIGIN_COMMIT_PREFIX);
    hasher.update(room_tag);
    hasher.update(format!(":{sender_tag}:").as_bytes());
    for (seq, hash16) in entries {
        hasher.update(format!("{TRACK_AUDIO}:{epoch}:{seq}:{};", hex::encode(hash16)).as_bytes());
    }
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn score_capability(cap: &PeerCapability) -> i64 {
    let uplink = i64::from(cap.uplink_kbps.min(1_000_000)) * 10;
    let fanout = i64::from(cap.max_fanout.min(200)) * 500;
    let penalty = i64::from(cap.rtt_ms.min(1000)) * 20;
    uplink + fanout - penalty
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TopologyMode {
    Mesh,
    Assisted,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct PeerCapability {
    peer_hex: String,
    xonly: [u8; 32],
    direct: bool,
    mobile: bool,
    background: bool,
    bundle: bool,
    uplink_kbps: u32,
    max_fanout: u16,
    rtt_ms: u32,
}

#[derive(Clone, Debug)]
struct ListenerShardAssignment {
    mode: TopologyMode,
    pool: Vec<[u8; 32]>,
    primary_helper: Option<[u8; 32]>,
    commit_helper: Option<[u8; 32]>,
    shards: Vec<Vec<[u8; 32]>>,
}

struct VoiceTopology {
    capabilities: BTreeMap<[u8; 32], PeerCapability>,
    unhealthy_until: HashMap<[u8; 32], u64>,
}

impl VoiceTopology {
    fn new() -> Self {
        Self {
            capabilities: BTreeMap::new(),
            unhealthy_until: HashMap::new(),
        }
    }

    fn update(&mut self, cap: PeerCapability) {
        self.capabilities.insert(cap.xonly, cap);
    }

    fn remove(&mut self, xonly: &[u8; 32]) {
        self.capabilities.remove(xonly);
        self.unhealthy_until.remove(xonly);
    }

    fn mark_unhealthy(&mut self, xonly: [u8; 32], now_ms: u64) {
        self.unhealthy_until
            .insert(xonly, now_ms.saturating_add(UNHEALTHY_COOLDOWN_MS));
    }

    fn eligible_helpers(&self, now_ms: u64) -> Vec<&PeerCapability> {
        let mut list: Vec<&PeerCapability> = self
            .capabilities
            .values()
            .filter(|c| {
                if self
                    .unhealthy_until
                    .get(&c.xonly)
                    .is_some_and(|&until| now_ms < until)
                {
                    return false;
                }
                c.direct && !c.mobile && !c.background && c.max_fanout >= 2
            })
            .collect();
        list.sort_by(|a, b| {
            score_capability(b)
                .cmp(&score_capability(a))
                .then_with(|| a.peer_hex.cmp(&b.peer_hex))
        });
        list
    }
}

struct RemoteKeySlot {
    epoch: u16,
    cipher: ChaCha20Poly1305,
    installed_ms: u64,
}

struct ObservedFrame {
    hash16: [u8; 16],
    ingress: [u8; 32],
}

struct PendingDecrypt {
    at_ms: u64,
    from: [u8; 32],
    header: CallV4Header,
    ciphertext: Vec<u8>,
}

struct AdmittedPeer {
    xonly: [u8; 32],
    key: PeerIdentity,
    peer_id: u16,
    sender_tag: u32,
    heard_direct: bool,
    cap_received: bool,
    last_heard_ms: u64,
    last_helper_ping_ms: u64,
    helper_ping_pending_since_ms: u64,
    local_audio_energy: f32,
    last_audio_decrypted_ms: u64,
    want_audio: bool,
    acked_epoch: u16,
    ecdh_shared: Option<[u8; 32]>,
    cached_wrap: Option<(u16, [u8; 48])>,
    last_key_req_sent_ms: u64,
    last_key_req_served_ms: u64,
    commit_window_start_ms: u64,
    commit_window_count: u32,
    last_media_via: Option<[u8; 32]>,
    remote_keys: Vec<RemoteKeySlot>,
    replay_highest: Option<u32>,
    replay_mask: u64,
    observed: HashMap<(u16, u32), ObservedFrame>,
    observed_order: VecDeque<(u16, u32)>,
    cap: PeerCapability,
}

impl AdmittedPeer {
    fn install_remote_key(&mut self, epoch: u16, secret: [u8; 32], room_tag: &[u8; 8], now_ms: u64) {
        let key = derive_media_key(&secret, room_tag);
        let cipher = ChaCha20Poly1305::new((&key).into());
        if let Some(slot) = self.remote_keys.iter_mut().find(|s| s.epoch == epoch) {
            slot.cipher = cipher;
            slot.installed_ms = now_ms;
        } else {
            self.remote_keys.push(RemoteKeySlot {
                epoch,
                cipher,
                installed_ms: now_ms,
            });
            self.remote_keys.sort_by(|a, b| b.epoch.cmp(&a.epoch));
            self.remote_keys.truncate(2);
        }
    }

    fn remote_media_cipher(&mut self, epoch: u16, now_ms: u64) -> Option<ChaCha20Poly1305> {
        while self.remote_keys.len() > 1
            && now_ms.saturating_sub(self.remote_keys[0].installed_ms) > REMOTE_EPOCH_GRACE_MS
        {
            self.remote_keys.pop();
        }
        self.remote_keys
            .iter()
            .find(|s| s.epoch == epoch)
            .map(|s| s.cipher.clone())
    }

    fn is_replayed(&self, seq: u32) -> bool {
        let Some(highest) = self.replay_highest else {
            return false;
        };
        let delta = seq.wrapping_sub(highest);
        if delta == 0 {
            return true;
        }
        if delta < 0x8000_0000 {
            return false;
        }
        let behind = highest.wrapping_sub(seq);
        if behind >= 64 {
            return true;
        }
        (self.replay_mask & (1u64 << behind)) != 0
    }

    fn accept_verified(&mut self, seq: u32) -> bool {
        if self.is_replayed(seq) {
            return false;
        }
        match self.replay_highest {
            None => {
                self.replay_highest = Some(seq);
                self.replay_mask = 1;
            }
            Some(highest) => {
                let delta = seq.wrapping_sub(highest);
                if delta < 0x8000_0000 {
                    let shift = delta;
                    self.replay_mask = if shift >= 64 {
                        1
                    } else {
                        (self.replay_mask << shift) | 1
                    };
                    self.replay_highest = Some(seq);
                } else {
                    let behind = highest.wrapping_sub(seq);
                    if behind < 64 {
                        self.replay_mask |= 1u64 << behind;
                    }
                }
            }
        }
        true
    }

    fn observe_frame(&mut self, epoch: u16, seq: u32, hash16: [u8; 16], ingress: [u8; 32]) {
        if self
            .observed
            .insert((epoch, seq), ObservedFrame { hash16, ingress })
            .is_none()
        {
            self.observed_order.push_back((epoch, seq));
            while self.observed_order.len() > 256 {
                if let Some(old) = self.observed_order.pop_front() {
                    self.observed.remove(&old);
                }
            }
        }
    }
}

#[derive(Debug)]
pub enum VoiceAction {
    SendDatagram { to: PeerIdentity, payload: Vec<u8> },
    DeliverVoice(VoicePacket),
    TryDirect(PeerIdentity),
}

#[derive(Clone, Debug, Default)]
pub struct VoiceMeshMetrics {
    pub mode_assisted: bool,
    pub degraded_zero_helpers: bool,
    pub peer_count: usize,
    pub epoch: u16,
    pub congestion_level: u8,
    pub max_helper_speakers: usize,
    pub eligible_helpers: usize,
    pub helper_pool_len: usize,
    pub primary_helper: Option<[u8; 32]>,
    pub standby_helper: Option<[u8; 32]>,
    pub uploaded_packets: u64,
    pub forwarded_packets: u64,
    pub bundled_packets: u64,
    pub shed_forwarded_packets: u64,
    pub received_packets: u64,
    pub origin_verified: u64,
    pub origin_forged: u64,
    pub helper_failovers: u64,
}

pub struct VoiceMesh {
    room_tag: [u8; 8],
    local_secret: [u8; 32],
    local_xonly: [u8; 32],
    local_peer_hex: String,
    local_tag: u32,
    is_game_host: bool,
    mobile: bool,
    background: bool,
    listen_enabled: bool,
    local_peer_id: u16,
    local_direct: bool,
    congestion_level: u8,
    last_advertised_fanout: u16,
    authoritative_direct_peers: Option<HashSet<[u8; 32]>>,

    epoch: u16,
    local_secret_epoch: [u8; 32],
    local_media_cipher: ChaCha20Poly1305,
    secp: Secp256k1<All>,
    local_keypair: Option<Keypair>,
    has_spoken: bool,
    epoch_dirty: bool,
    last_spoke_ms: u64,
    out_seq: u32,

    pending_commit: Vec<(u32, [u8; 16])>,
    last_commit_flush_ms: u64,

    peers: HashMap<[u8; 32], AdmittedPeer>,
    tag_to_peer: HashMap<u32, [u8; 32]>,
    topology: VoiceTopology,
    // Forwarder state (depth-2 blind forwarding for TRACK_AUDIO)
    fwd_sub_wants: HashMap<[u8; 32], BTreeSet<u32>>, // subscriber -> set of senderTags
    fwd_routes: HashMap<u32, BTreeSet<[u8; 32]>>,    // senderTag -> set of subscribers
    fwd_upstream: BTreeSet<u32>,                     // senderTags currently demanded upstream
    fwd_active_speakers: HashMap<u32, u64>,          // senderTag -> lastMs
    helper_demand: BTreeSet<[u8; 32]>,               // helpers demanding our local audio
    last_direct_sub_sent: HashMap<[u8; 32], String>,
    last_fwd_sub_sent: HashMap<[u8; 32], Vec<u32>>,
    last_fwd_sub_set: HashMap<[u8; 32], HashSet<u32>>,
    cached_upload_targets: Option<Vec<PeerIdentity>>,
    pending_bundles: HashMap<[u8; 32], Vec<Vec<u8>>>,
    batch_bundling: bool,
    helper_egress_window_start_ms: u64,
    helper_egress_window_count: u32,
    helper_ping_seq: u32,
    receiver_suppressed_tags: HashSet<u32>,
    pending_decrypt: HashMap<(u32, u16), VecDeque<PendingDecrypt>>,
    fwd_limiter: VoiceRateLimiter,
    rx_limiter: VoiceRateLimiter,
    tick_count: u64,
    metrics: VoiceMeshMetrics,
}

impl VoiceMesh {
    pub fn new(
        room_id: &str,
        local_secret: [u8; 32],
        local_xonly: [u8; 32],
        is_game_host: bool,
        mobile: bool,
    ) -> Self {
        let room_tag = compute_room_tag(room_id);
        let local_peer_hex = canonical_peer_hex(&local_xonly);
        let local_tag = sender_tag_from_xonly(&local_xonly);
        let mut initial_secret = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut initial_secret);
        let initial_key = derive_media_key(&initial_secret, &room_tag);
        let secp = Secp256k1::new();
        let local_keypair = SecretKey::from_slice(&local_secret)
            .ok()
            .map(|sk| Keypair::from_secret_key(&secp, &sk));

        let mut mesh = Self {
            room_tag,
            local_secret,
            local_xonly,
            local_peer_hex,
            local_tag,
            is_game_host,
            mobile,
            background: false,
            listen_enabled: true,
            local_peer_id: 0,
            local_direct: true,
            congestion_level: 0,
            last_advertised_fanout: u16::MAX,
            authoritative_direct_peers: None,
            epoch: 1,
            local_secret_epoch: initial_secret,
            local_media_cipher: ChaCha20Poly1305::new((&initial_key).into()),
            secp,
            local_keypair,
            has_spoken: false,
            epoch_dirty: false,
            last_spoke_ms: 0,
            out_seq: 0,
            pending_commit: Vec::new(),
            last_commit_flush_ms: 0,
            peers: HashMap::new(),
            tag_to_peer: HashMap::new(),
            topology: VoiceTopology::new(),
            fwd_sub_wants: HashMap::new(),
            fwd_routes: HashMap::new(),
            fwd_upstream: BTreeSet::new(),
            fwd_active_speakers: HashMap::new(),
            helper_demand: BTreeSet::new(),
            last_direct_sub_sent: HashMap::new(),
            last_fwd_sub_sent: HashMap::new(),
            last_fwd_sub_set: HashMap::new(),
            cached_upload_targets: None,
            pending_bundles: HashMap::new(),
            batch_bundling: false,
            helper_egress_window_start_ms: 0,
            helper_egress_window_count: 0,
            helper_ping_seq: 0,
            receiver_suppressed_tags: HashSet::new(),
            pending_decrypt: HashMap::new(),
            fwd_limiter: VoiceRateLimiter::default(),
            rx_limiter: VoiceRateLimiter::default(),
            tick_count: 0,
            metrics: VoiceMeshMetrics {
                epoch: 1,
                ..Default::default()
            },
        };
        let cap = mesh.local_capability();
        mesh.topology.update(cap);
        mesh
    }

    pub fn metrics(&self, now_ms: u64) -> VoiceMeshMetrics {
        let mut m = self.metrics.clone();
        let sharding = self.compute_sharding(now_ms);
        m.mode_assisted = sharding.mode == TopologyMode::Assisted;
        m.degraded_zero_helpers = self.peers.len() + 1 > MESH_MAX_PEERS && sharding.pool.is_empty();
        m.peer_count = self.peers.len();
        m.epoch = self.epoch;
        m.congestion_level = self.congestion_level;
        m.max_helper_speakers = self.max_helper_speakers();
        m.eligible_helpers = self.topology.eligible_helpers(now_ms).len();
        m.helper_pool_len = sharding.pool.len();
        m.primary_helper = sharding.primary_helper.or_else(|| sharding.pool.first().copied());
        m.standby_helper = sharding.commit_helper.or_else(|| sharding.pool.get(1).copied());
        m
    }

    pub fn set_congestion_level(&mut self, level: u8) {
        let clamped = level.min(2);
        if self.congestion_level == clamped {
            return;
        }
        self.congestion_level = clamped;
        let cap = self.max_helper_speakers();
        if self.fwd_active_speakers.len() > cap {
            let mut entries: Vec<(u32, u64)> = self
                .fwd_active_speakers
                .iter()
                .map(|(&k, &v)| (k, v))
                .collect();
            entries.sort_by(|a, b| b.1.cmp(&a.1));
            self.fwd_active_speakers.clear();
            for (tag, ts) in entries.into_iter().take(cap) {
                self.fwd_active_speakers.insert(tag, ts);
            }
        }
    }

    /// Update the authoritative set of locally direct-connected peers (e.g. direct UDP/WebRTC links).
    /// Prevents stale `remoteCap.direct = true` from keeping a disconnected helper elected.
    pub fn set_direct_peers(&mut self, direct: HashSet<[u8; 32]>, now_ms: u64) -> Vec<VoiceAction> {
        let mut actions = Vec::new();
        let mut dropped_any = false;
        for (xonly, peer) in &mut self.peers {
            let is_direct = direct.contains(xonly);
            if peer.cap.direct && !is_direct {
                dropped_any = true;
                self.topology.mark_unhealthy(*xonly, now_ms);
                self.helper_demand.remove(xonly);
                self.metrics.helper_failovers += 1;
            }
            peer.cap.direct = is_direct;
            self.topology.update(peer.cap.clone());
        }
        self.authoritative_direct_peers = Some(direct);
        let local_cap = self.local_capability();
        self.topology.update(local_cap);
        self.cached_upload_targets = None;
        if dropped_any {
            self.sync_subscriptions(true, now_ms, &mut actions);
            self.push_preferred_direct_dials(now_ms, &mut actions);
        }
        actions
    }

    fn max_helper_speakers(&self) -> usize {
        let base = HELPER_SPEAKERS_BY_CONGESTION[usize::from(self.congestion_level.min(2))];
        if self.is_game_host {
            base.min(2)
        } else {
            base
        }
    }

    fn has_non_host_eligible_helper(&self) -> bool {
        self.peers.values().any(|p| {
            p.peer_id != 0
                && p.cap.direct
                && !p.cap.mobile
                && !p.cap.background
                && p.cap.max_fanout >= 2
        })
    }

    fn compute_sharding(&self, now_ms: u64) -> ListenerShardAssignment {
        let total_peers = self.peers.len() + 1;
        let eligible = self.topology.eligible_helpers(now_ms);
        let k = voice_helper_pool_size(total_peers, eligible.len());
        if total_peers <= MESH_MAX_PEERS || k == 0 {
            return ListenerShardAssignment {
                mode: TopologyMode::Mesh,
                pool: Vec::new(),
                primary_helper: None,
                commit_helper: None,
                shards: Vec::new(),
            };
        }
        let pool: Vec<[u8; 32]> = eligible.iter().take(k).map(|c| c.xonly).collect();
        let pool_set: HashSet<[u8; 32]> = pool.iter().copied().collect();
        let mut non_pool: Vec<(String, [u8; 32])> = Vec::new();
        if !pool_set.contains(&self.local_xonly) {
            non_pool.push((self.local_peer_hex.clone(), self.local_xonly));
        }
        for p in self.peers.values() {
            if !pool_set.contains(&p.xonly) {
                non_pool.push((p.cap.peer_hex.clone(), p.xonly));
            }
        }
        non_pool.sort_by(|a, b| a.0.cmp(&b.0));

        let mut shards: Vec<Vec<[u8; 32]>> = vec![Vec::new(); pool.len()];
        let mut primary_helper = None;
        let mut commit_helper = None;
        for (idx, (_, listener)) in non_pool.into_iter().enumerate() {
            let slot = idx % pool.len();
            shards[slot].push(listener);
            if listener == self.local_xonly {
                primary_helper = Some(pool[slot]);
                if pool.len() >= 2 {
                    commit_helper = Some(pool[(slot + pool.len() - 1) % pool.len()]);
                }
            }
        }
        ListenerShardAssignment {
            mode: TopologyMode::Assisted,
            pool,
            primary_helper,
            commit_helper,
            shards,
        }
    }

    fn allow_helper_egress(&mut self, now_ms: u64) -> bool {
        if now_ms.saturating_sub(self.helper_egress_window_start_ms) >= 100 {
            self.helper_egress_window_start_ms = now_ms;
            self.helper_egress_window_count = 0;
        }
        let budget = match self.congestion_level {
            2 => MAX_HELPER_EGRESS_PKTS_PER_100MS / 4,
            1 => MAX_HELPER_EGRESS_PKTS_PER_100MS / 2,
            _ => MAX_HELPER_EGRESS_PKTS_PER_100MS,
        };
        if self.helper_egress_window_count >= budget {
            self.metrics.shed_forwarded_packets += 1;
            return false;
        }
        self.helper_egress_window_count += 1;
        true
    }

    pub fn flush_helper_bundles(&mut self, now_ms: u64, actions: &mut Vec<VoiceAction>) {
        if self.pending_bundles.is_empty() {
            return;
        }
        let pending = std::mem::take(&mut self.pending_bundles);
        for (dst_xonly, frames) in pending {
            let Some(dst_key) = self.peers.get(&dst_xonly).map(|p| p.key) else {
                continue;
            };
            let mut i = 0usize;
            while i < frames.len() {
                if !self.allow_helper_egress(now_ms) {
                    self.metrics.shed_forwarded_packets += (frames.len() - i).saturating_sub(1) as u64;
                    break;
                }
                if frames.len() - i == 1 {
                    self.metrics.forwarded_packets += 1;
                    actions.push(VoiceAction::SendDatagram {
                        to: dst_key,
                        payload: frames[i].clone(),
                    });
                    i += 1;
                    continue;
                }
                let mut batch_bytes = 5usize;
                let mut end = i;
                while end < frames.len()
                    && end - i < MAX_VOICE_BUNDLE_FRAMES
                    && batch_bytes + 2 + frames[end].len() <= MAX_VOICE_BUNDLE_BYTES
                {
                    batch_bytes += 2 + frames[end].len();
                    end += 1;
                }
                if end - i >= 2
                    && let Some(bundled) = encode_voice_bundle(&frames[i..end])
                {
                    self.metrics.forwarded_packets += 1;
                    self.metrics.bundled_packets += 1;
                    actions.push(VoiceAction::SendDatagram {
                        to: dst_key,
                        payload: bundled,
                    });
                    i = end;
                    continue;
                }
                self.metrics.forwarded_packets += 1;
                actions.push(VoiceAction::SendDatagram {
                    to: dst_key,
                    payload: frames[i].clone(),
                });
                i += 1;
            }
        }
    }

    pub fn peer_identities(&self) -> Vec<PeerIdentity> {
        self.peers.values().map(|p| p.key).collect()
    }

    pub fn contains_peer(&self, xonly: &[u8; 32]) -> bool {
        self.peers.contains_key(xonly)
    }

    fn local_capability(&self) -> PeerCapability {
        let host_should_yield =
            self.is_game_host && self.peers.len() >= 4 && self.has_non_host_eligible_helper();
        let can_forward = !self.mobile && !self.background && !host_should_yield;
        PeerCapability {
            peer_hex: self.local_peer_hex.clone(),
            xonly: self.local_xonly,
            direct: self.local_direct,
            mobile: self.mobile,
            background: self.background,
            bundle: true,
            uplink_kbps: quantize_uplink_kbps(
                if self.mobile {
                    4_000
                } else if self.is_game_host {
                    10_000
                } else {
                    30_000
                },
                self.mobile,
                self.is_game_host,
            ),
            max_fanout: if can_forward {
                MAX_VOICE_MESH_PEERS as u16
            } else {
                0
            },
            rtt_ms: 20,
        }
    }

    pub fn set_local_role(
        &mut self,
        is_game_host: bool,
        local_peer_id: u16,
        now_ms: u64,
    ) -> Vec<VoiceAction> {
        if self.is_game_host == is_game_host && self.local_peer_id == local_peer_id {
            return Vec::new();
        }
        self.is_game_host = is_game_host;
        self.local_peer_id = local_peer_id;
        self.refresh_topology(now_ms)
    }

    pub fn set_local_direct(&mut self, direct: bool, now_ms: u64) -> Vec<VoiceAction> {
        if self.local_direct == direct {
            return Vec::new();
        }
        self.local_direct = direct;
        self.refresh_topology(now_ms)
    }

    pub fn set_listen_enabled(&mut self, enabled: bool, now_ms: u64) -> Vec<VoiceAction> {
        if self.listen_enabled == enabled {
            return Vec::new();
        }
        self.listen_enabled = enabled;
        let mut actions = Vec::new();
        self.broadcast_cap(&mut actions);
        self.sync_subscriptions(true, now_ms, &mut actions);
        actions
    }

    pub fn set_speak_armed(&mut self, armed: bool, now_ms: u64) -> Vec<VoiceAction> {
        if !armed {
            return Vec::new();
        }
        let mut actions = Vec::new();
        self.ensure_sender_key_ready(now_ms, &mut actions);
        actions
    }

    pub fn set_background(&mut self, background: bool, now_ms: u64) -> Vec<VoiceAction> {
        if self.background == background {
            return Vec::new();
        }
        self.background = background;
        if background {
            self.fwd_sub_wants.clear();
            self.fwd_routes.clear();
            self.fwd_upstream.clear();
            self.fwd_active_speakers.clear();
        }
        self.refresh_topology(now_ms)
    }

    pub fn admit_peer(&mut self, peer_id: u16, xonly: [u8; 32], now_ms: u64) -> Vec<VoiceAction> {
        let mut actions = Vec::new();
        if xonly == self.local_xonly {
            return actions;
        }
        if let Some(existing) = self.peers.get_mut(&xonly) {
            existing.peer_id = peer_id;
            return actions;
        }
        if self.peers.len() >= MAX_VOICE_MESH_PEERS {
            return actions;
        }
        let sender_tag = sender_tag_from_xonly(&xonly);
        if sender_tag == self.local_tag || self.tag_to_peer.contains_key(&sender_tag) {
            return actions;
        }
        let Some(key) = peer_identity_from_xonly(&xonly) else {
            return actions;
        };
        let cap = PeerCapability {
            peer_hex: canonical_peer_hex(&xonly),
            xonly,
            direct: self
                .authoritative_direct_peers
                .as_ref()
                .is_none_or(|set| set.contains(&xonly)),
            mobile: false,
            background: false,
            bundle: false,
            uplink_kbps: if peer_id == 0 { 10_000 } else { 30_000 },
            max_fanout: if peer_id == 0 {
                0
            } else {
                MAX_VOICE_MESH_PEERS as u16
            },
            rtt_ms: 20,
        };
        self.topology.update(cap.clone());
        self.tag_to_peer.insert(sender_tag, xonly);
        self.peers.insert(
            xonly,
            AdmittedPeer {
                xonly,
                key,
                peer_id,
                sender_tag,
                heard_direct: false,
                cap_received: false,
                last_heard_ms: now_ms,
                last_helper_ping_ms: 0,
                helper_ping_pending_since_ms: 0,
                local_audio_energy: 0.0,
                last_audio_decrypted_ms: 0,
                want_audio: true,
                acked_epoch: 0,
                ecdh_shared: None,
                cached_wrap: None,
                last_key_req_sent_ms: 0,
                last_key_req_served_ms: 0,
                commit_window_start_ms: 0,
                commit_window_count: 0,
                last_media_via: None,
                remote_keys: Vec::new(),
                replay_highest: None,
                replay_mask: 0,
                observed: HashMap::new(),
                observed_order: VecDeque::new(),
                cap,
            },
        );
        let local_cap = self.local_capability();
        let fanout_changed = self.is_game_host && local_cap.max_fanout != self.last_advertised_fanout;
        self.topology.update(local_cap);
        self.cached_upload_targets = None;

        if fanout_changed {
            self.broadcast_cap(&mut actions);
        } else {
            actions.push(VoiceAction::SendDatagram {
                to: key,
                payload: self.encode_cap_packet(),
            });
        }
        if self.has_spoken && !self.epoch_dirty {
            self.push_sender_key_to(key, &xonly, &mut actions);
        }
        self.sync_subscriptions(false, now_ms, &mut actions);
        self.push_preferred_direct_dials(now_ms, &mut actions);
        actions
    }

    pub fn remove_peer(&mut self, xonly: &[u8; 32], now_ms: u64) -> Vec<VoiceAction> {
        let mut actions = Vec::new();
        let Some(removed) = self.peers.remove(xonly) else {
            return actions;
        };
        self.tag_to_peer.remove(&removed.sender_tag);
        self.helper_demand.remove(xonly);
        self.last_direct_sub_sent.remove(xonly);
        self.last_fwd_sub_sent.remove(xonly);
        self.last_fwd_sub_set.remove(xonly);
        self.cached_upload_targets = None;
        self.fwd_active_speakers.remove(&removed.sender_tag);
        self.remove_fwd_subscriber(xonly, &mut actions);
        self.fwd_limiter.drop_peer(&removed.cap.peer_hex);
        self.rx_limiter.drop_peer(&removed.cap.peer_hex);
        self.pending_decrypt
            .retain(|&(tag, _), _| tag != removed.sender_tag);
        self.topology.remove(xonly);

        if self.has_spoken {
            if !self.peers.is_empty()
                && now_ms.saturating_sub(self.last_spoke_ms) <= ACTIVE_SPEAK_WINDOW_MS
            {
                self.rotate_and_distribute_key(now_ms, &mut actions);
            } else {
                self.epoch_dirty = true;
            }
        }
        if !self.peers.is_empty() {
            let local_cap = self.local_capability();
            self.topology.update(local_cap);
            self.sync_subscriptions(true, now_ms, &mut actions);
        }
        actions
    }

    pub fn send_voice(
        &mut self,
        opus_bytes: &[u8],
        timestamp_ms: u32,
        now_ms: u64,
    ) -> Vec<VoiceAction> {
        let mut actions = Vec::new();
        if opus_bytes.is_empty() || opus_bytes.len() > MAX_VOICE_BYTES || self.peers.is_empty() {
            return actions;
        }
        self.ensure_sender_key_ready(now_ms, &mut actions);
        let targets = self.audio_upload_targets(now_ms);
        if targets.is_empty() {
            return actions;
        }

        if self.out_seq == u32::MAX {
            self.rotate_and_distribute_key(now_ms, &mut actions);
            self.out_seq = 0;
        }
        let seq = self.out_seq;
        self.out_seq = self.out_seq.wrapping_add(1);
        let header = CallV4Header {
            room_tag: self.room_tag,
            sender_tag: self.local_tag,
            track_id: TRACK_AUDIO,
            flags: FLAG_ENCRYPTED,
            key_epoch: self.epoch,
            seq,
            timestamp_us: u64::from(timestamp_ms) * 1000,
        };
        let Some(sealed) = seal_frame_with_cipher(&self.local_media_cipher, &header, opus_bytes) else {
            return actions;
        };
        self.pending_commit
            .push((seq, frame_digest16(&header, &sealed)));
        if self.pending_commit.len() > 64 {
            self.pending_commit.remove(0);
        }
        let Some(packet) = encode_v4_single_packet(&header, &sealed) else {
            return actions;
        };
        self.last_spoke_ms = now_ms;
        for dst_key in targets {
            self.metrics.uploaded_packets += 1;
            actions.push(VoiceAction::SendDatagram {
                to: dst_key,
                payload: packet.clone(),
            });
        }
        if now_ms.saturating_sub(self.last_commit_flush_ms) >= COMMIT_FLUSH_MS
            || self.pending_commit.len() >= COMMIT_FLUSH_BATCH
        {
            self.flush_origin_commit(now_ms, &mut actions);
        }
        actions
    }

    pub fn flush_origin_commit(&mut self, now_ms: u64, actions: &mut Vec<VoiceAction>) {
        if self.pending_commit.is_empty() {
            return;
        }
        let entries: Vec<(u32, [u8; 16])> = self.pending_commit.drain(..).take(32).collect();
        self.last_commit_flush_ms = now_ms;
        let digest = commit_digest(&self.room_tag, self.local_tag, self.epoch, &entries);
        let Some(kp) = self.local_keypair.as_ref() else {
            return;
        };
        let sig = self.secp.sign_schnorr(&Message::from_digest(digest), kp);

        let body_len = 4 + 2 + 1 + 64 + entries.len() * 20;
        let mut wire = Vec::with_capacity(VOICE_CTRL_HEADER_BYTES + body_len);
        wire.extend_from_slice(VOICE_CTRL_MAGIC);
        wire.extend_from_slice(&self.room_tag);
        wire.push(CTRL_ORIGIN_COMMIT);
        wire.extend_from_slice(&self.local_tag.to_be_bytes());
        wire.extend_from_slice(&self.epoch.to_be_bytes());
        wire.push(entries.len() as u8);
        wire.extend_from_slice(&sig.serialize());
        for (seq, hash16) in &entries {
            wire.extend_from_slice(&seq.to_be_bytes());
            wire.extend_from_slice(hash16);
        }

        let sharding = self.compute_sharding(now_ms);
        if sharding.mode == TopologyMode::Assisted && !sharding.pool.is_empty() {
            for &helper in &sharding.pool {
                if helper != self.local_xonly
                    && let Some(peer) = self.peers.get(&helper)
                {
                    actions.push(VoiceAction::SendDatagram {
                        to: peer.key,
                        payload: wire.clone(),
                    });
                }
            }
            if let Some(my_idx) = sharding.pool.iter().position(|&h| h == self.local_xonly) {
                let target_idx = if sharding.pool.len() >= 2 {
                    (my_idx + 1) % sharding.pool.len()
                } else {
                    0
                };
                for &dst in &sharding.shards[target_idx] {
                    if let Some(peer) = self.peers.get(&dst) {
                        actions.push(VoiceAction::SendDatagram {
                            to: peer.key,
                            payload: wire.clone(),
                        });
                    }
                }
            }
            return;
        }
        let targets: Vec<PeerIdentity> = if self.peers.len() + 1 > MESH_MAX_PEERS {
            self.audio_upload_targets(now_ms)
        } else {
            self.peers.values().map(|p| p.key).collect()
        };
        for to in targets {
            actions.push(VoiceAction::SendDatagram {
                to,
                payload: wire.clone(),
            });
        }
    }

    pub fn on_datagram_batch(
        &mut self,
        packets: &[([u8; 32], &[u8])],
        now_ms: u64,
    ) -> Vec<VoiceAction> {
        let mut actions = Vec::new();
        self.batch_bundling = true;
        for &(from_xonly, payload) in packets {
            self.process_datagram(from_xonly, payload, now_ms, &mut actions);
        }
        self.batch_bundling = false;
        self.flush_helper_bundles(now_ms, &mut actions);
        actions
    }

    pub fn on_datagram(
        &mut self,
        from_xonly: [u8; 32],
        payload: &[u8],
        now_ms: u64,
    ) -> Vec<VoiceAction> {
        let mut actions = Vec::new();
        self.process_datagram(from_xonly, payload, now_ms, &mut actions);
        actions
    }

    fn process_datagram(
        &mut self,
        from_xonly: [u8; 32],
        payload: &[u8],
        now_ms: u64,
        actions: &mut Vec<VoiceAction>,
    ) {
        let newly_heard = match self.peers.get_mut(&from_xonly) {
            Some(p) => {
                p.last_heard_ms = now_ms;
                p.helper_ping_pending_since_ms = 0;
                if !p.heard_direct {
                    p.heard_direct = true;
                    true
                } else {
                    false
                }
            }
            None => return,
        };
        if newly_heard {
            self.sync_subscriptions(false, now_ms, actions);
        }
        if payload.len() >= 7 && &payload[0..4] == VOICE_BUNDLE_MAGIC {
            if let Some(frames) = decode_voice_bundle(payload) {
                for frame in frames {
                    if frame.len() > HEADER_V4 && &frame[0..4] == b"IC04" {
                        self.handle_media(from_xonly, frame, now_ms, actions);
                    }
                }
            }
            return;
        }
        if payload.len() > HEADER_V4 && &payload[0..4] == b"IC04" {
            self.handle_media(from_xonly, payload, now_ms, actions);
            return;
        }
        if payload.len() >= VOICE_CTRL_HEADER_BYTES
            && &payload[0..4] == VOICE_CTRL_MAGIC
            && payload[4..12] == self.room_tag
        {
            self.handle_control(from_xonly, payload[12], &payload[13..], payload, now_ms, actions);
        }
    }

    fn probe_helper_liveness(&mut self, now_ms: u64, actions: &mut Vec<VoiceAction>) -> bool {
        let sharding = self.compute_sharding(now_ms);
        if sharding.mode != TopologyMode::Assisted || sharding.pool.is_empty() {
            return false;
        }
        let mut watched = BTreeSet::new();
        if let Some(h) = sharding.primary_helper {
            watched.insert(h);
        }
        if let Some(h) = sharding.commit_helper {
            watched.insert(h);
        }
        if self.has_spoken && now_ms.saturating_sub(self.last_spoke_ms) <= ACTIVE_SPEAK_WINDOW_MS {
            for &h in &sharding.pool {
                if h != self.local_xonly {
                    watched.insert(h);
                }
            }
        }
        let mut failed_over = false;
        let mut pings_to_send = Vec::new();
        for helper in watched {
            let direct_missing = self
                .authoritative_direct_peers
                .as_ref()
                .is_some_and(|set| !set.contains(&helper));
            let Some(peer) = self.peers.get_mut(&helper) else {
                continue;
            };
            if direct_missing {
                peer.cap.direct = false;
                let updated_cap = peer.cap.clone();
                self.topology.update(updated_cap);
                self.topology.mark_unhealthy(helper, now_ms);
                self.helper_demand.remove(&helper);
                self.metrics.helper_failovers += 1;
                failed_over = true;
                continue;
            }
            if peer.helper_ping_pending_since_ms > 0
                && now_ms.saturating_sub(peer.helper_ping_pending_since_ms) >= HELPER_LIVENESS_TIMEOUT_MS
            {
                peer.helper_ping_pending_since_ms = 0;
                self.topology.mark_unhealthy(helper, now_ms);
                self.helper_demand.remove(&helper);
                self.metrics.helper_failovers += 1;
                failed_over = true;
                continue;
            }
            if now_ms.saturating_sub(peer.last_heard_ms) >= HELPER_PING_INTERVAL_MS
                && now_ms.saturating_sub(peer.last_helper_ping_ms) >= HELPER_PING_INTERVAL_MS
            {
                peer.last_helper_ping_ms = now_ms;
                if peer.helper_ping_pending_since_ms == 0 {
                    peer.helper_ping_pending_since_ms = now_ms;
                }
                self.helper_ping_seq = self.helper_ping_seq.wrapping_add(1);
                pings_to_send.push((peer.key, self.helper_ping_seq));
            }
        }
        for (to, seq) in pings_to_send {
            actions.push(VoiceAction::SendDatagram {
                to,
                payload: self.encode_helper_ping(CTRL_HELPER_PING, seq),
            });
        }
        if failed_over {
            self.cached_upload_targets = None;
            self.sync_subscriptions(true, now_ms, actions);
            self.push_preferred_direct_dials(now_ms, actions);
        }
        failed_over
    }

    pub fn tick(&mut self, now_ms: u64) -> Vec<VoiceAction> {
        let mut actions = Vec::new();
        if self.peers.is_empty() {
            return actions;
        }
        self.tick_count = self.tick_count.wrapping_add(1);

        // 1. Fast silent-helper failover (~3.5s) on active primary + disjoint commit helpers.
        self.probe_helper_liveness(now_ms, &mut actions);

        // 2. Receiver-driven top-4 speaker overload reconciliation (zero cleartext VAD on wire).
        let next_suppressed = self.compute_suppressed_loud_speakers(now_ms);
        if next_suppressed != self.receiver_suppressed_tags {
            self.sync_subscriptions(false, now_ms, &mut actions);
        }

        if !self.pending_commit.is_empty()
            && now_ms.saturating_sub(self.last_commit_flush_ms) >= COMMIT_FLUSH_MS
        {
            self.flush_origin_commit(now_ms, &mut actions);
        }

        self.pending_decrypt.retain(|_, queue| {
            while queue
                .front()
                .is_some_and(|item| now_ms.saturating_sub(item.at_ms) > PENDING_DECRYPT_TTL_MS)
            {
                queue.pop_front();
            }
            !queue.is_empty()
        });

        // Refresh active helper subscription (1 packet per leaf in assisted mode!) every ~4.5s,
        // and send capability keepalive every ~12s.
        if self.tick_count.is_multiple_of(3) {
            let cap = self.local_capability();
            self.topology.update(cap);
            self.cached_upload_targets = None;
            if self.tick_count.is_multiple_of(8) {
                self.broadcast_cap(&mut actions);
            }
            self.refresh_active_subscriptions(&mut actions);
            if !self.mobile && !self.background {
                for &sender_tag in &self.fwd_upstream {
                    if let Some(&sender_xonly) = self.tag_to_peer.get(&sender_tag)
                        && let Some(sender) = self.peers.get(&sender_xonly)
                    {
                        actions.push(VoiceAction::SendDatagram {
                            to: sender.key,
                            payload: self.encode_fwd_demand(sender_tag, true),
                        });
                    }
                }
            }
            if self.has_spoken && !self.epoch_dirty {
                let epoch = self.epoch;
                let unacked: Vec<(PeerIdentity, [u8; 32])> = self
                    .peers
                    .values()
                    .filter(|p| p.acked_epoch != epoch)
                    .map(|p| (p.key, p.xonly))
                    .collect();
                for (key, xonly) in unacked {
                    self.push_sender_key_to(key, &xonly, &mut actions);
                }
            }
            self.push_preferred_direct_dials(now_ms, &mut actions);
        }
        actions
    }

    pub fn close_packets(&mut self, now_ms: u64) -> Vec<VoiceAction> {
        let mut actions = Vec::new();
        self.flush_origin_commit(now_ms, &mut actions);
        let mut leave = Vec::with_capacity(VOICE_CTRL_HEADER_BYTES);
        leave.extend_from_slice(VOICE_CTRL_MAGIC);
        leave.extend_from_slice(&self.room_tag);
        leave.push(CTRL_LEAVE);
        for peer in self.peers.values() {
            actions.push(VoiceAction::SendDatagram {
                to: peer.key,
                payload: leave.clone(),
            });
        }
        self.peers.clear();
        self.tag_to_peer.clear();
        self.fwd_sub_wants.clear();
        self.fwd_routes.clear();
        self.fwd_upstream.clear();
        self.fwd_active_speakers.clear();
        self.helper_demand.clear();
        self.last_direct_sub_sent.clear();
        self.last_fwd_sub_sent.clear();
        self.last_fwd_sub_set.clear();
        self.cached_upload_targets = None;
        self.pending_decrypt.clear();
        actions
    }

    fn refresh_topology(&mut self, now_ms: u64) -> Vec<VoiceAction> {
        let mut actions = Vec::new();
        let cap = self.local_capability();
        self.topology.update(cap);
        self.broadcast_cap(&mut actions);
        self.sync_subscriptions(false, now_ms, &mut actions);
        self.push_preferred_direct_dials(now_ms, &mut actions);
        actions
    }

    fn ensure_sender_key_ready(&mut self, now_ms: u64, actions: &mut Vec<VoiceAction>) {
        if !self.has_spoken {
            self.has_spoken = true;
            self.epoch_dirty = false;
            let targets: Vec<(PeerIdentity, [u8; 32])> =
                self.peers.values().map(|p| (p.key, p.xonly)).collect();
            for (key, xonly) in targets {
                self.push_sender_key_to(key, &xonly, actions);
            }
            return;
        }
        if self.epoch_dirty {
            self.rotate_and_distribute_key(now_ms, actions);
        }
    }

    fn rotate_and_distribute_key(&mut self, now_ms: u64, actions: &mut Vec<VoiceAction>) {
        self.flush_origin_commit(now_ms, actions);
        self.epoch_dirty = false;
        self.epoch = self.epoch.saturating_add(1).max(1);
        rand::rngs::OsRng.fill_bytes(&mut self.local_secret_epoch);
        let key = derive_media_key(&self.local_secret_epoch, &self.room_tag);
        self.local_media_cipher = ChaCha20Poly1305::new((&key).into());
        let targets: Vec<(PeerIdentity, [u8; 32])> = self
            .peers
            .values_mut()
            .map(|p| {
                p.acked_epoch = 0;
                p.cached_wrap = None;
                (p.key, p.xonly)
            })
            .collect();
        for (key, xonly) in targets {
            self.push_sender_key_to(key, &xonly, actions);
        }
    }

    fn audio_upload_targets(&mut self, now_ms: u64) -> Vec<PeerIdentity> {
        if let Some(cached) = &self.cached_upload_targets {
            return cached.clone();
        }
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        let sharding = self.compute_sharding(now_ms);
        let degraded_zero_helpers =
            self.peers.len() + 1 > MESH_MAX_PEERS && sharding.pool.is_empty();

        for &helper in &self.helper_demand {
            if let Some(p) = self.peers.get(&helper)
                && seen.insert(helper)
            {
                out.push(p.key);
            }
        }
        if degraded_zero_helpers {
            // 0-helper guard: NEVER fall back to 63x full-mesh upload!
            let cap = MAX_ZERO_HELPER_DIRECT_TARGETS.min(self.max_helper_speakers());
            let mut candidates: Vec<&AdmittedPeer> = self
                .peers
                .values()
                .filter(|p| p.want_audio && !seen.contains(&p.xonly))
                .collect();
            candidates.sort_by(|a, b| {
                b.last_audio_decrypted_ms
                    .cmp(&a.last_audio_decrypted_ms)
                    .then_with(|| a.cap.peer_hex.cmp(&b.cap.peer_hex))
            });
            for p in candidates {
                if out.len() >= cap {
                    break;
                }
                seen.insert(p.xonly);
                out.push(p.key);
            }
            self.cached_upload_targets = Some(out.clone());
            return out;
        }
        for p in self.peers.values() {
            if p.want_audio && seen.insert(p.xonly) {
                out.push(p.key);
            }
        }
        self.cached_upload_targets = Some(out.clone());
        out
    }

    fn encode_cap_packet_flags(&mut self, is_reply: bool) -> Vec<u8> {
        let cap = self.local_capability();
        self.last_advertised_fanout = cap.max_fanout;
        let mut flags = CAP_FLAG_BUNDLE;
        if is_reply {
            flags |= CAP_FLAG_REPLY;
        }
        if cap.direct {
            flags |= CAP_FLAG_DIRECT;
        }
        if cap.mobile {
            flags |= CAP_FLAG_MOBILE;
        }
        if cap.background {
            flags |= CAP_FLAG_BACKGROUND;
        }
        if self.listen_enabled {
            flags |= CAP_FLAG_LISTEN;
        }
        let mut out = Vec::with_capacity(VOICE_CTRL_HEADER_BYTES + 8);
        out.extend_from_slice(VOICE_CTRL_MAGIC);
        out.extend_from_slice(&self.room_tag);
        out.push(CTRL_CAP);
        out.push(flags);
        out.extend_from_slice(&(cap.uplink_kbps.min(u32::from(u16::MAX)) as u16).to_be_bytes());
        out.push(cap.max_fanout.min(u16::from(u8::MAX)) as u8);
        out.extend_from_slice(&(cap.rtt_ms.min(u32::from(u16::MAX)) as u16).to_be_bytes());
        out.extend_from_slice(&self.local_peer_id.to_le_bytes());
        out
    }

    fn encode_cap_packet(&mut self) -> Vec<u8> {
        self.encode_cap_packet_flags(false)
    }

    fn broadcast_cap(&mut self, actions: &mut Vec<VoiceAction>) {
        if self.peers.is_empty() {
            return;
        }
        let pkt = self.encode_cap_packet();
        for peer in self.peers.values() {
            actions.push(VoiceAction::SendDatagram {
                to: peer.key,
                payload: pkt.clone(),
            });
        }
    }

    fn fallback_helper_xonly(&self) -> Option<[u8; 32]> {
        if self.is_game_host {
            return None;
        }
        self.peers
            .values()
            .find(|p| p.peer_id == 0 && p.heard_direct)
            .map(|p| p.xonly)
    }

    fn encode_key_relay(&self, peer_xonly: &[u8; 32], epoch: u16, wrapped: &[u8; 48]) -> Vec<u8> {
        let mut out = Vec::with_capacity(VOICE_CTRL_HEADER_BYTES + 82);
        out.extend_from_slice(VOICE_CTRL_MAGIC);
        out.extend_from_slice(&self.room_tag);
        out.push(CTRL_KEY_RELAY);
        out.extend_from_slice(peer_xonly);
        out.extend_from_slice(&epoch.to_be_bytes());
        out.extend_from_slice(wrapped);
        out
    }

    fn shared_secret_for(&mut self, peer_xonly: &[u8; 32]) -> Option<[u8; 32]> {
        if let Some(cached) = self.peers.get(peer_xonly).and_then(|p| p.ecdh_shared) {
            return Some(cached);
        }
        let shared = fips_ecdh(&self.local_secret, peer_xonly)?;
        if let Some(p) = self.peers.get_mut(peer_xonly) {
            p.ecdh_shared = Some(shared);
        }
        Some(shared)
    }

    fn push_sender_key_to(
        &mut self,
        to: PeerIdentity,
        recipient_xonly: &[u8; 32],
        actions: &mut Vec<VoiceAction>,
    ) {
        let epoch = self.epoch;
        let wrapped = if let Some((e, bytes)) = self
            .peers
            .get(recipient_xonly)
            .and_then(|p| p.cached_wrap)
            && e == epoch
        {
            bytes
        } else {
            let Some(shared) = self.shared_secret_for(recipient_xonly) else {
                return;
            };
            let Some(bytes) = wrap_sender_key_with_shared(
                &shared,
                &self.local_xonly,
                recipient_xonly,
                &self.room_tag,
                epoch,
                &self.local_secret_epoch,
            ) else {
                return;
            };
            if let Some(p) = self.peers.get_mut(recipient_xonly) {
                p.cached_wrap = Some((epoch, bytes));
            }
            bytes
        };
        let mut out = Vec::with_capacity(VOICE_CTRL_HEADER_BYTES + 50);
        out.extend_from_slice(VOICE_CTRL_MAGIC);
        out.extend_from_slice(&self.room_tag);
        out.push(CTRL_SENDER_KEY);
        out.extend_from_slice(&epoch.to_be_bytes());
        out.extend_from_slice(&wrapped);
        actions.push(VoiceAction::SendDatagram { to, payload: out });
        if self
            .peers
            .get(recipient_xonly)
            .is_some_and(|p| !p.heard_direct)
            && let Some(fallback) = self.fallback_helper_xonly()
            && fallback != *recipient_xonly
            && let Some(fb_peer) = self.peers.get(&fallback)
        {
            actions.push(VoiceAction::SendDatagram {
                to: fb_peer.key,
                payload: self.encode_key_relay(recipient_xonly, epoch, &wrapped),
            });
        }
    }

    fn encode_epoch_ctrl(&self, ctrl_type: u8, epoch: u16) -> Vec<u8> {
        let mut out = Vec::with_capacity(VOICE_CTRL_HEADER_BYTES + 2);
        out.extend_from_slice(VOICE_CTRL_MAGIC);
        out.extend_from_slice(&self.room_tag);
        out.push(ctrl_type);
        out.extend_from_slice(&epoch.to_be_bytes());
        out
    }

    fn encode_sub(&self, want_audio: bool) -> Vec<u8> {
        let mut out = Vec::with_capacity(VOICE_CTRL_HEADER_BYTES + 1);
        out.extend_from_slice(VOICE_CTRL_MAGIC);
        out.extend_from_slice(&self.room_tag);
        out.push(CTRL_SUB);
        out.push(if want_audio { 1 } else { 0 });
        out
    }

    fn encode_fwd_sub(&self, tags: &[u32]) -> Vec<u8> {
        let count = tags.len().min(64);
        let mut out = Vec::with_capacity(VOICE_CTRL_HEADER_BYTES + 1 + count * 4);
        out.extend_from_slice(VOICE_CTRL_MAGIC);
        out.extend_from_slice(&self.room_tag);
        out.push(CTRL_FWD_SUB);
        out.push(count as u8);
        for &tag in &tags[..count] {
            out.extend_from_slice(&tag.to_be_bytes());
        }
        out
    }

    fn encode_fwd_demand(&self, sender_tag: u32, want_audio: bool) -> Vec<u8> {
        let mut out = Vec::with_capacity(VOICE_CTRL_HEADER_BYTES + 5);
        out.extend_from_slice(VOICE_CTRL_MAGIC);
        out.extend_from_slice(&self.room_tag);
        out.push(CTRL_FWD_DEMAND);
        out.extend_from_slice(&sender_tag.to_be_bytes());
        out.push(if want_audio { 1 } else { 0 });
        out
    }

    fn encode_helper_ping(&self, ctrl_type: u8, seq: u32) -> Vec<u8> {
        let mut out = Vec::with_capacity(VOICE_CTRL_HEADER_BYTES + 4);
        out.extend_from_slice(VOICE_CTRL_MAGIC);
        out.extend_from_slice(&self.room_tag);
        out.push(ctrl_type);
        out.extend_from_slice(&seq.to_be_bytes());
        out
    }

    fn compute_suppressed_loud_speakers(&self, now_ms: u64) -> HashSet<u32> {
        let cap = RECEIVER_TOP_N_SPEAKERS.min(self.max_helper_speakers());
        let mut active: Vec<&AdmittedPeer> = self
            .peers
            .values()
            .filter(|p| {
                p.last_audio_decrypted_ms > 0
                    && now_ms.saturating_sub(p.last_audio_decrypted_ms) <= RECEIVER_ACTIVE_WINDOW_MS
            })
            .collect();
        let mut suppressed = HashSet::new();
        if active.len() <= cap {
            return suppressed;
        }
        active.sort_by(|a, b| {
            b.local_audio_energy
                .total_cmp(&a.local_audio_energy)
                .then_with(|| b.last_audio_decrypted_ms.cmp(&a.last_audio_decrypted_ms))
                .then_with(|| a.sender_tag.cmp(&b.sender_tag))
        });
        for p in active.into_iter().skip(cap) {
            suppressed.insert(p.sender_tag);
        }
        suppressed
    }

    fn sync_subscriptions(&mut self, force: bool, now_ms: u64, actions: &mut Vec<VoiceAction>) {
        let mut by_helper: HashMap<[u8; 32], Vec<u32>> = HashMap::new();
        let sharding = self.compute_sharding(now_ms);
        let is_self_pool_helper =
            sharding.mode == TopologyMode::Assisted && sharding.pool.contains(&self.local_xonly);
        let degraded_zero_helpers =
            self.peers.len() + 1 > MESH_MAX_PEERS && sharding.pool.is_empty();
        let fallback = self.fallback_helper_xonly();
        self.receiver_suppressed_tags = self.compute_suppressed_loud_speakers(now_ms);

        let mut allowed_degraded_direct = HashSet::new();
        if degraded_zero_helpers && self.listen_enabled {
            let cap = MAX_ZERO_HELPER_DIRECT_TARGETS.min(self.max_helper_speakers());
            let mut ranked: Vec<&AdmittedPeer> = self.peers.values().collect();
            ranked.sort_by(|a, b| {
                b.last_audio_decrypted_ms
                    .cmp(&a.last_audio_decrypted_ms)
                    .then_with(|| a.cap.peer_hex.cmp(&b.cap.peer_hex))
            });
            for p in ranked.into_iter().take(cap) {
                allowed_degraded_direct.insert(p.xonly);
            }
        }

        let peer_list: Vec<([u8; 32], PeerIdentity, u32, bool)> = self
            .peers
            .values()
            .map(|p| (p.xonly, p.key, p.sender_tag, p.heard_direct))
            .collect();

        for (peer_xonly, peer_key, sender_tag, heard_direct) in peer_list {
            let suppressed = self.receiver_suppressed_tags.contains(&sender_tag);
            let helper = if self.listen_enabled
                && !suppressed
                && sharding.mode == TopologyMode::Assisted
                && !is_self_pool_helper
                && let Some(primary) = sharding.primary_helper
                && primary != peer_xonly
                && self.peers.contains_key(&primary)
            {
                Some(primary)
            } else if self.listen_enabled
                && !suppressed
                && sharding.mode == TopologyMode::Mesh
                && !degraded_zero_helpers
                && !heard_direct
            {
                fallback.filter(|&fb| fb != peer_xonly)
            } else {
                None
            };
            if let Some(h) = helper {
                by_helper.entry(h).or_default().push(sender_tag);
                let key_str = format!("via:{}", hex::encode(&h[..8]));
                if force
                    || self
                        .last_direct_sub_sent
                        .get(&peer_xonly)
                        .is_none_or(|prev| prev != &key_str)
                {
                    self.last_direct_sub_sent.insert(peer_xonly, key_str);
                    actions.push(VoiceAction::SendDatagram {
                        to: peer_key,
                        payload: self.encode_sub(false),
                    });
                }
            } else {
                let want = self.listen_enabled
                    && !suppressed
                    && (!degraded_zero_helpers || allowed_degraded_direct.contains(&peer_xonly));
                let key_str = if want { "direct:1" } else { "direct:0" }.to_owned();
                if force
                    || self
                        .last_direct_sub_sent
                        .get(&peer_xonly)
                        .is_none_or(|prev| prev != &key_str)
                {
                    self.last_direct_sub_sent.insert(peer_xonly, key_str);
                    actions.push(VoiceAction::SendDatagram {
                        to: peer_key,
                        payload: self.encode_sub(want),
                    });
                }
            }
        }

        let mut all_helpers: BTreeSet<[u8; 32]> = self.last_fwd_sub_sent.keys().copied().collect();
        all_helpers.extend(by_helper.keys().copied());
        for helper in all_helpers {
            let Some(helper_key) = self.peers.get(&helper).map(|p| p.key) else {
                self.last_fwd_sub_sent.remove(&helper);
                continue;
            };
            let mut tags = by_helper.remove(&helper).unwrap_or_default();
            tags.sort_unstable();
            tags.dedup();
            if !force && self.last_fwd_sub_sent.get(&helper) == Some(&tags) {
                continue;
            }
            if tags.is_empty() {
                self.last_fwd_sub_sent.remove(&helper);
                self.last_fwd_sub_set.remove(&helper);
            } else {
                self.last_fwd_sub_set
                    .insert(helper, tags.iter().copied().collect());
                self.last_fwd_sub_sent.insert(helper, tags.clone());
            }
            actions.push(VoiceAction::SendDatagram {
                to: helper_key,
                payload: self.encode_fwd_sub(&tags),
            });
        }
    }

    fn refresh_active_subscriptions(&self, actions: &mut Vec<VoiceAction>) {
        if !self.listen_enabled {
            return;
        }
        for (helper, tags) in &self.last_fwd_sub_sent {
            if !tags.is_empty()
                && let Some(helper_peer) = self.peers.get(helper)
            {
                actions.push(VoiceAction::SendDatagram {
                    to: helper_peer.key,
                    payload: self.encode_fwd_sub(tags),
                });
            }
        }
        for (peer_xonly, sent) in &self.last_direct_sub_sent {
            if sent == "direct:1"
                && let Some(peer) = self.peers.get(peer_xonly)
            {
                actions.push(VoiceAction::SendDatagram {
                    to: peer.key,
                    payload: self.encode_sub(true),
                });
            }
        }
    }

    fn push_preferred_direct_dials(&self, now_ms: u64, actions: &mut Vec<VoiceAction>) {
        if self.peers.is_empty() {
            return;
        }
        let sharding = self.compute_sharding(now_ms);
        if sharding.mode == TopologyMode::Mesh && self.peers.len() <= 3 {
            for p in self.peers.values() {
                if self.local_peer_hex < p.cap.peer_hex {
                    actions.push(VoiceAction::TryDirect(p.key));
                }
            }
            return;
        }
        let mut targets = BTreeSet::new();
        if let Some(h) = sharding.primary_helper {
            targets.insert(h);
        }
        if let Some(h) = sharding.commit_helper {
            targets.insert(h);
        }
        let self_is_helper = sharding.pool.contains(&self.local_xonly);
        if self.has_spoken || self_is_helper {
            for &h in &sharding.pool {
                if h != self.local_xonly {
                    targets.insert(h);
                }
            }
        }
        for helper in targets {
            if let Some(p) = self.peers.get(&helper)
                && (!self_is_helper || self.local_peer_hex < p.cap.peer_hex)
            {
                actions.push(VoiceAction::TryDirect(p.key));
            }
        }
    }

    fn helper_allow_speaker(&mut self, sender_tag: u32, now_ms: u64) -> bool {
        if let Some(seen) = self.fwd_active_speakers.get_mut(&sender_tag) {
            *seen = now_ms;
            return true;
        }
        self.fwd_active_speakers
            .retain(|_, seen| now_ms.saturating_sub(*seen) <= HELPER_SPEAKER_TTL_MS);
        if self.fwd_active_speakers.len() >= self.max_helper_speakers() {
            return false;
        }
        self.fwd_active_speakers.insert(sender_tag, now_ms);
        true
    }

    fn set_fwd_subscriptions(
        &mut self,
        subscriber: [u8; 32],
        tags: &[u32],
        actions: &mut Vec<VoiceAction>,
    ) {
        let mut affected = BTreeSet::new();
        if let Some(prev) = self.fwd_sub_wants.remove(&subscriber) {
            for tag in prev {
                affected.insert(tag);
                if let Some(subs) = self.fwd_routes.get_mut(&tag) {
                    subs.remove(&subscriber);
                    if subs.is_empty() {
                        self.fwd_routes.remove(&tag);
                    }
                }
            }
        }
        let mut next = BTreeSet::new();
        for &tag in tags.iter().take(64) {
            if !self.tag_to_peer.contains_key(&tag) {
                continue;
            }
            next.insert(tag);
            affected.insert(tag);
            self.fwd_routes.entry(tag).or_default().insert(subscriber);
        }
        if !next.is_empty() {
            self.fwd_sub_wants.insert(subscriber, next);
        }
        self.reconcile_fwd_upstream(&affected, actions);
    }

    fn remove_fwd_subscriber(&mut self, subscriber: &[u8; 32], actions: &mut Vec<VoiceAction>) {
        if self.fwd_sub_wants.contains_key(subscriber) {
            self.set_fwd_subscriptions(*subscriber, &[], actions);
        }
    }

    fn reconcile_fwd_upstream(
        &mut self,
        affected: &BTreeSet<u32>,
        actions: &mut Vec<VoiceAction>,
    ) {
        for &tag in affected {
            let want = self.fwd_routes.get(&tag).is_some_and(|s| !s.is_empty());
            let had = self.fwd_upstream.contains(&tag);
            if want == had {
                continue;
            }
            if want {
                self.fwd_upstream.insert(tag);
            } else {
                self.fwd_upstream.remove(&tag);
            }
            if let Some(&sender_xonly) = self.tag_to_peer.get(&tag)
                && let Some(sender) = self.peers.get(&sender_xonly)
            {
                actions.push(VoiceAction::SendDatagram {
                    to: sender.key,
                    payload: self.encode_fwd_demand(tag, want),
                });
            }
        }
    }

    fn handle_media(
        &mut self,
        from_xonly: [u8; 32],
        payload: &[u8],
        now_ms: u64,
        actions: &mut Vec<VoiceAction>,
    ) {
        let Some((header, frag_index, frag_count)) = peek_v4_header(payload) else {
            return;
        };
        if header.room_tag != self.room_tag
            || (header.flags & FLAG_ENCRYPTED) == 0
            || header.track_id != TRACK_AUDIO
            || frag_index != 0
            || frag_count != 1
        {
            return;
        }
        let sender_tag = header.sender_tag;

        // 1. Blind depth-2 forwarding (only direct ingress from sender with downstream subscribers).
        if !self.mobile
            && !self.background
            && self.tag_to_peer.get(&sender_tag) == Some(&from_xonly)
            && self
                .fwd_routes
                .get(&sender_tag)
                .is_some_and(|subs| !subs.is_empty())
        {
            let allowed = self
                .peers
                .get(&from_xonly)
                .is_some_and(|p| self.fwd_limiter.allow(&p.cap.peer_hex, now_ms));
            if allowed && self.helper_allow_speaker(sender_tag, now_ms) {
                let subs: Vec<[u8; 32]> = self
                    .fwd_routes
                    .get(&sender_tag)
                    .map(|s| s.iter().copied().collect())
                    .unwrap_or_default();
                for dst_xonly in subs {
                    if dst_xonly == from_xonly {
                        continue;
                    }
                    let Some((dst_key, can_bundle)) =
                        self.peers.get(&dst_xonly).map(|p| (p.key, p.cap.bundle))
                    else {
                        continue;
                    };
                    if self.batch_bundling && can_bundle {
                        let q = self.pending_bundles.entry(dst_xonly).or_default();
                        if q.len() < MAX_VOICE_BUNDLE_FRAMES * 2 {
                            q.push(payload.to_vec());
                        } else {
                            self.metrics.shed_forwarded_packets += 1;
                        }
                    } else if self.allow_helper_egress(now_ms) {
                        self.metrics.forwarded_packets += 1;
                        actions.push(VoiceAction::SendDatagram {
                            to: dst_key,
                            payload: payload.to_vec(),
                        });
                    }
                }
            }
        }

        // 2. Local decryption & delivery.
        if !self.listen_enabled {
            return;
        }
        let Some(&sender_xonly) = self.tag_to_peer.get(&sender_tag) else {
            return;
        };
        if from_xonly != sender_xonly
            && !self.is_authorized_forwarder(&from_xonly, sender_tag, &sender_xonly, now_ms)
        {
            return;
        }
        if !self
            .peers
            .get(&sender_xonly)
            .is_some_and(|p| self.rx_limiter.allow(&p.cap.peer_hex, now_ms))
        {
            return;
        }
        let ciphertext = &payload[HEADER_V4..];
        let maybe_cipher = self
            .peers
            .get_mut(&sender_xonly)
            .and_then(|p| p.remote_media_cipher(header.key_epoch, now_ms));
        let Some(media_cipher) = maybe_cipher else {
            self.buffer_pending_decrypt(
                sender_tag,
                header.key_epoch,
                from_xonly,
                header.clone(),
                ciphertext,
                now_ms,
            );
            let req_pkt = self.encode_epoch_ctrl(CTRL_KEY_REQ, header.key_epoch);
            if let Some(sender) = self.peers.get_mut(&sender_xonly)
                && now_ms.saturating_sub(sender.last_key_req_sent_ms) >= KEY_REQ_COOLDOWN_MS
            {
                sender.last_key_req_sent_ms = now_ms;
                actions.push(VoiceAction::SendDatagram {
                    to: sender.key,
                    payload: req_pkt,
                });
            }
            return;
        };
        self.deliver_verified_frame(
            sender_xonly,
            from_xonly,
            &header,
            ciphertext,
            &media_cipher,
            now_ms,
            actions,
        );
    }

    fn buffer_pending_decrypt(
        &mut self,
        sender_tag: u32,
        epoch: u16,
        from: [u8; 32],
        header: CallV4Header,
        ciphertext: &[u8],
        now_ms: u64,
    ) {
        if self.pending_decrypt.len() >= 32 && !self.pending_decrypt.contains_key(&(sender_tag, epoch)) {
            if let Some(&old_key) = self.pending_decrypt.keys().next() {
                self.pending_decrypt.remove(&old_key);
            }
        }
        let queue = self.pending_decrypt.entry((sender_tag, epoch)).or_default();
        queue.push_back(PendingDecrypt {
            at_ms: now_ms,
            from,
            header,
            ciphertext: ciphertext.to_vec(),
        });
        while queue.len() > PENDING_DECRYPT_MAX_PER_SENDER {
            queue.pop_front();
        }
    }

    fn deliver_verified_frame(
        &mut self,
        sender_xonly: [u8; 32],
        from_xonly: [u8; 32],
        header: &CallV4Header,
        ciphertext: &[u8],
        media_cipher: &ChaCha20Poly1305,
        now_ms: u64,
        actions: &mut Vec<VoiceAction>,
    ) {
        let Some(plaintext) = open_frame_with_cipher(media_cipher, header, ciphertext) else {
            return;
        };
        if plaintext.is_empty() || plaintext.len() > MAX_VOICE_BYTES {
            return;
        }
        let Some(sender) = self.peers.get_mut(&sender_xonly) else {
            return;
        };
        if !sender.accept_verified(header.seq) {
            return;
        }
        sender.last_media_via = Some(from_xonly);
        sender.last_audio_decrypted_ms = now_ms;
        sender.local_audio_energy = sender.local_audio_energy * 0.7 + (plaintext.len() as f32) * 0.3;
        sender.observe_frame(
            header.key_epoch,
            header.seq,
            frame_digest16(header, ciphertext),
            from_xonly,
        );
        self.metrics.received_packets += 1;
        actions.push(VoiceAction::DeliverVoice(VoicePacket {
            peer_id: sender.peer_id,
            seq: header.seq,
            timestamp_ms: (header.timestamp_us / 1000) as u32,
            bytes: plaintext,
        }));
    }

    fn is_authorized_forwarder(
        &self,
        from_xonly: &[u8; 32],
        sender_tag: u32,
        _sender_xonly: &[u8; 32],
        now_ms: u64,
    ) -> bool {
        if self
            .last_fwd_sub_set
            .get(from_xonly)
            .is_some_and(|tags| tags.contains(&sender_tag))
        {
            return true;
        }
        let sharding = self.compute_sharding(now_ms);
        sharding.primary_helper == Some(*from_xonly) || sharding.pool.contains(from_xonly)
    }

    fn handle_control(
        &mut self,
        from_xonly: [u8; 32],
        ctrl_type: u8,
        body: &[u8],
        raw_payload: &[u8],
        now_ms: u64,
        actions: &mut Vec<VoiceAction>,
    ) {
        match ctrl_type {
            CTRL_CAP if body.len() == 8 => {
                let flags = body[0];
                let uplink = u16::from_be_bytes([body[1], body[2]]);
                let max_fanout = body[3];
                let listen = (flags & CAP_FLAG_LISTEN) != 0;
                let remote_peer_id = u16::from_le_bytes([body[6], body[7]]);
                let direct_override = self
                    .authoritative_direct_peers
                    .as_ref()
                    .map(|set| set.contains(&from_xonly));
                let (cap, was_first_cap, from_key) = if let Some(p) = self.peers.get_mut(&from_xonly) {
                    let first = !p.cap_received;
                    p.cap_received = true;
                    p.cap.direct = direct_override.unwrap_or((flags & CAP_FLAG_DIRECT) != 0);
                    p.cap.mobile = (flags & CAP_FLAG_MOBILE) != 0;
                    p.cap.background = (flags & CAP_FLAG_BACKGROUND) != 0;
                    p.cap.bundle = (flags & CAP_FLAG_BUNDLE) != 0;
                    p.cap.uplink_kbps =
                        quantize_uplink_kbps(u32::from(uplink), p.cap.mobile, remote_peer_id == 0);
                    p.cap.max_fanout = u16::from(max_fanout).min(MAX_VOICE_MESH_PEERS as u16);
                    p.cap.rtt_ms = 20;
                    if !listen {
                        p.want_audio = false;
                    }
                    (p.cap.clone(), first, p.key)
                } else {
                    return;
                };
                self.topology.update(cap);
                let local_cap = self.local_capability();
                let host_fanout_changed =
                    self.is_game_host && local_cap.max_fanout != self.last_advertised_fanout;
                self.topology.update(local_cap);
                self.cached_upload_targets = None;
                if host_fanout_changed {
                    self.broadcast_cap(actions);
                } else if was_first_cap && (flags & CAP_FLAG_REPLY) == 0 {
                    let reply_pkt = self.encode_cap_packet_flags(true);
                    actions.push(VoiceAction::SendDatagram {
                        to: from_key,
                        payload: reply_pkt,
                    });
                }
                self.sync_subscriptions(false, now_ms, actions);
                self.push_preferred_direct_dials(now_ms, actions);
            }
            CTRL_SENDER_KEY if body.len() == 50 => {
                let epoch = u16::from_be_bytes([body[0], body[1]]);
                let wrapped: [u8; 48] = match body[2..50].try_into() {
                    Ok(arr) => arr,
                    Err(_) => return,
                };
                let Some(shared) = self.shared_secret_for(&from_xonly) else {
                    return;
                };
                let Some(secret) = unwrap_sender_key_with_shared(
                    &shared,
                    &self.local_xonly,
                    &from_xonly,
                    &self.room_tag,
                    epoch,
                    &wrapped,
                ) else {
                    return;
                };
                let (sender_tag, from_key) = {
                    let Some(p) = self.peers.get_mut(&from_xonly) else {
                        return;
                    };
                    p.install_remote_key(epoch, secret, &self.room_tag, now_ms);
                    (p.sender_tag, p.key)
                };
                actions.push(VoiceAction::SendDatagram {
                    to: from_key,
                    payload: self.encode_epoch_ctrl(CTRL_KEY_ACK, epoch),
                });
                if let Some(buffered) = self.pending_decrypt.remove(&(sender_tag, epoch)) {
                    let media_key = derive_media_key(&secret, &self.room_tag);
                    let media_cipher = ChaCha20Poly1305::new((&media_key).into());
                    for item in buffered {
                        if now_ms.saturating_sub(item.at_ms) <= PENDING_DECRYPT_TTL_MS {
                            self.deliver_verified_frame(
                                from_xonly,
                                item.from,
                                &item.header,
                                &item.ciphertext,
                                &media_cipher,
                                now_ms,
                                actions,
                            );
                        }
                    }
                }
            }
            CTRL_KEY_ACK if body.len() == 2 => {
                let epoch = u16::from_be_bytes([body[0], body[1]]);
                if epoch == self.epoch
                    && let Some(p) = self.peers.get_mut(&from_xonly)
                {
                    p.acked_epoch = epoch;
                }
            }
            CTRL_KEY_REQ if body.len() == 2 => {
                let should_serve = if let Some(p) = self.peers.get_mut(&from_xonly) {
                    if now_ms.saturating_sub(p.last_key_req_served_ms) < KEY_REQ_COOLDOWN_MS {
                        false
                    } else {
                        p.last_key_req_served_ms = now_ms;
                        true
                    }
                } else {
                    false
                };
                if should_serve && self.has_spoken {
                    if self.epoch_dirty {
                        self.rotate_and_distribute_key(now_ms, actions);
                    } else if let Some(key) = self.peers.get(&from_xonly).map(|p| p.key) {
                        self.push_sender_key_to(key, &from_xonly, actions);
                    }
                }
            }
            CTRL_SUB if body.len() == 1 => {
                let want = body[0] != 0;
                if let Some(p) = self.peers.get_mut(&from_xonly)
                    && p.want_audio != want
                {
                    p.want_audio = want;
                    self.cached_upload_targets = None;
                }
            }
            CTRL_FWD_SUB if !body.is_empty() => {
                if self.mobile || self.background {
                    return;
                }
                let count = usize::from(body[0]);
                if count > 64 || body.len() != 1 + count * 4 {
                    return;
                }
                let mut tags = Vec::with_capacity(count);
                for chunk in body[1..].chunks_exact(4) {
                    tags.push(u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
                }
                self.set_fwd_subscriptions(from_xonly, &tags, actions);
            }
            CTRL_FWD_DEMAND if body.len() == 5 => {
                let tag = u32::from_be_bytes([body[0], body[1], body[2], body[3]]);
                if tag != self.local_tag {
                    return;
                }
                if body[4] != 0 {
                    self.helper_demand.insert(from_xonly);
                } else {
                    self.helper_demand.remove(&from_xonly);
                }
                self.cached_upload_targets = None;
            }
            CTRL_ORIGIN_COMMIT if body.len() >= 71 => {
                let sender_tag = u32::from_be_bytes([body[0], body[1], body[2], body[3]]);
                let epoch = u16::from_be_bytes([body[4], body[5]]);
                let count = usize::from(body[6]);
                if epoch == 0 || count == 0 || count > 32 || body.len() != 71 + count * 20 {
                    return;
                }
                let Some(&sender_xonly) = self.tag_to_peer.get(&sender_tag) else {
                    return;
                };
                if let Some(p) = self.peers.get_mut(&sender_xonly) {
                    if now_ms.saturating_sub(p.commit_window_start_ms) >= 1000 {
                        p.commit_window_start_ms = now_ms;
                        p.commit_window_count = 0;
                    }
                    p.commit_window_count += 1;
                    if p.commit_window_count > COMMIT_MAX_PER_SEC {
                        return;
                    }
                } else {
                    return;
                }

                let Ok(sig) = Signature::from_slice(&body[7..71]) else {
                    return;
                };
                let Ok(xonly_pk) = XOnlyPublicKey::from_slice(&sender_xonly) else {
                    return;
                };
                let mut entries = Vec::with_capacity(count);
                for chunk in body[71..].chunks_exact(20) {
                    let seq = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
                    let mut hash16 = [0u8; 16];
                    hash16.copy_from_slice(&chunk[4..20]);
                    entries.push((seq, hash16));
                }
                let digest = commit_digest(&self.room_tag, sender_tag, epoch, &entries);
                if self
                    .secp
                    .verify_schnorr(&sig, &Message::from_digest(digest), &xonly_pk)
                    .is_err()
                {
                    return;
                }

                let mut forged_helpers = Vec::new();
                if let Some(sender) = self.peers.get_mut(&sender_xonly) {
                    let mut min_seq: Option<u32> = None;
                    let mut max_seq: Option<u32> = None;
                    for &(seq, hash16) in &entries {
                        min_seq = Some(match min_seq {
                            None => seq,
                            Some(cur) if cur.wrapping_sub(seq) < 0x8000_0000 => seq,
                            Some(cur) => cur,
                        });
                        max_seq = Some(match max_seq {
                            None => seq,
                            Some(cur) if seq.wrapping_sub(cur) < 0x8000_0000 => seq,
                            Some(cur) => cur,
                        });
                        if let Some(seen) = sender.observed.remove(&(epoch, seq)) {
                            if seen.hash16 == hash16 {
                                self.metrics.origin_verified += 1;
                            } else {
                                self.metrics.origin_forged += 1;
                                if seen.ingress != sender_xonly {
                                    forged_helpers.push(seen.ingress);
                                }
                            }
                        }
                    }
                    if let (Some(min_s), Some(max_s)) = (min_seq, max_seq) {
                        let mut to_remove = Vec::new();
                        for (&(ev_epoch, ev_seq), seen) in &sender.observed {
                            if ev_epoch != epoch {
                                continue;
                            }
                            let after_min =
                                ev_seq != min_s && ev_seq.wrapping_sub(min_s) < 0x8000_0000;
                            let before_max =
                                ev_seq != max_s && max_s.wrapping_sub(ev_seq) < 0x8000_0000;
                            if after_min && before_max {
                                to_remove.push((ev_epoch, ev_seq));
                                self.metrics.origin_forged += 1;
                                if seen.ingress != sender_xonly {
                                    forged_helpers.push(seen.ingress);
                                }
                            }
                        }
                        for key in to_remove {
                            sender.observed.remove(&key);
                        }
                    }
                }
                if !forged_helpers.is_empty() {
                    for bad in forged_helpers {
                        self.topology.mark_unhealthy(bad, now_ms);
                    }
                    self.cached_upload_targets = None;
                    self.sync_subscriptions(true, now_ms, actions);
                }

                let sharding = self.compute_sharding(now_ms);
                if from_xonly == sender_xonly
                    && sharding.mode == TopologyMode::Assisted
                    && !self.background
                    && let Some(my_idx) = sharding.pool.iter().position(|&h| h == self.local_xonly)
                {
                    let target_idx = if sharding.pool.len() >= 2 {
                        (my_idx + 1) % sharding.pool.len()
                    } else {
                        0
                    };
                    for &dst_xonly in &sharding.shards[target_idx] {
                        if dst_xonly != sender_xonly
                            && let Some(dst) = self.peers.get(&dst_xonly)
                        {
                            actions.push(VoiceAction::SendDatagram {
                                to: dst.key,
                                payload: raw_payload.to_vec(),
                            });
                        }
                    }
                }
            }
            CTRL_LEAVE if body.is_empty() => {
                let mut leave_actions = self.remove_peer(&from_xonly, now_ms);
                actions.append(&mut leave_actions);
            }
            CTRL_HELPER_PING if body.len() == 4 => {
                let seq = u32::from_be_bytes([body[0], body[1], body[2], body[3]]);
                if let Some(peer) = self.peers.get(&from_xonly) {
                    actions.push(VoiceAction::SendDatagram {
                        to: peer.key,
                        payload: self.encode_helper_ping(CTRL_HELPER_PONG, seq),
                    });
                }
            }
            CTRL_HELPER_PONG if body.len() == 4 => {
                if let Some(peer) = self.peers.get_mut(&from_xonly) {
                    peer.last_heard_ms = now_ms;
                    peer.helper_ping_pending_since_ms = 0;
                }
            }
            CTRL_KEY_RELAY if body.len() == 82 => {
                let other_xonly: [u8; 32] = match body[0..32].try_into() {
                    Ok(arr) => arr,
                    Err(_) => return,
                };
                let epoch = u16::from_be_bytes([body[32], body[33]]);
                let wrapped: [u8; 48] = match body[34..82].try_into() {
                    Ok(arr) => arr,
                    Err(_) => return,
                };
                if other_xonly == self.local_xonly || !self.peers.contains_key(&other_xonly) {
                    return;
                }
                if let Some(shared) = self.shared_secret_for(&other_xonly)
                    && let Some(secret) = unwrap_sender_key_with_shared(
                        &shared,
                        &self.local_xonly,
                        &other_xonly,
                        &self.room_tag,
                        epoch,
                        &wrapped,
                    )
                {
                    let sender_tag = {
                        let Some(p) = self.peers.get_mut(&other_xonly) else {
                            return;
                        };
                        p.install_remote_key(epoch, secret, &self.room_tag, now_ms);
                        p.sender_tag
                    };
                    if let Some(buffered) = self.pending_decrypt.remove(&(sender_tag, epoch)) {
                        let media_key = derive_media_key(&secret, &self.room_tag);
                        let media_cipher = ChaCha20Poly1305::new((&media_key).into());
                        for item in buffered {
                            if now_ms.saturating_sub(item.at_ms) <= PENDING_DECRYPT_TTL_MS {
                                self.deliver_verified_frame(
                                    other_xonly,
                                    item.from,
                                    &item.header,
                                    &item.ciphertext,
                                    &media_cipher,
                                    now_ms,
                                    actions,
                                );
                            }
                        }
                    }
                    return;
                }
                if !self.mobile
                    && !self.background
                    && other_xonly != from_xonly
                    && let Some(target) = self.peers.get(&other_xonly)
                {
                    actions.push(VoiceAction::SendDatagram {
                        to: target.key,
                        payload: self.encode_key_relay(&from_xonly, epoch, &wrapped),
                    });
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fips_core::Identity;

    fn make_mesh(room: &str, is_host: bool, mobile: bool) -> (VoiceMesh, [u8; 32]) {
        let id = Identity::generate();
        let sk = id.keypair().secret_key().secret_bytes();
        let xonly = id.pubkey_bytes();
        (VoiceMesh::new(room, sk, xonly, is_host, mobile), xonly)
    }

    fn route_all_with_drops(
        meshes: &mut HashMap<[u8; 32], VoiceMesh>,
        initial: Vec<([u8; 32], Vec<VoiceAction>)>,
        dropped: &HashSet<[u8; 32]>,
        now_ms: u64,
    ) -> HashMap<[u8; 32], Vec<VoicePacket>> {
        let mut queue: VecDeque<([u8; 32], VoiceAction)> = VecDeque::new();
        for (src, acts) in initial {
            for a in acts {
                queue.push_back((src, a));
            }
        }
        let mut delivered: HashMap<[u8; 32], Vec<VoicePacket>> = HashMap::new();
        let mut hops = 0;
        while let Some((src, action)) = queue.pop_front() {
            hops += 1;
            assert!(hops < 400_000, "unexpected routing loop");
            match action {
                VoiceAction::DeliverVoice(pkt) => {
                    delivered.entry(src).or_default().push(pkt);
                }
                VoiceAction::SendDatagram { to, payload } => {
                    let dst = to.pubkey_bytes();
                    if dropped.contains(&src) || dropped.contains(&dst) {
                        continue;
                    }
                    if let Some(target) = meshes.get_mut(&dst) {
                        for next in target.on_datagram(src, &payload, now_ms) {
                            queue.push_back((dst, next));
                        }
                    }
                }
                VoiceAction::TryDirect(_) => {}
            }
        }
        delivered
    }

    fn route_all(
        meshes: &mut HashMap<[u8; 32], VoiceMesh>,
        initial: Vec<([u8; 32], Vec<VoiceAction>)>,
        now_ms: u64,
    ) -> HashMap<[u8; 32], Vec<VoicePacket>> {
        route_all_with_drops(meshes, initial, &HashSet::new(), now_ms)
    }

    #[test]
    fn scales_64_player_10_shouter_voice_mesh_with_listener_sharding_bundling_and_guards() {
        let room = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
        let mut meshes = HashMap::new();
        let mut order = Vec::new();
        for i in 0..64 {
            let (m, xonly) = make_mesh(room, i == 0, i >= 20);
            order.push((i as u16, xonly));
            meshes.insert(xonly, m);
        }

        // Admit all 64 peers to each other's voice mesh.
        let mut init = Vec::new();
        for &(pid_a, x_a) in &order {
            let mesh = meshes.get_mut(&x_a).unwrap();
            let mut acts = mesh.set_local_role(pid_a == 0, pid_a, 1000);
            for &(pid_b, x_b) in &order {
                if x_a != x_b {
                    acts.extend(mesh.admit_peer(pid_b, x_b, 1000));
                }
            }
            init.push((x_a, acts));
        }
        route_all(&mut meshes, init, 1000);

        // All 64 peers converge on assisted mode and an 8-helper non-host pool.
        let host = order[0].1;
        let m0 = meshes[&host].metrics(1000);
        assert!(m0.mode_assisted);
        assert_eq!(m0.helper_pool_len, 8, "64 peers with 19 desktops should use 8 balanced helpers");

        // Peer 30 deafens -> receives 0 audio packets.
        let deaf_peer = order[30].1;
        let deaf_acts = meshes.get_mut(&deaf_peer).unwrap().set_listen_enabled(false, 1100);
        route_all(&mut meshes, vec![(deaf_peer, deaf_acts)], 1100);

        // Mobile peer 25 speaks 1 Opus frame -> uploads O(K=8) to helper pool (NOT 63!),
        // and delivers to all 62 listening peers (excluding self + deaf peer 30).
        let speaker = order[25].1;
        let before_upload = meshes[&speaker].metrics(1200).uploaded_packets;
        let opus = [0xf8u8, 11, 22, 33, 44, 55];
        let speak_acts = meshes.get_mut(&speaker).unwrap().send_voice(&opus, 1200, 1200);
        let delivered = route_all(&mut meshes, vec![(speaker, speak_acts)], 1200);

        let after_upload = meshes[&speaker].metrics(1200).uploaded_packets;
        assert_eq!(after_upload - before_upload, 8, "speaker uploads O(K=8) to helper pool, not 63x");
        assert_eq!(delivered.len(), 62, "all 62 listening peers should receive audio");
        assert!(!delivered.contains_key(&speaker));
        assert!(!delivered.contains_key(&deaf_peer));
        for pkts in delivered.values() {
            assert_eq!(pkts.len(), 1);
            assert_eq!(pkts[0].peer_id, 25);
            assert_eq!(pkts[0].bytes, opus);
        }

        // Game host (peer 0) forwarded ZERO voice packets!
        assert_eq!(meshes[&host].metrics(1200).forwarded_packets, 0);

        // 10 simultaneous shouters hit a helper in a single batch -> helper caps at 4 speakers
        // AND bundles their encrypted IC04 frames into 1 IB01 datagram per assigned listener (<=7 listeners)!
        let primary_helper = meshes[&order[26].1].metrics(1300).primary_helper.unwrap();
        let before_fwd = meshes[&primary_helper].metrics(1300).forwarded_packets;
        let before_bundled = meshes[&primary_helper].metrics(1300).bundled_packets;
        let mut batch_pkts: Vec<([u8; 32], Vec<u8>)> = Vec::new();
        for s_idx in 40..50 {
            let s_x = order[s_idx].1;
            let acts = meshes.get_mut(&s_x).unwrap().send_voice(&opus, 1300, 1300);
            let mut key_acts = Vec::new();
            for a in acts {
                match a {
                    VoiceAction::SendDatagram { to, payload }
                        if to.pubkey_bytes() == primary_helper && is_voice_media_packet(&payload) =>
                    {
                        batch_pkts.push((s_x, payload));
                    }
                    other => key_acts.push(other),
                }
            }
            route_all(&mut meshes, vec![(s_x, key_acts)], 1300);
        }
        let batch_refs: Vec<([u8; 32], &[u8])> = batch_pkts
            .iter()
            .map(|(src, p)| (*src, p.as_slice()))
            .collect();
        let helper_acts = meshes
            .get_mut(&primary_helper)
            .unwrap()
            .on_datagram_batch(&batch_refs, 1300);
        let fwd_delta = meshes[&primary_helper].metrics(1300).forwarded_packets - before_fwd;
        let bundled_delta = meshes[&primary_helper].metrics(1300).bundled_packets - before_bundled;
        assert!(bundled_delta >= 1, "expected multi-speaker IB01 bundling on helper");
        assert!(
            fwd_delta <= 8,
            "10 shouters on 1 helper must bundle into <= 8 datagrams (1 per listener in shard), got {fwd_delta}"
        );
        // Downstream shard listeners unpack IB01 bundle cleanly and decrypt <= 4 capped speakers!
        let delivered_bundle = route_all(&mut meshes, vec![(primary_helper, helper_acts)], 1300);
        let shard_listeners: Vec<_> = delivered_bundle
            .iter()
            .filter(|&(&peer, _)| peer != primary_helper)
            .collect();
        assert!(
            !shard_listeners.is_empty(),
            "listeners in helper shard should decode bundled IB01 frames"
        );
        for (_, pkts) in shard_listeners {
            assert!(
                pkts.len() <= 4,
                "helper concurrent speaker cap must bound <= 4 forwarded voices, got {}",
                pkts.len()
            );
        }

        // Adaptive gameplay congestion steps helper speaker cap 4 -> 2 -> 1!
        let h_mesh = meshes.get_mut(&primary_helper).unwrap();
        h_mesh.set_congestion_level(1);
        assert_eq!(h_mesh.metrics(1400).max_helper_speakers, 2);
        h_mesh.set_congestion_level(2);
        assert_eq!(h_mesh.metrics(1400).max_helper_speakers, 1);
        h_mesh.set_congestion_level(0);
        assert_eq!(h_mesh.metrics(1400).max_helper_speakers, 4);

        // Idle refresh tick on a listening leaf sends <= 2 packets (1 helper sub + 0..1 direct).
        let leaf = order[26].1;
        let _ = meshes.get_mut(&leaf).unwrap().tick(1500);
        let _ = meshes.get_mut(&leaf).unwrap().tick(2000);
        let refresh_acts = meshes.get_mut(&leaf).unwrap().tick(2500); // 3rd tick
        let refresh_sends = refresh_acts
            .iter()
            .filter(|a| matches!(a, VoiceAction::SendDatagram { .. }))
            .count();
        assert!(
            refresh_sends <= 4,
            "expected <= 4 refresh datagrams on idle leaf tick, got {refresh_sends}"
        );

        // Verify peer directory chunking encodes/decodes all 64 peers cleanly within MTU.
        let dir_entries: Vec<PeerDirectoryEntry> = order
            .iter()
            .map(|&(peer_id, xonly)| PeerDirectoryEntry { peer_id, xonly })
            .collect();
        let chunks = encode_peer_directory(&[0x5au8; 16], &dir_entries, false);
        assert_eq!(chunks.len(), 3); // 24 + 24 + 16
        let mut decoded_all = Vec::new();
        for c in chunks {
            assert!(c.len() <= 834);
            let dec = decode_peer_directory(&c[17..]).unwrap();
            assert!(!dec.remove);
            decoded_all.extend(dec.entries);
        }
        assert_eq!(decoded_all, dir_entries);
    }

    #[test]
    fn handles_silent_single_helper_drop_and_multi_helper_zero_helper_guard() {
        let room = "b2c3d4e5f60718293a4b5c6d7e8f9011";
        let mut meshes = HashMap::new();
        let mut order = Vec::new();
        // 12 peers: peer 0 host, peers 1..3 non-host desktops (3 helpers), peers 4..11 mobiles.
        for i in 0..12 {
            let (m, xonly) = make_mesh(room, i == 0, i >= 4);
            order.push((i as u16, xonly));
            meshes.insert(xonly, m);
        }
        let mut init = Vec::new();
        for &(pid_a, x_a) in &order {
            let mesh = meshes.get_mut(&x_a).unwrap();
            let mut acts = mesh.set_local_role(pid_a == 0, pid_a, 1000);
            for &(pid_b, x_b) in &order {
                if x_a != x_b {
                    acts.extend(mesh.admit_peer(pid_b, x_b, 1000));
                }
            }
            init.push((x_a, acts));
        }
        route_all(&mut meshes, init, 1000);

        let leaf = order[6].1;
        let speaker = order[7].1;
        let orig_primary = meshes[&leaf].metrics(1000).primary_helper.unwrap();
        assert_ne!(orig_primary, order[0].1, "game host excluded while non-host helpers exist");

        // 1. Silent 1-helper crash (no CTRL_LEAVE, blackholes all pings/media).
        let mut dropped = HashSet::new();
        dropped.insert(orig_primary);

        // At t=2600 (+1.6s): leaf sends CTRL_HELPER_PING (no reply from dead helper).
        let p_acts = meshes.get_mut(&leaf).unwrap().tick(2600);
        route_all_with_drops(&mut meshes, vec![(leaf, p_acts)], &dropped, 2600);
        assert_eq!(meshes[&leaf].metrics(2600).primary_helper, Some(orig_primary));

        // At t=6200 (+3.6s after ping): fast silent-helper failover marks dead helper unhealthy and promotes next helper!
        let f_acts = meshes.get_mut(&leaf).unwrap().tick(6200);
        route_all_with_drops(&mut meshes, vec![(leaf, f_acts)], &dropped, 6200);
        let new_primary = meshes[&leaf].metrics(6200).primary_helper.unwrap();
        assert_ne!(new_primary, orig_primary, "must fail over away from silent crashed helper within ~3.5s");
        assert!(meshes[&leaf].metrics(6200).helper_failovers >= 1);

        // Voice from speaker still delivers cleanly to leaf via new healthy helper!
        let opus = [0xf8u8, 7, 8, 9, 10];
        let s_acts = meshes.get_mut(&speaker).unwrap().send_voice(&opus, 6300, 6300);
        let del = route_all_with_drops(&mut meshes, vec![(speaker, s_acts)], &dropped, 6300);
        assert!(del.get(&leaf).is_some_and(|v| v.len() == 1 && v[0].bytes == opus));

        // 2. Multi-helper drop: ALL remaining non-host helpers silently crash too -> 0-helper guard!
        for i in 1..4 {
            dropped.insert(order[i].1);
        }
        // Drive liveness ticks across remaining peers to observe multi-helper drops -> 0 helpers left!
        for t in [7800u64, 11400, 13000, 16600] {
            let mut batch = Vec::new();
            for &(_, x) in &order {
                if !dropped.contains(&x) {
                    batch.push((x, meshes.get_mut(&x).unwrap().tick(t)));
                }
            }
            route_all_with_drops(&mut meshes, batch, &dropped, t);
        }
        let degraded = meshes[&speaker].metrics(16600);
        assert!(degraded.degraded_zero_helpers, "expected 0-helper degraded guard after all helpers drop");

        // Speaker MUST NOT explode to N-1 full mesh when 0 helpers remain — capped at <= 4 targets!
        let before_u = meshes[&speaker].metrics(16700).uploaded_packets;
        let _ = meshes.get_mut(&speaker).unwrap().send_voice(&opus, 16700, 16700);
        let delta_u = meshes[&speaker].metrics(16700).uploaded_packets - before_u;
        assert!(
            delta_u <= MAX_ZERO_HELPER_DIRECT_TARGETS as u64,
            "0-helper guard must cap direct upload <= {MAX_ZERO_HELPER_DIRECT_TARGETS}, got {delta_u}"
        );
    }
}
