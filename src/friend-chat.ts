import { writable } from 'svelte/store'
import type { Event } from 'nostr-tools/pure'
import { fipsSeeds } from './relays.ts'
import {
  GAMES_ORIGIN,
  createPresenceController,
  isFipsPeer,
  parsePresenceEvents,
  resolveBrowserSigner,
  type FriendPresence,
  type PresenceController,
  type PresenceGame,
} from './presence.ts'
import { isHexPubkey } from './publisher-trust.ts'
import {
  focusRegisteredDm,
  isAppInForeground,
  notifyBackgroundMessage,
} from './notifications.ts'

const WORLDS_ORIGIN = 'https://worlds.iris.to'

export const FRIEND_CHAT_PORT = 39521
export const MAX_DM_TEXT = 500
export const MAX_DM_PACKET_BYTES = 1280
export const MAX_MESSAGES_PER_THREAD = 80
export const MAX_THREADS = 64
const MAX_SEEN_IDS = 256
const RETRY_DELAYS_MS = [1200, 3000]
const DELIVERY_TIMEOUT_MS = 6500
const MSG_ID_RE = /^[0-9a-f]{12,32}$/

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
  status?: 'sending' | 'delivered' | 'failed'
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
  const allowed = new Set<string>([GAMES_ORIGIN, WORLDS_ORIGIN, ...extraOrigins])
  if (!allowed.has(parsed.origin)) return undefined
  const isLoopbackHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')
  if (parsed.protocol !== 'https:' && !isLoopbackHttp) return undefined
  if (parsed.pathname !== '/' && parsed.pathname !== '/index.html') return undefined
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
    Array.isArray(e.tags)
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
    const proof = data.proof !== undefined && isWireEventShape(data.proof) ? data.proof : undefined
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
  if (!parsed?.fipsPeer) return null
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
  retryDelaysMs?: readonly number[]
  deliveryTimeoutMs?: number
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
 * drops packets from non-friends, handles delivery acks/retries, and bounds all state.
 */
export class FriendChatEngine {
  readonly ownerPubkey: string
  readonly localPeerFull: string
  private readonly sendDatagram: FriendChatEngineOptions['sendDatagram']
  private readonly dialDirect?: FriendChatEngineOptions['dialDirect']
  private readonly allowedOrigins: readonly string[]
  private readonly nowMs: () => number
  private readonly onUpdate?: () => void
  private readonly retryDelaysMs: readonly number[]
  private readonly deliveryTimeoutMs: number

  private localProof: Event | null = null
  private allowedFriends = new Set<string>()
  private readonly peerToPubkey = new Map<string, { pubkey: string; peerFull: string; expiresAt: number }>()
  private readonly presenceByPubkey = new Map<string, FriendPresence>()
  private readonly threads = new Map<string, DirectMessage[]>()
  private readonly unread = new Map<string, number>()
  private readonly seenInbound = new Set<string>()
  private readonly pending = new Map<string, PendingOutbound>()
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
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS
    this.deliveryTimeoutMs = options.deliveryTimeoutMs ?? DELIVERY_TIMEOUT_MS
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
    this.allowedFriends = next
  }

  addAllowedFriend(pubkey: string) {
    if (isHexPubkey(pubkey) && pubkey !== this.ownerPubkey) {
      this.allowedFriends.add(pubkey)
    }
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
        }
        changed = true
      }
    }
    if (changed) this.notify()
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

    const dstPeerFull =
      (overrideFipsPeer && isFipsPeer(overrideFipsPeer) ? overrideFipsPeer : undefined) ??
      this.getPresence(friendPubkey)?.fipsPeer
    if (!dstPeerFull) throw new Error('Friend is not reachable online.')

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
    if (!dstPeerFull) return false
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
          msg.status = 'failed'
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
      if (!this.allowedFriends.has(verified.pubkey)) return false
      this.ingestPresence([verified])
      return true
    }

    if (packet.type === 'ack') {
      const item = this.pending.get(packet.id)
      if (!item || item.dstPeerFull.slice(2) !== fromPeerId) return false
      this.clearPending(packet.id)
      if (item.msg.status !== 'delivered') {
        item.msg.status = 'delivered'
        this.notify()
      }
      this.maybeDial(item.dstPeerFull)
      return true
    }

    if (packet.type === 'need_proof') {
      const item = this.pending.get(packet.id)
      if (!item || item.dstPeerFull.slice(2) !== fromPeerId) return false
      this.dispatchMessage(item.dstPeerFull, item.msg, true)
      return true
    }

    // packet.type === 'msg'
    let senderPubkey: string | undefined
    let senderPeerFull: string | undefined

    if (packet.proof) {
      const verified = verifyPresenceProof(fromPeerId, packet.proof, now)
      if (verified && verified.pubkey !== this.ownerPubkey) {
        if (!this.allowedFriends.has(verified.pubkey)) return false
        this.ingestPresence([verified])
        senderPubkey = verified.pubkey
        senderPeerFull = verified.fipsPeer
      }
    }

    if (!senderPubkey) {
      const known = this.peerToPubkey.get(fromPeerId)
      if (known && known.expiresAt > now) {
        if (!this.allowedFriends.has(known.pubkey)) return false
        senderPubkey = known.pubkey
        senderPeerFull = known.peerFull
      } else {
        // Ask sender for their signed NIP-38 presence proof (can be answered over either 02/03 prefix).
        const ask = encodeWire({ v: 1, type: 'need_proof', id: packet.id })
        void Promise.resolve(this.sendDatagram('02' + fromPeerId, ask)).catch(() => {})
        return false
      }
    }

    // Always ack valid messages from friends (even duplicates, in case our previous ack dropped).
    if (senderPeerFull) {
      const ack = encodeWire({ v: 1, type: 'ack', id: packet.id })
      void Promise.resolve(this.sendDatagram(senderPeerFull, ack)).catch(() => {})
      this.maybeDial(senderPeerFull)
    }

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
  connected: boolean
  localFipsPeer: string | null
  stopped: boolean
  allowedSeeded: boolean
}

let session: ActiveSession | null = null
let activeGameGetter: () => PresenceGame | null = () => null
let startingViewer: string | null = null
let startGen = 0
let lastBrowserNotifiedDmId = ''

async function notifyFriendDmInBackground(msg: DirectMessage) {
  if (isAppInForeground()) return
  let senderName = 'Friend'
  try {
    const [{ get }, { publisherDirectory }, { publisherLabel }] = await Promise.all([
      import('svelte/store'),
      import('./publisher-directory.ts'),
      import('./profile-name.ts'),
    ])
    const profile = get(publisherDirectory).profiles.get(msg.from) ?? null
    senderName = publisherLabel(msg.from, profile)
  } catch {
    /* Fallback to generic sender title if profile lookup is unavailable. */
  }
  const body = msg.invite
    ? msg.text
      ? `Invited you to ${msg.invite.game}: ${msg.text}`
      : `Invited you to ${msg.invite.game}`
    : msg.text
  if (!body) return
  notifyBackgroundMessage({
    id: 'dm:' + msg.id,
    title: senderName,
    body,
    tag: 'iris-games:dm:' + msg.from,
    onClick: () => {
      focusRegisteredDm(msg.from)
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
  if (lastIncoming && lastIncoming.id !== lastBrowserNotifiedDmId) {
    lastBrowserNotifiedDmId = lastIncoming.id
    void notifyFriendDmInBackground(lastIncoming)
  }
  store.set({
    viewer: session.viewer,
    active: true,
    connected: session.connected,
    localFipsPeer: session.localFipsPeer,
    threads: session.engine.getThreads(),
    unread: session.engine.getUnread(),
    totalUnread: session.engine.getTotalUnread(),
    lastIncoming,
    presence: session.engine.getAllPresence(),
    version: storeVersion,
  })
}

async function seedAllowedFriends(current: ActiveSession) {
  if (current.stopped || current.allowedSeeded) return
  current.allowedSeeded = true
  try {
    const [{ directFollowsFor, ensureGraph, fetchPublisherContext, hydrateCached, setViewer }, { favoritePubkeysFor }] =
      await Promise.all([import('./publisher-directory.ts'), import('./user-relations.ts')])
    if (current.stopped) return
    const syncLocal = () => {
      if (current.stopped) return
      const allowed = new Set<string>([
        ...directFollowsFor(current.viewer),
        ...favoritePubkeysFor(current.viewer),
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
  if (!session || session.stopped || !session.connected) {
    throw new Error('Go online to send direct messages.')
  }
  return session.engine.sendMessage(friendPubkey, input, overrideFipsPeer)
}

export function retryFriendMessage(friendPubkey: string, messageId: string): boolean {
  if (!session || session.stopped || !session.connected) return false
  return session.engine.retryMessage(friendPubkey, messageId)
}

export function stopFriendChat() {
  startGen++
  startingViewer = null
  const prev = session
  session = null
  if (prev && !prev.stopped) {
    prev.stopped = true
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
      sendDatagram: (dst, payload) =>
        node
          .sendDatagram({ dst, srcPort: FRIEND_CHAT_PORT, dstPort: FRIEND_CHAT_PORT, payload })
          .catch(() => {}),
      dialDirect: (dst) => {
        void node.connect({ transport: 'webrtc', addr: dst }).catch(() => {})
      },
      onUpdate: () => emitStore(),
    })

    const unregister = node.registerService(FRIEND_CHAT_PORT, ({ peerId, srcPort, payload }) => {
      if (srcPort !== FRIEND_CHAT_PORT) return
      engine.handleDatagram(peerId, payload)
    })

    let fipsClosed = false
    const stopFips = () => {
      if (fipsClosed) return
      fipsClosed = true
      unregister()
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
      connected: false,
      localFipsPeer: null,
      stopped: false,
      allowedSeeded: false,
    }

    const presence = createPresenceController({
      resolveSigner: () => resolveBrowserSigner(viewer),
      game: () => current.getGame(),
      fipsPeer: () => (current.connected ? current.localFipsPeer : null),
      onSigned: (event) => {
        if (!current.stopped) current.engine.setLocalProof(event)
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
          if (nowConnected) void current.presence.sync()
        }
      }
    })

    session = current
    startingViewer = null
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
