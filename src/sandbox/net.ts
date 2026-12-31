import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import type { FipsIdentity } from '@fips/core'
import type { FipsDatagramEndpoint } from '@fips/tcp'
import { verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { isHexPubkey, type SessionAccess, type SessionAdmission } from '../publisher-trust.ts'
import { decodeJoinToken, encodeJoinToken, extractHashParam } from '../haps-address.ts'
import {
  NET_DATA,
  NET_JOIN,
  NET_LEAVE,
  ROLE_CLIENT,
  ROLE_HOST,
  type NetInMessage,
  type NetOutMessage,
} from './abi.ts'
import { NetInbox, dispatchOutbox } from './net-frames.ts'
import {
  SessionChatQueue,
  TYPE_CHAT,
  TYPE_CHAT_ACK,
  decodeChatAck,
  decodeChatPacket,
  encodeChatAck,
  encodeChatPacket,
  randomChatId,
  sanitizeChatName,
  sanitizeChatText,
  type SessionChatMessage,
} from './session-chat.ts'
import {
  SESSION_VOICE_PORT,
  TYPE_PEER_DIRECTORY,
  TYPE_VOICE,
  decodePeerDirectory,
  encodePeerDirectory,
  isVoiceMediaPacket,
  type PeerDirectoryEntry,
  type SessionVoicePacket,
} from './session-voice.ts'
import {
  SessionVoiceMesh,
  type SessionVoiceMeshMetrics,
  type VoiceCongestionLevel,
} from './voice-mesh.ts'
import { attachSessionFiles, type SessionFiles } from './session-files.ts'

export {
  SESSION_VOICE_PORT,
  TYPE_CHAT,
  TYPE_CHAT_ACK,
  TYPE_PEER_DIRECTORY,
  TYPE_VOICE,
  type SessionChatMessage,
  type SessionVoiceMeshMetrics,
  type SessionVoicePacket,
  type VoiceCongestionLevel,
}

export type JoinTarget = { kind: 'fips'; peer: string; secret: string }

export type NetSessionStatus = 'idle' | 'connecting' | 'hosting' | 'connected' | 'closed' | 'error'

export type AuthSigner = {
  pubkey: string
  signEvent(draft: EventTemplate): Event | Promise<Event>
}

export type HostCredentials = {
  fipsSecretKey: string
  roomSecret: string
}

export type CloseOptions = {
  sendLeave?: boolean
}

export type HostOptions = {
  access?: SessionAccess
  maxPlayers?: number
  maxConnections?: number
  signer?: AuthSigner
  checkPeer?: (guestPubkey: string) => SessionAdmission
  fipsSecretKey?: string
  roomSecret?: string
  createLink?: (onPacket: (fromAddr: string, data: Uint8Array) => void) => RawLink & { peerFull: string }
}

export type JoinOptions = {
  signer?: AuthSigner
  timeoutMs?: number
  createLink?: (onPacket: (fromAddr: string, data: Uint8Array) => void) => RawLink
}

export type ConnectedPeer = {
  peerId: number
  pubkey?: string
  isHost?: boolean
  rttMs?: number
  direct?: boolean
}

export type NetLinkStats = {
  rttMs?: number
  direct?: boolean
}

export class AuthRequiredError extends Error {
  readonly access: 'follows' | 'fof'
  constructor(access: 'follows' | 'fof') {
    super(
      access === 'follows'
        ? 'Sign in to join this follows-only session.'
        : 'Sign in to join this friends-of-friends session.',
    )
    this.name = 'AuthRequiredError'
    this.access = access
  }
}

export class AuthRejectedError extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = 'AuthRejectedError'
  }
}

export type NetSession = {
  readonly role: number
  readonly peerId: number
  readonly peerCount: number
  readonly isConnected: boolean
  drainInbox(maxBytes?: number): NetInMessage[]
  sendOutbox(messages: NetOutMessage[] | ArrayBuffer): void
  sendChat?(text: string, displayName?: string): SessionChatMessage | null
  sendVoice?(opusBytes: Uint8Array, seq: number, timestampMs: number): void
  setVoiceListen?(enabled: boolean): void
  setVoiceSpeakArmed?(armed: boolean): void
  setVoiceBackground?(background: boolean): void
  getVoiceMetrics?(): SessionVoiceMeshMetrics | undefined
  getLinkStats?(): NetLinkStats
  kickPeer?(peerId: number): boolean
  close(options?: CloseOptions): void
}

export type NetCallbacks = {
  onStatus(status: NetSessionStatus, detail?: string): void
  onWelcome?(peerId: number, seed: number): void
  onPeersChanged?(count: number, peers: ConnectedPeer[]): void
  onFriendRequest?(fromPubkey: string): void
  onFriendAccepted?(fromPubkey: string): void
  onChat?(msg: SessionChatMessage): void
  onChatDeliveryFailed?(id: string): void
  onVoice?(packet: SessionVoicePacket): void
  onHostRestarted?(): void
}

const PORT = 39514
const SEEDS = ['wss://fips2.iris.to/fips', 'wss://fips1.iris.to/fips']
export const MAX_PEERS = 63
export const MAX_PLAYERS = MAX_PEERS + 1
export const MAX_MESH_PEERS = 8
export const MAX_MESH_PLAYERS = MAX_MESH_PEERS + 1
export const MAX_FRAG = 900
const MAX_SEEN_IDS = 8192
const RETRANSMIT_MS = 220
const MAX_RETRIES = 25
const MAX_RETRANSMIT_PER_TICK = 24
const MAX_REORDER_BUFFERED = 64
const REORDER_TIMEOUT_MS = 6_500
const INITIAL_SYNC_TIMEOUT_MS = 500
export const PEER_TIMEOUT_MS = 14_000
export const HOST_SILENCE_RECONNECT_MS = 10_000
export const JOIN_SLOW_MS = 3_000
export const JOIN_TIMEOUT_MS = 60_000
const AUTH_NONCE_TTL_MS = 30_000
const MAX_PENDING_AUTH = 64
const AUTH_KIND = 22242
const AUTH_APP = 'iris-games/p2p-auth/v1'

export const TYPE_HELLO = 1
export const TYPE_WELCOME = 2
export const TYPE_LEAVE = 3
export const TYPE_PING = 4
export const TYPE_PONG = 5
export const TYPE_UNRELIABLE = 6
export const TYPE_REL_FRAG = 7
export const TYPE_REL_ACK = 8
const TYPE_AUTH_CHALLENGE = 9
const TYPE_AUTH_PROOF = 10
const TYPE_AUTH_REJECT = 11
const TYPE_PEER_PROOF = 12
const TYPE_FRIEND_REQ = 13
const TYPE_FRIEND_ACCEPT = 14
const TYPE_PEER_LEFT = 15
const TYPE_ROSTER = 16
export const TYPE_REJOIN = 21

const REJOIN_COOLDOWN_MS = 1000
const REJOIN_STALE_MS = 5000
const MAX_REJOIN_TRACKED = 64
const SECRET_KEY_HEX_RE = /^[0-9a-f]{64}$/
const ROOM_SECRET_HEX_RE = /^(?:[0-9a-f]{2}){16,32}$/
const ZERO_SECRET_HEX = '0'.repeat(64)

const MAX_SEEN_FRIEND_EVENTS = 256

const textDecoder = new TextDecoder()

function tagVal(tags: string[][], key: string): string | undefined {
  const hits = tags.filter((t) => t[0] === key)
  return hits.length === 1 && typeof hits[0][1] === 'string' ? hits[0][1] : undefined
}

export function parseJoin(hash: string): JoinTarget | undefined {
  const raw = extractHashParam(hash, 'join')
  const fips = raw ? decodeJoinToken(raw) : undefined
  if (fips) return { kind: 'fips', peer: fips.peer, secret: fips.secret }
  return undefined
}

export function formatJoin(target: JoinTarget): string {
  return `#join=${encodeJoinToken(target.peer, target.secret)}`
}

export function roomTag(secret: string): Uint8Array {
  return sha256(utf8ToBytes('iris-games/p2p/v1/' + secret)).subarray(0, 16)
}

export function sameTag(packet: Uint8Array, tag: Uint8Array): boolean {
  if (packet.byteLength < 17) return false
  for (let i = 0; i < 16; i++) if (packet[i] !== tag[i]) return false
  return true
}

export function wrapPacket(tag: Uint8Array, type: number, body?: Uint8Array): Uint8Array {
  const out = new Uint8Array(17 + (body?.byteLength ?? 0))
  out.set(tag, 0)
  out[16] = type
  if (body) out.set(body, 17)
  return out
}

export type PingTracker = {
  seq: number
  pendingSeq?: number
  pendingAt?: number
  lastSentAt: number
  rttMs?: number
}

export function createPingTracker(): PingTracker {
  return { seq: 0, lastSentAt: 0 }
}

export function encodePingBody(seq: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, seq >>> 0, true)
  return out
}

export function decodePingSeq(body: Uint8Array): number | undefined {
  if (body.byteLength < 4) return undefined
  return new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, true)
}

export function pongEchoBody(body: Uint8Array): Uint8Array | undefined {
  return body.byteLength > 0 ? body.subarray(0, Math.min(8, body.byteLength)) : undefined
}

export function sendPingProbe(
  tracker: PingTracker,
  link: RawLink | undefined,
  addr: string,
  tag: Uint8Array,
  now: number,
) {
  if (!link || !addr) return
  const seq = (tracker.seq + 1) >>> 0
  tracker.seq = seq
  tracker.pendingSeq = seq
  tracker.pendingAt = now
  tracker.lastSentAt = now
  link.send(addr, wrapPacket(tag, TYPE_PING, encodePingBody(seq)))
}

export function acceptPongProbe(tracker: PingTracker, body: Uint8Array, now: number): boolean {
  if (tracker.pendingAt === undefined) return false
  const seq = decodePingSeq(body)
  if (seq !== undefined && tracker.pendingSeq !== undefined && seq !== tracker.pendingSeq) return false
  const next = Math.max(0, Math.min(9999, Math.round(now - tracker.pendingAt)))
  tracker.pendingAt = undefined
  tracker.pendingSeq = undefined
  if (tracker.rttMs === next) return false
  tracker.rttMs = next
  return true
}

export function summarizeLinkStats(peers: ReadonlyArray<{ rttMs?: number; direct?: boolean }>): NetLinkStats {
  if (peers.length === 0) return {}
  let maxRtt: number | undefined
  let allHaveDirect = true
  let allDirect = true
  for (const p of peers) {
    if (p.rttMs !== undefined) {
      maxRtt = maxRtt === undefined ? p.rttMs : Math.max(maxRtt, p.rttMs)
    }
    if (p.direct === undefined) allHaveDirect = false
    else if (!p.direct) allDirect = false
  }
  return {
    ...(maxRtt !== undefined ? { rttMs: maxRtt } : {}),
    ...(allHaveDirect ? { direct: allDirect } : {}),
  }
}

type PendingFrag = {
  targetAddr: string
  packet: Uint8Array
  sentAt: number
  retries: number
}

type Reassembly = {
  channel: number
  total: number
  received: number
  parts: (Uint8Array | undefined)[]
  createdAt: number
}

export type ReliableMessage = { channel: number; payload: Uint8Array }

interface PeerOrderState {
  nextExpected: number
  synced: boolean
  ready: Map<number, { msg: ReliableMessage; bufferedAt: number }>
}

export class ReliableCodec {
  private nextMsgIds = new Map<string, number>()
  private pending = new Map<string, PendingFrag>()
  private incoming = new Map<string, Reassembly>()
  private seen = new Map<string, number>()
  private order = new Map<string, PeerOrderState>()

  private allocMsgId(targetAddr: string): number {
    const next = this.nextMsgIds.get(targetAddr) ?? 1
    const after = ((next + 1) >>> 0) || 1
    this.nextMsgIds.set(targetAddr, after)
    return next
  }

  private orderState(fromAddr: string): PeerOrderState {
    let state = this.order.get(fromAddr)
    if (!state) {
      state = { nextExpected: 1, synced: false, ready: new Map() }
      this.order.set(fromAddr, state)
    }
    return state
  }

  private hasLowerIncoming(fromAddr: string, id: number): boolean {
    const prefix = fromAddr + ':'
    for (const key of this.incoming.keys()) {
      if (!key.startsWith(prefix)) continue
      const incId = Number(key.slice(prefix.length))
      if (incId < id) return true
    }
    return false
  }

  private flushReady(state: PeerOrderState, out: ReliableMessage[]) {
    while (true) {
      const item = state.ready.get(state.nextExpected)
      if (!item) break
      state.ready.delete(state.nextExpected)
      state.synced = true
      state.nextExpected = ((state.nextExpected + 1) >>> 0) || 1
      out.push(item.msg)
    }
  }

  private minReadyId(state: PeerOrderState): number | undefined {
    let min: number | undefined
    for (const id of state.ready.keys()) {
      if (min === undefined || id < min) min = id
    }
    return min
  }

  private enqueueOrdered(fromAddr: string, msgId: number, msg: ReliableMessage, now: number): ReliableMessage[] {
    const state = this.orderState(fromAddr)
    if (msgId < state.nextExpected) return []
    const delivered: ReliableMessage[] = []
    if (msgId === state.nextExpected) {
      state.synced = true
      state.nextExpected = ((msgId + 1) >>> 0) || 1
      delivered.push(msg)
      this.flushReady(state, delivered)
      return delivered
    }
    if (!state.ready.has(msgId)) {
      state.ready.set(msgId, { msg, bufferedAt: now })
    }
    while (state.ready.size >= MAX_REORDER_BUFFERED) {
      const min = this.minReadyId(state)
      if (min === undefined) break
      state.nextExpected = min
      this.flushReady(state, delivered)
    }
    return delivered
  }

  encode(
    tag: Uint8Array,
    targetAddr: string,
    channel: number,
    payload: Uint8Array,
    now: number,
  ): Uint8Array[] {
    const msgId = this.allocMsgId(targetAddr)
    const total = Math.max(1, Math.ceil(payload.byteLength / MAX_FRAG))
    const packets: Uint8Array[] = []
    for (let idx = 0; idx < total; idx++) {
      const start = idx * MAX_FRAG
      const slice = payload.subarray(start, Math.min(payload.byteLength, start + MAX_FRAG))
      const body = new Uint8Array(9 + slice.byteLength)
      const view = new DataView(body.buffer)
      view.setUint32(0, msgId, true)
      view.setUint8(4, channel & 0xff)
      view.setUint16(5, idx, true)
      view.setUint16(7, total, true)
      body.set(slice, 9)
      const packet = wrapPacket(tag, TYPE_REL_FRAG, body)
      const key = `${targetAddr}:${msgId}:${idx}`
      this.pending.set(key, { targetAddr, packet, sentAt: now, retries: 0 })
      packets.push(packet)
    }
    return packets
  }

  onAck(fromAddr: string, body: Uint8Array) {
    if (body.byteLength < 6) return
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
    const msgId = view.getUint32(0, true)
    const idx = view.getUint16(4, true)
    this.pending.delete(`${fromAddr}:${msgId}:${idx}`)
  }

  onFrag(
    tag: Uint8Array,
    fromAddr: string,
    body: Uint8Array,
    now: number,
  ): { ack: Uint8Array; completed?: ReliableMessage; delivered?: ReliableMessage[] } | undefined {
    if (body.byteLength < 9) return undefined
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
    const msgId = view.getUint32(0, true)
    const channel = view.getUint8(4)
    const idx = view.getUint16(5, true)
    const total = view.getUint16(7, true)
    if (msgId === 0 || total === 0 || total > 80 || idx >= total) return undefined

    const ackBody = new Uint8Array(6)
    const ackView = new DataView(ackBody.buffer)
    ackView.setUint32(0, msgId, true)
    ackView.setUint16(4, idx, true)
    const ack = wrapPacket(tag, TYPE_REL_ACK, ackBody)

    const seenKey = `${fromAddr}:${msgId}`
    if (this.seen.has(seenKey)) return { ack }

    if (total === 1) {
      this.rememberSeen(seenKey, now)
      const delivered = this.enqueueOrdered(fromAddr, msgId, { channel, payload: body.slice(9) }, now)
      return delivered.length ? { ack, completed: delivered[0], delivered } : { ack }
    }

    let state = this.incoming.get(seenKey)
    if (!state) {
      if (this.incoming.size >= 128) return undefined
      state = { channel, total, received: 0, parts: new Array(total), createdAt: now }
      this.incoming.set(seenKey, state)
    } else if (state.total !== total || state.channel !== channel || idx >= state.total) {
      return undefined
    }
    if (!state.parts[idx]) {
      state.parts[idx] = body.slice(9)
      state.received++
    }
    if (state.received === state.total) {
      this.incoming.delete(seenKey)
      this.rememberSeen(seenKey, now)
      let fullLen = 0
      for (const p of state.parts) fullLen += p!.byteLength
      const payload = new Uint8Array(fullLen)
      let off = 0
      for (const p of state.parts) {
        payload.set(p!, off)
        off += p!.byteLength
      }
      const delivered = this.enqueueOrdered(fromAddr, msgId, { channel: state.channel, payload }, now)
      return delivered.length ? { ack, completed: delivered[0], delivered } : { ack }
    }
    return { ack }
  }

  private rememberSeen(key: string, now: number) {
    if (this.seen.size >= MAX_SEEN_IDS) {
      const oldest = this.seen.keys().next().value
      if (oldest !== undefined) this.seen.delete(oldest)
    }
    this.seen.set(key, now)
  }

  pollRetransmits(
    now: number,
    send: (addr: string, packet: Uint8Array) => void,
    onDelivered?: (fromAddr: string, msg: ReliableMessage) => void,
  ) {
    if (this.pending.size === 0 && this.incoming.size === 0 && this.seen.size === 0 && this.order.size === 0) return
    let resent = 0
    for (const [key, item] of this.pending) {
      if (now - item.sentAt < RETRANSMIT_MS) continue
      if (item.retries >= MAX_RETRIES) {
        this.pending.delete(key)
        continue
      }
      if (resent >= MAX_RETRANSMIT_PER_TICK) break
      item.sentAt = now
      item.retries++
      resent++
      send(item.targetAddr, item.packet)
    }
    for (const [key, state] of this.incoming) {
      if (now - state.createdAt > 12_000) this.incoming.delete(key)
    }
    for (const [key, ts] of this.seen) {
      if (now - ts > 30_000) this.seen.delete(key)
    }
    for (const [addr, state] of this.order) {
      while (state.ready.size > 0) {
        const min = this.minReadyId(state)
        if (min === undefined) break
        const head = state.ready.get(min)!
        const waitMs =
          !state.synced && !this.hasLowerIncoming(addr, min)
            ? INITIAL_SYNC_TIMEOUT_MS
            : REORDER_TIMEOUT_MS
        if (now - head.bufferedAt < waitMs) break
        state.nextExpected = min
        const flushed: ReliableMessage[] = []
        this.flushReady(state, flushed)
        if (onDelivered) {
          for (const msg of flushed) onDelivered(addr, msg)
        }
      }
    }
  }

  dropPeer(addr: string) {
    this.nextMsgIds.delete(addr)
    this.order.delete(addr)
    const prefix = addr + ':'
    for (const key of this.pending.keys()) if (key.startsWith(prefix)) this.pending.delete(key)
    for (const key of this.incoming.keys()) if (key.startsWith(prefix)) this.incoming.delete(key)
    for (const key of this.seen.keys()) if (key.startsWith(prefix)) this.seen.delete(key)
  }
}

export type RawLink = {
  localAddr: string
  peerFull?: string
  identity?: FipsIdentity
  rememberPeerFull?(peerFull: string): void
  tryDirect?(targetPeerFull?: string): void
  closeDirect?(peerAddr: string): void
  isDirect?(addr: string): boolean
  getDirectPeers?(): ReadonlySet<string>
  setDirectListener?(listener: ((addr: string, direct: boolean) => void) | undefined): void
  addDirectListener?(listener: (addr: string, direct: boolean) => void): () => void
  registerPort?(port: number, handler: (fromAddr: string, data: Uint8Array) => void): () => void
  sendPort?(dstAddr: string, port: number, data: Uint8Array): Promise<void>
  setVoiceCongestionListener?(listener: ((level: VoiceCongestionLevel) => void) | undefined): void
  /** Lowest priority: file packets leave only between game and voice packets. */
  files?: {
    endpoint: FipsDatagramEndpoint
    fullAddr(addr: string): string
    /** 0 = the line is free, 2 = game packets are held up. */
    pressure(): VoiceCongestionLevel
  }
  send(dstAddr: string, data: Uint8Array): void
  close(): void
}

const MAX_FILE_PACKETS_IN_FLIGHT = 4

interface QueuedVoiceSend {
  dst: string
  port: number
  data: Uint8Array
  resolve: () => void
}

/**
 * Strict Gameplay > Voice > Files outbound scheduler.
 * - Game packets (`sendGame`) bypass immediately with zero queueing.
 * - Voice packets (`sendVoice`) yield whenever game traffic is in-flight (`gameInFlight > 0`)
 *   or voice concurrency reaches its cap (`maxVoiceInFlight = 4`).
 * - Under game latency pressure or queue overflow, stale voice media (`IC04`/`IB01`) is dropped
 *   immediately and congestion level steps 0 -> 1 -> 2 (4 -> 2 -> 1 active speakers).
 */
export class VoicePriorityScheduler {
  private readonly maxVoiceInFlight: number
  private readonly maxMediaQueue: number
  private readonly maxControlQueue = 32
  private readonly mediaQueue: QueuedVoiceSend[] = []
  private readonly controlQueue: QueuedVoiceSend[] = []
  private readonly fileQueue: QueuedVoiceSend[] = []
  private readonly dispatch: (dst: string, port: number, data: Uint8Array) => Promise<void>
  private onCongestion?: (level: VoiceCongestionLevel) => void

  private gameInFlight = 0
  private voiceInFlight = 0
  private fileInFlight = 0
  private congestion: VoiceCongestionLevel = 0
  private pressureUntil = 0
  private heavyUntil = 0
  private droppedMedia = 0
  private flushScheduled = false
  private closed = false

  constructor(
    dispatch: (dst: string, port: number, data: Uint8Array) => Promise<void>,
    options?: {
      maxVoiceInFlight?: number
      maxMediaQueue?: number
      onCongestion?: (level: VoiceCongestionLevel) => void
    },
  ) {
    this.dispatch = dispatch
    this.maxVoiceInFlight = options?.maxVoiceInFlight ?? 4
    this.maxMediaQueue = options?.maxMediaQueue ?? 8
    this.onCongestion = options?.onCongestion
  }

  setCongestionListener(listener: ((level: VoiceCongestionLevel) => void) | undefined) {
    this.onCongestion = listener
    listener?.(this.congestion)
  }

  get congestionLevel(): VoiceCongestionLevel {
    return this.congestion
  }

  /** The level as of now, also when nothing was sent for a while. */
  pressure(): VoiceCongestionLevel {
    this.updateCongestion(performance.now())
    return this.congestion
  }

  get droppedMediaCount(): number {
    return this.droppedMedia
  }

  private updateCongestion(now: number) {
    let next: VoiceCongestionLevel = 0
    if (now < this.heavyUntil) next = 2
    else if (now < this.pressureUntil) next = 1
    if (next !== this.congestion) {
      this.congestion = next
      this.onCongestion?.(next)
    }
  }

  private bumpPressure(heavy: boolean, now: number) {
    this.pressureUntil = Math.max(this.pressureUntil, now + 2000)
    if (heavy) this.heavyUntil = Math.max(this.heavyUntil, now + 2000)
    this.updateCongestion(now)
  }

  sendGame(dst: string, port: number, data: Uint8Array): Promise<void> {
    if (this.closed) return Promise.resolve()
    const t0 = performance.now()
    this.gameInFlight++
    if (this.gameInFlight >= 6) this.bumpPressure(false, t0)
    const p = this.dispatch(dst, port, data)
      .catch(() => {})
      .finally(() => {
        this.gameInFlight = Math.max(0, this.gameInFlight - 1)
        const now = performance.now()
        const dur = now - t0
        if (dur >= 25) this.bumpPressure(true, now)
        else if (dur >= 12) this.bumpPressure(false, now)
        else this.updateCongestion(now)
        if (this.gameInFlight === 0) this.scheduleFlush()
      })
    return p
  }

  sendVoice(dst: string, port: number, data: Uint8Array): Promise<void> {
    if (this.closed) return Promise.resolve()
    const now = performance.now()
    this.updateCongestion(now)
    const isMedia = isVoiceMediaPacket(data)

    // Fast path when link is completely idle of game traffic and below voice concurrency cap.
    if (this.gameInFlight === 0 && this.voiceInFlight < this.maxVoiceInFlight && this.controlQueue.length === 0 && (!isMedia || this.mediaQueue.length === 0)) {
      return this.launchVoice(dst, port, data)
    }

    if (isMedia) {
      const cap = Math.min(
        this.maxMediaQueue,
        this.congestion === 2 ? 2 : this.congestion === 1 ? 4 : this.maxMediaQueue,
      )
      if (this.mediaQueue.length >= cap) {
        this.droppedMedia++
        this.bumpPressure(this.droppedMedia % 4 === 0, now)
        return Promise.resolve()
      }
      return new Promise<void>((resolve) => {
        this.mediaQueue.push({ dst, port, data, resolve })
        this.scheduleFlush()
      })
    }

    if (this.controlQueue.length >= this.maxControlQueue) {
      const dropped = this.controlQueue.shift()
      dropped?.resolve()
    }
    return new Promise<void>((resolve) => {
      this.controlQueue.push({ dst, port, data, resolve })
      this.scheduleFlush()
    })
  }

  /** Each stream waits for its packet to leave, so this queue holds at most one packet per player. */
  sendFile(dst: string, port: number, data: Uint8Array): Promise<void> {
    if (this.closed) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.fileQueue.push({ dst, port, data, resolve })
      this.scheduleFlush()
    })
  }

  private launchVoice(dst: string, port: number, data: Uint8Array): Promise<void> {
    this.voiceInFlight++
    return this.dispatch(dst, port, data)
      .catch(() => {})
      .finally(() => {
        this.voiceInFlight = Math.max(0, this.voiceInFlight - 1)
        this.scheduleFlush()
      })
  }

  private scheduleFlush() {
    if (this.flushScheduled || this.closed) return
    if (this.controlQueue.length === 0 && this.mediaQueue.length === 0 && this.fileQueue.length === 0) return
    this.flushScheduled = true
    queueMicrotask(() => {
      this.flushScheduled = false
      this.flush()
    })
  }

  flush() {
    if (this.closed || this.gameInFlight > 0) return
    while (this.gameInFlight === 0 && this.voiceInFlight < this.maxVoiceInFlight) {
      const item = this.controlQueue.shift() ?? this.mediaQueue.shift()
      if (!item) break
      void this.launchVoice(item.dst, item.port, item.data).finally(item.resolve)
    }
    while (this.gameInFlight === 0 && this.voiceInFlight === 0 && this.fileInFlight < MAX_FILE_PACKETS_IN_FLIGHT) {
      const item = this.fileQueue.shift()
      if (!item) break
      this.fileInFlight++
      void this.dispatch(item.dst, item.port, item.data)
        .catch(() => {})
        .finally(() => {
          this.fileInFlight--
          item.resolve()
          this.scheduleFlush()
        })
    }
  }

  close() {
    this.closed = true
    while (this.controlQueue.length) this.controlQueue.shift()!.resolve()
    while (this.mediaQueue.length) this.mediaQueue.shift()!.resolve()
    while (this.fileQueue.length) this.fileQueue.shift()!.resolve()
  }
}

export function isMobileVoiceViewport(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    navigator.maxTouchPoints > 0 &&
    typeof window !== 'undefined' &&
    window.innerWidth < 768
  )
}

export function attachVoiceMesh(
  link: RawLink,
  roomId: string,
  options: {
    isGameHost: boolean
    localPeerId?: number
    listenEnabled: boolean
    speakArmed?: boolean
    background: boolean
    onVoice: (packet: SessionVoicePacket) => void
  },
): { mesh: SessionVoiceMesh; detachDirect?: () => void } | undefined {
  if (!link.identity || !link.registerPort || !link.sendPort) return undefined
  const mesh = new SessionVoiceMesh({
    roomId,
    identity: link.identity,
    isGameHost: options.isGameHost,
    localPeerId: options.localPeerId,
    mobile: isMobileVoiceViewport(),
    background: options.background,
    listenEnabled: options.listenEnabled,
    speakArmed: options.speakArmed,
    sendDatagram: (dst, payload) => link.sendPort!(dst, SESSION_VOICE_PORT, payload),
    registerHandler: (handler) => link.registerPort!(SESSION_VOICE_PORT, handler),
    getDirectPeers: link.getDirectPeers ? () => link.getDirectPeers!() : undefined,
    tryDirect: link.tryDirect ? (peerFull) => link.tryDirect!(peerFull) : undefined,
    onVoice: options.onVoice,
  })
  const detachDirect = link.addDirectListener?.(() => mesh.refreshTopology())
  link.setVoiceCongestionListener?.((level) => mesh.setCongestionLevel(level))
  return {
    mesh,
    detachDirect: () => {
      link.setVoiceCongestionListener?.(undefined)
      detachDirect?.()
    },
  }
}

export async function createFipsLink(
  acceptIncoming: boolean,
  hostPeerFull: string | undefined,
  allowPeer: (peerKey: string) => boolean,
  onPacket: (fromAddr: string, data: Uint8Array) => void,
  signal: AbortSignal,
  maxConnections = MAX_PEERS,
  secretKey?: Uint8Array,
): Promise<RawLink & { peerFull: string }> {
  const [{ FipsNode, generateIdentity, identityFromSecretKey, toHex }, { WebSocketTransport }, { WebRtcTransport }] =
    await Promise.all([
      import('@fips/core'),
      import('@fips/transport-websocket'),
      import('@fips/transport-webrtc'),
    ])

  let identity: FipsIdentity
  if (secretKey && secretKey.byteLength === 32) {
    try {
      identity = await identityFromSecretKey(secretKey.slice())
    } catch {
      identity = await generateIdentity()
    }
  } else {
    identity = await generateIdentity()
  }
  // identity.publicKey is already a 33-byte compressed secp256k1 key (66 hex chars: 02/03 + xOnly).
  // FipsNode peerId is the 32-byte x-only hex (64 chars).
  const peerFull = toHex(identity.publicKey)
  const peerHex = toHex(identity.xOnlyPubkey)
  const connections = new Set<RTCPeerConnection>()
  const knownFullKeys = new Map<string, string>()
  const directConnectedPeers = new Set<string>()
  const directCanonicalPeers = new Set<string>()
  const dialAfterByPeer = new Map<string, number>()
  let legacyDirectListener: ((addr: string, direct: boolean) => void) | undefined
  const extraDirectListeners = new Set<(addr: string, direct: boolean) => void>()

  if (hostPeerFull && /^0[23][0-9a-f]{64}$/.test(hostPeerFull)) {
    knownFullKeys.set(hostPeerFull.slice(2), hostPeerFull)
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
    acceptConnections: acceptIncoming,
    allowIncomingPeer: (key) => acceptIncoming && allowPeer(key.slice(-64)),
    maxConnections,
    ordered: false,
    maxRetransmits: 0,
    ...(location.hostname === '127.0.0.1' ? { stunServers: [] } : {}),
  })

  const node = new FipsNode({
    identity,
    transports: [new WebSocketTransport({ seedUrls: SEEDS, maxSendQueue: 2048 }), direct],
    strictClient: true,
  })

  let admit!: () => void
  const online = new Promise<void>((resolve) => {
    admit = resolve
  })
  node.on('peer', (event) => {
    if (event.remoteAddr.transport === 'websocket' && event.state === 'connected') admit()
    if (event.remoteAddr.transport === 'webrtc') {
      const isNowDirect = event.state === 'connected'
      const had = directConnectedPeers.has(event.peerId)
      if (isNowDirect) {
        directConnectedPeers.add(event.peerId)
        directCanonicalPeers.add(`02${event.peerId}`)
      } else {
        directConnectedPeers.delete(event.peerId)
        directCanonicalPeers.delete(`02${event.peerId}`)
      }
      if (had !== isNowDirect) {
        legacyDirectListener?.(event.peerId, isNowDirect)
        for (const listener of extraDirectListeners) listener(event.peerId, isNowDirect)
      }
    }
  })

  const unregister = node.registerService(PORT, ({ peerId, srcPort, payload }) => {
    if (signal.aborted || srcPort !== PORT) return
    onPacket(peerId, payload)
  })

  try {
    await node.start()
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(Error('Could not connect to multiplayer network.')), 12_000)
      const abort = () => {
        clearTimeout(deadline)
        reject(signal.reason)
      }
      signal.addEventListener('abort', abort, { once: true })
      void online.then(() => {
        signal.removeEventListener('abort', abort)
        clearTimeout(deadline)
        resolve()
      })
    })
  } catch (err) {
    unregister()
    void node.stop().catch(() => {})
    for (const c of connections) c.close()
    identity.secretKey.fill(0)
    throw err
  }

  const inFlight = new Set<Promise<unknown>>()
  const extraUnregisters = new Set<() => void>()
  let closing = false

  function resolveDst(dstAddr: string): string {
    return dstAddr.length === 66 ? dstAddr : (knownFullKeys.get(dstAddr) ?? '02' + dstAddr)
  }

  const scheduler = new VoicePriorityScheduler((dst, port, payload) => {
    const pending = node
      .sendDatagram({ dst, srcPort: port, dstPort: port, payload })
      .catch(() => {})
    inFlight.add(pending)
    void pending.finally(() => inFlight.delete(pending))
    return pending
  })

  return {
    localAddr: peerHex,
    peerFull,
    identity,
    rememberPeerFull(full: string) {
      if (/^0[23][0-9a-f]{64}$/.test(full)) {
        knownFullKeys.set(full.slice(2), full)
      }
    },
    isDirect(addr: string) {
      const short = addr.length === 66 ? addr.slice(2) : addr
      return directConnectedPeers.has(short)
    },
    getDirectPeers() {
      return directCanonicalPeers
    },
    setDirectListener(listener: ((addr: string, direct: boolean) => void) | undefined) {
      legacyDirectListener = listener
    },
    addDirectListener(listener: (addr: string, direct: boolean) => void) {
      extraDirectListeners.add(listener)
      return () => {
        extraDirectListeners.delete(listener)
      }
    },
    registerPort(port: number, handler: (fromAddr: string, data: Uint8Array) => void) {
      const unreg = node.registerService(port, ({ peerId, srcPort, payload }) => {
        if (closing || signal.aborted || srcPort !== port) return
        handler(peerId, payload)
      })
      extraUnregisters.add(unreg)
      return () => {
        extraUnregisters.delete(unreg)
        unreg()
      }
    },
    sendPort(dstAddr: string, port: number, data: Uint8Array) {
      if (closing) return Promise.resolve()
      const dst = resolveDst(dstAddr)
      if (port === SESSION_VOICE_PORT) {
        return scheduler.sendVoice(dst, port, data)
      }
      return scheduler.sendGame(dst, port, data)
    },
    setVoiceCongestionListener(listener: ((level: VoiceCongestionLevel) => void) | undefined) {
      scheduler.setCongestionListener(listener)
    },
    files: {
      endpoint: {
        registerService(port, handler) {
          const unreg = node.registerService(port, handler)
          extraUnregisters.add(unreg)
          return () => {
            extraUnregisters.delete(unreg)
            unreg()
          }
        },
        sendDatagram: ({ dst, dstPort, payload }) =>
          closing ? Promise.resolve() : scheduler.sendFile(resolveDst(dst), dstPort, payload),
      },
      fullAddr: resolveDst,
      pressure: () => scheduler.pressure(),
    },
    send(dstAddr: string, data: Uint8Array) {
      if (closing) return
      const dst = resolveDst(dstAddr)
      void scheduler.sendGame(dst, PORT, data)
    },
    tryDirect(targetPeerFull = hostPeerFull) {
      if (closing || !targetPeerFull || !/^0[23][0-9a-f]{64}$/.test(targetPeerFull)) return
      const short = targetPeerFull.slice(2)
      if (short === peerHex || directConnectedPeers.has(short)) return
      const now = performance.now()
      if (now <= (dialAfterByPeer.get(short) ?? 0)) return
      dialAfterByPeer.set(short, now + 30_000)
      knownFullKeys.set(short, targetPeerFull)
      void node.connect({ transport: 'webrtc', addr: targetPeerFull }).catch(() => {})
    },
    closeDirect(peerAddr: string) {
      if (closing) return
      const short = peerAddr.length === 66 ? peerAddr.slice(2) : peerAddr
      const full = knownFullKeys.get(short) ?? `02${short}`
      directConnectedPeers.delete(short)
      directCanonicalPeers.delete(`02${short}`)
      dialAfterByPeer.delete(short)
      void direct.close({ transport: 'webrtc', addr: full }).catch(() => {})
    },
    close() {
      if (closing) return
      closing = true
      scheduler.close()
      unregister()
      for (const unreg of extraUnregisters) unreg()
      extraUnregisters.clear()
      extraDirectListeners.clear()
      const finish = () => {
        void node.stop().catch(() => {})
        for (const c of connections) c.close()
        identity.secretKey.fill(0)
      }
      if (inFlight.size === 0) {
        finish()
        return
      }
      // Give queued TYPE_LEAVE datagrams a brief window to encrypt and flush before tearing down sockets.
      void Promise.race([
        Promise.allSettled([...inFlight]).then(() => new Promise((r) => setTimeout(r, 20))),
        new Promise((r) => setTimeout(r, 100)),
      ]).then(finish)
    },
  }
}

export class SandboxNet implements NetSession {
  readonly role: number
  private callbacks: NetCallbacks
  private codec = new ReliableCodec()
  private chatQueue = new SessionChatQueue()
  private voiceMesh?: SessionVoiceMesh
  private files?: SessionFiles
  private detachVoiceDirect?: () => void
  private voiceListen = true
  private voiceSpeakArmed = false
  private voiceBackground = typeof document !== 'undefined' ? document.visibilityState !== 'visible' : false
  private voicePeerIdToAddr = new Map<number, string>()
  private voicePeerAddrs = new Set<string>()
  private inbox = new NetInbox()
  private link?: RawLink & { peerFull?: string; tryDirect?: (targetPeerFull?: string) => void }
  private tag: Uint8Array = new Uint8Array(16)
  private timer?: ReturnType<typeof setInterval>
  private abort = new AbortController()
  private closed = false

  // Host state
  private seed = 0
  private nextPeerId = 1
  private maxPeers = MAX_PEERS
  private access: SessionAccess = 'link'
  private hostSigner?: AuthSigner
  private hostPubkey?: string
  private hostProof?: Event
  private checkPeer?: (guestPubkey: string) => SessionAdmission
  private pendingAuth = new Map<string, { nonce: string; createdAt: number }>()
  private rejoinSentAt = new Map<string, number>()
  private hostFipsSecretKey?: string
  private hostRoomSecret?: string
  private addrToPeer = new Map<
    string,
    {
      peerId: number
      seen: number
      pubkey?: string
      proof?: Event
      ping: PingTracker
      direct?: boolean
      proofSyncAt?: number
      proofSyncRemaining?: number
    }
  >()
  private peerToAddr = new Map<number, string>()

  // Client state
  private hostAddr = ''
  private assignedPeerId = 0
  private lastHostSeen = 0
  private connected = false
  private hostPing = createPingTracker()
  private hostDirect?: boolean
  private joinSigner?: AuthSigner
  private announcedPeer?: string
  private ownPeerProof?: { pkt: Uint8Array; sentAt: number; remaining: number }
  private authInFlight = false
  private authProofSent = false
  private lastAuthProof?: Uint8Array
  private rejectJoin?: (err: Error) => void
  private clientRoster = new Map<number, ConnectedPeer>()
  private seenFriendEvents = new Set<string>()
  private tagHex = ''

  joinTarget?: JoinTarget

  constructor(role: number, callbacks: NetCallbacks) {
    this.role = role
    this.callbacks = callbacks
  }

  get peerId() {
    return this.role === ROLE_CLIENT ? this.assignedPeerId : 0
  }

  get peerCount() {
    return this.role === ROLE_HOST ? this.addrToPeer.size : this.connected ? 1 : 0
  }

  get maxPlayers() {
    return this.maxPeers + 1
  }

  setMaxPlayers(limit: number) {
    if (!Number.isFinite(limit)) return
    this.maxPeers = Math.max(1, Math.min(MAX_PEERS, Math.round(limit) - 1))
  }

  get isConnected() {
    return this.role === ROLE_HOST ? !this.closed && !!this.link : this.connected
  }

  getHostCredentials(): HostCredentials | undefined {
    if (this.role !== ROLE_HOST || this.closed || !this.hostFipsSecretKey || !this.hostRoomSecret) {
      return undefined
    }
    return {
      fipsSecretKey: this.hostFipsSecretKey,
      roomSecret: this.hostRoomSecret,
    }
  }

  getConnectedPeers(): ConnectedPeer[] {
    if (this.role === ROLE_HOST) {
      return [...this.addrToPeer.values()].map(({ peerId, pubkey, ping, direct }) => ({
        peerId,
        pubkey,
        isHost: false,
        ...(ping.rttMs !== undefined ? { rttMs: ping.rttMs } : {}),
        ...(direct !== undefined ? { direct } : {}),
      }))
    }
    if (!this.connected) return []
    return [...this.clientRoster.values()]
      .filter((entry) => entry.peerId !== this.assignedPeerId)
      .map(({ peerId, pubkey, isHost }) => ({
        peerId,
        pubkey,
        isHost,
        ...(peerId === 0 && this.hostPing.rttMs !== undefined ? { rttMs: this.hostPing.rttMs } : {}),
        ...(peerId === 0 && this.hostDirect !== undefined ? { direct: this.hostDirect } : {}),
      }))
  }

  getLinkStats(): NetLinkStats {
    if (this.role === ROLE_HOST) {
      return summarizeLinkStats(this.getConnectedPeers())
    }
    if (!this.connected) return {}
    return {
      ...(this.hostPing.rttMs !== undefined ? { rttMs: this.hostPing.rttMs } : {}),
      ...(this.hostDirect !== undefined ? { direct: this.hostDirect } : {}),
    }
  }

  private onDirectChange(addr: string, direct: boolean) {
    if (this.closed || !this.link) return
    const now = performance.now()
    if (this.role === ROLE_HOST) {
      const peer = this.addrToPeer.get(addr)
      if (!peer || peer.direct === direct) return
      peer.direct = direct
      sendPingProbe(peer.ping, this.link, addr, this.tag, now)
      this.emitPeersChanged()
    } else if (this.role === ROLE_CLIENT && this.connected && addr === this.hostAddr) {
      if (this.hostDirect === direct) return
      this.hostDirect = direct
      sendPingProbe(this.hostPing, this.link, this.hostAddr, this.tag, now)
      this.emitPeersChanged()
    }
  }

  private emitPeersChanged() {
    const peers = this.getConnectedPeers()
    this.callbacks.onPeersChanged?.(peers.length, peers)
  }

  private encodePeerProofPacket(peerId: number, proof: Event): Uint8Array {
    const encoded = utf8ToBytes(JSON.stringify(proof))
    const body = new Uint8Array(2 + encoded.byteLength)
    new DataView(body.buffer).setUint16(0, peerId & 0xffff, true)
    body.set(encoded, 2)
    return wrapPacket(this.tag, TYPE_PEER_PROOF, body)
  }

  private decodePeerProofPacket(body: Uint8Array): { peerId: number; event: Event } | null {
    if (body.byteLength < 4 || body.byteLength > 2050) return null
    const peerId = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint16(0, true)
    try {
      const event = JSON.parse(textDecoder.decode(body.subarray(2))) as Event
      return { peerId, event }
    } catch {
      return null
    }
  }

  private verifyIdentityEvent(
    event: Event,
    expectedRole: 'host' | 'peer',
    expectedPeerAddr?: string,
    expectedHostAddr?: string,
  ): boolean {
    const nowSec = Math.floor(Date.now() / 1000)
    const okShape =
      !!event &&
      event.kind === AUTH_KIND &&
      isHexPubkey(event.pubkey) &&
      typeof event.sig === 'string' &&
      event.sig.length === 128 &&
      typeof event.content === 'string' &&
      event.content.length === 0 &&
      Number.isSafeInteger(event.created_at) &&
      Math.abs(nowSec - event.created_at) <= 3600 &&
      Array.isArray(event.tags) &&
      event.tags.length <= 8 &&
      tagVal(event.tags, 'app') === AUTH_APP &&
      tagVal(event.tags, 'room') === this.tagHex &&
      tagVal(event.tags, 'role') === expectedRole &&
      (!expectedPeerAddr || tagVal(event.tags, 'peer') === expectedPeerAddr) &&
      (!expectedHostAddr || tagVal(event.tags, 'host') === expectedHostAddr)
    return okShape && verifyEvent(event)
  }

  private verifyFriendEvent(
    event: Event,
    expectedAction: 'req' | 'accept',
    expectedTo?: string,
  ): { from: string; to: string; id: string } | null {
    const nowSec = Math.floor(Date.now() / 1000)
    const to = Array.isArray(event?.tags) ? tagVal(event.tags, 'to') : undefined
    const okShape =
      !!event &&
      event.kind === AUTH_KIND &&
      isHexPubkey(event.pubkey) &&
      typeof event.id === 'string' &&
      isHexPubkey(event.id) &&
      typeof event.sig === 'string' &&
      event.sig.length === 128 &&
      typeof event.content === 'string' &&
      event.content.length === 0 &&
      Number.isSafeInteger(event.created_at) &&
      Math.abs(nowSec - event.created_at) <= 300 &&
      Array.isArray(event.tags) &&
      event.tags.length <= 8 &&
      tagVal(event.tags, 'app') === AUTH_APP &&
      tagVal(event.tags, 'room') === this.tagHex &&
      tagVal(event.tags, 'friend') === expectedAction &&
      typeof to === 'string' &&
      isHexPubkey(to) &&
      to !== event.pubkey &&
      (!expectedTo || to === expectedTo)
    if (!okShape || !verifyEvent(event)) return null
    return { from: event.pubkey, to: to!, id: event.id }
  }

  private markFriendEventSeen(id: string): boolean {
    if (this.seenFriendEvents.has(id)) return false
    if (this.seenFriendEvents.size >= MAX_SEEN_FRIEND_EVENTS) {
      const oldest = this.seenFriendEvents.values().next().value
      if (oldest) this.seenFriendEvents.delete(oldest)
    }
    this.seenFriendEvents.add(id)
    return true
  }

  private async signIdentityProof(signer: AuthSigner, role: 'host' | 'peer'): Promise<Event | null> {
    if (!this.link || !this.tagHex) return null
    const tags: string[][] = [
      ['app', AUTH_APP],
      ['room', this.tagHex],
      ['role', role],
      ['peer', this.link.localAddr],
    ]
    if (role === 'peer' && this.hostAddr) tags.push(['host', this.hostAddr])
    try {
      const signed = await signer.signEvent({
        kind: AUTH_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags,
        content: '',
      })
      if (
        this.verifyIdentityEvent(
          signed,
          role,
          this.link.localAddr,
          role === 'peer' ? this.hostAddr : undefined,
        )
      ) {
        return signed
      }
    } catch {
      /* Identity proof is optional; guests stay playable without signing. */
    }
    return null
  }

  async announceIdentity(signer: AuthSigner): Promise<boolean> {
    if (this.closed || !this.link) return false
    if (this.role === ROLE_HOST) {
      if (this.hostProof?.pubkey === signer.pubkey) return true
      const proof = await this.signIdentityProof(signer, 'host')
      if (!proof || this.closed || !this.link) return false
      this.hostSigner = signer
      this.hostPubkey = signer.pubkey
      this.hostProof = proof
      const pkt = this.encodePeerProofPacket(0, proof)
      for (const addr of this.addrToPeer.keys()) {
        this.link.send(addr, pkt)
      }
      return true
    }
    if (this.role === ROLE_CLIENT && this.connected) {
      // A peer can only have one verified identity for the life of this link.
      if (this.announcedPeer) return this.announcedPeer === signer.pubkey
      const proof = await this.signIdentityProof(signer, 'peer')
      if (!proof || this.closed || !this.link) return false
      this.joinSigner = signer
      this.announcedPeer = signer.pubkey
      const pkt = this.encodePeerProofPacket(this.assignedPeerId, proof)
      this.link.send(this.hostAddr, pkt)
      this.ownPeerProof = { pkt, sentAt: performance.now(), remaining: 3 }
      return true
    }
    return false
  }

  async sendFriendRequest(targetPubkey: string, signer: AuthSigner): Promise<boolean> {
    return this.sendFriendAction('req', targetPubkey, signer)
  }

  async acceptFriendRequest(fromPubkey: string, signer: AuthSigner): Promise<boolean> {
    return this.sendFriendAction('accept', fromPubkey, signer)
  }

  private async sendFriendAction(
    action: 'req' | 'accept',
    targetPubkey: string,
    signer: AuthSigner,
  ): Promise<boolean> {
    if (
      this.closed ||
      !this.link ||
      !this.tagHex ||
      !isHexPubkey(targetPubkey) ||
      targetPubkey === signer.pubkey
    ) {
      return false
    }
    let signed: Event
    try {
      signed = await signer.signEvent({
        kind: AUTH_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['app', AUTH_APP],
          ['room', this.tagHex],
          ['friend', action],
          ['to', targetPubkey],
        ],
        content: '',
      })
    } catch {
      return false
    }
    if (this.verifyFriendEvent(signed, action, targetPubkey)?.from !== signer.pubkey) return false
    const pkt = wrapPacket(
      this.tag,
      action === 'req' ? TYPE_FRIEND_REQ : TYPE_FRIEND_ACCEPT,
      utf8ToBytes(JSON.stringify(signed)),
    )
    if (this.role === ROLE_HOST) {
      for (const [addr, peer] of this.addrToPeer) {
        if (peer.pubkey === targetPubkey) {
          this.link.send(addr, pkt)
          return true
        }
      }
      return false
    }
    if (this.role === ROLE_CLIENT && this.connected) {
      if (!this.getConnectedPeers().some((peer) => peer.pubkey === targetPubkey)) return false
      this.link.send(this.hostAddr, pkt)
      return true
    }
    return false
  }

  private sendRosterTo(dstAddr: string) {
    if (!this.link) return
    if (this.hostProof) {
      this.link.send(dstAddr, this.encodePeerProofPacket(0, this.hostProof))
    }
    for (const [addr, peer] of this.addrToPeer) {
      if (addr !== dstAddr && peer.proof) {
        this.link.send(dstAddr, this.encodePeerProofPacket(peer.peerId, peer.proof))
      }
    }
  }

  private broadcastPeerLeft(peerId: number) {
    if (!this.link) return
    const body = new Uint8Array(2)
    new DataView(body.buffer).setUint16(0, peerId & 0xffff, true)
    const pkt = wrapPacket(this.tag, TYPE_PEER_LEFT, body)
    for (const addr of this.addrToPeer.keys()) {
      this.link.send(addr, pkt)
    }
  }

  async host(seed: number, options?: HostOptions): Promise<JoinTarget> {
    this.seed = seed | 0
    this.access = options?.access ?? 'link'
    this.maxPeers =
      options?.maxPlayers !== undefined && Number.isFinite(options.maxPlayers)
        ? Math.max(1, Math.min(MAX_PEERS, Math.round(options.maxPlayers) - 1))
        : MAX_PEERS
    const maxConn =
      options?.maxConnections !== undefined && Number.isFinite(options.maxConnections)
        ? Math.max(this.maxPeers, Math.min(MAX_PEERS, Math.round(options.maxConnections)))
        : this.maxPeers
    this.hostSigner = options?.signer
    this.hostPubkey = options?.signer?.pubkey
    this.hostProof = undefined
    this.checkPeer = options?.checkPeer
    this.callbacks.onStatus('connecting')
    const secret =
      options?.roomSecret && ROOM_SECRET_HEX_RE.test(options.roomSecret)
        ? options.roomSecret
        : bytesToHex(randomBytes(24))
    const suppliedSecretKey =
      options?.fipsSecretKey &&
      SECRET_KEY_HEX_RE.test(options.fipsSecretKey) &&
      options.fipsSecretKey !== ZERO_SECRET_HEX
        ? hexToBytes(options.fipsSecretKey)
        : undefined
    this.tag = roomTag(secret)
    this.tagHex = bytesToHex(this.tag)

    const fips = options?.createLink
      ? options.createLink((from, data) => this.onPacket(from, data))
      : await createFipsLink(
          true,
          undefined,
          (key) => this.addrToPeer.has(key),
          (from, data) => this.onPacket(from, data),
          this.abort.signal,
          maxConn,
          suppliedSecretKey,
        )
    if (this.closed || this.abort.signal.aborted) {
      fips.close()
      throw new DOMException('Connection canceled.', 'AbortError')
    }
    this.link = fips
    this.hostRoomSecret = secret
    this.hostFipsSecretKey = fips.identity
      ? bytesToHex(fips.identity.secretKey)
      : suppliedSecretKey
        ? bytesToHex(suppliedSecretKey)
        : undefined
    this.link.setDirectListener?.((addr, direct) => this.onDirectChange(addr, direct))
    this.initVoiceMesh(true, 0)
    this.files = attachSessionFiles(this.link, { members: () => this.addrToPeer.keys() })
    if (this.hostSigner) {
      this.hostProof = (await this.signIdentityProof(this.hostSigner, 'host')) ?? undefined
      if (this.closed || this.abort.signal.aborted) {
        throw new DOMException('Connection canceled.', 'AbortError')
      }
    }
    const target: JoinTarget = { kind: 'fips', peer: fips.peerFull, secret }
    this.joinTarget = target
    this.startLoop()
    this.callbacks.onStatus('hosting')
    return target
  }

  async join(target: JoinTarget, options?: JoinOptions): Promise<{ peerId: number; seed: number }> {
    this.joinTarget = target
    this.joinSigner = options?.signer
    this.announcedPeer = undefined
    this.authInFlight = false
    this.authProofSent = false
    this.lastAuthProof = undefined
    this.clientRoster.clear()
    this.tag = roomTag(target.secret)
    this.tagHex = bytesToHex(this.tag)
    this.callbacks.onStatus('connecting')

    this.hostAddr = target.peer.slice(2)
    this.hostPing = createPingTracker()
    this.hostDirect = undefined
    this.voicePeerIdToAddr.clear()
    this.voicePeerAddrs.clear()
    const fips = options?.createLink
      ? options.createLink((from, data) => this.onPacket(from, data))
      : await createFipsLink(
          true,
          target.peer,
          (key) => key === this.hostAddr || ((this.voiceListen || this.voiceSpeakArmed) && this.voicePeerAddrs.has(key)),
          (from, data) => this.onPacket(from, data),
          this.abort.signal,
          isMobileVoiceViewport() ? 8 : MAX_PEERS,
        )
    if (this.closed || this.abort.signal.aborted) {
      fips.close()
      throw new DOMException('Connection canceled.', 'AbortError')
    }
    this.link = fips
    this.link.setDirectListener?.((addr, direct) => this.onDirectChange(addr, direct))
    this.initVoiceMesh(false, 0)
    this.files = attachSessionFiles(this.link, {
      members: () => (this.connected ? this.voicePeerAddrs : []),
      hub: () => this.hostAddr,
    })

    const joinNow = performance.now()
    this.lastHostSeen = joinNow
    this.joinStartedAt = joinNow
    this.lastPing = joinNow
    this.startLoop()

    return new Promise((resolve, reject) => {
      let settled = false
      let deadline: ReturnType<typeof setTimeout> | undefined
      let authExtended = false
      const cleanup = () => {
        clearTimeout(deadline)
        this.abort.signal.removeEventListener('abort', onAbort)
        this.rejectJoin = undefined
      }
      const settleReject = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        this.close()
        this.callbacks.onStatus('error', err.message)
        reject(err)
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(new DOMException('Connection canceled.', 'AbortError'))
      }
      if (this.abort.signal.aborted) {
        onAbort()
        return
      }
      this.abort.signal.addEventListener('abort', onAbort, { once: true })
      this.rejectJoin = settleReject

      const timeoutMs = options?.timeoutMs ?? JOIN_TIMEOUT_MS
      const armDeadline = (ms: number) => {
        clearTimeout(deadline)
        deadline = setTimeout(() => {
          if (this.connected) return
          if (this.authInFlight && !authExtended) {
            authExtended = true
            armDeadline(15_000)
            return
          }
          settleReject(Error('Host is not reachable anymore. The session may have ended.'))
        }, ms)
      }
      armDeadline(timeoutMs)

      const origWelcome = this.callbacks.onWelcome
      this.callbacks.onWelcome = (peerId, seed) => {
        if (settled) return
        settled = true
        cleanup()
        this.callbacks.onWelcome = origWelcome
        origWelcome?.(peerId, seed)
        resolve({ peerId, seed })
      }

      // Send initial HELLO immediately.
      this.link?.send(this.hostAddr, wrapPacket(this.tag, TYPE_HELLO))
    })
  }

  private startLoop() {
    this.timer = setInterval(() => this.tick(), 120)
  }

  private lastPing = 0
  private joinStartedAt = 0
  private sendChatPacket(addr: string, id: string, pkt: Uint8Array, now: number) {
    this.chatQueue.trackSend(addr, id, pkt, now)
    this.link?.send(addr, pkt)
  }

  sendChat(text: string, displayName?: string): SessionChatMessage | null {
    if (this.closed || !this.link) return null
    const cleanText = sanitizeChatText(text)
    if (!cleanText) return null
    const cleanName = sanitizeChatName(displayName)
    const id = randomChatId()
    const now = performance.now()
    const createdAt = Date.now()
    if (this.role === ROLE_HOST) {
      if (this.addrToPeer.size === 0) return null
      const pkt = encodeChatPacket(this.tag, {
        id,
        peerId: 0,
        text: cleanText,
        ...(cleanName ? { name: cleanName } : {}),
      })
      if (!pkt) return null
      this.chatQueue.trackLocal(id, this.addrToPeer.size)
      for (const addr of this.addrToPeer.keys()) {
        this.sendChatPacket(addr, id, pkt, now)
      }
      return {
        id,
        peerId: 0,
        pubkey: this.hostPubkey,
        isHost: true,
        name: cleanName || 'Host',
        text: cleanText,
        mine: true,
        createdAt,
      }
    }
    if (this.role === ROLE_CLIENT && this.connected && this.hostAddr) {
      const pkt = encodeChatPacket(this.tag, {
        id,
        text: cleanText,
        ...(cleanName ? { name: cleanName } : {}),
      })
      if (!pkt) return null
      this.chatQueue.trackLocal(id, 1)
      this.sendChatPacket(this.hostAddr, id, pkt, now)
      return {
        id,
        peerId: this.assignedPeerId,
        pubkey: this.joinSigner?.pubkey,
        isHost: false,
        name: cleanName || `Guest ${this.assignedPeerId}`,
        text: cleanText,
        mine: true,
        createdAt,
      }
    }
    return null
  }

  private initVoiceMesh(isGameHost: boolean, localPeerId: number) {
    this.detachVoiceDirect?.()
    this.detachVoiceDirect = undefined
    this.voiceMesh?.close()
    this.voiceMesh = undefined
    if (!this.link || !this.tagHex) return
    const attached = attachVoiceMesh(this.link, this.tagHex, {
      isGameHost,
      localPeerId,
      listenEnabled: this.voiceListen,
      speakArmed: this.voiceSpeakArmed,
      background: this.voiceBackground,
      onVoice: (pkt) => this.callbacks.onVoice?.(pkt),
    })
    if (!attached) return
    this.voiceMesh = attached.mesh
    this.detachVoiceDirect = attached.detachDirect
  }

  private sendPeerDirectoryTo(dstAddr: string) {
    if (!this.link) return
    const entries: PeerDirectoryEntry[] = [{ peerId: 0, addr: this.link.localAddr }]
    for (const [addr, peer] of this.addrToPeer) {
      if (addr !== dstAddr) entries.push({ peerId: peer.peerId, addr })
    }
    for (const pkt of encodePeerDirectory(this.tag, entries, false)) {
      this.link.send(dstAddr, pkt)
    }
  }

  private broadcastPeerDirectoryEntry(peerId: number, peerAddr: string, remove = false) {
    if (!this.link) return
    const packets = encodePeerDirectory(this.tag, [{ peerId, addr: peerAddr }], remove)
    for (const addr of this.addrToPeer.keys()) {
      if (addr !== peerAddr) {
        for (const pkt of packets) this.link.send(addr, pkt)
      }
    }
  }

  sendVoice(opusBytes: Uint8Array, seq: number, timestampMs: number): void {
    if (this.closed || !this.voiceMesh) return
    if (this.role === ROLE_HOST && this.addrToPeer.size === 0) return
    if (this.role === ROLE_CLIENT && !this.connected) return
    this.voiceMesh.sendVoice(opusBytes, seq, timestampMs)
  }

  setVoiceListen(enabled: boolean): void {
    this.voiceListen = enabled
    this.voiceMesh?.setListenEnabled(enabled)
  }

  setVoiceSpeakArmed(armed: boolean): void {
    this.voiceSpeakArmed = armed
    this.voiceMesh?.setSpeakArmed(armed)
  }

  setVoiceBackground(background: boolean): void {
    this.voiceBackground = background
    this.voiceMesh?.setBackground(background)
  }

  getVoiceMetrics(): SessionVoiceMeshMetrics | undefined {
    return this.voiceMesh?.metrics()
  }

  private tick() {
    if (this.closed || !this.link) return
    const now = performance.now()
    this.codec.pollRetransmits(
      now,
      (addr, pkt) => this.link?.send(addr, pkt),
      (fromAddr, msg) => {
        if (this.role === ROLE_HOST) {
          const peer = this.addrToPeer.get(fromAddr)
          if (peer) {
            this.pushInbox(
              { peerId: peer.peerId, kind: NET_DATA, flags: msg.channel, payload: msg.payload },
              true,
            )
          }
        } else if (fromAddr === this.hostAddr) {
          this.pushInbox({ peerId: 0, kind: NET_DATA, flags: msg.channel, payload: msg.payload }, true)
        }
      },
    )
    this.chatQueue.pollRetransmits(
      now,
      (addr, pkt) => this.link?.send(addr, pkt),
      (id) => this.callbacks.onChatDeliveryFailed?.(id),
    )

    if (this.role === ROLE_HOST) {
      for (const [addr, challenge] of this.pendingAuth) {
        if (now - challenge.createdAt > AUTH_NONCE_TTL_MS) this.pendingAuth.delete(addr)
      }
      for (const [addr, sentAt] of this.rejoinSentAt) {
        if (now - sentAt > REJOIN_STALE_MS) this.rejoinSentAt.delete(addr)
      }
      let removed = false
      let linkUpdated = false
      for (const [addr, peer] of this.addrToPeer) {
        if (now - peer.seen > PEER_TIMEOUT_MS) {
          this.addrToPeer.delete(addr)
          this.peerToAddr.delete(peer.peerId)
          this.codec.dropPeer(addr)
          this.chatQueue.dropPeer(addr)
          this.voiceMesh?.removePeer(addr)
          this.link.closeDirect?.(addr)
          this.inbox.push({ peerId: peer.peerId, kind: NET_LEAVE })
          this.broadcastPeerLeft(peer.peerId)
          removed = true
          continue
        }
        const nextDirect = this.link.isDirect?.(addr)
        if (nextDirect !== undefined && peer.direct !== nextDirect) {
          peer.direct = nextDirect
          linkUpdated = true
        }
        if (now - peer.ping.lastSentAt >= 2000) {
          sendPingProbe(peer.ping, this.link, addr, this.tag, now)
        }
        if (peer.proofSyncRemaining && peer.proofSyncRemaining > 0 && now - (peer.proofSyncAt ?? 0) >= 1200) {
          this.sendRosterTo(addr)
          peer.proofSyncAt = now
          peer.proofSyncRemaining -= 1
        }
      }
      if (removed || linkUpdated) this.emitPeersChanged()
    } else if (this.role === ROLE_CLIENT) {
      if (!this.connected) {
        const helloInterval = now - this.joinStartedAt < 10_000 ? 500 : 2_000
        if (!this.authInFlight && !this.authProofSent && now - this.lastPing >= helloInterval) {
          this.lastPing = now
          this.link.send(this.hostAddr, wrapPacket(this.tag, TYPE_HELLO))
        } else if (this.authProofSent && this.lastAuthProof && now - this.lastPing >= 1200) {
          this.lastPing = now
          this.link.send(this.hostAddr, this.lastAuthProof)
        }
      } else {
        if (this.ownPeerProof) {
          const delayMs = this.ownPeerProof.remaining === 3 ? 800 : this.ownPeerProof.remaining === 2 ? 1600 : 2400
          if (now - this.ownPeerProof.sentAt >= delayMs) {
            this.link.send(this.hostAddr, this.ownPeerProof.pkt)
            if (this.ownPeerProof.remaining <= 1) {
              this.ownPeerProof = undefined
            } else {
              this.ownPeerProof = {
                pkt: this.ownPeerProof.pkt,
                sentAt: now,
                remaining: this.ownPeerProof.remaining - 1,
              }
            }
          }
        }
        if (this.callbacks.onHostRestarted && now - this.lastHostSeen > HOST_SILENCE_RECONNECT_MS) {
          this.close({ sendLeave: false })
          this.callbacks.onHostRestarted()
          return
        }
        if (now - this.lastHostSeen > PEER_TIMEOUT_MS) {
          this.close()
          this.callbacks.onStatus('closed', 'Disconnected from host.')
          return
        }
        const nextDirect = this.link.isDirect?.(this.hostAddr)
        if (nextDirect !== undefined && this.hostDirect !== nextDirect) {
          this.hostDirect = nextDirect
          this.emitPeersChanged()
        }
        if (now - this.hostPing.lastSentAt >= 2000) {
          this.lastPing = now
          sendPingProbe(this.hostPing, this.link, this.hostAddr, this.tag, now)
        }
      }
    }
  }

  private onPacket(fromAddr: string, packet: Uint8Array) {
    if (this.closed || !sameTag(packet, this.tag)) return
    const type = packet[16]
    const body = packet.subarray(17)
    const now = performance.now()

    if (this.role === ROLE_HOST) {
      this.onHostPacket(fromAddr, type, body, now)
    } else if (this.role === ROLE_CLIENT && fromAddr === this.hostAddr) {
      this.onClientPacket(type, body, now)
    }
  }

  private admitPeer(fromAddr: string, now: number, pubkey?: string) {
    this.rejoinSentAt.delete(fromAddr)
    let peer = this.addrToPeer.get(fromAddr)
    let isNew = false
    if (!peer) {
      if (this.addrToPeer.size >= this.maxPeers) {
        this.sendAuthReject(fromAddr, 'This session is full.')
        return
      }
      isNew = true
      const peerId = this.nextPeerId++
      peer = {
        peerId,
        seen: now,
        pubkey,
        ping: createPingTracker(),
        direct: this.link?.isDirect?.(fromAddr),
        proofSyncAt: now,
        proofSyncRemaining: 2,
      }
      this.addrToPeer.set(fromAddr, peer)
      this.peerToAddr.set(peerId, fromAddr)
      this.inbox.push({ peerId, kind: NET_JOIN })
      this.emitPeersChanged()
    } else {
      peer.seen = now
      if (pubkey && !peer.pubkey) peer.pubkey = pubkey
    }
    const wb = new Uint8Array(6)
    const view = new DataView(wb.buffer)
    view.setUint16(0, peer.peerId, true)
    view.setInt32(2, this.seed, true)
    this.link?.send(fromAddr, wrapPacket(this.tag, TYPE_WELCOME, wb))
    if (isNew) {
      sendPingProbe(peer.ping, this.link, fromAddr, this.tag, now)
      this.voiceMesh?.admitPeer(peer.peerId, fromAddr)
      this.broadcastPeerDirectoryEntry(peer.peerId, fromAddr, false)
    }
    this.sendRosterTo(fromAddr)
    this.sendPeerDirectoryTo(fromAddr)
    // Share session-local slots even for anonymous guests. Only the
    // existing signed proofs may attach a profile to a slot.
    const ids = new Uint8Array(2 * this.addrToPeer.size)
    const slots = new DataView(ids.buffer)
    let offset = 0
    for (const { peerId } of this.addrToPeer.values()) {
      slots.setUint16(offset, peerId, true)
      offset += 2
    }
    const roster = wrapPacket(this.tag, TYPE_ROSTER, ids)
    for (const addr of this.addrToPeer.keys()) this.link?.send(addr, roster)
  }

  private sendAuthReject(fromAddr: string, reason: string) {
    const clean = reason.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').trim().slice(0, 160) || 'Access denied.'
    this.link?.send(fromAddr, wrapPacket(this.tag, TYPE_AUTH_REJECT, utf8ToBytes(clean)))
  }

  private onHostPacket(fromAddr: string, type: number, body: Uint8Array, now: number) {
    const peer = this.addrToPeer.get(fromAddr)
    if (type === TYPE_HELLO) {
      if (peer) {
        this.admitPeer(fromAddr, now)
        return
      }
      if (this.access === 'follows' || this.access === 'fof') {
        if (this.addrToPeer.size >= this.maxPeers) {
          this.sendAuthReject(fromAddr, 'This session is full.')
          return
        }
        let challenge = this.pendingAuth.get(fromAddr)
        if (!challenge || now - challenge.createdAt > AUTH_NONCE_TTL_MS - 5000) {
          if (this.pendingAuth.size >= MAX_PENDING_AUTH) {
            const oldest = this.pendingAuth.keys().next().value
            if (oldest) this.pendingAuth.delete(oldest)
          }
          challenge = { nonce: bytesToHex(randomBytes(32)), createdAt: now }
          this.pendingAuth.set(fromAddr, challenge)
        }
        const nonceBytes = utf8ToBytes(challenge.nonce)
        const payload = new Uint8Array(1 + nonceBytes.byteLength)
        payload[0] = this.access === 'follows' ? 1 : 2
        payload.set(nonceBytes, 1)
        this.link?.send(fromAddr, wrapPacket(this.tag, TYPE_AUTH_CHALLENGE, payload))
        return
      }
      this.admitPeer(fromAddr, now)
      return
    }
    if (type === TYPE_AUTH_PROOF) {
      if (peer) {
        this.admitPeer(fromAddr, now)
        return
      }
      const challenge = this.pendingAuth.get(fromAddr)
      if (!challenge || now - challenge.createdAt > AUTH_NONCE_TTL_MS) {
        this.pendingAuth.delete(fromAddr)
        this.sendAuthReject(fromAddr, 'Authentication expired. Try joining again.')
        return
      }
      if (body.byteLength === 0 || body.byteLength > 2048) {
        this.pendingAuth.delete(fromAddr)
        this.sendAuthReject(fromAddr, 'Invalid authentication proof.')
        return
      }
      this.pendingAuth.delete(fromAddr)
      let event: Event
      try {
        event = JSON.parse(textDecoder.decode(body)) as Event
      } catch {
        this.sendAuthReject(fromAddr, 'Invalid authentication proof.')
        return
      }
      const nowSec = Math.floor(Date.now() / 1000)
      const validStructure =
        !!event &&
        event.kind === AUTH_KIND &&
        isHexPubkey(event.pubkey) &&
        typeof event.sig === 'string' &&
        event.sig.length === 128 &&
        typeof event.content === 'string' &&
        event.content.length === 0 &&
        Number.isSafeInteger(event.created_at) &&
        Math.abs(nowSec - event.created_at) <= 180 &&
        Array.isArray(event.tags) &&
        event.tags.length <= 8 &&
        tagVal(event.tags, 'challenge') === challenge.nonce &&
        tagVal(event.tags, 'host') === (this.link?.localAddr ?? '') &&
        tagVal(event.tags, 'peer') === fromAddr &&
        tagVal(event.tags, 'app') === AUTH_APP
      if (!validStructure || !verifyEvent(event)) {
        this.sendAuthReject(fromAddr, 'Could not verify sign-in.')
        return
      }
      const decision = this.checkPeer
        ? this.checkPeer(event.pubkey)
        : { allowed: false, reason: 'Host social graph unavailable.' }
      if (!decision.allowed) {
        this.sendAuthReject(fromAddr, decision.reason ?? 'Access denied by host social graph.')
        return
      }
      this.admitPeer(fromAddr, now, event.pubkey)
      return
    }
    if (!peer) {
      if (
        type === TYPE_PING ||
        type === TYPE_UNRELIABLE ||
        type === TYPE_REL_FRAG ||
        type === TYPE_CHAT
      ) {
        const last = this.rejoinSentAt.get(fromAddr) ?? -Infinity
        if (now - last >= REJOIN_COOLDOWN_MS) {
          if (this.rejoinSentAt.size >= MAX_REJOIN_TRACKED) {
            const oldest = this.rejoinSentAt.keys().next().value
            if (oldest !== undefined) this.rejoinSentAt.delete(oldest)
          }
          this.rejoinSentAt.set(fromAddr, now)
          this.link?.send(fromAddr, wrapPacket(this.tag, TYPE_REJOIN))
        }
      }
      return
    }
    peer.seen = now

    if (type === TYPE_LEAVE) {
      this.addrToPeer.delete(fromAddr)
      this.peerToAddr.delete(peer.peerId)
      this.codec.dropPeer(fromAddr)
      this.chatQueue.dropPeer(fromAddr)
      this.voiceMesh?.removePeer(fromAddr)
      this.link?.closeDirect?.(fromAddr)
      this.inbox.push({ peerId: peer.peerId, kind: NET_LEAVE })
      this.broadcastPeerLeft(peer.peerId)
      this.emitPeersChanged()
    } else if (type === TYPE_CHAT_ACK) {
      const ackId = decodeChatAck(body)
      if (ackId) this.chatQueue.onAck(fromAddr, ackId)
    } else if (type === TYPE_CHAT) {
      const decoded = decodeChatPacket(body)
      if (!decoded) return
      const ack = encodeChatAck(this.tag, decoded.id)
      if (this.chatQueue.hasSeen(fromAddr, decoded.id)) {
        if (ack) this.link?.send(fromAddr, ack)
        return
      }
      if (!this.chatQueue.allowInbound(fromAddr, now)) return
      this.chatQueue.markSeen(fromAddr, decoded.id)
      if (ack) this.link?.send(fromAddr, ack)
      this.callbacks.onChat?.({
        id: decoded.id,
        peerId: peer.peerId,
        pubkey: peer.pubkey,
        isHost: false,
        name: decoded.name || `Guest ${peer.peerId}`,
        text: decoded.text,
        mine: false,
        createdAt: Date.now(),
      })
      const relayPkt = encodeChatPacket(this.tag, {
        id: decoded.id,
        peerId: peer.peerId,
        text: decoded.text,
        ...(decoded.name ? { name: decoded.name } : {}),
      })
      if (relayPkt) {
        for (const addr of this.addrToPeer.keys()) {
          if (addr !== fromAddr) this.sendChatPacket(addr, decoded.id, relayPkt, now)
        }
      }
    } else if (type === TYPE_PEER_PROOF) {
      const decoded = this.decodePeerProofPacket(body)
      if (!decoded) return
      if (!this.verifyIdentityEvent(decoded.event, 'peer', fromAddr, this.link?.localAddr)) return
      if (peer.pubkey && peer.pubkey !== decoded.event.pubkey) return
      const changed = !peer.pubkey || peer.proof?.id !== decoded.event.id
      peer.pubkey = decoded.event.pubkey
      peer.proof = decoded.event
      if (changed) {
        const pkt = this.encodePeerProofPacket(peer.peerId, decoded.event)
        for (const [addr, other] of this.addrToPeer) {
          if (addr !== fromAddr) {
            this.link?.send(addr, pkt)
            other.proofSyncAt = now
            other.proofSyncRemaining = Math.max(other.proofSyncRemaining ?? 0, 1)
          }
        }
        this.emitPeersChanged()
      }
    } else if (type === TYPE_FRIEND_REQ || type === TYPE_FRIEND_ACCEPT) {
      if (body.byteLength === 0 || body.byteLength > 2048 || !peer.pubkey) return
      let event: Event
      try {
        event = JSON.parse(textDecoder.decode(body)) as Event
      } catch {
        return
      }
      const action: 'req' | 'accept' = type === TYPE_FRIEND_REQ ? 'req' : 'accept'
      const verified = this.verifyFriendEvent(event, action)
      if (!verified || verified.from !== peer.pubkey) return
      if (this.hostPubkey && verified.to === this.hostPubkey) {
        if (!this.markFriendEventSeen(verified.id)) return
        if (action === 'req') this.callbacks.onFriendRequest?.(verified.from)
        else this.callbacks.onFriendAccepted?.(verified.from)
        return
      }
      for (const [addr, dst] of this.addrToPeer) {
        if (addr !== fromAddr && dst.pubkey === verified.to) {
          this.link?.send(addr, wrapPacket(this.tag, type, body))
          return
        }
      }
    } else if (type === TYPE_PING) {
      this.link?.send(fromAddr, wrapPacket(this.tag, TYPE_PONG, pongEchoBody(body)))
    } else if (type === TYPE_PONG) {
      if (acceptPongProbe(peer.ping, body, now)) this.emitPeersChanged()
    } else if (type === TYPE_UNRELIABLE && body.byteLength >= 1) {
      this.pushInbox(
        {
          peerId: peer.peerId,
          kind: NET_DATA,
          flags: body[0],
          payload: body.subarray(1),
        },
        false,
      )
    } else if (type === TYPE_REL_ACK) {
      this.codec.onAck(fromAddr, body)
    } else if (type === TYPE_REL_FRAG) {
      const res = this.codec.onFrag(this.tag, fromAddr, body, now)
      if (!res) return
      this.link?.send(fromAddr, res.ack)
      for (const msg of res.delivered ?? []) {
        this.pushInbox(
          {
            peerId: peer.peerId,
            kind: NET_DATA,
            flags: msg.channel,
            payload: msg.payload,
          },
          true,
        )
      }
    }
  }

  private onClientPacket(type: number, body: Uint8Array, now: number) {
    this.lastHostSeen = now
    if (type === TYPE_AUTH_CHALLENGE && body.byteLength === 65) {
      if (this.connected || this.authInFlight || this.authProofSent) return
      const access: 'follows' | 'fof' = body[0] === 1 ? 'follows' : 'fof'
      const nonce = textDecoder.decode(body.subarray(1))
      if (!/^[0-9a-f]{64}$/.test(nonce)) return
      if (!this.joinSigner) {
        this.rejectJoin?.(new AuthRequiredError(access))
        return
      }
      const signer = this.joinSigner
      const localAddr = this.link?.localAddr ?? ''
      this.authInFlight = true
      void Promise.resolve(
        signer.signEvent({
          kind: AUTH_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [
            ['challenge', nonce],
            ['host', this.hostAddr],
            ['peer', localAddr],
            ['app', AUTH_APP],
          ],
          content: '',
        }),
      )
        .then((signed) => {
          this.authInFlight = false
          if (this.closed || !this.link) return
          const encoded = utf8ToBytes(JSON.stringify(signed))
          const pkt = wrapPacket(this.tag, TYPE_AUTH_PROOF, encoded)
          this.authProofSent = true
          this.lastAuthProof = pkt
          this.lastPing = performance.now()
          this.link.send(this.hostAddr, pkt)
        })
        .catch(() => {
          this.authInFlight = false
          this.rejectJoin?.(new AuthRejectedError('Sign-in proof canceled.'))
        })
      return
    }
    if (type === TYPE_AUTH_REJECT) {
      const reason =
        textDecoder
          .decode(body.subarray(0, 160))
          .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ')
          .trim() || 'Access denied by host.'
      this.rejectJoin?.(new AuthRejectedError(reason))
      return
    }
    if (type === TYPE_WELCOME && body.byteLength >= 6) {
      const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
      const peerId = view.getUint16(0, true)
      const seed = view.getInt32(2, true)
      if (!this.connected) {
        this.assignedPeerId = peerId
        this.connected = true
        this.hostDirect = this.link?.isDirect?.(this.hostAddr)
        this.inbox.push({ peerId: 0, kind: NET_JOIN })
        this.callbacks.onStatus('connected')
        this.callbacks.onWelcome?.(peerId, seed)
        if (!this.clientRoster.has(0)) this.clientRoster.set(0, { peerId: 0, isHost: true })
        this.voiceMesh?.setLocalRole(false, peerId)
        this.voicePeerIdToAddr.set(0, this.hostAddr)
        this.voicePeerAddrs.add(this.hostAddr)
        this.voiceMesh?.admitPeer(0, this.hostAddr)
        sendPingProbe(this.hostPing, this.link, this.hostAddr, this.tag, now)
        this.emitPeersChanged()
        this.link?.tryDirect?.()
        if (this.joinSigner) {
          void this.announceIdentity(this.joinSigner)
        }
      }
    } else if (type === TYPE_ROSTER && body.length <= MAX_PEERS * 2 && body.length % 2 === 0) {
      const slots = new DataView(body.buffer, body.byteOffset, body.length)
      for (let i = 0; i < body.length; i += 2) {
        const peerId = slots.getUint16(i, true)
        if (!peerId || peerId === this.assignedPeerId || this.clientRoster.has(peerId)) continue
        if (this.clientRoster.size >= MAX_PEERS) break
        this.clientRoster.set(peerId, { peerId })
      }
      this.emitPeersChanged()
    } else if (type === TYPE_PEER_PROOF) {
      const decoded = this.decodePeerProofPacket(body)
      if (!decoded) return
      const isHost = decoded.peerId === 0
      const ok = isHost
        ? this.verifyIdentityEvent(decoded.event, 'host', this.hostAddr)
        : this.verifyIdentityEvent(decoded.event, 'peer', undefined, this.hostAddr)
      if (!ok) return
      const prev = this.clientRoster.get(decoded.peerId)
      if (!prev || prev.pubkey !== decoded.event.pubkey) {
        this.clientRoster.set(decoded.peerId, {
          peerId: decoded.peerId,
          pubkey: decoded.event.pubkey,
          isHost,
        })
        this.emitPeersChanged()
      }
    } else if (type === TYPE_PEER_DIRECTORY) {
      if (!this.connected) return
      const dir = decodePeerDirectory(body)
      if (!dir) return
      const localAddr = this.link?.localAddr ?? ''
      for (const entry of dir.entries) {
        if (!entry.addr || entry.addr === localAddr) continue
        if (dir.remove) {
          this.voicePeerIdToAddr.delete(entry.peerId)
          this.voicePeerAddrs.delete(entry.addr)
          this.voiceMesh?.removePeer(entry.addr)
          if (entry.addr !== this.hostAddr) this.link?.closeDirect?.(entry.addr)
        } else {
          this.voicePeerIdToAddr.set(entry.peerId, entry.addr)
          this.voicePeerAddrs.add(entry.addr)
          this.voiceMesh?.admitPeer(entry.peerId, entry.addr)
        }
      }
    } else if (type === TYPE_PEER_LEFT && body.byteLength >= 2) {
      const peerId = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint16(0, true)
      const leftAddr = this.voicePeerIdToAddr.get(peerId)
      if (leftAddr) {
        this.voicePeerIdToAddr.delete(peerId)
        this.voicePeerAddrs.delete(leftAddr)
        this.voiceMesh?.removePeer(leftAddr)
        if (leftAddr !== this.hostAddr) this.link?.closeDirect?.(leftAddr)
      }
      if (this.clientRoster.delete(peerId)) {
        this.emitPeersChanged()
      }
    } else if (type === TYPE_FRIEND_REQ || type === TYPE_FRIEND_ACCEPT) {
      const myPubkey = this.joinSigner?.pubkey
      if (!myPubkey || body.byteLength === 0 || body.byteLength > 2048) return
      let event: Event
      try {
        event = JSON.parse(textDecoder.decode(body)) as Event
      } catch {
        return
      }
      const action: 'req' | 'accept' = type === TYPE_FRIEND_REQ ? 'req' : 'accept'
      const verified = this.verifyFriendEvent(event, action, myPubkey)
      if (!verified || !this.markFriendEventSeen(verified.id)) return
      if (action === 'req') this.callbacks.onFriendRequest?.(verified.from)
      else this.callbacks.onFriendAccepted?.(verified.from)
    } else if (type === TYPE_CHAT_ACK) {
      const ackId = decodeChatAck(body)
      if (ackId) this.chatQueue.onAck(this.hostAddr, ackId)
    } else if (type === TYPE_CHAT) {
      if (!this.connected) return
      const decoded = decodeChatPacket(body)
      if (!decoded) return
      const ack = encodeChatAck(this.tag, decoded.id)
      const senderPeerId = decoded.peerId ?? 0
      if (senderPeerId === this.assignedPeerId) {
        if (ack) this.link?.send(this.hostAddr, ack)
        return
      }
      const scope = `${this.hostAddr}:${senderPeerId}`
      if (this.chatQueue.hasSeen(scope, decoded.id)) {
        if (ack) this.link?.send(this.hostAddr, ack)
        return
      }
      if (!this.chatQueue.allowInbound(scope, now)) return
      this.chatQueue.markSeen(scope, decoded.id)
      if (ack) this.link?.send(this.hostAddr, ack)
      const rosterEntry = this.clientRoster.get(senderPeerId)
      const isHost = senderPeerId === 0
      this.callbacks.onChat?.({
        id: decoded.id,
        peerId: senderPeerId,
        pubkey: rosterEntry?.pubkey,
        isHost,
        name: decoded.name || (isHost ? 'Host' : `Guest ${senderPeerId}`),
        text: decoded.text,
        mine: false,
        createdAt: Date.now(),
      })
    } else if (type === TYPE_LEAVE) {
      this.close()
      this.callbacks.onStatus('closed', 'Host ended the session.')
    } else if (type === TYPE_REJOIN) {
      if (!this.connected) return
      this.close({ sendLeave: false })
      if (this.callbacks.onHostRestarted) {
        this.callbacks.onHostRestarted()
      } else {
        this.callbacks.onStatus('closed', 'Host restarted.')
      }
    } else if (type === TYPE_PING) {
      if (this.connected) {
        this.link?.send(this.hostAddr, wrapPacket(this.tag, TYPE_PONG, pongEchoBody(body)))
      }
    } else if (type === TYPE_PONG) {
      if (acceptPongProbe(this.hostPing, body, now)) this.emitPeersChanged()
      this.link?.tryDirect?.()
    } else if (type === TYPE_UNRELIABLE && body.byteLength >= 1) {
      this.pushInbox({ peerId: 0, kind: NET_DATA, flags: body[0], payload: body.subarray(1) }, false)
    } else if (type === TYPE_REL_ACK) {
      this.codec.onAck(this.hostAddr, body)
    } else if (type === TYPE_REL_FRAG) {
      const res = this.codec.onFrag(this.tag, this.hostAddr, body, now)
      if (!res) return
      this.link?.send(this.hostAddr, res.ack)
      for (const msg of res.delivered ?? []) {
        this.pushInbox(
          {
            peerId: 0,
            kind: NET_DATA,
            flags: msg.channel,
            payload: msg.payload,
          },
          true,
        )
      }
    }
  }

  private pushInbox(msg: NetInMessage, reliable: boolean) {
    this.inbox.push(msg, reliable)
  }

  drainInbox(maxBytes = 65_536): NetInMessage[] {
    return this.inbox.drain(maxBytes)
  }

  sendOutbox(messages: NetOutMessage[] | ArrayBuffer) {
    dispatchOutbox(messages, {
      closed: this.closed,
      link: this.link,
      codec: this.codec,
      tag: this.tag,
      typeUnreliable: TYPE_UNRELIABLE,
      maxFrag: MAX_FRAG,
      broadcast: this.role === ROLE_HOST,
      addrToPeer: this.addrToPeer,
      peerToAddr: this.peerToAddr,
      clientHostAddr: this.role === ROLE_CLIENT && this.connected ? this.hostAddr : undefined,
    })
  }

  kickPeer(peerId: number): boolean {
    if (this.closed || !this.link || this.role !== ROLE_HOST || peerId <= 0) return false
    const addr = this.peerToAddr.get(peerId)
    if (!addr) return false
    const peer = this.addrToPeer.get(addr)
    if (!peer) return false
    const link = this.link
    link.send(addr, wrapPacket(this.tag, TYPE_LEAVE))
    this.addrToPeer.delete(addr)
    this.peerToAddr.delete(peer.peerId)
    this.pendingAuth.delete(addr)
    this.codec.dropPeer(addr)
    this.chatQueue.dropPeer(addr)
    this.voiceMesh?.removePeer(addr)
    this.broadcastPeerDirectoryEntry(peer.peerId, addr, true)
    this.inbox.push({ peerId: peer.peerId, kind: NET_LEAVE })
    this.broadcastPeerLeft(peer.peerId)
    this.emitPeersChanged()
    // Let the TYPE_LEAVE datagram flush before tearing down any direct WebRTC channel.
    setTimeout(() => {
      if (!this.closed && this.link === link && !this.addrToPeer.has(addr)) {
        link.closeDirect?.(addr)
      }
    }, 50)
    return true
  }

  close(options?: CloseOptions) {
    if (this.closed) return
    this.closed = true
    this.connected = false
    this.abort.abort()
    if (this.timer !== undefined) clearInterval(this.timer)
    this.detachVoiceDirect?.()
    this.detachVoiceDirect = undefined
    this.voiceMesh?.close()
    this.voiceMesh = undefined
    this.files?.close()
    this.files = undefined
    this.voicePeerIdToAddr.clear()
    this.voicePeerAddrs.clear()
    this.link?.setDirectListener?.(undefined)
    const sendLeave = options?.sendLeave !== false
    if (this.link) {
      if (sendLeave) {
        const bye = wrapPacket(this.tag, TYPE_LEAVE)
        if (this.role === ROLE_HOST) {
          for (const addr of this.addrToPeer.keys()) this.link.send(addr, bye)
        } else if (this.hostAddr) {
          this.link.send(this.hostAddr, bye)
        }
      }
      this.link.close()
      this.link = undefined
    }
    this.hostFipsSecretKey = undefined
    this.hostRoomSecret = undefined
    this.hostPing = createPingTracker()
    this.hostDirect = undefined
    this.addrToPeer.clear()
    this.peerToAddr.clear()
    this.clientRoster.clear()
    this.chatQueue.clear()
    this.emitPeersChanged()
    this.pendingAuth.clear()
    this.rejoinSentAt.clear()
    this.lastAuthProof = undefined
    this.rejectJoin = undefined
  }
}
