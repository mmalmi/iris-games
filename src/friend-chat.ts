import { writable } from 'svelte/store'
import type { Event } from 'nostr-tools/pure'
import { parsePathRoute } from './haps-address.ts'
import { directoryRelays, fipsSeeds } from './relays.ts'
import { subscribePublicNostr } from './nostr-bus.ts'
import {
  GAMES_ORIGIN,
  PRESENCE_D_TAG,
  PRESENCE_KIND,
  createPresenceController,
  isFipsPeer,
  parsePresenceEvents,
  resolveBrowserSigner,
  type FriendPresence,
  type PresenceController,
  type PresenceGame,
} from './presence.ts'
import { MessageRequests, recordRecentPlayers } from './message-requests.ts'
import { readGamesSettings, SETTINGS_STORAGE_KEY, type MessagePolicy } from './playtime.ts'
import { isHexPubkey } from './publisher-trust.ts'
import {
  closeNotificationsByTag,
  focusRegisteredDm,
  isAppInForeground,
  notifyBackgroundMessage,
} from './notifications.ts'
import { clearObservedFriendPeers, registerFriendPeerMatcher } from './p2p-policy.ts'

export const FRIEND_CHAT_PORT = 39521
export const DM_QUEUE_STORAGE_KEY = 'iris-games.dm-queue.v1'
export const MAX_DM_TEXT = 500
export const MAX_DM_PACKET_BYTES = 1280
export const MAX_MESSAGES_PER_THREAD = 80
export const MAX_THREADS = 64
const MAX_QUEUED_TOTAL = 40
const MAX_QUEUED_PER_FRIEND = 12
const QUEUE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_SEEN_IDS = 256
const RETRY_DELAYS_MS = [1200, 3000]
const DELIVERY_TIMEOUT_MS = 6500
const MSG_ID_RE = /^[0-9a-f]{12,32}$/

export type QueueStorageLike = Pick<Storage, 'getItem' | 'setItem'>

export interface FriendInvite {
  game: string
  url: string
}

export interface DirectMessage {
  id: string
  from: string
  to: string
  mine: boolean
  text: string
  invite?: FriendInvite
  createdAt: number
  status?: 'queued' | 'sending' | 'delivered' | 'failed'
}

export type FriendChatWire =
  | { v: 1; type: 'hello'; proof: Event }
  | { v: 1; type: 'msg'; id: string; text?: string; invite?: FriendInvite; proof?: Event }
  | { v: 1; type: 'ack'; id: string }
  | { v: 1; type: 'need_proof'; id: string }

export interface FriendChatSnapshot {
  viewer: string | null
  active: boolean
  connected: boolean
  localFipsPeer: string | null
  threads: ReadonlyMap<string, readonly DirectMessage[]>
  unread: ReadonlyMap<string, number>
  totalUnread: number
  friends: ReadonlySet<string>
  requests: readonly DirectMessage[]
  lastIncoming: DirectMessage | null
  presence: ReadonlyMap<string, FriendPresence>
  version: number
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function sanitizeDmText(value: unknown): string {
  if (typeof value !== 'string') return ''
  return Array.from(
    value
      .replace(/\r\n?/g, '\n')
      .replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, (ch) => (ch === '\n' ? '\n' : ''))
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  )
    .slice(0, MAX_DM_TEXT)
    .join('')
}

function cleanGameLabel(value: unknown): string {
  if (typeof value !== 'string') return ''
  return Array.from(
    value
      .replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .slice(0, 80)
    .join('')
}

export function sanitizeInvite(
  invite: unknown,
  extraOrigins: readonly string[] = [],
): FriendInvite | undefined {
  if (!invite || typeof invite !== 'object' || Array.isArray(invite)) return undefined
  const raw = invite as { game?: unknown; url?: unknown }
  const game = cleanGameLabel(raw.game)
  if (!game || typeof raw.url !== 'string' || raw.url.length === 0 || raw.url.length > 600) return undefined
  let parsed: URL
  try {
    parsed = new URL(raw.url)
  } catch {
    return undefined
  }
  if (parsed.username || parsed.password) return undefined
  const allowed = new Set<string>([GAMES_ORIGIN, ...extraOrigins])
  if (!allowed.has(parsed.origin)) return undefined
  const isLoopbackHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')
  if (parsed.protocol !== 'https:' && !isLoopbackHttp) return undefined
  if (parsed.pathname !== '/' && parsed.pathname !== '/index.html') {
    const pathRoute = parsePathRoute(parsed.pathname, parsed.search)
    if (!pathRoute || pathRoute.kind === 'invalid') return undefined
  }
  return { game, url: parsed.href }
}

function isWireEventShape(value: unknown): value is Event {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const e = value as Record<string, unknown>
  return (
    typeof e.id === 'string' &&
    typeof e.pubkey === 'string' &&
    typeof e.sig === 'string' &&
    typeof e.kind === 'number' &&
    typeof e.created_at === 'number' &&
    typeof e.content === 'string' &&
    Array.isArray(e.tags) && e.tags.every((tag) => Array.isArray(tag) && tag.every((item) => typeof item === 'string'))
  )
}

export function encodeWire(packet: FriendChatWire): Uint8Array {
  const bytes = encoder.encode(JSON.stringify(packet))
  if (bytes.byteLength > MAX_DM_PACKET_BYTES) {
    throw new Error('Direct message exceeds datagram size limit.')
  }
  return bytes
}

export function decodeWire(
  bytes: Uint8Array,
  extraOrigins: readonly string[] = [],
): FriendChatWire | null {
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_DM_PACKET_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(decoder.decode(bytes))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const data = parsed as Record<string, unknown>
  if (data.v !== 1 || typeof data.type !== 'string') return null

  if (data.type === 'hello') {
    if (!isWireEventShape(data.proof)) return null
    return { v: 1, type: 'hello', proof: data.proof }
  }
  if (data.type === 'ack' || data.type === 'need_proof') {
    if (typeof data.id !== 'string' || !MSG_ID_RE.test(data.id)) return null
    return { v: 1, type: data.type, id: data.id }
  }
  if (data.type === 'msg') {
    if (typeof data.id !== 'string' || !MSG_ID_RE.test(data.id)) return null
    const text = data.text === undefined ? '' : sanitizeDmText(data.text)
    const invite = data.invite === undefined ? undefined : sanitizeInvite(data.invite, extraOrigins)
    if (!text && !invite) return null
    const proof = data.proof
    if (proof !== undefined && !isWireEventShape(proof)) return null
    return {
      v: 1,
      type: 'msg',
      id: data.id,
      ...(text ? { text } : {}),
      ...(invite ? { invite } : {}),
      ...(proof ? { proof } : {}),
    }
  }
  return null
}

/**
 * Verify a signed NIP-38 presence event binds `proof.pubkey` to the FIPS-authenticated `fromFipsPeerId`.
 */
export function verifyPresenceProof(
  fromFipsPeerId: string,
  proof: Event,
  nowSec = Math.floor(Date.now() / 1000),
): FriendPresence | null {
  if (!isHexPubkey(fromFipsPeerId) || !isHexPubkey(proof.pubkey)) return null
  const parsed = parsePresenceEvents([proof], nowSec).get(proof.pubkey)
  if (!parsed?.fipsPeer || parsed.expiresAt <= nowSec) return null
  if (parsed.fipsPeer.slice(2) !== fromFipsPeerId) return null
  return parsed
}

function randomMessageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export interface FriendChatEngineOptions {
  ownerPubkey: string
  localPeerFull: string
  sendDatagram: (dstPeerFull: string, payload: Uint8Array) => Promise<void> | void
  dialDirect?: (dstPeerFull: string) => void
  allowedOrigins?: readonly string[]
  nowMs?: () => number
  onUpdate?: () => void
  onQueueChanged?: (recipients: readonly string[]) => void
  storage?: QueueStorageLike | null
  messagePolicy?: MessagePolicy
  canSendLive?: () => boolean
  retryDelaysMs?: readonly number[]
  deliveryTimeoutMs?: number
}

interface StoredQueueEntry {
  id: string
  to: string
  text?: string
  invite?: FriendInvite
  createdAt: number
}

interface StoredQueueDoc {
  v: 1
  owners: Record<string, StoredQueueEntry[]>
}

function defaultQueueStorage(): QueueStorageLike | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

interface PendingOutbound {
  friendPubkey: string
  dstPeerFull: string
  msg: DirectMessage
  timers: ReturnType<typeof setTimeout>[]
}

/**
 * Pure, transport-agnostic FIPS direct messaging engine.
 * Authenticates friends using signed NIP-38 presence proofs bound to FIPS peer IDs,
 * separates requests from trusted conversations and handles delivery acks/retries.
 */
export class FriendChatEngine {
  readonly ownerPubkey: string
  readonly localPeerFull: string
  private readonly sendDatagram: FriendChatEngineOptions['sendDatagram']
  private readonly dialDirect?: FriendChatEngineOptions['dialDirect']
  private readonly allowedOrigins: readonly string[]
  private readonly nowMs: () => number
  private readonly onUpdate?: () => void
  private readonly onQueueChanged?: (recipients: readonly string[]) => void
  private readonly storage: QueueStorageLike | null
  private readonly canSendLive: () => boolean
  private readonly retryDelaysMs: readonly number[]
  private readonly deliveryTimeoutMs: number

  private localProof: Event | null = null
  private allowedFriends = new Set<string>()
  private readonly peerToPubkey = new Map<string, { pubkey: string; peerFull: string; expiresAt: number }>()
  private readonly presenceByPubkey = new Map<string, FriendPresence>()
  private readonly requests: MessageRequests
  // A signed hello can precede a large message. Keep unapproved proofs separate
  // from peerToPubkey so they never authorize calls or a direct WebRTC connection.
  private readonly requestProofs = new Map<string, FriendPresence>()
  private readonly threads = new Map<string, DirectMessage[]>()
  private readonly unread = new Map<string, number>()
  private readonly seenInbound = new Set<string>()
  private readonly pending = new Map<string, PendingOutbound>()
  private readonly queued = new Map<string, DirectMessage[]>()
  private readonly helloSentTo = new Set<string>()
  private readonly dialAfter = new Map<string, number>()
  private activeThread: string | null = null
  private lastIncoming: DirectMessage | null = null
  private closed = false

  constructor(options: FriendChatEngineOptions) {
    this.ownerPubkey = options.ownerPubkey
    this.localPeerFull = options.localPeerFull
    this.sendDatagram = options.sendDatagram
    this.dialDirect = options.dialDirect
    this.allowedOrigins = options.allowedOrigins ?? []
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.onUpdate = options.onUpdate
    this.onQueueChanged = options.onQueueChanged
    this.storage = options.storage === undefined ? null : options.storage
    this.canSendLive = options.canSendLive ?? (() => true)
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS
    this.deliveryTimeoutMs = options.deliveryTimeoutMs ?? DELIVERY_TIMEOUT_MS
    this.requests = new MessageRequests({
      viewer: this.ownerPubkey,
      storage: this.storage,
      now: this.nowMs,
      policy: options.messagePolicy ?? 'recent',
      restore: (item) => {
        if (typeof item.id !== 'string' || !MSG_ID_RE.test(item.id) || item.to !== this.ownerPubkey) return
        const text = sanitizeDmText(item.text)
        const invite = sanitizeInvite(item.invite, this.allowedOrigins)
        if (!text && !invite) return
        return { id: item.id, from: item.from, to: this.ownerPubkey, mine: false, text, invite, createdAt: item.createdAt }
      },
    })
    this.loadQueuedFromStorage()
  }

  private loadQueuedFromStorage() {
    if (!this.storage) return
    try {
      const raw = this.storage.getItem(DM_QUEUE_STORAGE_KEY)
      if (!raw || raw.length > 65_536) return
      const doc = JSON.parse(raw) as Partial<StoredQueueDoc>
      if (doc?.v !== 1 || !doc.owners || typeof doc.owners !== 'object') return
      const entries = doc.owners[this.ownerPubkey]
      if (!Array.isArray(entries)) return
      const cutoff = this.nowMs() - QUEUE_TTL_MS
      let loaded = 0
      for (const item of entries) {
        if (loaded >= MAX_QUEUED_TOTAL) break
        if (!item || typeof item !== 'object') continue
        if (typeof item.id !== 'string' || !MSG_ID_RE.test(item.id)) continue
        if (typeof item.to !== 'string' || !isHexPubkey(item.to) || item.to === this.ownerPubkey) continue
        if (typeof item.createdAt !== 'number' || !Number.isFinite(item.createdAt) || item.createdAt < cutoff) {
          continue
        }
        const text = item.text ? sanitizeDmText(item.text) : ''
        const invite = item.invite ? sanitizeInvite(item.invite, this.allowedOrigins) : undefined
        if (!text && !invite) continue
        const list = this.queued.get(item.to) ?? []
        if (list.length >= MAX_QUEUED_PER_FRIEND) continue
        const msg: DirectMessage = {
          id: item.id,
          from: this.ownerPubkey,
          to: item.to,
          mine: true,
          text,
          ...(invite ? { invite } : {}),
          createdAt: item.createdAt,
          status: 'queued',
        }
        list.push(msg)
        this.queued.set(item.to, list)
        this.pushMessage(item.to, msg)
        loaded++
      }
    } catch {
      /* Ignore corrupted local queue storage. */
    }
  }

  private persistQueue() {
    if (!this.storage) return
    try {
      let owners: Record<string, StoredQueueEntry[]> = {}
      const raw = this.storage.getItem(DM_QUEUE_STORAGE_KEY)
      if (raw && raw.length <= 65_536) {
        const parsed = JSON.parse(raw) as Partial<StoredQueueDoc>
        if (parsed?.v === 1 && parsed.owners && typeof parsed.owners === 'object') {
          owners = { ...parsed.owners }
        }
      }
      const entries: StoredQueueEntry[] = []
      for (const [to, list] of this.queued) {
        for (const m of list) {
          if (entries.length >= MAX_QUEUED_TOTAL) break
          entries.push({
            id: m.id,
            to,
            ...(m.text ? { text: m.text } : {}),
            ...(m.invite ? { invite: m.invite } : {}),
            createdAt: m.createdAt,
          })
        }
      }
      if (entries.length > 0) owners[this.ownerPubkey] = entries
      else delete owners[this.ownerPubkey]
      const doc: StoredQueueDoc = { v: 1, owners }
      this.storage.setItem(DM_QUEUE_STORAGE_KEY, JSON.stringify(doc))
    } catch {
      /* Local queue persistence is optional. */
    }
  }

  private notifyQueue() {
    this.persistQueue()
    if (!this.closed) this.onQueueChanged?.(this.getQueuedRecipients())
  }

  getQueuedRecipients(): string[] {
    const out: string[] = []
    for (const [pk, list] of this.queued) {
      if (list.length > 0) out.push(pk)
    }
    return out
  }

  private enqueueMessage(friendPubkey: string, msg: DirectMessage) {
    msg.status = 'queued'
    let list = this.queued.get(friendPubkey)
    if (!list) {
      list = []
      this.queued.set(friendPubkey, list)
    }
    if (!list.some((m) => m.id === msg.id)) {
      list.push(msg)
      if (list.length > MAX_QUEUED_PER_FRIEND) {
        list.splice(0, list.length - MAX_QUEUED_PER_FRIEND)
      }
    }
    this.notifyQueue()
  }

  private removeFromQueue(friendPubkey: string, messageId: string) {
    const list = this.queued.get(friendPubkey)
    if (!list) return
    const idx = list.findIndex((m) => m.id === messageId)
    if (idx === -1) return
    list.splice(idx, 1)
    if (list.length === 0) this.queued.delete(friendPubkey)
    this.notifyQueue()
  }

  flushQueued(friendPubkey?: string): number {
    if (this.closed || !this.canSendLive()) return 0
    const targets = friendPubkey ? [friendPubkey] : [...this.queued.keys()]
    let flushed = 0
    for (const pk of targets) {
      const list = this.queued.get(pk)
      if (!list || list.length === 0) continue
      const dstPeerFull = this.getPresence(pk)?.fipsPeer
      if (!dstPeerFull) continue
      this.peerToPubkey.set(dstPeerFull.slice(2), {
        pubkey: pk,
        peerFull: dstPeerFull,
        expiresAt: this.getPresence(pk)?.expiresAt ?? this.nowSec() + 180,
      })
      for (const msg of list) {
        if (this.pending.has(msg.id)) continue
        msg.status = 'sending'
        this.scheduleDelivery(pk, dstPeerFull, msg)
        this.dispatchMessage(dstPeerFull, msg)
        flushed++
      }
    }
    if (flushed > 0) this.notify()
    return flushed
  }

  getFriendForFipsPeer(fipsPeerKey: string): { pubkey: string; peerFull: string } | null {
    const peerId = fipsPeerKey.slice(-64).toLowerCase()
    const entry = this.peerToPubkey.get(peerId)
    if (!entry) return null
    if (entry.expiresAt <= this.nowSec()) return null
    if (!this.allowedFriends.has(entry.pubkey)) return null
    return { pubkey: entry.pubkey, peerFull: entry.peerFull }
  }

  sendHelloTo(dstPeerFull: string) {
    if (this.closed || !this.localProof) return
    try {
      const hello = encodeWire({ v: 1, type: 'hello', proof: this.localProof })
      this.helloSentTo.add(dstPeerFull)
      void Promise.resolve(this.sendDatagram(dstPeerFull, hello)).catch(() => {})
    } catch {
      /* Ignore oversized proof. */
    }
  }

  private nowSec(): number {
    return Math.floor(this.nowMs() / 1000)
  }

  private notify() {
    if (!this.closed) this.onUpdate?.()
  }

  setLocalProof(proof: Event | null) {
    if (!proof) {
      this.localProof = null
      return
    }
    const verified = verifyPresenceProof(this.localPeerFull.slice(2), proof, this.nowSec())
    if (verified && verified.pubkey === this.ownerPubkey) {
      this.localProof = proof
      this.helloSentTo.clear()
    }
  }

  setAllowedFriends(pubkeys: Iterable<string>) {
    const next = new Set<string>()
    for (const pk of pubkeys) {
      if (isHexPubkey(pk) && pk !== this.ownerPubkey) next.add(pk)
    }
    if (this.allowedFriends.size === next.size && [...next].every((pk) => this.allowedFriends.has(pk))) return
    this.allowedFriends = next
    // A follow list may load after the first packet. Don't lose a friend's
    // first message or leave it stranded behind an unnecessary approval.
    for (const msg of this.requests.requests()) {
      if (next.has(msg.from) && this.acceptRequest(msg.from) && this.activeThread !== msg.from) {
        this.unread.set(msg.from, (this.unread.get(msg.from) ?? 0) + 1)
      }
    }
    this.notify()
  }

  getFriends(): ReadonlySet<string> {
    return this.allowedFriends
  }

  setMessagePolicy(policy: MessagePolicy) {
    this.requests.setPolicy(policy)
    this.requestProofs.clear()
    this.notify()
  }

  rememberPlayers(pubkeys: Iterable<string>) {
    this.requests.rememberPlayers(pubkeys)
  }

  getRequests() {
    return this.requests.requests()
  }

  private acceptsMessages(pk: string) {
    return this.allowedFriends.has(pk) || this.requests.allows(pk)
  }

  acceptRequest(pk: string): boolean {
    if (this.closed || !this.getRequests().some((m) => m.from === pk)) return false
    const msg = this.requests.approve(pk, this.allowedFriends.has(pk))
    if (!msg) return false
    this.pushMessage(pk, msg)
    for (const [peerId, proof] of this.requestProofs) {
      if (proof.pubkey !== pk) continue
      this.requestProofs.delete(peerId)
      this.ingestPresence([proof])
    }
    this.notify()
    return true
  }

  declineRequest(pk: string) {
    this.requests.decline(pk)
    for (const [peerId, proof] of this.requestProofs) {
      if (proof.pubkey === pk) this.requestProofs.delete(peerId)
    }
    this.notify()
  }

  private rememberProof(peerId: string, proof: FriendPresence) {
    this.requestProofs.set(peerId, proof)
    if (this.requestProofs.size > 24) this.requestProofs.delete(this.requestProofs.keys().next().value!)
  }

  addAllowedFriend(pubkey: string) {
    this.setAllowedFriends([...this.allowedFriends, pubkey])
  }

  isAllowedFipsPeer(fipsPeerKey: string): boolean {
    const peerId = fipsPeerKey.slice(-64).toLowerCase()
    const entry = this.peerToPubkey.get(peerId)
    if (!entry) return false
    if (entry.expiresAt <= this.nowSec()) return false
    return this.allowedFriends.has(entry.pubkey)
  }

  ingestPresence(entries: Iterable<FriendPresence>) {
    let changed = false
    const now = this.nowSec()
    const newlyReachable: string[] = []
    for (const item of entries) {
      if (!isHexPubkey(item.pubkey) || item.pubkey === this.ownerPubkey) continue
      if (item.expiresAt <= now) continue
      const prev = this.presenceByPubkey.get(item.pubkey)
      if (!prev || item.updatedAt >= prev.updatedAt) {
        this.presenceByPubkey.set(item.pubkey, item)
        if (item.fipsPeer && isFipsPeer(item.fipsPeer)) {
          this.peerToPubkey.set(item.fipsPeer.slice(2), {
            pubkey: item.pubkey,
            peerFull: item.fipsPeer,
            expiresAt: item.expiresAt,
          })
          if (this.queued.has(item.pubkey)) newlyReachable.push(item.pubkey)
        }
        changed = true
      }
    }
    let flushed = 0
    for (const pk of newlyReachable) {
      flushed += this.flushQueued(pk)
    }
    if (changed && flushed === 0) this.notify()
  }

  getPresence(friendPubkey: string): FriendPresence | undefined {
    const entry = this.presenceByPubkey.get(friendPubkey)
    if (!entry) return undefined
    if (entry.expiresAt <= this.nowSec()) return undefined
    return entry
  }

  getAllPresence(): Map<string, FriendPresence> {
    const now = this.nowSec()
    const out = new Map<string, FriendPresence>()
    for (const [pk, item] of this.presenceByPubkey) {
      if (item.expiresAt > now) out.set(pk, item)
    }
    return out
  }

  getThreads(): Map<string, readonly DirectMessage[]> {
    const out = new Map<string, readonly DirectMessage[]>()
    for (const [pk, list] of this.threads) out.set(pk, list.slice())
    return out
  }

  getUnread(): Map<string, number> {
    return new Map(this.unread)
  }

  getTotalUnread(): number {
    let sum = 0
    for (const n of this.unread.values()) sum += n
    return sum
  }

  setActiveThread(friendPubkey: string | null) {
    this.activeThread = friendPubkey && isHexPubkey(friendPubkey) ? friendPubkey : null
    if (this.activeThread && this.unread.has(this.activeThread)) {
      this.unread.delete(this.activeThread)
      this.notify()
    }
  }

  markRead(friendPubkey: string) {
    if (this.unread.delete(friendPubkey)) this.notify()
  }

  private pushMessage(friendPubkey: string, message: DirectMessage) {
    let list = this.threads.get(friendPubkey)
    if (!list) {
      if (this.threads.size >= MAX_THREADS) {
        const oldest = this.threads.keys().next().value
        if (oldest) {
          this.threads.delete(oldest)
          this.unread.delete(oldest)
        }
      }
      list = []
      this.threads.set(friendPubkey, list)
    }
    list.push(message)
    if (list.length > MAX_MESSAGES_PER_THREAD) {
      list.splice(0, list.length - MAX_MESSAGES_PER_THREAD)
    }
  }

  private maybeDial(peerFull: string) {
    if (!this.dialDirect) return
    const now = this.nowMs()
    const nextAllowed = this.dialAfter.get(peerFull) ?? 0
    if (now < nextAllowed) return
    this.dialAfter.set(peerFull, now + 30_000)
    try {
      this.dialDirect(peerFull)
    } catch {
      /* Direct WebRTC upgrade is optional. */
    }
  }

  private dispatchMessage(dstPeerFull: string, msg: DirectMessage, forceHello = false) {
    const baseMsg: FriendChatWire = {
      v: 1,
      type: 'msg',
      id: msg.id,
      ...(msg.text ? { text: msg.text } : {}),
      ...(msg.invite ? { invite: msg.invite } : {}),
    }

    const proof = this.localProof
    if (proof && !forceHello) {
      // Inline proof in a single datagram whenever it fits inside MTU.
      try {
        const combined = encodeWire({ ...baseMsg, proof })
        this.helloSentTo.add(dstPeerFull)
        void Promise.resolve(this.sendDatagram(dstPeerFull, combined)).catch(() => {})
        return
      } catch {
        /* Exceeds single datagram with proof: fall through to hello + msg. */
      }
    }

    if (proof && (forceHello || !this.helloSentTo.has(dstPeerFull))) {
      try {
        const hello = encodeWire({ v: 1, type: 'hello', proof })
        this.helloSentTo.add(dstPeerFull)
        void Promise.resolve(this.sendDatagram(dstPeerFull, hello)).catch(() => {})
      } catch {
        /* Skip oversized proof. */
      }
    }

    const payload = encodeWire(baseMsg)
    void Promise.resolve(this.sendDatagram(dstPeerFull, payload)).catch(() => {})
  }

  sendMessage(
    friendPubkey: string,
    input: { text?: string; invite?: FriendInvite },
    overrideFipsPeer?: string,
  ): DirectMessage {
    if (this.closed) throw new Error('Friend chat is offline.')
    if (!isHexPubkey(friendPubkey) || friendPubkey === this.ownerPubkey) {
      throw new Error('Invalid recipient.')
    }
    const text = input.text ? sanitizeDmText(input.text) : ''
    const invite = input.invite ? sanitizeInvite(input.invite, this.allowedOrigins) : undefined
    if (!text && !invite) throw new Error('Enter a message or game invite.')

    // Deliberately starting a conversation permits a reply, never a call.
    if (!this.acceptsMessages(friendPubkey)) {
      if (!this.acceptRequest(friendPubkey)) this.requests.approve(friendPubkey)
    }

    const dstPeerFull =
      (overrideFipsPeer && isFipsPeer(overrideFipsPeer) ? overrideFipsPeer : undefined) ??
      this.getPresence(friendPubkey)?.fipsPeer

    if (!dstPeerFull || !this.canSendLive()) {
      const msg: DirectMessage = {
        id: randomMessageId(),
        from: this.ownerPubkey,
        to: friendPubkey,
        mine: true,
        text,
        ...(invite ? { invite } : {}),
        createdAt: this.nowMs(),
        status: 'queued',
      }
      this.pushMessage(friendPubkey, msg)
      this.enqueueMessage(friendPubkey, msg)
      this.notify()
      return msg
    }

    this.peerToPubkey.set(dstPeerFull.slice(2), {
      pubkey: friendPubkey,
      peerFull: dstPeerFull,
      expiresAt: this.getPresence(friendPubkey)?.expiresAt ?? this.nowSec() + 180,
    })

    const msg: DirectMessage = {
      id: randomMessageId(),
      from: this.ownerPubkey,
      to: friendPubkey,
      mine: true,
      text,
      ...(invite ? { invite } : {}),
      createdAt: this.nowMs(),
      status: 'sending',
    }
    this.pushMessage(friendPubkey, msg)
    this.scheduleDelivery(friendPubkey, dstPeerFull, msg)
    this.dispatchMessage(dstPeerFull, msg)
    this.notify()
    return msg
  }

  retryMessage(friendPubkey: string, messageId: string): boolean {
    if (this.closed) return false
    const list = this.threads.get(friendPubkey)
    const msg = list?.find((m) => m.id === messageId && m.mine)
    if (!msg) return false
    const dstPeerFull = this.getPresence(friendPubkey)?.fipsPeer
    if (!dstPeerFull || !this.canSendLive()) {
      this.clearPending(messageId)
      this.enqueueMessage(friendPubkey, msg)
      this.notify()
      return true
    }
    msg.status = 'sending'
    this.clearPending(messageId)
    this.scheduleDelivery(friendPubkey, dstPeerFull, msg)
    this.dispatchMessage(dstPeerFull, msg, true)
    this.notify()
    return true
  }

  private scheduleDelivery(friendPubkey: string, dstPeerFull: string, msg: DirectMessage) {
    const timers: ReturnType<typeof setTimeout>[] = []
    for (const delay of this.retryDelaysMs) {
      timers.push(
        setTimeout(() => {
          if (this.closed || !this.pending.has(msg.id)) return
          this.dispatchMessage(dstPeerFull, msg)
        }, delay),
      )
    }
    timers.push(
      setTimeout(() => {
        if (this.closed || !this.pending.has(msg.id)) return
        this.clearPending(msg.id)
        if (msg.status === 'sending') {
          // If this message came from the offline queue, keep it queued for the next live presence.
          if (this.queued.get(friendPubkey)?.some((m) => m.id === msg.id)) {
            msg.status = 'queued'
          } else {
            msg.status = 'failed'
          }
          this.notify()
        }
      }, this.deliveryTimeoutMs),
    )
    this.pending.set(msg.id, { friendPubkey, dstPeerFull, msg, timers })
  }

  private clearPending(id: string) {
    const item = this.pending.get(id)
    if (!item) return
    for (const t of item.timers) clearTimeout(t)
    this.pending.delete(id)
  }

  handleDatagram(fromPeerId: string, payload: Uint8Array): boolean {
    if (this.closed || !isHexPubkey(fromPeerId)) return false
    const packet = decodeWire(payload, this.allowedOrigins)
    if (!packet) return false

    const now = this.nowSec()

    if (packet.type === 'hello') {
      const verified = verifyPresenceProof(fromPeerId, packet.proof, now)
      if (!verified || verified.pubkey === this.ownerPubkey) return false
      if (!this.acceptsMessages(verified.pubkey)) {
        if (!this.requests.canRequest(verified.pubkey)) return false
        this.rememberProof(fromPeerId, verified)
      } else {
        this.ingestPresence([verified])
      }
      return true
    }

    if (packet.type === 'ack') {
      const item = this.pending.get(packet.id)
      if (!item || item.dstPeerFull.slice(2) !== fromPeerId) return false
      this.clearPending(packet.id)
      this.removeFromQueue(item.friendPubkey, packet.id)
      if (item.msg.status !== 'delivered') {
        item.msg.status = 'delivered'
        this.notify()
      }
      if (this.allowedFriends.has(item.friendPubkey)) this.maybeDial(item.dstPeerFull)
      return true
    }

    if (packet.type === 'need_proof') {
      const item = this.pending.get(packet.id)
      if (!item || item.dstPeerFull.slice(2) !== fromPeerId) return false
      this.dispatchMessage(item.dstPeerFull, item.msg, true)
      return true
    }

    // packet.type === 'msg'
    const proof = packet.proof
      ? verifyPresenceProof(fromPeerId, packet.proof, now)
      : this.requestProofs.get(fromPeerId)
    if (packet.proof && !proof) return false
    const known = this.peerToPubkey.get(fromPeerId)
    const sender = proof?.fipsPeer && proof.expiresAt > now
      ? { pubkey: proof.pubkey, peerFull: proof.fipsPeer }
      : known && known.expiresAt > now ? known : null

    if (!sender) {
      // Ask for the signed proof if the datagram arrived before its hello.
      const ask = encodeWire({ v: 1, type: 'need_proof', id: packet.id })
      void Promise.resolve(this.sendDatagram('02' + fromPeerId, ask)).catch(() => {})
      return false
    }
    const { pubkey: senderPubkey, peerFull: senderPeerFull } = sender
    if (senderPubkey === this.ownerPubkey) return false
    const trusted = this.acceptsMessages(senderPubkey)
    if (!trusted && !this.requests.canRequest(senderPubkey, packet.id)) return false

    // Retry an ack for the original request, but never ack other messages
    // until the recipient accepts the sender.
    const ack = encodeWire({ v: 1, type: 'ack', id: packet.id })
    void Promise.resolve(this.sendDatagram(senderPeerFull, ack)).catch(() => {})
    if (this.allowedFriends.has(senderPubkey)) this.maybeDial(senderPeerFull)

    const dedupeKey = `${senderPubkey}:${packet.id}`
    if (this.seenInbound.has(dedupeKey)) return false
    if (this.seenInbound.size >= MAX_SEEN_IDS) {
      const oldest = this.seenInbound.values().next().value
      if (oldest) this.seenInbound.delete(oldest)
    }
    this.seenInbound.add(dedupeKey)

    const incomingMsg: DirectMessage = {
      id: packet.id,
      from: senderPubkey,
      to: this.ownerPubkey,
      mine: false,
      text: packet.text ?? '',
      ...(packet.invite ? { invite: packet.invite } : {}),
      createdAt: this.nowMs(),
    }
    if (!trusted) {
      if (!this.requests.add(incomingMsg)) return false
      if (proof) this.rememberProof(fromPeerId, proof)
      this.notify()
      return true
    }
    if (proof) this.ingestPresence([proof])
    this.pushMessage(senderPubkey, incomingMsg)
    this.lastIncoming = incomingMsg

    if (this.activeThread !== senderPubkey) {
      this.unread.set(senderPubkey, (this.unread.get(senderPubkey) ?? 0) + 1)
    }
    this.notify()
    return true
  }

  getLastIncoming(): DirectMessage | null {
    return this.lastIncoming
  }

  close() {
    if (this.closed) return
    this.closed = true
    for (const id of [...this.pending.keys()]) this.clearPending(id)
    this.pending.clear()
  }
}

// --- Browser Singleton Runtime & Reactive Store ---

function emptySnapshot(): FriendChatSnapshot {
  return {
    viewer: null,
    active: false,
    connected: false,
    localFipsPeer: null,
    threads: new Map(),
    unread: new Map(),
    totalUnread: 0,
    friends: new Set(),
    requests: [],
    lastIncoming: null,
    presence: new Map(),
    version: 0,
  }
}

let storeVersion = 0
const store = writable<FriendChatSnapshot>(emptySnapshot())

export const friendChatStore = {
  subscribe: store.subscribe,
}

interface ActiveSession {
  viewer: string
  engine: FriendChatEngine
  presence: PresenceController
  getGame: () => PresenceGame | null
  stopFips: () => void
  sendCallDatagram: (dstPeerFull: string, payload: Uint8Array) => Promise<void>
  dialPeer: (dstPeerFull: string) => void
  stopQueueWatch: () => void
  syncQueueWatch: (recipients: readonly string[]) => void
  connected: boolean
  localFipsPeer: string | null
  stopped: boolean
  allowedSeeded: boolean
}

export interface FriendCallBridge {
  viewer: string
  connected: boolean
  sendDatagram: (dstPeerFull: string, payload: Uint8Array) => Promise<void>
  dialDirect: (dstPeerFull: string) => void
  sendHelloTo: (dstPeerFull: string) => void
  getFriendForFipsPeer: (fromPeerId: string) => { pubkey: string; peerFull: string } | null
  getFriendFipsPeer: (friendPubkey: string) => string | undefined
}

const CALL_PORT = 39511
let callPacketHandler: ((fromPeerId: string, payload: Uint8Array) => void) | null = null
let callSessionStopHook: (() => void) | null = null

export function setFriendCallHooks(hooks: {
  onPacket: (fromPeerId: string, payload: Uint8Array) => void
  onSessionStop: () => void
}) {
  callPacketHandler = hooks.onPacket
  callSessionStopHook = hooks.onSessionStop
}

export function getFriendCallBridge(): FriendCallBridge | null {
  if (!session || session.stopped) return null
  const current = session
  return {
    viewer: current.viewer,
    connected: current.connected,
    sendDatagram: (dst, payload) => current.sendCallDatagram(dst, payload),
    dialDirect: (dst) => current.dialPeer(dst),
    sendHelloTo: (dst) => current.engine.sendHelloTo(dst),
    getFriendForFipsPeer: (fromPeerId) => current.engine.getFriendForFipsPeer(fromPeerId),
    getFriendFipsPeer: (friendPubkey) => current.engine.getPresence(friendPubkey)?.fipsPeer,
  }
}

let session: ActiveSession | null = null
let activeGameGetter: () => PresenceGame | null = () => null
let startingViewer: string | null = null
let startGen = 0
let lastBrowserNotifiedDmId = ''

function notifyFriendDmInBackground(msg: DirectMessage) {
  if (isAppInForeground()) return
  notifyBackgroundMessage({
    id: 'dm:' + msg.from + ':' + msg.id,
    title: 'Iris Games',
    body: msg.invite ? 'New game invitation' : 'New direct message',
    tag: 'iris-games:dm:' + msg.from,
    onClick: () => {
      if (session?.viewer === msg.to) focusRegisteredDm(msg.from)
    },
  })
}

function emitStore() {
  storeVersion++
  if (!session || session.stopped) {
    store.set({ ...emptySnapshot(), version: storeVersion })
    return
  }
  const lastIncoming = session.engine.getLastIncoming()
  if (lastIncoming && lastIncoming.from + ':' + lastIncoming.id !== lastBrowserNotifiedDmId) {
    lastBrowserNotifiedDmId = lastIncoming.from + ':' + lastIncoming.id
    notifyFriendDmInBackground(lastIncoming)
  }
  store.set({
    viewer: session.viewer,
    active: true,
    connected: session.connected,
    localFipsPeer: session.localFipsPeer,
    threads: session.engine.getThreads(),
    unread: session.engine.getUnread(),
    totalUnread: session.engine.getTotalUnread(),
    friends: session.engine.getFriends(),
    requests: session.engine.getRequests(),
    lastIncoming,
    presence: session.engine.getAllPresence(),
    version: storeVersion,
  })
}

async function seedAllowedFriends(current: ActiveSession) {
  if (current.stopped || current.allowedSeeded) return
  current.allowedSeeded = true
  try {
    const [{ directFollowsFor, ensureGraph, fetchPublisherContext, hydrateCached, setViewer }, { scanMutualFavorites }] =
      await Promise.all([import('./publisher-directory.ts'), import('./user-relations.ts')])
    if (current.stopped) return
    const syncLocal = () => {
      if (current.stopped) return
      const allowed = new Set<string>([
        ...directFollowsFor(current.viewer),
        ...scanMutualFavorites(current.viewer),
      ])
      current.engine.setAllowedFriends(allowed)
    }
    setViewer(current.viewer)
    await hydrateCached()
    await ensureGraph()
    syncLocal()
    const abort = new AbortController()
    await fetchPublisherContext([current.viewer], abort.signal).catch(() => {})
    syncLocal()
  } catch {
    /* Friends allowlist will still be synced whenever Friends or relations update. */
  }
}

export function setFriendChatGame(getter: () => PresenceGame | null) {
  activeGameGetter = getter
  if (session && !session.stopped) {
    session.getGame = getter
    void session.presence.sync()
  }
}

export function syncFriendChatAllowed(viewer: string, pubkeys: Iterable<string>) {
  if (!session || session.stopped || session.viewer !== viewer) return
  session.engine.setAllowedFriends(pubkeys)
}

export function addFriendChatAllowed(viewer: string, pubkey: string) {
  if (!session || session.stopped || session.viewer !== viewer) return
  session.engine.addAllowedFriend(pubkey)
}

export function rememberSessionPlayers(viewer: string, pubkeys: Iterable<string>) {
  if (!isHexPubkey(viewer)) return
  if (session?.viewer === viewer && !session.stopped) {
    session.engine.rememberPlayers(pubkeys)
  } else if (readGamesSettings().messagePolicy !== 'friends') {
    recordRecentPlayers(viewer, defaultQueueStorage(), pubkeys, Date.now())
  }
}

export function acceptMessageRequest(viewer: string, pubkey: string): boolean {
  return session?.viewer === viewer && session.engine.acceptRequest(pubkey)
}

export function declineMessageRequest(viewer: string, pubkey: string) {
  if (session?.viewer === viewer) session.engine.declineRequest(pubkey)
}

export function syncMessagePolicy(policy: MessagePolicy) {
  session?.engine.setMessagePolicy(policy)
}

function syncPrivacyFromStorage(event: StorageEvent) {
  if (event.key !== null && event.key !== SETTINGS_STORAGE_KEY) return
  const settings = readGamesSettings()
  if (!settings.showPresence) stopFriendChat()
  else syncMessagePolicy(settings.messagePolicy)
}

export function ingestFriendChatPresence(entries: Iterable<FriendPresence>) {
  if (!session || session.stopped) return
  session.engine.ingestPresence(entries)
}

export function setActiveFriendThread(friendPubkey: string | null) {
  if (!session || session.stopped) return
  session.engine.setActiveThread(friendPubkey)
}

export function markFriendThreadRead(friendPubkey: string) {
  if (!session || session.stopped) return
  session.engine.markRead(friendPubkey)
}

export function sendFriendMessage(
  friendPubkey: string,
  input: { text?: string; invite?: FriendInvite },
  overrideFipsPeer?: string,
): DirectMessage {
  if (!session || session.stopped) {
    throw new Error('Go online to send direct messages.')
  }
  return session.engine.sendMessage(friendPubkey, input, overrideFipsPeer)
}

export function retryFriendMessage(friendPubkey: string, messageId: string): boolean {
  if (!session || session.stopped) return false
  return session.engine.retryMessage(friendPubkey, messageId)
}

export function stopFriendChat() {
  startGen++
  startingViewer = null
  registerFriendPeerMatcher(null)
  clearObservedFriendPeers()
  const prev = session
  session = null
  callSessionStopHook?.()
  if (prev && !prev.stopped) {
    prev.stopped = true
    window.removeEventListener('storage', syncPrivacyFromStorage)
    for (const pk of prev.engine.getThreads().keys()) closeNotificationsByTag('iris-games:dm:' + pk)
    lastBrowserNotifiedDmId = ''
    prev.stopQueueWatch()
    prev.presence.stop()
    prev.engine.close()
    prev.stopFips()
  }
  emitStore()
}

export function syncFriendChatPresence() {
  if (session && !session.stopped) {
    void session.presence.sync()
  }
}

/**
 * Start the shared opt-in presence + FIPS online-friends messaging session for `viewer`.
 * Only call when the user is signed in AND has enabled `showPresence`.
 */
export async function startFriendChat(
  viewer: string,
  gameGetter?: () => PresenceGame | null,
): Promise<void> {
  if (!isHexPubkey(viewer)) return
  if (gameGetter) activeGameGetter = gameGetter
  if (session && !session.stopped && session.viewer === viewer) {
    session.getGame = activeGameGetter
    void session.presence.sync()
    return
  }
  if (startingViewer === viewer) return
  stopFriendChat()
  const gen = ++startGen
  startingViewer = viewer

  try {
    const [{ FipsNode, generateIdentity, toHex }, { WebSocketTransport }, { WebRtcTransport }] =
      await Promise.all([
        import('@fips/core'),
        import('@fips/transport-websocket'),
        import('@fips/transport-webrtc'),
      ])
    if (gen !== startGen) return

    const identity = await generateIdentity()
    if (gen !== startGen) {
      identity.secretKey.fill(0)
      return
    }
    const localPeerFull = toHex(identity.publicKey)
    const connections = new Set<RTCPeerConnection>()
    const extraOrigins = typeof location !== 'undefined' ? [location.origin] : []

    let engine!: FriendChatEngine
    let node!: InstanceType<typeof FipsNode>
    let currentRef: ActiveSession | null = null

    let queueSub: { close(): void } | undefined
    let queueWatchKey = ''

    const stopQueueWatch = () => {
      queueWatchKey = ''
      queueSub?.close()
      queueSub = undefined
    }

    const syncQueueWatch = (recipients: readonly string[]) => {
      if (!currentRef || currentRef.stopped) {
        stopQueueWatch()
        return
      }
      const unique = [...new Set(recipients.filter(isHexPubkey))].sort().slice(0, 32)
      const nextKey = unique.join(',')
      if (nextKey === queueWatchKey) return
      stopQueueWatch()
      if (!unique.length) return
      queueWatchKey = nextKey
      const since = Math.floor(Date.now() / 1000) - 600
      queueSub = subscribePublicNostr(
        [{ kinds: [PRESENCE_KIND], authors: unique, '#d': [PRESENCE_D_TAG], since, limit: unique.length * 2 }],
        {
          onEvent(ev) {
            if (!currentRef || currentRef.stopped) return
            const parsed = parsePresenceEvents([ev])
            if (parsed.size > 0) currentRef.engine.ingestPresence(parsed.values())
          },
        },
        { relays: directoryRelays, includeIndex: false, includeP2P: false },
      )
    }

    const direct = new WebRtcTransport({
      rtcPeerConnection: class extends RTCPeerConnection {
        constructor(opts?: RTCConfiguration) {
          super(opts)
          connections.add(this)
        }
        override close() {
          connections.delete(this)
          super.close()
        }
      },
      relays: [],
      advertiseOnNostr: false,
      autoConnect: false,
      acceptConnections: true,
      allowIncomingPeer: (key) => Boolean(engine && engine.isAllowedFipsPeer(key)),
      maxConnections: 16,
      ordered: false,
      maxRetransmits: 0,
      ...(typeof location !== 'undefined' && location.hostname === '127.0.0.1' ? { stunServers: [] } : {}),
    })

    node = new FipsNode({
      identity,
      transports: [new WebSocketTransport({ seedUrls: fipsSeeds }), direct],
      strictClient: true,
    })

    engine = new FriendChatEngine({
      ownerPubkey: viewer,
      localPeerFull,
      allowedOrigins: extraOrigins,
      storage: defaultQueueStorage(),
      messagePolicy: readGamesSettings().messagePolicy,
      canSendLive: () => Boolean(currentRef && !currentRef.stopped && currentRef.connected),
      sendDatagram: (dst, payload) =>
        node
          .sendDatagram({ dst, srcPort: FRIEND_CHAT_PORT, dstPort: FRIEND_CHAT_PORT, payload })
          .catch(() => {}),
      dialDirect: (dst) => {
        void node.connect({ transport: 'webrtc', addr: dst }).catch(() => {})
      },
      onUpdate: () => emitStore(),
      onQueueChanged: (recipients) => syncQueueWatch(recipients),
    })

    const unregister = node.registerService(FRIEND_CHAT_PORT, ({ peerId, srcPort, payload }) => {
      if (srcPort !== FRIEND_CHAT_PORT) return
      engine.handleDatagram(peerId, payload)
    })

    const unregisterCall = node.registerService(CALL_PORT, ({ peerId, srcPort, payload }) => {
      if (srcPort !== CALL_PORT) return
      if (!engine.getFriendForFipsPeer(peerId)) return
      if (callPacketHandler) {
        callPacketHandler(peerId, payload)
        return
      }
      // Lazy-load call engine only when an authenticated friend actually calls.
      void import('./friend-call.ts')
        .then(({ handleIncomingFriendCallPacket }) => {
          handleIncomingFriendCallPacket(peerId, payload)
        })
        .catch(() => {})
    })

    let fipsClosed = false
    const stopFips = () => {
      if (fipsClosed) return
      fipsClosed = true
      unregister()
      unregisterCall()
      void node
        .stop()
        .catch(() => {})
        .finally(() => {
          for (const c of connections) c.close()
          identity.secretKey.fill(0)
        })
    }

    const current: ActiveSession = {
      viewer,
      engine,
      presence: null as unknown as PresenceController,
      getGame: activeGameGetter,
      stopFips,
      sendCallDatagram: (dst, payload) =>
        node
          .sendDatagram({ dst, srcPort: CALL_PORT, dstPort: CALL_PORT, payload })
          .catch(() => {}),
      dialPeer: (dst) => {
        void node.connect({ transport: 'webrtc', addr: dst }).catch(() => {})
      },
      stopQueueWatch,
      syncQueueWatch,
      connected: false,
      localFipsPeer: null,
      stopped: false,
      allowedSeeded: false,
    }
    currentRef = current

    const presence = createPresenceController({
      resolveSigner: () => resolveBrowserSigner(viewer),
      game: () => current.getGame(),
      fipsPeer: () => (current.connected ? current.localFipsPeer : null),
      onSigned: (event) => {
        if (!current.stopped) {
          current.engine.setLocalProof(event)
          if (current.connected) current.engine.flushQueued()
        }
      },
    })
    current.presence = presence

    const connectedSeeds = new Set<string>()
    node.on('peer', (event) => {
      if (current.stopped) return
      if (event.remoteAddr.transport === 'websocket') {
        if (event.state === 'connected') connectedSeeds.add(event.remoteAddr.addr)
        else connectedSeeds.delete(event.remoteAddr.addr)
        const nowConnected = connectedSeeds.size > 0
        if (nowConnected !== current.connected) {
          current.connected = nowConnected
          current.localFipsPeer = nowConnected ? localPeerFull : null
          emitStore()
          if (nowConnected) {
            void current.presence.sync()
            current.engine.flushQueued()
          }
        }
      }
    })

    session = current
    registerFriendPeerMatcher((peerId) => Boolean(session && !session.stopped && session.engine.isAllowedFipsPeer(peerId)))
    window.addEventListener('storage', syncPrivacyFromStorage)
    startingViewer = null
    syncQueueWatch(current.engine.getQueuedRecipients())
    emitStore()

    // Start presence immediately (does not block on FIPS seeds) and seed allowed friends.
    void current.presence.sync()
    void seedAllowedFriends(current)

    // Start FIPS node in background; once a WebSocket seed connects, presence re-publishes with ['fips', peer].
    void node.start().catch(() => {
      /* FIPS unreachable; presence & Iris Chat fallback still work. */
    })
  } catch {
    if (startingViewer === viewer) startingViewer = null
  }
}
