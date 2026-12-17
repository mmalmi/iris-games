//! Browser ReliableCodec framing. All state belongs to one admitted peer.
use super::MAX_MESSAGE;
use anyhow::{Result, ensure};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

pub(super) const DATA: u8 = 6;
pub(super) const FRAGMENT: u8 = 7;
pub(super) const ACK: u8 = 8;
const MTU: usize = 900;
const RETRY: Duration = Duration::from_millis(220);
const MAX_TRIES: u8 = 25;

#[derive(Default)]
pub(super) struct Codec {
    next_id: u32,
    pending: BTreeMap<(u32, u16), (Instant, u8, Vec<u8>)>,
    incoming: BTreeMap<u32, Assembly>,
    seen: BTreeMap<u32, Instant>,
}

type Accepted = ([u8; 6], Option<(u8, Vec<u8>)>);

struct Assembly {
    channel: u8,
    created: Instant,
    parts: Vec<Option<Vec<u8>>>,
}

pub(super) fn packet(tag: &[u8; 16], kind: u8, body: &[u8]) -> Vec<u8> {
    [tag.as_slice(), &[kind], body].concat()
}

fn word(buf: &[u8]) -> u32 {
    u32::from_le_bytes(buf[..4].try_into().unwrap())
}

pub(super) fn half(buf: &[u8]) -> u16 {
    u16::from_le_bytes([buf[0], buf[1]])
}

impl Codec {
    pub fn encode(
        &mut self,
        tag: &[u8; 16],
        reliable: bool,
        channel: u8,
        payload: &[u8],
    ) -> Result<Vec<Vec<u8>>> {
        ensure!(
            payload.len() <= MAX_MESSAGE,
            "Invalid outgoing game message."
        );
        if !reliable && payload.len() <= MTU {
            return Ok(vec![[tag.as_slice(), &[DATA, channel], payload].concat()]);
        }
        let total = payload.len().div_ceil(MTU).max(1) as u16;
        ensure!(
            self.pending.len() + total as usize <= 1024,
            "Too many pending multiplayer packets."
        );
        self.next_id = self.next_id.wrapping_add(1);
        let id = self.next_id;
        Ok((0..total)
            .map(|i| {
                let from = i as usize * MTU;
                let data = &payload[from..(from + MTU).min(payload.len())];
                let bytes = [
                    tag.as_slice(),
                    &[FRAGMENT],
                    &id.to_le_bytes(),
                    &[channel],
                    &i.to_le_bytes(),
                    &total.to_le_bytes(),
                    data,
                ]
                .concat();
                self.pending
                    .insert((id, i), (Instant::now(), 0, bytes.clone()));
                bytes
            })
            .collect())
    }

    pub fn ack(&mut self, body: &[u8]) {
        if body.len() == 6 {
            self.pending.remove(&(word(body), half(&body[4..])));
        }
    }

    // Only acknowledge well-formed fragments we retained, including duplicates.
    pub fn accept(&mut self, body: &[u8]) -> Option<Accepted> {
        if body.len() < 9 {
            return None;
        }
        let id = word(body);
        let channel = body[4];
        let index = half(&body[5..]) as usize;
        let total = half(&body[7..]) as usize;
        let data = &body[9..];
        if index >= total
            || total > MAX_MESSAGE.div_ceil(MTU)
            || data.len() > MTU
            || index * MTU + data.len() > MAX_MESSAGE
            || (index + 1 < total && data.len() != MTU)
        {
            return None;
        }
        let mut ack = [0; 6];
        ack[..4].copy_from_slice(&body[..4]);
        ack[4..].copy_from_slice(&body[5..7]);
        if self.seen.contains_key(&id) {
            return Some((ack, None));
        }
        if self.incoming.len() >= 128 && !self.incoming.contains_key(&id) {
            return None;
        }
        let assembly = self.incoming.entry(id).or_insert_with(|| Assembly {
            channel,
            created: Instant::now(),
            parts: vec![None; total],
        });
        if assembly.parts.len() != total || assembly.channel != channel {
            return None;
        }
        assembly.parts[index].get_or_insert_with(|| data.to_vec());
        if assembly.parts.iter().any(Option::is_none) {
            return Some((ack, None));
        }
        if self.seen.len() >= 8192 {
            self.seen.pop_first();
        }
        self.seen.insert(id, Instant::now());
        let parts = self.incoming.remove(&id)?.parts;
        Some((
            ack,
            Some((channel, parts.into_iter().flatten().flatten().collect())),
        ))
    }

    pub fn poll(&mut self) -> Vec<Vec<u8>> {
        self.seen
            .retain(|_, when| when.elapsed() < Duration::from_secs(30));
        self.incoming
            .retain(|_, a| a.created.elapsed() < Duration::from_secs(12));
        let mut retries = Vec::new();
        self.pending.retain(|_, (when, attempts, packet)| {
            if when.elapsed() < RETRY {
                return true;
            }
            if *attempts >= MAX_TRIES {
                return false;
            }
            *when = Instant::now();
            *attempts += 1;
            retries.push(packet.clone());
            true
        });
        retries
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_out_of_order_fragments_are_delivered_once() {
        let mut sender = Codec::default();
        let mut receiver = Codec::default();
        let payload = vec![37; MAX_MESSAGE];
        let chunks = sender.encode(&[4; 16], true, 7, &payload).unwrap();
        assert_eq!(chunks[0][16..26], [7, 1, 0, 0, 0, 7, 0, 0, 73, 0]);
        for chunk in chunks.iter().rev() {
            let (ack, msg) = receiver.accept(&chunk[17..]).unwrap();
            sender.ack(&ack);
            assert!(receiver.accept(&chunk[17..]).unwrap().1.is_none());
            if chunk[22] == 0 {
                assert_eq!(msg, Some((7, payload.clone())));
            } else {
                assert!(msg.is_none());
            }
        }
        assert!(sender.pending.is_empty());
        assert!(receiver.accept(&[0; 9]).is_none());
        let mut malformed = chunks.last().unwrap().clone();
        malformed.extend_from_slice(&[0; 1]);
        assert!(receiver.accept(&malformed[17..]).is_none());
    }

    #[test]
    fn expired_reliable_fragments_prune_without_failing_peer() {
        let mut sender = Codec::default();
        let chunks = sender.encode(&[9; 16], true, 1, b"hello").unwrap();
        assert_eq!(chunks.len(), 1);
        let expired = Instant::now() - RETRY - Duration::from_millis(50);
        for (when, attempts, _) in sender.pending.values_mut() {
            *when = expired;
            *attempts = MAX_TRIES;
        }
        let retries = sender.poll();
        assert!(retries.is_empty());
        assert!(sender.pending.is_empty());
    }

    #[test]
    fn receiver_handles_high_concurrency_fragment_bursts_like_web() {
        let mut sender = Codec::default();
        let mut receiver = Codec::default();
        let tag = [5u8; 16];
        let payload = vec![0x42u8; MTU + 64];
        let mut second_halves = Vec::new();
        for i in 0..32u8 {
            let chunks = sender.encode(&tag, true, i, &payload).unwrap();
            assert_eq!(chunks.len(), 2);
            // Deliver only the first fragment of 32 concurrent messages (> old cap of 16).
            let (_, completed) = receiver.accept(&chunks[0][17..]).unwrap();
            assert!(completed.is_none());
            second_halves.push((i, chunks[1].clone()));
        }
        assert_eq!(receiver.incoming.len(), 32);
        for (channel, chunk) in second_halves {
            let (_, completed) = receiver.accept(&chunk[17..]).unwrap();
            assert_eq!(completed, Some((channel, payload.clone())));
        }
        assert!(receiver.incoming.is_empty());
    }
}
