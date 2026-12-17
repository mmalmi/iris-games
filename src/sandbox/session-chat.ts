import { bytesToHex, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'

export const TYPE_CHAT = 17
export const TYPE_CHAT_ACK = 18

export const MAX_CHAT_TEXT = 240
export const MAX_CHAT_NAME = 32
export const MAX_CHAT_PACKET_BYTES = 1150
export const MAX_CHAT_HISTORY = 80

const CHAT_ID_RE = /^[0-9a-f]{12,32}$/
const RETRANSMIT_MS = 350
const MAX_RETRIES = 8
const MAX_PENDING = 128
const MAX_SEEN = 512
const RATE_BURST = 10
const RATE_REFILL_PER_SEC = 3

const decoder = new TextDecoder()

export interface SessionChatMessage {
  id: string
  peerId: number
  pubkey?: string
  isHost?: boolean
  name: string
  text: string
  mine: boolean
  undelivered?: boolean
  createdAt: number
}

/**
 * Unsigned FIPS-only chat datagram payload.
 * Never carries a Nostr event or signature so messages stay deniable
 * and cannot be republished to Nostr relays.
 */
export interface ChatWireMessage {
  id: string
  text: string
  peerId?: number
  name?: string
}

export function sanitizeChatText(value: unknown): string {
  if (typeof value !== 'string') return ''
  return Array.from(
    value
      .replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .slice(0, MAX_CHAT_TEXT)
    .join('')
}

export function sanitizeChatName(value: unknown): string {
  if (typeof value !== 'string') return ''
  return Array.from(
    value
      .replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .slice(0, MAX_CHAT_NAME)
    .join('')
}

export function randomChatId(): string {
  return bytesToHex(randomBytes(8))
}

function wrapRaw(tag: Uint8Array, type: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(17 + body.byteLength)
  out.set(tag, 0)
  out[16] = type
  out.set(body, 17)
  return out
}

export function encodeChatPacket(tag: Uint8Array, msg: ChatWireMessage): Uint8Array | null {
  if (!CHAT_ID_RE.test(msg.id)) return null
  const text = sanitizeChatText(msg.text)
  if (!text) return null
  const name = msg.name !== undefined ? sanitizeChatName(msg.name) : ''
  const payload: ChatWireMessage = {
    id: msg.id,
    text,
    ...(msg.peerId !== undefined && Number.isInteger(msg.peerId) && msg.peerId >= 0 && msg.peerId <= 0xffff
      ? { peerId: msg.peerId }
      : {}),
    ...(name ? { name } : {}),
  }
  const body = utf8ToBytes(JSON.stringify(payload))
  if (body.byteLength > MAX_CHAT_PACKET_BYTES) return null
  return wrapRaw(tag, TYPE_CHAT, body)
}

export function decodeChatPacket(body: Uint8Array): ChatWireMessage | null {
  if (!body || body.byteLength === 0 || body.byteLength > MAX_CHAT_PACKET_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(decoder.decode(body))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const raw = parsed as Record<string, unknown>
  if (typeof raw.id !== 'string' || !CHAT_ID_RE.test(raw.id)) return null
  const text = sanitizeChatText(raw.text)
  if (!text) return null
  let peerId: number | undefined
  if (raw.peerId !== undefined) {
    if (typeof raw.peerId !== 'number' || !Number.isInteger(raw.peerId) || raw.peerId < 0 || raw.peerId > 0xffff) {
      return null
    }
    peerId = raw.peerId
  }
  const name = raw.name !== undefined ? sanitizeChatName(raw.name) : ''
  return {
    id: raw.id,
    text,
    ...(peerId !== undefined ? { peerId } : {}),
    ...(name ? { name } : {}),
  }
}

export function encodeChatAck(tag: Uint8Array, id: string): Uint8Array | null {
  if (!CHAT_ID_RE.test(id)) return null
  return wrapRaw(tag, TYPE_CHAT_ACK, utf8ToBytes(id))
}

export function decodeChatAck(body: Uint8Array): string | null {
  if (!body || body.byteLength < 12 || body.byteLength > 32) return null
  const id = decoder.decode(body)
  return CHAT_ID_RE.test(id) ? id : null
}

interface PendingChat {
  targetAddr: string
  id: string
  packet: Uint8Array
  sentAt: number
  retries: number
}

interface LocalDeliveryState {
  remaining: number
  acked: boolean
}

interface RateBucket {
  tokens: number
  lastMs: number
}

/**
 * Lightweight reliable delivery + deduplication + per-peer rate limiter
 * for unsigned session chat datagrams over FIPS.
 */
export class SessionChatQueue {
  private pending = new Map<string, PendingChat>()
  private localDeliveries = new Map<string, LocalDeliveryState>()
  private seen = new Set<string>()
  private rates = new Map<string, RateBucket>()

  trackLocal(id: string, targetCount: number) {
    if (targetCount <= 0) return
    if (!this.localDeliveries.has(id) && this.localDeliveries.size >= MAX_PENDING) {
      const oldest = this.localDeliveries.keys().next().value
      if (oldest !== undefined) this.localDeliveries.delete(oldest)
    }
    this.localDeliveries.set(id, { remaining: targetCount, acked: false })
  }

  trackSend(targetAddr: string, id: string, packet: Uint8Array, now: number) {
    const key = `${targetAddr}:${id}`
    if (!this.pending.has(key) && this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value
      if (oldest !== undefined) this.pending.delete(oldest)
    }
    this.pending.set(key, { targetAddr, id, packet, sentAt: now, retries: 0 })
  }

  onAck(fromAddr: string, id: string) {
    if (!this.pending.delete(`${fromAddr}:${id}`)) return
    const local = this.localDeliveries.get(id)
    if (local) {
      local.acked = true
      this.localDeliveries.delete(id)
    }
  }

  pollRetransmits(
    now: number,
    send: (addr: string, packet: Uint8Array) => void,
    onUndelivered?: (id: string) => void,
  ) {
    if (this.pending.size === 0) return
    for (const [key, item] of this.pending) {
      if (now - item.sentAt < RETRANSMIT_MS) continue
      if (item.retries >= MAX_RETRIES) {
        this.pending.delete(key)
        const local = this.localDeliveries.get(item.id)
        if (local) {
          local.remaining--
          if (local.remaining <= 0) {
            this.localDeliveries.delete(item.id)
            if (!local.acked) onUndelivered?.(item.id)
          }
        }
        continue
      }
      item.sentAt = now
      item.retries++
      send(item.targetAddr, item.packet)
    }
  }

  hasSeen(scope: string, id: string): boolean {
    return this.seen.has(`${scope}:${id}`)
  }

  markSeen(scope: string, id: string): boolean {
    const key = `${scope}:${id}`
    if (this.seen.has(key)) return false
    if (this.seen.size >= MAX_SEEN) {
      const oldest = this.seen.keys().next().value
      if (oldest !== undefined) this.seen.delete(oldest)
    }
    this.seen.add(key)
    return true
  }

  allowInbound(fromAddr: string, now: number): boolean {
    let bucket = this.rates.get(fromAddr)
    if (!bucket) {
      if (this.rates.size >= 64) {
        const oldest = this.rates.keys().next().value
        if (oldest !== undefined) this.rates.delete(oldest)
      }
      bucket = { tokens: RATE_BURST, lastMs: now }
      this.rates.set(fromAddr, bucket)
    } else {
      const elapsedSec = Math.max(0, (now - bucket.lastMs) / 1000)
      bucket.tokens = Math.min(RATE_BURST, bucket.tokens + elapsedSec * RATE_REFILL_PER_SEC)
      bucket.lastMs = now
    }
    if (bucket.tokens < 1) return false
    bucket.tokens -= 1
    return true
  }

  dropPeer(addr: string, onUndelivered?: (id: string) => void) {
    const prefix = addr + ':'
    for (const [key, item] of this.pending) {
      if (key.startsWith(prefix)) {
        this.pending.delete(key)
        const local = this.localDeliveries.get(item.id)
        if (local) {
          local.remaining--
          if (local.remaining <= 0) {
            this.localDeliveries.delete(item.id)
            if (!local.acked) onUndelivered?.(item.id)
          }
        }
      }
    }
    for (const key of this.rates.keys()) {
      if (key === addr || key.startsWith(prefix)) this.rates.delete(key)
    }
  }

  clear() {
    this.pending.clear()
    this.localDeliveries.clear()
    this.seen.clear()
    this.rates.clear()
  }
}
