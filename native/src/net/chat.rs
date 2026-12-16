//! Unsigned, FIPS-only multiplayer session text chat.
//! Wire format matches `src/sandbox/session-chat.ts` byte-for-byte.
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

pub const TYPE_CHAT: u8 = 17;
pub const TYPE_CHAT_ACK: u8 = 18;

pub const MAX_CHAT_TEXT: usize = 240;
pub const MAX_CHAT_NAME: usize = 32;
pub const MAX_CHAT_PACKET_BYTES: usize = 1150;
pub const MAX_CHAT_HISTORY: usize = 80;

const RETRANSMIT_MS: u64 = 350;
const MAX_RETRIES: u8 = 8;
const MAX_PENDING: usize = 128;
const MAX_SEEN: usize = 512;
const RATE_BURST: f64 = 10.0;
const RATE_REFILL_PER_SEC: f64 = 3.0;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: String,
    pub peer_id: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pubkey: Option<String>,
    pub is_host: bool,
    pub name: String,
    pub text: String,
    pub mine: bool,
    pub created_at: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatWireMessage {
    pub id: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peer_id: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

fn is_forbidden_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
        )
}

fn sanitize(value: &str, max_chars: usize) -> String {
    let cleaned: String = value
        .chars()
        .map(|c| if is_forbidden_char(c) { ' ' } else { c })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(max_chars).collect()
}

pub fn sanitize_chat_text(value: &str) -> String {
    sanitize(value, MAX_CHAT_TEXT)
}

pub fn sanitize_chat_name(value: &str) -> String {
    sanitize(value, MAX_CHAT_NAME)
}

pub fn valid_chat_id(id: &str) -> bool {
    (12..=32).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn random_chat_id() -> String {
    let mut bytes = [0u8; 8];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn wrap_raw(tag: &[u8; 16], kind: u8, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(17 + body.len());
    out.extend_from_slice(tag);
    out.push(kind);
    out.extend_from_slice(body);
    out
}

pub fn encode_chat_packet(tag: &[u8; 16], msg: &ChatWireMessage) -> Option<Vec<u8>> {
    if !valid_chat_id(&msg.id) {
        return None;
    }
    let text = sanitize_chat_text(&msg.text);
    if text.is_empty() {
        return None;
    }
    let name = msg
        .name
        .as_deref()
        .map(sanitize_chat_name)
        .filter(|s| !s.is_empty());
    let payload = ChatWireMessage {
        id: msg.id.clone(),
        text,
        peer_id: msg.peer_id,
        name,
    };
    let body = serde_json::to_vec(&payload).ok()?;
    if body.len() > MAX_CHAT_PACKET_BYTES {
        return None;
    }
    Some(wrap_raw(tag, TYPE_CHAT, &body))
}

pub fn decode_chat_packet(body: &[u8]) -> Option<ChatWireMessage> {
    if body.is_empty() || body.len() > MAX_CHAT_PACKET_BYTES {
        return None;
    }
    let raw: serde_json::Value = serde_json::from_slice(body).ok()?;
    let obj = raw.as_object()?;
    let id = obj.get("id")?.as_str()?;
    if !valid_chat_id(id) {
        return None;
    }
    let text = sanitize_chat_text(obj.get("text")?.as_str()?);
    if text.is_empty() {
        return None;
    }
    let peer_id = match obj.get("peerId") {
        None | Some(serde_json::Value::Null) => None,
        Some(v) => {
            let n = v.as_u64()?;
            u16::try_from(n).ok().map(Some)?
        }
    };
    let name = match obj.get("name") {
        None | Some(serde_json::Value::Null) => None,
        Some(v) => v.as_str().map(sanitize_chat_name).filter(|s| !s.is_empty()),
    };
    Some(ChatWireMessage {
        id: id.to_owned(),
        text,
        peer_id,
        name,
    })
}

pub fn encode_chat_ack(tag: &[u8; 16], id: &str) -> Option<Vec<u8>> {
    if !valid_chat_id(id) {
        return None;
    }
    Some(wrap_raw(tag, TYPE_CHAT_ACK, id.as_bytes()))
}

pub fn decode_chat_ack(body: &[u8]) -> Option<String> {
    if !(12..=32).contains(&body.len()) {
        return None;
    }
    let id = std::str::from_utf8(body).ok()?;
    valid_chat_id(id).then(|| id.to_owned())
}

struct PendingChat {
    target_key: String,
    packet: Vec<u8>,
    sent_at_ms: u64,
    retries: u8,
}

struct RateBucket {
    tokens: f64,
    last_ms: u64,
}

#[derive(Default)]
pub struct SessionChatQueue {
    pending: VecDeque<(String, PendingChat)>,
    seen: VecDeque<String>,
    rates: HashMap<String, RateBucket>,
}

impl SessionChatQueue {
    pub fn track_send(&mut self, target_key: &str, id: &str, packet: Vec<u8>, now_ms: u64) {
        let key = format!("{target_key}:{id}");
        if let Some((_, existing)) = self.pending.iter_mut().find(|(k, _)| k == &key) {
            existing.packet = packet;
            existing.sent_at_ms = now_ms;
            existing.retries = 0;
            return;
        }
        while self.pending.len() >= MAX_PENDING {
            self.pending.pop_front();
        }
        self.pending.push_back((
            key,
            PendingChat {
                target_key: target_key.to_owned(),
                packet,
                sent_at_ms: now_ms,
                retries: 0,
            },
        ));
    }

    pub fn ack(&mut self, target_key: &str, id: &str) {
        let key = format!("{target_key}:{id}");
        self.pending.retain(|(k, _)| k != &key);
    }

    pub fn drop_peer(&mut self, target_key: &str) {
        self.pending.retain(|(_, p)| p.target_key != target_key);
        self.rates.remove(target_key);
    }

    pub fn poll_retransmits(&mut self, now_ms: u64) -> Vec<(String, Vec<u8>)> {
        let mut due = Vec::new();
        let mut i = 0;
        while i < self.pending.len() {
            let expired = {
                let entry = &mut self.pending[i].1;
                if now_ms.saturating_sub(entry.sent_at_ms) < RETRANSMIT_MS {
                    false
                } else if entry.retries >= MAX_RETRIES {
                    true
                } else {
                    entry.retries += 1;
                    entry.sent_at_ms = now_ms;
                    due.push((entry.target_key.clone(), entry.packet.clone()));
                    false
                }
            };
            if expired {
                self.pending.remove(i);
            } else {
                i += 1;
            }
        }
        due
    }

    pub fn is_duplicate(&self, peer_key: &str, id: &str) -> bool {
        let key = format!("{peer_key}:{id}");
        self.seen.iter().any(|s| s == &key)
    }

    pub fn mark_seen(&mut self, peer_key: &str, id: &str) {
        let key = format!("{peer_key}:{id}");
        if self.seen.iter().any(|s| s == &key) {
            return;
        }
        while self.seen.len() >= MAX_SEEN {
            self.seen.pop_front();
        }
        self.seen.push_back(key);
    }

    pub fn allow_inbound(&mut self, peer_key: &str, now_ms: u64) -> bool {
        let bucket = self.rates.entry(peer_key.to_owned()).or_insert(RateBucket {
            tokens: RATE_BURST,
            last_ms: now_ms,
        });
        let elapsed_sec = now_ms.saturating_sub(bucket.last_ms) as f64 / 1000.0;
        bucket.tokens = (bucket.tokens + elapsed_sec * RATE_REFILL_PER_SEC).min(RATE_BURST);
        bucket.last_ms = now_ms;
        if bucket.tokens < 1.0 {
            return false;
        }
        bucket.tokens -= 1.0;
        true
    }

    pub fn clear(&mut self) {
        self.pending.clear();
        self.seen.clear();
        self.rates.clear();
    }
}

#[derive(Default)]
pub struct ChatLog {
    pub seq: u64,
    pub messages: VecDeque<ChatMessage>,
}

impl ChatLog {
    pub fn push(&mut self, msg: ChatMessage) -> u64 {
        while self.messages.len() >= MAX_CHAT_HISTORY {
            self.messages.pop_front();
        }
        self.messages.push_back(msg);
        self.seq = self.seq.wrapping_add(1);
        self.seq
    }

    pub fn snapshot(&self) -> (u64, Vec<ChatMessage>) {
        (self.seq, self.messages.iter().cloned().collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_decodes_and_sanitizes_session_chat_packets() {
        let tag = [0x42u8; 16];
        let pkt = encode_chat_packet(
            &tag,
            &ChatWireMessage {
                id: "0123456789abcdef".into(),
                text: "  hello\u{202E}\tworld  ".into(),
                peer_id: Some(3),
                name: Some("Alice\n\u{200E}Bob".into()),
            },
        )
        .expect("valid packet");
        assert_eq!(pkt[16], TYPE_CHAT);
        let decoded = decode_chat_packet(&pkt[17..]).expect("decoded");
        assert_eq!(decoded.id, "0123456789abcdef");
        assert_eq!(decoded.text, "hello world");
        assert_eq!(decoded.peer_id, Some(3));
        assert_eq!(decoded.name.as_deref(), Some("Alice Bob"));

        let ack = encode_chat_ack(&tag, "0123456789abcdef").expect("ack");
        assert_eq!(ack[16], TYPE_CHAT_ACK);
        assert_eq!(
            decode_chat_ack(&ack[17..]).as_deref(),
            Some("0123456789abcdef")
        );

        assert!(
            encode_chat_packet(
                &tag,
                &ChatWireMessage {
                    id: "bad-id".into(),
                    text: "hi".into(),
                    peer_id: None,
                    name: None,
                }
            )
            .is_none()
        );
        assert!(decode_chat_ack(b"short").is_none());
    }
}
