import { writable } from 'svelte/store'
import type { Event } from 'nostr-tools/pure'
import { parsePathRoute } from './haps-address.ts'
import { fipsSeeds } from './relays.ts'
import {
  FRIEND_WRAP_JITTER_SEC,
  FRIEND_WRAP_TTL_SEC,
  GAMES_ORIGIN,
  PRESENCE_HEARTBEAT_MS,
  buildFriendWrap,
  createPresenceController,
  decryptPresenceEvent,
  fetchEncryptedPresence,
  isFipsPeer,
  openFriendWrap,
  publishFriendWrap,
  resolveBrowserSigner,
  subscribeEncryptedPresence,
  subscribeFriendWraps,
  type DecryptedPresenceResult,
  type FriendPresence,
  type FriendPresenceGrant,
  type PresenceChannel,
  type PresenceController,
  type PresenceGame,
  type PresenceSigner,
} from './presence.ts'
import {
  LocalFriendsStore,
  defaultFriendsStorage,
  type FriendRelationStatus,
  type IncomingFriendRequest,
  type OutgoingFriendRequest,
  type StoredFriend,
} from './friends-store.ts'
import { readRecentPlayerSet, recordRecentPlayers } from './message-requests.ts'
import {
  readGamesSettings,
  SETTINGS_STORAGE_KEY,
  type FriendRequestPolicy,
  type PresenceStatus,
} from './playtime.ts'
import { isHexPubkey } from './publisher-trust.ts'
import {
  closeNotificationsByTag,
  focusRegisteredDm,
  isAppInForeground,
  notifyBackgroundMessage,
} from './notifications.ts'
import { clearObservedFriendPeers, observeVerifiedFriendPeers, registerFriendPeerMatcher } from './p2p-policy.ts'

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
  status: PresenceStatus
  connected: boolean
  localFipsPeer: string | null
  threads: ReadonlyMap<string, readonly DirectMessage[]>
  unread: ReadonlyMap<string, number>
  totalUnread: number
  friends: ReadonlySet<string>
  friendList: readonly StoredFriend[]
  outgoingRequests: readonly OutgoingFriendRequest[]
  incomingRequests: readonly IncomingFriendRequest[]
  lastIncoming: DirectMessage | null
  presence: ReadonlyMap<string, FriendPresence>
  wrapsReady: boolean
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
    Array.isArray(e.tags) &&
    e.tags.every((tag) => Array.isArray(tag) && tag.every((item) => typeof item === 'string'))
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
 * Verify a signed encrypted presence event binds an accepted friend's authenticated channel
 * to the FIPS-authenticated `fromFipsPeerId`.
 */
export function verifyEncryptedPresenceProof(
  grantsByChannelPk: ReadonlyMap<string, FriendPresenceGrant>,
  fromFipsPeerId: string,
  proof: Event,
  nowSec = Math.floor(Date.now() / 1000),
): FriendPresence | null {
  if (!isHexPubkey(fromFipsPeerId) || !isHexPubkey(proof.pubkey)) return null
  const grant = grantsByChannelPk.get(proof.pubkey)
  if (!grant) return null
  const decoded = decryptPresenceEvent(grant, proof, nowSec)
  if (!decoded || decoded.kind !== 'presence') return null
  const { presence } = decoded
  if (!presence.fipsPeer || presence.expiresAt <= nowSec) return null
  if (presence.fipsPeer.slice(2) !== fromFipsPeerId) return null
  return presence
}

function randomMessageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export interface FriendChatEngineOptions {
  ownerPubkey: string
  localPeerFull: string
  localChannel?: PresenceChannel | null
  sendDatagram: (dstPeerFull: string, payload: Uint8Array) => Promise<void> | void
  dialDirect?: (dstPeerFull: string) => void
  allowedOrigins?: readonly string[]
  nowMs?: () => number
  onUpdate?: () => void
  storage?: QueueStorageLike | null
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
 * Pure, transport-agnostic friends-only FIPS direct messaging engine.
 * Authenticates friends exclusively using their encrypted presence channel grants,
 * handles offline queueing, delivery acks/retries, and instant presence clears.
 */
export class FriendChatEngine {
  readonly ownerPubkey: string
  private localPeerFull: string
  private localChannel: PresenceChannel | null
  private readonly sendDatagram: FriendChatEngineOptions['sendDatagram']
  private readonly dialDirect?: FriendChatEngineOptions['dialDirect']
  private readonly allowedOrigins: readonly string[]
  private readonly nowMs: () => number
  private readonly onUpdate?: () => void
  private readonly storage: QueueStorageLike | null
  private readonly canSendLive: () => boolean
  private readonly retryDelaysMs: readonly number[]
  private readonly deliveryTimeoutMs: number

  private localProof: Event | null = null
  private allowedFriends = new Set<string>()
  private grantsByChannelPk = new Map<string, FriendPresenceGrant>()
  private readonly peerToPubkey = new Map<string, { pubkey: string; peerFull: string; expiresAt: number }>()
  private readonly presenceByPubkey = new Map<string, FriendPresence>()
  private readonly clearedAtByPubkey = new Map<string, number>()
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
    this.localChannel = options.localChannel ?? null
    this.sendDatagram = options.sendDatagram
    this.dialDirect = options.dialDirect
    this.allowedOrigins = options.allowedOrigins ?? []
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.onUpdate = options.onUpdate
    this.storage = options.storage === undefined ? null : options.storage
    this.canSendLive = options.canSendLive ?? (() => true)
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS
    this.deliveryTimeoutMs = options.deliveryTimeoutMs ?? DELIVERY_TIMEOUT_MS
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

  setLocalPeerFull(peerFull: string) {
    this.localPeerFull = peerFull
    this.localProof = null
    this.helloSentTo.clear()
  }

  setLocalChannel(channel: PresenceChannel | null) {
    this.localChannel = channel ? { ...channel } : null
    this.localProof = null
    this.helloSentTo.clear()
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
    this.persistQueue()
  }

  private removeFromQueue(friendPubkey: string, messageId: string) {
    const list = this.queued.get(friendPubkey)
    if (!list) return
    const idx = list.findIndex((m) => m.id === messageId)
    if (idx === -1) return
    list.splice(idx, 1)
    if (list.length === 0) this.queued.delete(friendPubkey)
    this.persistQueue()
  }

  flushQueued(friendPubkey?: string): number {
    if (this.closed || !this.canSendLive()) return 0
    const targets = friendPubkey ? [friendPubkey] : [...this.queued.keys()]
    let flushed = 0
    for (const pk of targets) {
      if (!this.allowedFriends.has(pk)) continue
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
    if (!proof || !this.localChannel || !isFipsPeer(this.localPeerFull)) {
      this.localProof = null
      return
    }
    const selfGrant: FriendPresenceGrant = {
      pubkey: this.ownerPubkey,
      channelPk: this.localChannel.channelPk,
      readSk: this.localChannel.readSk,
      epoch: this.localChannel.epoch,
    }
    const decoded = decryptPresenceEvent(selfGrant, proof, this.nowSec())
    if (
      decoded?.kind === 'presence' &&
      decoded.presence.fipsPeer &&
      decoded.presence.fipsPeer.slice(2) === this.localPeerFull.slice(2)
    ) {
      this.localProof = proof
      this.helloSentTo.clear()
    }
  }

  setFriendGrants(friends: Iterable<string>, grants: Iterable<FriendPresenceGrant>) {
    const nextFriends = new Set<string>()
    for (const pk of friends) {
      if (isHexPubkey(pk) && pk !== this.ownerPubkey) nextFriends.add(pk)
    }
    const nextGrants = new Map<string, FriendPresenceGrant>()
    for (const grant of grants) {
      if (nextFriends.has(grant.pubkey)) {
        nextGrants.set(grant.channelPk, grant)
      }
    }
    const removedFriends: string[] = []
    for (const pk of this.allowedFriends) {
      if (!nextFriends.has(pk)) removedFriends.push(pk)
    }
    this.allowedFriends = nextFriends
    this.grantsByChannelPk = nextGrants

    for (const pk of removedFriends) {
      this.presenceByPubkey.delete(pk)
      this.clearedAtByPubkey.delete(pk)
      this.threads.delete(pk)
      this.unread.delete(pk)
      this.queued.delete(pk)
      for (const [id, item] of this.pending) {
        if (item.friendPubkey === pk) this.clearPending(id)
      }
      for (const [peerId, entry] of this.peerToPubkey) {
        if (entry.pubkey === pk) this.peerToPubkey.delete(peerId)
      }
    }
    if (removedFriends.length) this.persistQueue()
    this.notify()
  }

  getFriends(): ReadonlySet<string> {
    return this.allowedFriends
  }

  isAllowedFipsPeer(fipsPeerKey: string): boolean {
    const peerId = fipsPeerKey.slice(-64).toLowerCase()
    const entry = this.peerToPubkey.get(peerId)
    if (!entry) return false
    if (entry.expiresAt <= this.nowSec()) return false
    return this.allowedFriends.has(entry.pubkey)
  }

  applyPresenceResult(result: DecryptedPresenceResult) {
    if (result.kind === 'clear') {
      this.clearPresence(result.pubkey, result.updatedAt)
    } else {
      this.ingestPresence([result.presence])
    }
  }

  clearPresence(friendPubkey: string, updatedAt: number) {
    const prevClear = this.clearedAtByPubkey.get(friendPubkey) ?? 0
    if (updatedAt > prevClear) this.clearedAtByPubkey.set(friendPubkey, updatedAt)
    const prev = this.presenceByPubkey.get(friendPubkey)
    if (!prev || prev.updatedAt <= updatedAt) {
      const deleted = this.presenceByPubkey.delete(friendPubkey)
      for (const [peerId, entry] of this.peerToPubkey) {
        if (entry.pubkey === friendPubkey) this.peerToPubkey.delete(peerId)
      }
      if (deleted) this.notify()
    }
  }

  ingestPresence(entries: Iterable<FriendPresence>) {
    let changed = false
    const now = this.nowSec()
    const newlyReachable: string[] = []
    for (const item of entries) {
      if (!isHexPubkey(item.pubkey) || item.pubkey === this.ownerPubkey) continue
      if (!this.allowedFriends.has(item.pubkey)) continue
      if (item.expiresAt <= now) continue
      const clearedAt = this.clearedAtByPubkey.get(item.pubkey) ?? 0
      if (item.updatedAt < clearedAt) continue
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

  pruneExpiredPresence(): boolean {
    const now = this.nowSec()
    let changed = false
    for (const [pk, item] of this.presenceByPubkey) {
      if (item.expiresAt <= now) {
        this.presenceByPubkey.delete(pk)
        changed = true
      }
    }
    for (const [peerId, entry] of this.peerToPubkey) {
      if (entry.expiresAt <= now) this.peerToPubkey.delete(peerId)
    }
    if (changed) this.notify()
    return changed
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
    if (!this.allowedFriends.has(friendPubkey)) {
      throw new Error('Add this player as a friend first.')
    }
    const text = input.text ? sanitizeDmText(input.text) : ''
    const invite = input.invite ? sanitizeInvite(input.invite, this.allowedOrigins) : undefined
    if (!text && !invite) throw new Error('Enter a message or game invite.')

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
    if (this.closed || !this.allowedFriends.has(friendPubkey)) return false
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
      const verified = verifyEncryptedPresenceProof(this.grantsByChannelPk, fromPeerId, packet.proof, now)
      if (!verified || verified.pubkey === this.ownerPubkey || !this.allowedFriends.has(verified.pubkey)) {
        return false
      }
      this.ingestPresence([verified])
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
      ? verifyEncryptedPresenceProof(this.grantsByChannelPk, fromPeerId, packet.proof, now)
      : null
    if (packet.proof && !proof) return false
    const known = this.peerToPubkey.get(fromPeerId)
    const sender =
      proof?.fipsPeer && proof.expiresAt > now
        ? { pubkey: proof.pubkey, peerFull: proof.fipsPeer }
        : known && known.expiresAt > now && this.allowedFriends.has(known.pubkey)
          ? known
          : null

    if (!sender) {
      if (!packet.proof) {
        const ask = encodeWire({ v: 1, type: 'need_proof', id: packet.id })
        void Promise.resolve(this.sendDatagram('02' + fromPeerId, ask)).catch(() => {})
      }
      return false
    }
    const { pubkey: senderPubkey, peerFull: senderPeerFull } = sender
    if (senderPubkey === this.ownerPubkey || !this.allowedFriends.has(senderPubkey)) return false

    const ack = encodeWire({ v: 1, type: 'ack', id: packet.id })
    void Promise.resolve(this.sendDatagram(senderPeerFull, ack)).catch(() => {})
    this.maybeDial(senderPeerFull)

    const dedupeKey = `${senderPubkey}:${packet.id}`
    if (this.seenInbound.has(dedupeKey)) return false
    if (this.seenInbound.size >= MAX_SEEN_IDS) {
      const oldest = this.seenInbound.values().next().value
      if (oldest) this.seenInbound.delete(oldest)
    }
    this.seenInbound.add(dedupeKey)

    if (proof) this.ingestPresence([proof])
    const incomingMsg: DirectMessage = {
      id: packet.id,
      from: senderPubkey,
      to: this.ownerPubkey,
      mine: false,
      text: packet.text ?? '',
      ...(packet.invite ? { invite: packet.invite } : {}),
      createdAt: this.nowMs(),
    }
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
    status: readGamesSettings().presenceStatus,
    connected: false,
    localFipsPeer: null,
    threads: new Map(),
    unread: new Map(),
    totalUnread: 0,
    friends: new Set(),
    friendList: [],
    outgoingRequests: [],
    incomingRequests: [],
    lastIncoming: null,
    presence: new Map(),
    wrapsReady: false,
    version: 0,
  }
}

let storeVersion = 0
const store = writable<FriendChatSnapshot>(emptySnapshot())

export const friendChatStore = {
  subscribe: store.subscribe,
}

interface FipsRuntime {
  localPeerFull: string
  sendDatagram: (dstPeerFull: string, payload: Uint8Array) => Promise<void>
  sendCallDatagram: (dstPeerFull: string, payload: Uint8Array) => Promise<void>
  dialPeer: (dstPeerFull: string) => void
  stop: () => void
}

interface ActiveSession {
  viewer: string
  status: PresenceStatus
  friendsStore: LocalFriendsStore
  engine: FriendChatEngine
  presence: PresenceController
  getGame: () => PresenceGame | null
  fips: FipsRuntime | null
  fipsStarting: boolean
  presenceSub: { close(): void } | null
  presenceSubKey: string
  presenceSubscribedAt: number
  wrapSub: { close(): void } | null
  wrapsReady: boolean
  expireTimer: ReturnType<typeof setInterval>
  connected: boolean
  localFipsPeer: string | null
  stopped: boolean
  sendingGrants: Set<string>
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
  const fips = current.fips
  if (!fips) return null
  return {
    viewer: current.viewer,
    connected: current.connected,
    sendDatagram: (dst, payload) => fips.sendCallDatagram(dst, payload),
    dialDirect: (dst) => fips.dialPeer(dst),
    sendHelloTo: (dst) => current.engine.sendHelloTo(dst),
    getFriendForFipsPeer: (fromPeerId) => current.engine.getFriendForFipsPeer(fromPeerId),
    getFriendFipsPeer: (friendPubkey) => current.engine.getPresence(friendPubkey)?.fipsPeer,
  }
}

let session: ActiveSession | null = null
let startingPromise: Promise<void> | null = null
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
  const presenceMap = session.engine.getAllPresence()
  observeVerifiedFriendPeers(
    [...presenceMap.values()].map((entry) => entry.fipsPeer).filter((peer): peer is string => Boolean(peer)),
  )
  store.set({
    viewer: session.viewer,
    active: true,
    status: session.status,
    connected: session.connected,
    localFipsPeer: session.localFipsPeer,
    threads: session.engine.getThreads(),
    unread: session.engine.getUnread(),
    totalUnread: session.engine.getTotalUnread(),
    friends: session.friendsStore.getFriendPubkeys(),
    friendList: session.friendsStore.getFriends(),
    outgoingRequests: session.friendsStore.getOutgoingRequests(),
    incomingRequests: session.friendsStore.getIncomingRequests(),
    lastIncoming,
    presence: presenceMap,
    wrapsReady: session.wrapsReady,
    version: storeVersion,
  })
}

function syncEngineFriends(current: ActiveSession) {
  const pubkeys = current.friendsStore.getFriendPubkeys()
  const grants = current.friendsStore.getGrants()
  current.engine.setFriendGrants(pubkeys, grants)
  syncPresenceSubscription(current, grants)
}

function reconnectPresence() {
  if (!session || session.stopped) return
  syncPresenceSubscription(session, session.friendsStore.getGrants(), true)
}

function refreshPresenceOnReturn() {
  if (!session || session.stopped || document.hidden) return
  session.engine.pruneExpiredPresence()
  if (Date.now() - session.presenceSubscribedAt >= PRESENCE_HEARTBEAT_MS) reconnectPresence()
}

function syncPresenceSubscription(current: ActiveSession, grants: readonly FriendPresenceGrant[], refresh = false) {
  if (current.stopped) return
  const key = grants
    .map((g) => `${g.channelPk}:${g.epoch}`)
    .sort()
    .join(',')
  if (!refresh && key === current.presenceSubKey) return
  current.presenceSubscribedAt = Date.now()
  current.presenceSub?.close()
  current.presenceSub = null
  current.presenceSubKey = key
  if (!grants.length) return

  const sub = subscribeEncryptedPresence(grants, (result) => {
    if (current.stopped || current.presenceSub !== sub) return
    current.engine.applyPresenceResult(result)
  })
  current.presenceSub = sub
  void fetchEncryptedPresence(grants, AbortSignal.timeout(4000))
    .then(({ online, cleared }) => {
      if (current.stopped || current.presenceSub !== sub) return
      for (const [pk, at] of cleared) current.engine.clearPresence(pk, at)
      if (online.size) current.engine.ingestPresence(online.values())
    })
    .catch(() => {})
}

async function deliverGrantToFriend(
  current: ActiveSession,
  targetPubkey: string,
  signer: PresenceSigner,
): Promise<boolean> {
  if (current.stopped || !current.friendsStore.isFriend(targetPubkey)) return false
  if (!signer.nip44) return false
  const channel = current.friendsStore.ensureChannel()
  const dedupeKey = `${targetPubkey}:${channel.epoch}`
  if (current.sendingGrants.has(dedupeKey)) return false
  current.sendingGrants.add(dedupeKey)
  try {
    const wrap = await buildFriendWrap(signer, targetPubkey, {
      v: 1,
      app: 'iris-games',
      type: 'presence_grant',
      channelPk: channel.channelPk,
      readSk: channel.readSk,
      epoch: channel.epoch,
    })
    const ok = await publishFriendWrap(wrap)
    if (ok && !current.stopped) {
      current.friendsStore.markGrantDelivered(targetPubkey, channel.epoch)
      emitStore()
    }
    return ok
  } catch {
    return false
  } finally {
    current.sendingGrants.delete(dedupeKey)
  }
}

async function flushPendingGrants(current: ActiveSession, signer: PresenceSigner) {
  if (current.stopped || !signer.nip44) return
  const pending = current.friendsStore.listPendingGrants()
  for (const pk of pending) {
    if (current.stopped) break
    await deliverGrantToFriend(current, pk, signer)
  }
}

async function handleIncomingWrapEvent(current: ActiveSession, wrap: Event, signer: PresenceSigner) {
  if (current.stopped || current.friendsStore.hasSeenWrap(wrap.id)) return
  const opened = await openFriendWrap(signer, wrap)
  if (current.stopped) return
  if (!opened) {
    current.friendsStore.markSeenWrap(wrap.id)
    return
  }
  const settings = readGamesSettings()
  const recent = readRecentPlayerSet(current.viewer, defaultFriendsStorage())
  const outcome = current.friendsStore.applyIncomingWrap(opened, settings.friendRequestPolicy, recent)
  if (outcome.action === 'ignored') return

  syncEngineFriends(current)
  emitStore()

  if (outcome.action === 'send_grant') {
    await deliverGrantToFriend(current, outcome.pubkey, signer)
  }
}

async function ensureWrapListener(current: ActiveSession, allowInteractive: boolean) {
  if (current.stopped || current.wrapSub) return
  const signer = await resolveBrowserSigner(current.viewer)
  if (current.stopped || current.wrapSub || !signer || !signer.nip44) return
  if (signer.interactive && !allowInteractive) return

  current.wrapsReady = true
  const since = Math.floor(Date.now() / 1000) - (FRIEND_WRAP_TTL_SEC + FRIEND_WRAP_JITTER_SEC)
  let queue: Promise<void> = Promise.resolve()
  current.wrapSub = subscribeFriendWraps(current.viewer, since, (wrap) => {
    if (current.stopped || current.friendsStore.hasSeenWrap(wrap.id)) return
    queue = queue.then(() => handleIncomingWrapEvent(current, wrap, signer)).catch(() => {})
  })
  emitStore()
  void flushPendingGrants(current, signer)
}

async function startFipsTransport(current: ActiveSession) {
  if (current.stopped || current.fips || current.fipsStarting || current.status !== 'online') return
  current.fipsStarting = true
  try {
    const [{ FipsNode, generateIdentity, toHex }, { WebSocketTransport }, { WebRtcTransport }] =
      await Promise.all([
        import('@fips/core'),
        import('@fips/transport-websocket'),
        import('@fips/transport-webrtc'),
      ])
    if (current.stopped || current.status !== 'online') return

    const identity = await generateIdentity()
    if (current.stopped || current.status !== 'online') {
      identity.secretKey.fill(0)
      return
    }
    const localPeerFull = toHex(identity.publicKey)
    const connections = new Set<RTCPeerConnection>()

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
      allowIncomingPeer: (key) => Boolean(!current.stopped && current.engine.isAllowedFipsPeer(key)),
      maxConnections: 16,
      ordered: false,
      maxRetransmits: 0,
      ...(typeof location !== 'undefined' && location.hostname === '127.0.0.1' ? { stunServers: [] } : {}),
    })

    const node = new FipsNode({
      identity,
      transports: [new WebSocketTransport({ seedUrls: fipsSeeds }), direct],
      strictClient: true,
    })

    const unregister = node.registerService(FRIEND_CHAT_PORT, ({ peerId, srcPort, payload }) => {
      if (srcPort !== FRIEND_CHAT_PORT || current.stopped) return
      current.engine.handleDatagram(peerId, payload)
    })

    const unregisterCall = node.registerService(CALL_PORT, ({ peerId, srcPort, payload }) => {
      if (srcPort !== CALL_PORT || current.stopped) return
      if (!current.engine.getFriendForFipsPeer(peerId)) return
      if (callPacketHandler) {
        callPacketHandler(peerId, payload)
        return
      }
      void import('./friend-call.ts')
        .then(({ handleIncomingFriendCallPacket }) => {
          handleIncomingFriendCallPacket(peerId, payload)
        })
        .catch(() => {})
    })

    let closed = false
    const fipsRuntime: FipsRuntime = {
      localPeerFull,
      sendDatagram: (dst, payload) =>
        node
          .sendDatagram({ dst, srcPort: FRIEND_CHAT_PORT, dstPort: FRIEND_CHAT_PORT, payload })
          .catch(() => {}),
      sendCallDatagram: (dst, payload) =>
        node
          .sendDatagram({ dst, srcPort: CALL_PORT, dstPort: CALL_PORT, payload })
          .catch(() => {}),
      dialPeer: (dst) => {
        void node.connect({ transport: 'webrtc', addr: dst }).catch(() => {})
      },
      stop: () => {
        if (closed) return
        closed = true
        unregister()
        unregisterCall()
        void node
          .stop()
          .catch(() => {})
          .finally(() => {
            for (const c of connections) c.close()
            identity.secretKey.fill(0)
          })
      },
    }

    current.fips = fipsRuntime
    current.engine.setLocalPeerFull(localPeerFull)

    const connectedSeeds = new Set<string>()
    node.on('peer', (event) => {
      if (current.stopped || current.fips !== fipsRuntime) return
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

    void node.start().catch(() => {
      /* FIPS unreachable; encrypted presence still works. */
    })
  } catch {
    /* Optional FIPS transport. */
  } finally {
    current.fipsStarting = false
  }
}

function stopFipsTransport(current: ActiveSession) {
  callSessionStopHook?.()
  const prev = current.fips
  current.fips = null
  current.connected = false
  current.localFipsPeer = null
  current.engine.setLocalPeerFull('')
  prev?.stop()
}

function applyPresenceStatus(current: ActiveSession, nextStatus: PresenceStatus) {
  if (current.stopped) return
  if (current.status === nextStatus) {
    void current.presence.sync()
    return
  }
  current.status = nextStatus
  if (nextStatus === 'online') {
    void current.presence.sync()
    void startFipsTransport(current)
  } else {
    stopFipsTransport(current)
    void current.presence.sync()
  }
  emitStore()
}

function syncPrivacyFromStorage(event: StorageEvent) {
  if (event.key !== null && event.key !== SETTINGS_STORAGE_KEY) return
  if (!session || session.stopped) return
  const settings = readGamesSettings()
  applyPresenceStatus(session, settings.presenceStatus)
  syncFriendRequestPolicy(settings.friendRequestPolicy)
}

export function leaveFriendGame(getter: () => PresenceGame | null, signOut: boolean) {
  if (!session || session.getGame !== getter) return
  if (signOut) {
    stopFriendChat()
    return
  }
  session.getGame = () => null
  void session.presence.sync()
}

export function rememberSessionPlayers(viewer: string, pubkeys: Iterable<string>) {
  if (!isHexPubkey(viewer)) return
  recordRecentPlayers(viewer, defaultFriendsStorage(), pubkeys, Date.now())
}

export function syncFriendRequestPolicy(policy: FriendRequestPolicy) {
  if (!session || session.stopped) return
  const recent = readRecentPlayerSet(session.viewer, defaultFriendsStorage())
  if (session.friendsStore.pruneIncomingByPolicy(policy, recent)) {
    emitStore()
  }
}

export function syncFriendChatPresence() {
  if (!session || session.stopped) return
  const settings = readGamesSettings()
  applyPresenceStatus(session, settings.presenceStatus)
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
    throw new Error('Sign in to send direct messages.')
  }
  return session.engine.sendMessage(friendPubkey, input, overrideFipsPeer)
}

export function retryFriendMessage(friendPubkey: string, messageId: string): boolean {
  if (!session || session.stopped) return false
  return session.engine.retryMessage(friendPubkey, messageId)
}

export function getFriendRelationStatus(viewer: string | null | undefined, targetPubkey: string): FriendRelationStatus {
  if (!viewer || !isHexPubkey(viewer) || !isHexPubkey(targetPubkey) || viewer === targetPubkey) return 'none'
  if (session && !session.stopped && session.viewer === viewer) {
    return session.friendsStore.statusFor(targetPubkey)
  }
  return new LocalFriendsStore({ owner: viewer }).statusFor(targetPubkey)
}

export async function syncFriendWrapsInteractive(viewer: string): Promise<void> {
  if (!isHexPubkey(viewer)) return
  await startFriendChat(viewer, undefined, { allowInteractive: true })
  if (session && !session.stopped && session.viewer === viewer) {
    refreshPresenceOnReturn()
    await ensureWrapListener(session, true)
  }
}

async function requireActiveSession(viewer: string): Promise<ActiveSession> {
  if (!isHexPubkey(viewer)) throw new Error('Sign in first.')
  if (!session || session.stopped || session.viewer !== viewer) {
    await startFriendChat(viewer, undefined, { allowInteractive: true })
  }
  if (!session || session.stopped || session.viewer !== viewer) {
    throw new Error('Sign in first.')
  }
  return session
}

async function requireEncryptSigner(viewer: string): Promise<PresenceSigner> {
  const signer = await resolveBrowserSigner(viewer)
  if (!signer || signer.pubkey !== viewer) {
    throw new Error('Sign in with your account first.')
  }
  if (!signer.nip44) {
    throw new Error('Your signing extension does not support private friend encryption.')
  }
  return signer
}

export async function sendPrivateFriendRequest(
  viewer: string,
  targetPubkey: string,
  name?: string | null,
): Promise<'friends' | 'outgoing'> {
  const current = await requireActiveSession(viewer)
  const signer = await requireEncryptSigner(viewer)
  const result = current.friendsStore.requestFriend(targetPubkey, name)
  syncEngineFriends(current)
  emitStore()

  if (result.status === 'friends') {
    if (result.needsGrant) {
      await deliverGrantToFriend(current, targetPubkey, signer)
    }
    void ensureWrapListener(current, true)
    return 'friends'
  }

  if (result.needsRequest) {
    const wrap = await buildFriendWrap(signer, targetPubkey, {
      v: 1,
      app: 'iris-games',
      type: 'friend_request',
    })
    await publishFriendWrap(wrap)
  }
  void ensureWrapListener(current, true)
  return 'outgoing'
}

export async function acceptPrivateFriendRequest(
  viewer: string,
  targetPubkey: string,
  name?: string | null,
): Promise<boolean> {
  const current = await requireActiveSession(viewer)
  const signer = await requireEncryptSigner(viewer)
  if (!current.friendsStore.acceptRequest(targetPubkey, name)) return false
  syncEngineFriends(current)
  emitStore()
  await deliverGrantToFriend(current, targetPubkey, signer)
  void ensureWrapListener(current, true)
  return true
}

export function declinePrivateFriendRequest(viewer: string, targetPubkey: string): boolean {
  if (!isHexPubkey(viewer) || !isHexPubkey(targetPubkey)) return false
  if (session && !session.stopped && session.viewer === viewer) {
    const ok = session.friendsStore.declineRequest(targetPubkey)
    if (ok) emitStore()
    return ok
  }
  return new LocalFriendsStore({ owner: viewer }).declineRequest(targetPubkey)
}

export function cancelPrivateFriendRequest(viewer: string, targetPubkey: string): boolean {
  if (!isHexPubkey(viewer) || !isHexPubkey(targetPubkey)) return false
  if (session && !session.stopped && session.viewer === viewer) {
    const ok = session.friendsStore.cancelOutgoingRequest(targetPubkey)
    if (ok) emitStore()
    return ok
  }
  return new LocalFriendsStore({ owner: viewer }).cancelOutgoingRequest(targetPubkey)
}

export async function addMutualGameFriend(
  viewer: string,
  targetPubkey: string,
  name?: string | null,
): Promise<void> {
  if (!isHexPubkey(viewer) || !isHexPubkey(targetPubkey) || viewer === targetPubkey) return
  const current = await requireActiveSession(viewer)
  const { needsGrant } = current.friendsStore.addMutualFriend(targetPubkey, name)
  syncEngineFriends(current)
  emitStore()
  if (needsGrant) {
    const signer = await resolveBrowserSigner(viewer)
    if (signer?.nip44) {
      await deliverGrantToFriend(current, targetPubkey, signer)
      void ensureWrapListener(current, true)
    }
  }
}

export async function removePrivateFriend(viewer: string, targetPubkey: string): Promise<boolean> {
  if (!isHexPubkey(viewer) || !isHexPubkey(targetPubkey)) return false
  const current = await requireActiveSession(viewer)
  const { removed, oldChannel, nextChannel, remainingFriends } = current.friendsStore.removeFriend(targetPubkey)
  if (!removed) return false

  if (nextChannel) current.engine.setLocalChannel(nextChannel)
  syncEngineFriends(current)
  emitStore()

  if (oldChannel) {
    void current.presence.clearChannel(oldChannel)
  }
  if (current.status === 'online') {
    void current.presence.sync()
  }

  if (remainingFriends.length) {
    const signer = await resolveBrowserSigner(viewer)
    if (signer?.nip44) {
      for (const pk of remainingFriends) {
        if (current.stopped) break
        await deliverGrantToFriend(current, pk, signer)
      }
    }
  }
  return true
}

export function stopFriendChat() {
  startGen++
  startingViewer = null
  startingPromise = null
  registerFriendPeerMatcher(null)
  clearObservedFriendPeers()
  const prev = session
  session = null
  callSessionStopHook?.()
  if (prev && !prev.stopped) {
    prev.stopped = true
    window.removeEventListener('storage', syncPrivacyFromStorage)
    window.removeEventListener('online', reconnectPresence)
    document.removeEventListener('visibilitychange', refreshPresenceOnReturn)
    clearInterval(prev.expireTimer)
    for (const pk of prev.engine.getThreads().keys()) closeNotificationsByTag('iris-games:dm:' + pk)
    lastBrowserNotifiedDmId = ''
    prev.presenceSub?.close()
    prev.wrapSub?.close()
    prev.presence.stop()
    prev.engine.close()
    stopFipsTransport(prev)
  }
  emitStore()
}

/**
 * Start the signed-in friends-only presence & messaging session for `viewer`.
 * Always watches accepted friends' encrypted presence channels (even while Invisible).
 * Publishes our encrypted channel heartbeat and connects FIPS only when `presenceStatus === 'online'`.
 */
export async function startFriendChat(
  viewer: string,
  gameGetter?: () => PresenceGame | null,
  options?: { allowInteractive?: boolean },
): Promise<void> {
  if (!isHexPubkey(viewer)) return
  if (session && !session.stopped && session.viewer === viewer) {
    if (gameGetter) session.getGame = gameGetter
    const nextStatus = readGamesSettings().presenceStatus
    applyPresenceStatus(session, nextStatus)
    if (options?.allowInteractive) {
      void ensureWrapListener(session, true)
    }
    return
  }
  if (startingViewer === viewer && startingPromise) {
    await startingPromise
    if (options?.allowInteractive && session && !session.stopped && session.viewer === viewer) {
      void ensureWrapListener(session, true)
    }
    return
  }
  stopFriendChat()
  const gen = ++startGen
  startingViewer = viewer

  const run = (async () => {
    try {
      const friendsStore = new LocalFriendsStore({ owner: viewer })
      const channel = friendsStore.ensureChannel()
      const settings = readGamesSettings()
      const extraOrigins = typeof location !== 'undefined' ? [location.origin] : []

      let currentRef: ActiveSession | null = null

      const engine = new FriendChatEngine({
        ownerPubkey: viewer,
        localPeerFull: '',
        localChannel: channel,
        allowedOrigins: extraOrigins,
        storage: defaultQueueStorage(),
        canSendLive: () => Boolean(currentRef && !currentRef.stopped && currentRef.connected),
        sendDatagram: (dst, payload) => currentRef?.fips?.sendDatagram(dst, payload),
        dialDirect: (dst) => currentRef?.fips?.dialPeer(dst),
        onUpdate: () => emitStore(),
      })

      const presence = createPresenceController({
        channel: () => currentRef?.friendsStore.getChannel() ?? null,
        game: () => currentRef?.getGame() ?? null,
        fipsPeer: () => (currentRef?.connected ? currentRef.localFipsPeer : null),
        nextTimestampSec: () => currentRef?.friendsStore.nextPresenceTimestampSec() ?? Math.floor(Date.now() / 1000),
        onSigned: (event) => {
          if (currentRef && !currentRef.stopped) {
            currentRef.engine.setLocalProof(event)
            if (currentRef.connected) currentRef.engine.flushQueued()
          }
        },
      })

      const expireTimer = setInterval(() => {
        if (currentRef && !currentRef.stopped) {
          currentRef.engine.pruneExpiredPresence()
        }
      }, 30_000)

      const current: ActiveSession = {
        viewer,
        status: settings.presenceStatus,
        friendsStore,
        engine,
        presence,
        getGame: gameGetter ?? (() => null),
        fips: null,
        fipsStarting: false,
        presenceSub: null,
        presenceSubKey: '',
        presenceSubscribedAt: 0,
        wrapSub: null,
        wrapsReady: false,
        expireTimer,
        connected: false,
        localFipsPeer: null,
        stopped: false,
        sendingGrants: new Set(),
      }
      currentRef = current

      if (gen !== startGen) {
        clearInterval(expireTimer)
        presence.stop()
        engine.close()
        return
      }

      session = current
      registerFriendPeerMatcher((peerId) =>
        Boolean(session && !session.stopped && session.engine.isAllowedFipsPeer(peerId)),
      )
      window.addEventListener('storage', syncPrivacyFromStorage)
      window.addEventListener('online', reconnectPresence)
      document.addEventListener('visibilitychange', refreshPresenceOnReturn)

      syncEngineFriends(current)
      emitStore()

      void ensureWrapListener(current, Boolean(options?.allowInteractive))

      if (current.status === 'online') {
        void current.presence.sync()
        void startFipsTransport(current)
      }
    } catch {
      /* Startup is best-effort. */
    } finally {
      if (startingViewer === viewer) {
        startingViewer = null
        startingPromise = null
      }
    }
  })()

  startingPromise = run
  await run
}
