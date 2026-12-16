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

const CAP_FLAG_DIRECT: u8 = 0x01;
const CAP_FLAG_MOBILE: u8 = 0x02;
const CAP_FLAG_BACKGROUND: u8 = 0x04;
const CAP_FLAG_LISTEN: u8 = 0x08;

const MEDIA_KEY_INFO: &[u8] = b"iris-call-v4-media-key";
const KEY_WRAP_INFO: &[u8] = b"iris-call-v4-key-wrap";
const ORIGIN_COMMIT_PREFIX: &[u8] = b"iris-call-v4-origin-commit:";

const MESH_MAX_PEERS: usize = 4;
const MAX_VOICE_MESH_PEERS: usize = 63;
const MAX_HELPER_CONCURRENT_SPEAKERS: usize = 8;
const HELPER_SPEAKER_TTL_MS: u64 = 450;
const UNHEALTHY_COOLDOWN_MS: u64 = 15_000;
const KEY_REQ_COOLDOWN_MS: u64 = 500;
const COMMIT_FLUSH_MS: u64 = 450;
const COMMIT_FLUSH_BATCH: usize = 24;
const COMMIT_MAX_PER_SEC: u32 = 8;
const PENDING_DECRYPT_TTL_MS: u64 = 500;
const PENDING_DECRYPT_MAX_PER_SENDER: usize = 4;
const ACTIVE_SPEAK_WINDOW_MS: u64 = 5_000;
const REMOTE_EPOCH_GRACE_MS: u64 = 3_000;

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

#[inline]
fn stable_hash_route(sender_tag: u32, peer_hex: &str) -> u32 {
    let mut h: u32 = 2_166_136_261;
    // Feed decimal digits of sender_tag without heap allocation.
    let mut buf = [0u8; 10];
    let mut n = sender_tag;
    let mut len = 0usize;
    if n == 0 {
        buf[0] = b'0';
        len = 1;
    } else {
        while n > 0 {
            buf[len] = b'0' + (n % 10) as u8;
            n /= 10;
            len += 1;
        }
        buf[..len].reverse();
    }
    for &b in &buf[..len] {
        h ^= u32::from(b);
        h = h.wrapping_mul(16_777_619);
    }
    h ^= u32::from(b':');
    h = h.wrapping_mul(16_777_619);
    for b in peer_hex.bytes() {
        h ^= u32::from(b);
        h = h.wrapping_mul(16_777_619);
    }
    h ^= h >> 16;
    h = h.wrapping_mul(0x85eb_ca6b);
    h ^= h >> 13;
    h = h.wrapping_mul(0xc2b2_ae35);
    h ^= h >> 16;
    h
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
    uplink_kbps: u32,
    max_fanout: u16,
    rtt_ms: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct HelperRoute {
    mode: TopologyMode,
    primary: Option<[u8; 32]>,
    standby: Option<[u8; 32]>,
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

    fn mode(&self, now_ms: u64) -> TopologyMode {
        if self.capabilities.len() <= MESH_MAX_PEERS {
            return TopologyMode::Mesh;
        }
        if !self.eligible_helpers(now_ms).is_empty() {
            TopologyMode::Assisted
        } else {
            TopologyMode::Mesh
        }
    }

    fn route_for_sender(&self, sender_xonly: &[u8; 32], sender_tag: u32, now_ms: u64) -> HelperRoute {
        if self.mode(now_ms) == TopologyMode::Mesh {
            return HelperRoute {
                mode: TopologyMode::Mesh,
                primary: None,
                standby: None,
            };
        }
        let helpers: Vec<&PeerCapability> = self
            .eligible_helpers(now_ms)
            .into_iter()
            .filter(|c| &c.xonly != sender_xonly)
            .take(4)
            .collect();
        if helpers.is_empty() {
            return HelperRoute {
                mode: TopologyMode::Mesh,
                primary: None,
                standby: None,
            };
        }
        let mut ranked: Vec<(u32, &PeerCapability)> = helpers
            .into_iter()
            .map(|c| (stable_hash_route(sender_tag, &c.peer_hex), c))
            .collect();
        ranked.sort_by(|(ha, a), (hb, b)| hb.cmp(ha).then_with(|| a.peer_hex.cmp(&b.peer_hex)));
        HelperRoute {
            mode: TopologyMode::Assisted,
            primary: ranked.first().map(|(_, c)| c.xonly),
            standby: ranked.get(1).map(|(_, c)| c.xonly),
        }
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
    pub peer_count: usize,
    pub epoch: u16,
    pub eligible_helpers: usize,
    pub uploaded_packets: u64,
    pub forwarded_packets: u64,
    pub received_packets: u64,
    pub origin_verified: u64,
    pub origin_forged: u64,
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
        m.mode_assisted = self.topology.mode(now_ms) == TopologyMode::Assisted;
        m.peer_count = self.peers.len();
        m.epoch = self.epoch;
        m.eligible_helpers = self.topology.eligible_helpers(now_ms).len();
        m
    }

    pub fn peer_identities(&self) -> Vec<PeerIdentity> {
        self.peers.values().map(|p| p.key).collect()
    }

    pub fn contains_peer(&self, xonly: &[u8; 32]) -> bool {
        self.peers.contains_key(xonly)
    }

    fn local_capability(&self) -> PeerCapability {
        let can_forward = !self.mobile && !self.background;
        PeerCapability {
            peer_hex: self.local_peer_hex.clone(),
            xonly: self.local_xonly,
            direct: self.local_direct,
            mobile: self.mobile,
            background: self.background,
            uplink_kbps: if self.mobile {
                4_000
            } else if self.is_game_host {
                15_000
            } else {
                30_000
            },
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
            direct: true,
            mobile: false,
            background: false,
            uplink_kbps: 15_000,
            max_fanout: MAX_VOICE_MESH_PEERS as u16,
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
        self.topology.update(local_cap);
        self.cached_upload_targets = None;

        actions.push(VoiceAction::SendDatagram {
            to: key,
            payload: self.encode_cap_packet(),
        });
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

        let route = self
            .topology
            .route_for_sender(&self.local_xonly, self.local_tag, now_ms);
        if route.mode == TopologyMode::Assisted
            && let Some(standby) = route.standby
            && let Some(peer) = self.peers.get(&standby)
        {
            actions.push(VoiceAction::SendDatagram {
                to: peer.key,
                payload: wire,
            });
            return;
        }
        for peer in self.peers.values() {
            actions.push(VoiceAction::SendDatagram {
                to: peer.key,
                payload: wire.clone(),
            });
        }
    }

    pub fn on_datagram(
        &mut self,
        from_xonly: [u8; 32],
        payload: &[u8],
        now_ms: u64,
    ) -> Vec<VoiceAction> {
        let mut actions = Vec::new();
        let newly_heard = match self.peers.get_mut(&from_xonly) {
            Some(p) => {
                if !p.heard_direct {
                    p.heard_direct = true;
                    true
                } else {
                    false
                }
            }
            None => return actions,
        };
        if newly_heard {
            self.sync_subscriptions(false, now_ms, &mut actions);
        }
        if payload.len() > HEADER_V4 && &payload[0..4] == b"IC04" {
            self.handle_media(from_xonly, payload, now_ms, &mut actions);
            return actions;
        }
        if payload.len() >= VOICE_CTRL_HEADER_BYTES
            && &payload[0..4] == VOICE_CTRL_MAGIC
            && payload[4..12] == self.room_tag
        {
            self.handle_control(from_xonly, payload[12], &payload[13..], payload, now_ms, &mut actions);
        }
        actions
    }

    pub fn tick(&mut self, now_ms: u64) -> Vec<VoiceAction> {
        let mut actions = Vec::new();
        if self.peers.is_empty() {
            return actions;
        }
        self.tick_count = self.tick_count.wrapping_add(1);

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

        // Refresh active helper subscriptions (<=4 packets in assisted mode) and upstream demand every 4s,
        // and send a lightweight capability keepalive every 12s (~16x lower idle control chatter at 64 players).
        if self.tick_count.is_multiple_of(2) {
            let cap = self.local_capability();
            self.topology.update(cap);
            self.cached_upload_targets = None;
            if self.tick_count.is_multiple_of(6) {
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
        let route = self
            .topology
            .route_for_sender(&self.local_xonly, self.local_tag, now_ms);

        for &helper in &self.helper_demand {
            if let Some(p) = self.peers.get(&helper)
                && seen.insert(helper)
            {
                out.push(p.key);
            }
        }
        for p in self.peers.values() {
            if p.want_audio && seen.insert(p.xonly) {
                out.push(p.key);
            }
        }
        let _ = route;
        self.cached_upload_targets = Some(out.clone());
        out
    }

    fn encode_cap_packet(&self) -> Vec<u8> {
        let cap = self.local_capability();
        let mut flags = 0u8;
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

    fn broadcast_cap(&self, actions: &mut Vec<VoiceAction>) {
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
            .find(|p| p.peer_id == 0 && p.heard_direct && p.cap.max_fanout >= 2)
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

    fn sync_subscriptions(&mut self, force: bool, now_ms: u64, actions: &mut Vec<VoiceAction>) {
        let mut by_helper: HashMap<[u8; 32], Vec<u32>> = HashMap::new();
        let fallback = self.fallback_helper_xonly();
        let peer_list: Vec<([u8; 32], PeerIdentity, u32, bool)> = self
            .peers
            .values()
            .map(|p| (p.xonly, p.key, p.sender_tag, p.heard_direct))
            .collect();

        for (peer_xonly, peer_key, sender_tag, heard_direct) in peer_list {
            let route = self.topology.route_for_sender(&peer_xonly, sender_tag, now_ms);
            let helper = route
                .primary
                .filter(|&h| {
                    self.listen_enabled
                        && route.mode == TopologyMode::Assisted
                        && h != self.local_xonly
                        && h != peer_xonly
                        && self.peers.contains_key(&h)
                })
                .or_else(|| {
                    if self.listen_enabled && !heard_direct {
                        fallback.filter(|&fb| fb != peer_xonly)
                    } else {
                        None
                    }
                });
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
                let want = self.listen_enabled;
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
        let mode = self.topology.mode(now_ms);
        if mode == TopologyMode::Mesh && self.peers.len() <= 3 {
            for p in self.peers.values() {
                if self.local_peer_hex < p.cap.peer_hex {
                    actions.push(VoiceAction::TryDirect(p.key));
                }
            }
            return;
        }
        let top_helpers: Vec<[u8; 32]> = self
            .topology
            .eligible_helpers(now_ms)
            .into_iter()
            .take(5)
            .map(|c| c.xonly)
            .collect();
        let self_is_helper = top_helpers.contains(&self.local_xonly);
        for helper in top_helpers {
            if helper == self.local_xonly {
                continue;
            }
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
        if self.fwd_active_speakers.len() >= MAX_HELPER_CONCURRENT_SPEAKERS {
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
            if allowed
                && self.helper_allow_speaker(sender_tag, now_ms)
                && let Some(subs) = self.fwd_routes.get(&sender_tag)
            {
                for &dst_xonly in subs {
                    if dst_xonly == from_xonly {
                        continue;
                    }
                    if let Some(dst_peer) = self.peers.get(&dst_xonly) {
                        self.metrics.forwarded_packets += 1;
                        actions.push(VoiceAction::SendDatagram {
                            to: dst_peer.key,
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
        sender_xonly: &[u8; 32],
        now_ms: u64,
    ) -> bool {
        if self
            .last_fwd_sub_set
            .get(from_xonly)
            .is_some_and(|tags| tags.contains(&sender_tag))
        {
            return true;
        }
        let route = self
            .topology
            .route_for_sender(sender_xonly, sender_tag, now_ms);
        route.primary == Some(*from_xonly) || route.standby == Some(*from_xonly)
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
                let rtt_ms = u16::from_be_bytes([body[4], body[5]]);
                let listen = (flags & CAP_FLAG_LISTEN) != 0;
                let cap = if let Some(p) = self.peers.get_mut(&from_xonly) {
                    p.cap.direct = (flags & CAP_FLAG_DIRECT) != 0;
                    p.cap.mobile = (flags & CAP_FLAG_MOBILE) != 0;
                    p.cap.background = (flags & CAP_FLAG_BACKGROUND) != 0;
                    p.cap.uplink_kbps = u32::from(uplink);
                    p.cap.max_fanout = u16::from(max_fanout).min(MAX_VOICE_MESH_PEERS as u16);
                    p.cap.rtt_ms = u32::from(rtt_ms).clamp(1, 2000);
                    if !listen {
                        p.want_audio = false;
                    }
                    p.cap.clone()
                } else {
                    return;
                };
                self.topology.update(cap);
                self.cached_upload_targets = None;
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

                let route = self
                    .topology
                    .route_for_sender(&sender_xonly, sender_tag, now_ms);
                if from_xonly == sender_xonly
                    && route.mode == TopologyMode::Assisted
                    && route.standby == Some(self.local_xonly)
                    && !self.background
                {
                    for dst in self.peers.values() {
                        if dst.xonly != sender_xonly {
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

    fn route_all(
        meshes: &mut HashMap<[u8; 32], VoiceMesh>,
        initial: Vec<([u8; 32], Vec<VoiceAction>)>,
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
            assert!(hops < 200_000, "unexpected routing loop");
            match action {
                VoiceAction::DeliverVoice(pkt) => {
                    delivered.entry(src).or_default().push(pkt);
                }
                VoiceAction::SendDatagram { to, payload } => {
                    let dst = to.pubkey_bytes();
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

    #[test]
    fn scales_64_player_voice_mesh_with_sharded_helpers_deafen_and_revocation() {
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

        // Peer 30 deafens -> receives 0 audio packets.
        let deaf_peer = order[30].1;
        let deaf_acts = meshes.get_mut(&deaf_peer).unwrap().set_listen_enabled(false, 1100);
        route_all(&mut meshes, vec![(deaf_peer, deaf_acts)], 1100);

        // Mobile peer 25 speaks 1 Opus frame -> uploads O(1) (only 1 packet to its helper!)
        // and delivers to all 62 listening peers (excluding self + deaf peer 30).
        let speaker = order[25].1;
        let before_upload = meshes[&speaker].metrics(1200).uploaded_packets;
        let opus = [0xf8u8, 11, 22, 33, 44, 55];
        let speak_acts = meshes.get_mut(&speaker).unwrap().send_voice(&opus, 1200, 1200);
        let delivered = route_all(&mut meshes, vec![(speaker, speak_acts)], 1200);

        let after_upload = meshes[&speaker].metrics(1200).uploaded_packets;
        assert_eq!(after_upload - before_upload, 1, "speaker must upload exactly 1 packet in assisted mode");
        assert!(meshes[&speaker].metrics(1200).mode_assisted);
        assert_eq!(delivered.len(), 62, "all 62 listening peers should receive audio");
        assert!(!delivered.contains_key(&speaker));
        assert!(!delivered.contains_key(&deaf_peer));
        for pkts in delivered.values() {
            assert_eq!(pkts.len(), 1);
            assert_eq!(pkts[0].peer_id, 25);
            assert_eq!(pkts[0].bytes, opus);
        }

        // Game host (peer 0) must NOT have forwarded voice since >=4 non-host desktops exist!
        assert_eq!(meshes[&order[0].1].metrics(1200).forwarded_packets, 0);

        // Idle 4s tick on a listening leaf in a 64-player room sends O(helpers) (<= 5 packets:
        // top 4 helpers + 5th fallback when one of top 4 speaks), never an O(N) 63-peer storm.
        let leaf = order[26].1;
        let _ = meshes.get_mut(&leaf).unwrap().tick(3000); // odd tick
        let refresh_acts = meshes.get_mut(&leaf).unwrap().tick(5000); // even 4s tick
        let refresh_sends = refresh_acts
            .iter()
            .filter(|a| matches!(a, VoiceAction::SendDatagram { .. }))
            .count();
        assert!(
            refresh_sends <= 5,
            "expected <= 5 helper refresh datagrams on 4s tick, got {refresh_sends}"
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
}
