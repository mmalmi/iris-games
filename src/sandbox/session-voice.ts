import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import type { OriginCommitMessage } from '@iris/calls/crypto'
import { TRACK_AUDIO } from '@iris/calls/protocolV4'

export const TYPE_VOICE = 19
export const TYPE_PEER_DIRECTORY = 20
export const SESSION_VOICE_PORT = 39515
export const VOICE_HEADER_BYTES = 10
export const MAX_VOICE_BYTES = 600
export const PEER_DIRECTORY_MAX_ENTRIES = 24
export const PEER_DIRECTORY_ENTRY_BYTES = 34

const MAX_RATE_PEERS = 64
const RATE_BURST = 25
const RATE_REFILL_PER_SEC = 75

// Compact binary control framing on SESSION_VOICE_PORT:
// [4B "IV01"][8B voiceRoomTag][1B ctrlType][body...]
export const VOICE_CTRL_MAGIC = Uint8Array.from([0x49, 0x56, 0x30, 0x31]) // "IV01"
export const VOICE_CTRL_HEADER_BYTES = 13

// Multi-speaker encrypted IC04 bundle framing on SESSION_VOICE_PORT (helper -> listener):
// [4B "IB01"][1B count (2..8)][N * (2B len BE + raw IC04 datagram)]
export const VOICE_BUNDLE_MAGIC = Uint8Array.from([0x49, 0x42, 0x30, 0x31]) // "IB01"
export const MAX_VOICE_BUNDLE_BYTES = 1150
export const MAX_VOICE_BUNDLE_FRAMES = 8

export const CTRL_CAP = 1
export const CTRL_SENDER_KEY = 2
export const CTRL_KEY_ACK = 3
export const CTRL_KEY_REQ = 4
export const CTRL_SUB = 5
export const CTRL_FWD_SUB = 6
export const CTRL_FWD_DEMAND = 7
export const CTRL_ORIGIN_COMMIT = 8
export const CTRL_LEAVE = 9
export const CTRL_KEY_RELAY = 10
export const CTRL_HELPER_PING = 11
export const CTRL_HELPER_PONG = 12

export const CAP_FLAG_DIRECT = 0x01
export const CAP_FLAG_MOBILE = 0x02
export const CAP_FLAG_BACKGROUND = 0x04
export const CAP_FLAG_LISTEN = 0x08
export const CAP_FLAG_BUNDLE = 0x10
export const CAP_FLAG_REPLY = 0x20

export interface SessionVoicePacket {
  peerId: number
  seq: number
  timestampMs: number
  bytes: Uint8Array
}

export interface PeerDirectoryEntry {
  peerId: number
  addr: string // 64-char lowercase x-only FIPS pubkey hex
}

export interface PeerDirectoryPacket {
  remove: boolean
  entries: PeerDirectoryEntry[]
}

export type VoiceControlMessage =
  | {
      type: typeof CTRL_CAP
      direct: boolean
      mobile: boolean
      background: boolean
      listen: boolean
      bundle?: boolean
      reply?: boolean
      uplinkKbps: number
      maxFanout: number
      rttMs: number
      peerId: number
    }
  | { type: typeof CTRL_SENDER_KEY; epoch: number; wrapped: Uint8Array }
  | { type: typeof CTRL_KEY_ACK; epoch: number }
  | { type: typeof CTRL_KEY_REQ; epoch: number }
  | { type: typeof CTRL_SUB; wantAudio: boolean }
  | { type: typeof CTRL_FWD_SUB; senderTags: number[] }
  | { type: typeof CTRL_FWD_DEMAND; senderTag: number; wantAudio: boolean }
  | { type: typeof CTRL_ORIGIN_COMMIT; commit: OriginCommitMessage }
  | { type: typeof CTRL_LEAVE }
  | { type: typeof CTRL_KEY_RELAY; peerXOnly: Uint8Array; epoch: number; wrapped: Uint8Array }
  | { type: typeof CTRL_HELPER_PING; seq: number }
  | { type: typeof CTRL_HELPER_PONG; seq: number }

/**
 * Encode an ephemeral, unsigned FIPS voice frame (legacy wire vector / parity):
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

function normalizeXOnlyHex(addr: string): string | null {
  const clean = addr.trim().toLowerCase()
  if (/^[0-9a-f]{64}$/.test(clean)) return clean
  if (/^(02|03)[0-9a-f]{64}$/.test(clean)) return clean.slice(2)
  return null
}

/**
 * Encode peer directory chunks for game port 39514:
 * [16B roomTag][1B TYPE_PEER_DIRECTORY=20][1B flags (0=upsert, 1=remove)][N * (2B peerId LE + 32B xOnly)]
 * Chunked to <= 24 entries per datagram (<= 834B) to stay safely within FIPS MTU.
 */
export function encodePeerDirectory(
  tag: Uint8Array,
  entries: readonly PeerDirectoryEntry[],
  remove = false,
): Uint8Array[] {
  if (tag.byteLength !== 16 || entries.length === 0) return []
  const valid: Array<{ peerId: number; xOnly: Uint8Array }> = []
  for (const entry of entries) {
    if (!Number.isInteger(entry.peerId) || entry.peerId < 0 || entry.peerId > 0xffff) continue
    const norm = normalizeXOnlyHex(entry.addr)
    if (!norm) continue
    valid.push({ peerId: entry.peerId, xOnly: hexToBytes(norm) })
  }
  if (valid.length === 0) return []
  const packets: Uint8Array[] = []
  for (let i = 0; i < valid.length; i += PEER_DIRECTORY_MAX_ENTRIES) {
    const slice = valid.slice(i, i + PEER_DIRECTORY_MAX_ENTRIES)
    const out = new Uint8Array(18 + slice.length * PEER_DIRECTORY_ENTRY_BYTES)
    out.set(tag, 0)
    out[16] = TYPE_PEER_DIRECTORY
    out[17] = remove ? 1 : 0
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
    let off = 18
    for (const item of slice) {
      view.setUint16(off, item.peerId & 0xffff, true)
      out.set(item.xOnly, off + 2)
      off += PEER_DIRECTORY_ENTRY_BYTES
    }
    packets.push(out)
  }
  return packets
}

export function decodePeerDirectory(body: Uint8Array): PeerDirectoryPacket | null {
  if (!body || body.byteLength < 1 + PEER_DIRECTORY_ENTRY_BYTES) return null
  const flags = body[0]
  if (flags !== 0 && flags !== 1) return null
  const rem = body.byteLength - 1
  if (rem % PEER_DIRECTORY_ENTRY_BYTES !== 0) return null
  const count = rem / PEER_DIRECTORY_ENTRY_BYTES
  if (count === 0 || count > PEER_DIRECTORY_MAX_ENTRIES) return null
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
  const entries: PeerDirectoryEntry[] = []
  let off = 1
  for (let i = 0; i < count; i++) {
    const peerId = view.getUint16(off, true)
    const addr = bytesToHex(body.subarray(off + 2, off + PEER_DIRECTORY_ENTRY_BYTES))
    entries.push({ peerId, addr })
    off += PEER_DIRECTORY_ENTRY_BYTES
  }
  return { remove: flags === 1, entries }
}

export function isVoiceBundlePacket(packet: Uint8Array): boolean {
  return (
    packet.byteLength >= 7 &&
    packet[0] === 0x49 &&
    packet[1] === 0x42 &&
    packet[2] === 0x30 &&
    packet[3] === 0x31
  )
}

/** True for sheddable voice audio packets (`IC04` single frame or `IB01` multi-speaker bundle). */
export function isVoiceMediaPacket(packet: Uint8Array): boolean {
  if (packet.byteLength < 5) return false
  // "IC04" or "IB01"
  if (packet[0] !== 0x49) return false
  return (
    (packet[1] === 0x43 && packet[2] === 0x30 && packet[3] === 0x34) ||
    (packet[1] === 0x42 && packet[2] === 0x30 && packet[3] === 0x31)
  )
}

/**
 * Pack 2..8 intact encrypted IC04 datagrams from different speakers into one MTU-safe `IB01` datagram.
 * Helper remains 100% blind (zero re-encryption); receivers unpack and verify SFrame + BIP-340 normally.
 */
export function encodeVoiceBundle(frames: readonly Uint8Array[]): Uint8Array | null {
  if (frames.length < 2 || frames.length > MAX_VOICE_BUNDLE_FRAMES) return null
  let total = 5
  for (const f of frames) {
    if (f.byteLength === 0 || f.byteLength > 0xffff) return null
    total += 2 + f.byteLength
  }
  if (total > MAX_VOICE_BUNDLE_BYTES) return null
  const out = new Uint8Array(total)
  out.set(VOICE_BUNDLE_MAGIC, 0)
  out[4] = frames.length
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  let off = 5
  for (const f of frames) {
    view.setUint16(off, f.byteLength, false)
    off += 2
    out.set(f, off)
    off += f.byteLength
  }
  return out
}

export function decodeVoiceBundle(packet: Uint8Array): Uint8Array[] | null {
  if (!isVoiceBundlePacket(packet) || packet.byteLength > MAX_VOICE_BUNDLE_BYTES) return null
  const count = packet[4]
  if (count < 2 || count > MAX_VOICE_BUNDLE_FRAMES) return null
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)
  const out: Uint8Array[] = []
  let off = 5
  for (let i = 0; i < count; i++) {
    if (off + 2 > packet.byteLength) return null
    const len = view.getUint16(off, false)
    off += 2
    if (len === 0 || off + len > packet.byteLength) return null
    out.push(packet.subarray(off, off + len))
    off += len
  }
  if (off !== packet.byteLength) return null
  return out
}

export function isVoiceControlPacket(packet: Uint8Array): boolean {
  return (
    packet.byteLength >= VOICE_CTRL_HEADER_BYTES &&
    packet[0] === 0x49 &&
    packet[1] === 0x56 &&
    packet[2] === 0x30 &&
    packet[3] === 0x31
  )
}

function allocVoiceCtrl(roomTag8: Uint8Array, ctrlType: number, bodyLen: number): Uint8Array {
  const out = new Uint8Array(VOICE_CTRL_HEADER_BYTES + bodyLen)
  out.set(VOICE_CTRL_MAGIC, 0)
  out.set(roomTag8, 4)
  out[12] = ctrlType & 0xff
  return out
}

export function encodeVoiceControl(roomTag8: Uint8Array, msg: VoiceControlMessage): Uint8Array | null {
  if (roomTag8.byteLength !== 8) return null
  switch (msg.type) {
    case CTRL_CAP: {
      const out = allocVoiceCtrl(roomTag8, CTRL_CAP, 8)
      const view = new DataView(out.buffer, out.byteOffset + VOICE_CTRL_HEADER_BYTES, 8)
      const flags =
        (msg.direct ? CAP_FLAG_DIRECT : 0) |
        (msg.mobile ? CAP_FLAG_MOBILE : 0) |
        (msg.background ? CAP_FLAG_BACKGROUND : 0) |
        (msg.listen ? CAP_FLAG_LISTEN : 0) |
        (msg.bundle ? CAP_FLAG_BUNDLE : 0) |
        (msg.reply ? CAP_FLAG_REPLY : 0)
      view.setUint8(0, flags)
      view.setUint16(1, Math.max(0, Math.min(0xffff, Math.round(msg.uplinkKbps))), false)
      view.setUint8(3, Math.max(0, Math.min(0xff, Math.floor(msg.maxFanout))))
      view.setUint16(4, Math.max(0, Math.min(0xffff, Math.round(msg.rttMs))), false)
      view.setUint16(6, msg.peerId & 0xffff, true)
      return out
    }
    case CTRL_SENDER_KEY: {
      if (msg.epoch < 1 || msg.epoch > 0xffff || msg.wrapped.byteLength !== 48) return null
      const out = allocVoiceCtrl(roomTag8, CTRL_SENDER_KEY, 50)
      const view = new DataView(out.buffer, out.byteOffset + VOICE_CTRL_HEADER_BYTES, 2)
      view.setUint16(0, msg.epoch, false)
      out.set(msg.wrapped, VOICE_CTRL_HEADER_BYTES + 2)
      return out
    }
    case CTRL_KEY_ACK:
    case CTRL_KEY_REQ: {
      if (msg.epoch < 0 || msg.epoch > 0xffff) return null
      const out = allocVoiceCtrl(roomTag8, msg.type, 2)
      new DataView(out.buffer, out.byteOffset + VOICE_CTRL_HEADER_BYTES, 2).setUint16(0, msg.epoch, false)
      return out
    }
    case CTRL_SUB: {
      const out = allocVoiceCtrl(roomTag8, CTRL_SUB, 1)
      out[VOICE_CTRL_HEADER_BYTES] = msg.wantAudio ? 1 : 0
      return out
    }
    case CTRL_FWD_SUB: {
      const count = Math.min(64, msg.senderTags.length)
      const out = allocVoiceCtrl(roomTag8, CTRL_FWD_SUB, 1 + count * 4)
      out[VOICE_CTRL_HEADER_BYTES] = count
      const view = new DataView(out.buffer, out.byteOffset + VOICE_CTRL_HEADER_BYTES + 1, count * 4)
      for (let i = 0; i < count; i++) {
        view.setUint32(i * 4, msg.senderTags[i] >>> 0, false)
      }
      return out
    }
    case CTRL_FWD_DEMAND: {
      const out = allocVoiceCtrl(roomTag8, CTRL_FWD_DEMAND, 5)
      const view = new DataView(out.buffer, out.byteOffset + VOICE_CTRL_HEADER_BYTES, 5)
      view.setUint32(0, msg.senderTag >>> 0, false)
      view.setUint8(4, msg.wantAudio ? 1 : 0)
      return out
    }
    case CTRL_ORIGIN_COMMIT: {
      const { commit } = msg
      if (!commit.entries.length || commit.entries.length > 32) return null
      if (!/^[0-9a-f]{128}$/.test(commit.sigHex)) return null
      const epoch = commit.entries[0].keyEpoch
      if (epoch < 1 || epoch > 0xffff) return null
      for (const e of commit.entries) {
        if (e.trackId !== TRACK_AUDIO || e.keyEpoch !== epoch || !/^[0-9a-f]{32}$/.test(e.hashHex)) {
          return null
        }
      }
      const bodyLen = 4 + 2 + 1 + 64 + commit.entries.length * 20
      const out = allocVoiceCtrl(roomTag8, CTRL_ORIGIN_COMMIT, bodyLen)
      const base = VOICE_CTRL_HEADER_BYTES
      const view = new DataView(out.buffer, out.byteOffset + base, bodyLen)
      view.setUint32(0, commit.senderTag >>> 0, false)
      view.setUint16(4, epoch, false)
      view.setUint8(6, commit.entries.length)
      out.set(hexToBytes(commit.sigHex), base + 7)
      let off = 71
      for (const e of commit.entries) {
        view.setUint32(off, e.seq >>> 0, false)
        out.set(hexToBytes(e.hashHex), base + off + 4)
        off += 20
      }
      return out
    }
    case CTRL_LEAVE:
      return allocVoiceCtrl(roomTag8, CTRL_LEAVE, 0)
    case CTRL_HELPER_PING:
    case CTRL_HELPER_PONG: {
      const out = allocVoiceCtrl(roomTag8, msg.type, 4)
      new DataView(out.buffer, out.byteOffset + VOICE_CTRL_HEADER_BYTES, 4).setUint32(0, msg.seq >>> 0, false)
      return out
    }
    case CTRL_KEY_RELAY: {
      if (
        msg.peerXOnly.byteLength !== 32 ||
        msg.epoch < 1 ||
        msg.epoch > 0xffff ||
        msg.wrapped.byteLength !== 48
      ) {
        return null
      }
      const out = allocVoiceCtrl(roomTag8, CTRL_KEY_RELAY, 82)
      out.set(msg.peerXOnly, VOICE_CTRL_HEADER_BYTES)
      new DataView(out.buffer, out.byteOffset + VOICE_CTRL_HEADER_BYTES + 32, 2).setUint16(
        0,
        msg.epoch,
        false,
      )
      out.set(msg.wrapped, VOICE_CTRL_HEADER_BYTES + 34)
      return out
    }
  }
}

export function decodeVoiceControl(
  packet: Uint8Array,
  expectedRoomTag8: Uint8Array,
): VoiceControlMessage | null {
  if (!isVoiceControlPacket(packet) || expectedRoomTag8.byteLength !== 8) return null
  for (let i = 0; i < 8; i++) {
    if (packet[4 + i] !== expectedRoomTag8[i]) return null
  }
  const type = packet[12]
  const body = packet.subarray(VOICE_CTRL_HEADER_BYTES)
  switch (type) {
    case CTRL_CAP: {
      if (body.byteLength !== 8) return null
      const view = new DataView(body.buffer, body.byteOffset, 8)
      const flags = view.getUint8(0)
      return {
        type: CTRL_CAP,
        direct: (flags & CAP_FLAG_DIRECT) !== 0,
        mobile: (flags & CAP_FLAG_MOBILE) !== 0,
        background: (flags & CAP_FLAG_BACKGROUND) !== 0,
        listen: (flags & CAP_FLAG_LISTEN) !== 0,
        bundle: (flags & CAP_FLAG_BUNDLE) !== 0,
        ...(flags & CAP_FLAG_REPLY ? { reply: true } : {}),
        uplinkKbps: view.getUint16(1, false),
        maxFanout: view.getUint8(3),
        rttMs: view.getUint16(4, false),
        peerId: view.getUint16(6, true),
      }
    }
    case CTRL_SENDER_KEY: {
      if (body.byteLength !== 50) return null
      const epoch = new DataView(body.buffer, body.byteOffset, 2).getUint16(0, false)
      if (epoch < 1) return null
      return { type: CTRL_SENDER_KEY, epoch, wrapped: body.slice(2, 50) }
    }
    case CTRL_KEY_ACK:
    case CTRL_KEY_REQ: {
      if (body.byteLength !== 2) return null
      const epoch = new DataView(body.buffer, body.byteOffset, 2).getUint16(0, false)
      return { type, epoch }
    }
    case CTRL_SUB: {
      if (body.byteLength !== 1) return null
      return { type: CTRL_SUB, wantAudio: body[0] !== 0 }
    }
    case CTRL_FWD_SUB: {
      if (body.byteLength < 1) return null
      const count = body[0]
      if (count > 64 || body.byteLength !== 1 + count * 4) return null
      const view = new DataView(body.buffer, body.byteOffset + 1, count * 4)
      const senderTags: number[] = []
      for (let i = 0; i < count; i++) senderTags.push(view.getUint32(i * 4, false))
      return { type: CTRL_FWD_SUB, senderTags }
    }
    case CTRL_FWD_DEMAND: {
      if (body.byteLength !== 5) return null
      const view = new DataView(body.buffer, body.byteOffset, 5)
      return {
        type: CTRL_FWD_DEMAND,
        senderTag: view.getUint32(0, false),
        wantAudio: view.getUint8(4) !== 0,
      }
    }
    case CTRL_ORIGIN_COMMIT: {
      if (body.byteLength < 71) return null
      const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
      const senderTag = view.getUint32(0, false)
      const keyEpoch = view.getUint16(4, false)
      const count = view.getUint8(6)
      if (keyEpoch < 1 || count === 0 || count > 32 || body.byteLength !== 71 + count * 20) {
        return null
      }
      const sigHex = bytesToHex(body.subarray(7, 71))
      const entries: OriginCommitMessage['entries'] = []
      let off = 71
      for (let i = 0; i < count; i++) {
        const seq = view.getUint32(off, false)
        const hashHex = bytesToHex(body.subarray(off + 4, off + 20))
        entries.push({ trackId: TRACK_AUDIO, keyEpoch, seq, hashHex })
        off += 20
      }
      return {
        type: CTRL_ORIGIN_COMMIT,
        commit: { senderTag, entries, sigHex },
      }
    }
    case CTRL_LEAVE:
      return body.byteLength === 0 ? { type: CTRL_LEAVE } : null
    case CTRL_HELPER_PING:
    case CTRL_HELPER_PONG: {
      if (body.byteLength !== 4) return null
      return {
        type,
        seq: new DataView(body.buffer, body.byteOffset, 4).getUint32(0, false),
      }
    }
    case CTRL_KEY_RELAY: {
      if (body.byteLength !== 82) return null
      const epoch = new DataView(body.buffer, body.byteOffset + 32, 2).getUint16(0, false)
      if (epoch < 1) return null
      return {
        type: CTRL_KEY_RELAY,
        peerXOnly: body.slice(0, 32),
        epoch,
        wrapped: body.slice(34, 82),
      }
    }
    default:
      return null
  }
}

interface VoiceRateBucket {
  tokens: number
  lastMs: number
}

/**
 * Bounded per-peer token bucket preventing inbound voice floods on helpers or clients.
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
