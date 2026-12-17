//! Ephemeral, unsigned FIPS multiplayer voice framing.
//! Wire format matches `src/sandbox/session-voice.ts` byte-for-byte:
//! `[16B roomTag][1B TYPE_VOICE=19][2B peerId LE][4B seq LE][4B timestampMs LE][1..600B Opus]`
use std::collections::VecDeque;

pub use iris_calls::audio::{VoiceCompressor, VoiceCompressorConfig, VoiceFrameStats};

pub const TYPE_VOICE: u8 = 19;
pub const VOICE_HEADER_BYTES: usize = 10;
pub const MAX_VOICE_BYTES: usize = 600;
pub const MAX_VOICE_INBOX: usize = 128;

const MAX_RATE_PEERS: usize = 64;
const RATE_BURST: f64 = 25.0;
const RATE_REFILL_PER_SEC: f64 = 75.0;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VoicePacket {
    pub peer_id: u16,
    pub seq: u32,
    pub timestamp_ms: u32,
    pub bytes: Vec<u8>,
}

pub fn encode_voice_packet(
    tag: &[u8; 16],
    peer_id: u16,
    seq: u32,
    timestamp_ms: u32,
    bytes: &[u8],
) -> Option<Vec<u8>> {
    if bytes.is_empty() || bytes.len() > MAX_VOICE_BYTES {
        return None;
    }
    let mut out = Vec::with_capacity(17 + VOICE_HEADER_BYTES + bytes.len());
    out.extend_from_slice(tag);
    out.push(TYPE_VOICE);
    out.extend_from_slice(&peer_id.to_le_bytes());
    out.extend_from_slice(&seq.to_le_bytes());
    out.extend_from_slice(&timestamp_ms.to_le_bytes());
    out.extend_from_slice(bytes);
    Some(out)
}

pub fn decode_voice_packet(body: &[u8]) -> Option<VoicePacket> {
    if body.len() <= VOICE_HEADER_BYTES {
        return None;
    }
    let audio_len = body.len() - VOICE_HEADER_BYTES;
    if audio_len > MAX_VOICE_BYTES {
        return None;
    }
    let peer_id = u16::from_le_bytes([body[0], body[1]]);
    let seq = u32::from_le_bytes([body[2], body[3], body[4], body[5]]);
    let timestamp_ms = u32::from_le_bytes([body[6], body[7], body[8], body[9]]);
    Some(VoicePacket {
        peer_id,
        seq,
        timestamp_ms,
        bytes: body[VOICE_HEADER_BYTES..].to_vec(),
    })
}

struct RateBucket {
    key: String,
    tokens: f64,
    last_ms: u64,
}

#[derive(Default)]
pub struct VoiceRateLimiter {
    buckets: VecDeque<RateBucket>,
}

impl VoiceRateLimiter {
    pub fn allow(&mut self, key: &str, now_ms: u64) -> bool {
        if let Some(bucket) = self.buckets.iter_mut().find(|b| b.key == key) {
            let elapsed_sec = now_ms.saturating_sub(bucket.last_ms) as f64 / 1000.0;
            bucket.tokens = (bucket.tokens + elapsed_sec * RATE_REFILL_PER_SEC).min(RATE_BURST);
            bucket.last_ms = now_ms;
            if bucket.tokens < 1.0 {
                return false;
            }
            bucket.tokens -= 1.0;
            return true;
        }
        while self.buckets.len() >= MAX_RATE_PEERS {
            self.buckets.pop_front();
        }
        self.buckets.push_back(RateBucket {
            key: key.to_owned(),
            tokens: RATE_BURST - 1.0,
            last_ms: now_ms,
        });
        true
    }

    pub fn drop_peer(&mut self, key: &str) {
        self.buckets.retain(|b| b.key != key);
    }

    pub fn clear(&mut self) {
        self.buckets.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_decodes_and_rate_limits_voice_packets() {
        let tag = [0x5au8; 16];
        let opus = [0xf8u8, 0xff, 0xfe, 1, 2, 3, 4];
        let pkt = encode_voice_packet(&tag, 7, 42, 123456, &opus).expect("packet");
        assert_eq!(pkt[16], TYPE_VOICE);
        assert_eq!(pkt.len(), 17 + VOICE_HEADER_BYTES + opus.len());

        let decoded = decode_voice_packet(&pkt[17..]).expect("decoded");
        assert_eq!(decoded.peer_id, 7);
        assert_eq!(decoded.seq, 42);
        assert_eq!(decoded.timestamp_ms, 123456);
        assert_eq!(decoded.bytes, opus);

        assert!(encode_voice_packet(&tag, 0, 1, 1, &[]).is_none());
        assert!(encode_voice_packet(&tag, 0, 1, 1, &[0u8; MAX_VOICE_BYTES + 1]).is_none());
        assert!(decode_voice_packet(&[0u8; VOICE_HEADER_BYTES]).is_none());

        let mut limiter = VoiceRateLimiter::default();
        let allowed = (0..40).filter(|_| limiter.allow("peer-a", 1000)).count();
        assert_eq!(allowed, 25);
        assert!(!limiter.allow("peer-a", 1000));
        assert!(limiter.allow("peer-a", 1100));
    }
}
