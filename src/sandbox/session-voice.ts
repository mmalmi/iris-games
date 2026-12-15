export const TYPE_VOICE = 19
export const VOICE_HEADER_BYTES = 10
export const MAX_VOICE_BYTES = 600

const MAX_RATE_PEERS = 64
const RATE_BURST = 25
const RATE_REFILL_PER_SEC = 75

export interface SessionVoicePacket {
  peerId: number
  seq: number
  timestampMs: number
  bytes: Uint8Array
}

/**
 * Encode an ephemeral, unsigned FIPS voice frame:
 * [16B roomTag][1B TYPE_VOICE=19][2B peerId LE][4B seq LE][4B timestampMs LE][1..600B Opus]
 */
export function encodeVoicePacket(
  tag: Uint8Array,
  peerId: number,
  seq: number,
  timestampMs: number,
  bytes: Uint8Array,
): Uint8Array | null {
  if (
    !bytes ||
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_VOICE_BYTES ||
    !Number.isInteger(peerId) ||
    peerId < 0 ||
    peerId > 0xffff
  ) {
    return null
  }
  const out = new Uint8Array(17 + VOICE_HEADER_BYTES + bytes.byteLength)
  out.set(tag, 0)
  out[16] = TYPE_VOICE
  const view = new DataView(out.buffer, out.byteOffset + 17, VOICE_HEADER_BYTES)
  view.setUint16(0, peerId & 0xffff, true)
  view.setUint32(2, seq >>> 0, true)
  view.setUint32(6, timestampMs >>> 0, true)
  out.set(bytes, 17 + VOICE_HEADER_BYTES)
  return out
}

export function decodeVoicePacket(body: Uint8Array): SessionVoicePacket | null {
  if (!body || body.byteLength <= VOICE_HEADER_BYTES) return null
  const audioLen = body.byteLength - VOICE_HEADER_BYTES
  if (audioLen > MAX_VOICE_BYTES) return null
  const view = new DataView(body.buffer, body.byteOffset, VOICE_HEADER_BYTES)
  const peerId = view.getUint16(0, true)
  const seq = view.getUint32(2, true)
  const timestampMs = view.getUint32(6, true)
  return {
    peerId,
    seq,
    timestampMs,
    bytes: body.slice(VOICE_HEADER_BYTES),
  }
}

interface VoiceRateBucket {
  tokens: number
  lastMs: number
}

/**
 * Bounded per-peer token bucket preventing inbound voice floods on host relay or clients.
 */
export class VoiceRateLimiter {
  private readonly buckets = new Map<string, VoiceRateBucket>()

  allow(key: string, nowMs: number): boolean {
    let bucket = this.buckets.get(key)
    if (!bucket) {
      if (this.buckets.size >= MAX_RATE_PEERS) {
        const oldest = this.buckets.keys().next().value
        if (oldest !== undefined) this.buckets.delete(oldest)
      }
      bucket = { tokens: RATE_BURST, lastMs: nowMs }
      this.buckets.set(key, bucket)
    } else {
      const elapsedSec = Math.max(0, (nowMs - bucket.lastMs) / 1000)
      bucket.tokens = Math.min(RATE_BURST, bucket.tokens + elapsedSec * RATE_REFILL_PER_SEC)
      bucket.lastMs = nowMs
    }
    if (bucket.tokens < 1) return false
    bucket.tokens -= 1
    return true
  }

  drop(key: string) {
    this.buckets.delete(key)
  }

  clear() {
    this.buckets.clear()
  }
}
