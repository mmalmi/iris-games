import { HashTree, nhashDecode, nhashEncode } from '@hashtree/core'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import * as nip44 from 'nostr-tools/nip44'
import { SimplePool } from 'nostr-tools/pool'
import { finalizeEvent, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { directoryRelays, onlineRoom } from '../relays.ts'
import {
  NET_BROADCAST,
  NET_DATA,
  NET_JOIN,
  NET_LEAVE,
  ROLE_CLIENT,
  ROLE_HOST,
  ROLE_MESH,
  type NetInMessage,
  type NetOutMessage,
} from './abi.ts'
import {
  MAX_FRAG,
  MAX_PEERS,
  ReliableCodec,
  TYPE_HELLO,
  TYPE_LEAVE,
  TYPE_PING,
  TYPE_PONG,
  TYPE_REL_ACK,
  TYPE_REL_FRAG,
  TYPE_UNRELIABLE,
  TYPE_WELCOME,
  createFipsLink,
  createLocalLink,
  sameTag,
  wrapPacket,
  type NetSession,
  type NetSessionStatus,
  type RawLink,
} from './net.ts'
import { createBlossomAdapter, hashtreeSaves, type SaveSigner } from './storage.ts'

export type WorldMode = 'mesh' | 'elected'

export type WorldTarget =
  | { kind: 'fips'; secret: string }
  | { kind: 'local'; secret: string }

export const WORLD_PRESENCE_KIND = 20078
export const WORLD_STATE_KIND = 30078
export const WORLD_INLINE_MAX_BYTES = 28_000

const PRESENCE_HEARTBEAT_MS = 2200
const PRESENCE_TIMEOUT_MS = 7500
const FAILOVER_TIMEOUT_MS = 7000
const MESH_TIMEOUT_MS = 12_000
const DEAD_PEER_TTL_MS = 10_000
const PRESENCE_MAX_AGE_S = 90
const LOCAL_INDEX_PREFIX = 'iris-games.world.checkpoints.v1.'
const WRITER_STORAGE_KEY = 'iris-games.world.writer.v1'

const utf8Decoder = new TextDecoder()

export function parseWorldHash(hash: string): WorldTarget | undefined {
  const local = /^#world=local\.([0-9a-f]{16,64})$/.exec(hash)
  if (local) return { kind: 'local', secret: local[1] }
  const fips = /^#world=([0-9a-f]{32,64})$/.exec(hash)
  if (fips) return { kind: 'fips', secret: fips[1] }
  return undefined
}

export function formatWorldHash(target: WorldTarget): string {
  return target.kind === 'local' ? `#world=local.${target.secret}` : `#world=${target.secret}`
}

export function createWorldTarget(kind: 'fips' | 'local'): WorldTarget {
  return { kind, secret: bytesToHex(randomBytes(kind === 'local' ? 16 : 32)) }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let out = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(out)
}

export function base64ToBytes(encoded: string): Uint8Array {
  const bin = atob(encoded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

let memoryWriterKey: string | undefined

export function getOrCreateWriterKey(): string {
  try {
    if (typeof localStorage !== 'undefined') {
      const existing = localStorage.getItem(WRITER_STORAGE_KEY)
      if (existing && /^[0-9a-f]{32}$/.test(existing)) return existing
      const created = bytesToHex(randomBytes(16))
      localStorage.setItem(WRITER_STORAGE_KEY, created)
      return created
    }
  } catch {
    /* Storage optional. */
  }
  return (memoryWriterKey ??= bytesToHex(randomBytes(16)))
}

export function writerIdFromKey(writerKey: string): number {
  const digest = sha256(utf8ToBytes('iris-games/world/writer-id/v1/' + writerKey))
  const v = new DataView(digest.buffer, digest.byteOffset, 4).getUint32(0, true)
  return v || 1
}

export function writerTagFromKey(writerKey: string): string {
  return bytesToHex(sha256(utf8ToBytes('iris-games/world/writer-tag/v1/' + writerKey))).slice(0, 16)
}

function peerShortOf(peerFull: string): string {
  return /^0[23][0-9a-f]{64}$/.test(peerFull) ? peerFull.slice(2) : peerFull
}

function isValidPeerId(peer: unknown): peer is string {
  return (
    typeof peer === 'string' &&
    (/^0[23][0-9a-f]{64}$/.test(peer) || /^local-[0-9a-f]{12,32}$/.test(peer))
  )
}

export type WorldPresenceMessage =
  | {
      v: 1
      t: 'here'
      peer: string
      mode: WorldMode
      epoch: number
      hosting: boolean
      rev: number
      sentAt: number
    }
  | {
      v: 1
      t: 'bye'
      peer: string
      sentAt: number
    }
  | {
      v: 1
      t: 'head'
      peer: string
      mode: WorldMode
      dTag: string
      nhash: string
      rev: number
      updatedAt: number
      inline?: string
    }

export type WorldCheckpointPayload = {
  v: 1
  mode: WorldMode
  dTag: string
  nhash: string
  size: number
  rev: number
  updatedAt: number
  inline?: string
}

function verifyOuterEvent(event: Event, expectedPubkey: string, expectedKind: number): boolean {
  if (
    !event ||
    typeof event !== 'object' ||
    event.pubkey !== expectedPubkey ||
    event.kind !== expectedKind ||
    typeof event.content !== 'string' ||
    !Array.isArray(event.tags) ||
    typeof event.id !== 'string' ||
    typeof event.sig !== 'string' ||
    !Number.isSafeInteger(event.created_at)
  ) {
    return false
  }
  // Verify fields explicitly without inheriting any cached nostr-tools flag (matches nostr-double-ratchet SharedChannel).
  return verifyEvent({
    id: event.id,
    sig: event.sig,
    kind: event.kind,
    pubkey: event.pubkey,
    content: event.content,
    tags: event.tags,
    created_at: event.created_at,
  })
}

function singleTag(tags: string[][], name: string): string | undefined {
  const hits = tags.filter((t) => Array.isArray(t) && t[0] === name)
  return hits.length === 1 && typeof hits[0][1] === 'string' ? hits[0][1] : undefined
}

/**
 * Shared-key NIP-44 encrypted Nostr channel derived from a world secret
 * (following nostr-double-ratchet's SharedChannel + iris-drive-web's liveChannel).
 * Relays only see an opaque public key and NIP-44 ciphertext.
 */
export class WorldSharedChannel {
  readonly secretKey: Uint8Array
  readonly publicKey: string
  readonly conversationKey: Uint8Array
  readonly seed: number
  readonly fipsTag: Uint8Array
  readonly slotId: string

  constructor(secret: string) {
    this.secretKey = sha256(utf8ToBytes('iris-games/world/channel/v1/' + secret))
    this.publicKey = getPublicKey(this.secretKey)
    this.conversationKey = nip44.v2.utils.getConversationKey(this.secretKey, this.publicKey)
    const seedDigest = sha256(utf8ToBytes('iris-games/world/seed/v1/' + secret))
    this.seed = new DataView(seedDigest.buffer, seedDigest.byteOffset, 4).getInt32(0, true) || 1337
    this.fipsTag = sha256(utf8ToBytes('iris-games/world/fips/v1/' + secret)).subarray(0, 16)
    this.slotId = 'world:' + this.publicKey.slice(0, 24)
  }

  createPresenceEvent(message: WorldPresenceMessage, nowSec = Math.floor(Date.now() / 1000)): Event {
    const encrypted = nip44.v2.encrypt(JSON.stringify(message), this.conversationKey)
    return finalizeEvent(
      {
        kind: WORLD_PRESENCE_KIND,
        created_at: nowSec,
        tags: [
          ['p', this.publicKey],
          ['expiration', String(nowSec + 60)],
        ],
        content: encrypted,
      },
      this.secretKey,
    )
  }

  decryptPresenceEvent(event: Event, nowSec = Math.floor(Date.now() / 1000)): WorldPresenceMessage | undefined {
    if (!verifyOuterEvent(event, this.publicKey, WORLD_PRESENCE_KIND)) return undefined
    if (Math.abs(nowSec - event.created_at) > PRESENCE_MAX_AGE_S) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(nip44.v2.decrypt(event.content, this.conversationKey))
    } catch {
      return undefined
    }
    if (!parsed || typeof parsed !== 'object') return undefined
    const msg = parsed as Record<string, unknown>
    if (msg.v !== 1 || !isValidPeerId(msg.peer)) return undefined
    if (msg.t === 'here') {
      if (
        (msg.mode !== 'mesh' && msg.mode !== 'elected') ||
        typeof msg.epoch !== 'number' ||
        typeof msg.hosting !== 'boolean' ||
        typeof msg.rev !== 'number' ||
        typeof msg.sentAt !== 'number'
      ) {
        return undefined
      }
      return {
        v: 1,
        t: 'here',
        peer: msg.peer,
        mode: msg.mode,
        epoch: Math.max(0, Math.floor(msg.epoch)),
        hosting: msg.hosting,
        rev: Math.max(0, Math.floor(msg.rev)),
        sentAt: msg.sentAt,
      }
    }
    if (msg.t === 'bye') {
      if (typeof msg.sentAt !== 'number') return undefined
      return { v: 1, t: 'bye', peer: msg.peer, sentAt: msg.sentAt }
    }
    if (msg.t === 'head') {
      if (
        (msg.mode !== 'mesh' && msg.mode !== 'elected') ||
        typeof msg.dTag !== 'string' ||
        !msg.dTag ||
        msg.dTag.length > 64 ||
        typeof msg.nhash !== 'string' ||
        typeof msg.rev !== 'number' ||
        typeof msg.updatedAt !== 'number'
      ) {
        return undefined
      }
      return {
        v: 1,
        t: 'head',
        peer: msg.peer,
        mode: msg.mode,
        dTag: msg.dTag,
        nhash: msg.nhash,
        rev: Math.max(0, Math.floor(msg.rev)),
        updatedAt: msg.updatedAt,
        ...(typeof msg.inline === 'string' ? { inline: msg.inline } : {}),
      }
    }
    return undefined
  }

  createCheckpointEvent(
    payload: WorldCheckpointPayload,
    nowSec = Math.floor(Date.now() / 1000),
  ): Event {
    const encrypted = nip44.v2.encrypt(JSON.stringify(payload), this.conversationKey)
    return finalizeEvent(
      {
        kind: WORLD_STATE_KIND,
        created_at: nowSec,
        tags: [
          ['d', payload.dTag],
          ['p', this.publicKey],
        ],
        content: encrypted,
      },
      this.secretKey,
    )
  }

  decryptCheckpointEvent(event: Event): WorldCheckpointPayload | undefined {
    if (!verifyOuterEvent(event, this.publicKey, WORLD_STATE_KIND)) return undefined
    const dTag = singleTag(event.tags, 'd')
    if (!dTag || dTag.length > 64) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(nip44.v2.decrypt(event.content, this.conversationKey))
    } catch {
      return undefined
    }
    if (!parsed || typeof parsed !== 'object') return undefined
    const p = parsed as Record<string, unknown>
    if (
      p.v !== 1 ||
      (p.mode !== 'mesh' && p.mode !== 'elected') ||
      p.dTag !== dTag ||
      typeof p.nhash !== 'string' ||
      typeof p.size !== 'number' ||
      typeof p.rev !== 'number' ||
      typeof p.updatedAt !== 'number'
    ) {
      return undefined
    }
    try {
      const cid = nhashDecode(p.nhash)
      if (!cid.key || nhashEncode(cid) !== p.nhash) return undefined
    } catch {
      return undefined
    }
    return {
      v: 1,
      mode: p.mode,
      dTag,
      nhash: p.nhash,
      size: p.size,
      rev: Math.max(0, Math.floor(p.rev)),
      updatedAt: p.updatedAt,
      ...(typeof p.inline === 'string' ? { inline: p.inline } : {}),
    }
  }
}

export type HostCandidate = {
  peer: string
  hosting: boolean
  epoch: number
  rev: number
}

/**
 * Pure deterministic host election for Option 2 (dynamic host failover).
 * - Sticky incumbent: if >=1 live peer is already hosting, pick highest (epoch, rev) then lowest peer key.
 * - Election / failover: if 0 live peers are hosting, pick lowest peer key deterministically.
 */
export function electHost(candidates: readonly HostCandidate[]): string | undefined {
  if (!candidates.length) return undefined
  const hosts = candidates.filter((c) => c.hosting)
  if (hosts.length > 0) {
    return [...hosts].sort(
      (a, b) =>
        b.epoch - a.epoch ||
        b.rev - a.rev ||
        (a.peer < b.peer ? -1 : a.peer > b.peer ? 1 : 0),
    )[0]?.peer
  }
  return [...candidates].sort((a, b) => (a.peer < b.peer ? -1 : a.peer > b.peer ? 1 : 0))[0]?.peer
}

export type ResolvedCheckpoint = {
  dTag: string
  nhash: string
  rev: number
  updatedAt: number
  bytes: Uint8Array
}

function readLocalCheckpointIndex(slotId: string): Record<string, WorldCheckpointPayload> {
  try {
    if (typeof localStorage === 'undefined') return {}
    const raw = localStorage.getItem(LOCAL_INDEX_PREFIX + slotId)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, WorldCheckpointPayload>
  } catch {
    return {}
  }
}

function writeLocalCheckpointEntry(slotId: string, payload: WorldCheckpointPayload) {
  try {
    if (typeof localStorage === 'undefined') return
    const index = readLocalCheckpointIndex(slotId)
    const prev = index[payload.dTag]
    if (
      prev &&
      (prev.rev > payload.rev || (prev.rev === payload.rev && prev.updatedAt > payload.updatedAt))
    ) {
      return
    }
    // Store metadata without duplicating inline bytes in localStorage (blocks live in IDB Hashtree).
    const { inline: _omit, ...meta } = payload
    index[payload.dTag] = meta
    const entries = Object.entries(index)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, 32)
    localStorage.setItem(LOCAL_INDEX_PREFIX + slotId, JSON.stringify(Object.fromEntries(entries)))
  } catch {
    /* Storage optional. */
  }
}

export class WorldCheckpointStore {
  readonly channel: WorldSharedChannel
  readonly target: WorldTarget
  readonly mode: WorldMode
  private inMemory = new Map<string, { payload: WorldCheckpointPayload; bytes: Uint8Array }>()

  constructor(target: WorldTarget, channel: WorldSharedChannel, mode: WorldMode) {
    this.target = target
    this.channel = channel
    this.mode = mode
  }

  async saveCheckpoint(
    bytes: Uint8Array,
    opts: { dTag: string; rev: number; signer?: SaveSigner },
  ): Promise<WorldCheckpointPayload> {
    const slot = `${this.channel.slotId}:${opts.dTag}`
    const record = await hashtreeSaves.save(slot, bytes)
    const inline = bytes.byteLength <= WORLD_INLINE_MAX_BYTES ? bytesToBase64(bytes) : undefined
    const payload: WorldCheckpointPayload = {
      v: 1,
      mode: this.mode,
      dTag: opts.dTag,
      nhash: record.nhash,
      size: record.size,
      rev: opts.rev,
      updatedAt: record.updatedAt,
      ...(inline ? { inline } : {}),
    }

    this.inMemory.set(opts.dTag, { payload, bytes: new Uint8Array(bytes) })
    writeLocalCheckpointEntry(this.channel.slotId, payload)

    if (this.target.kind === 'fips') {
      if (opts.signer || !inline) {
        try {
          const tree = new HashTree({ store: hashtreeSaves.local })
          await tree.push(record.cid, createBlossomAdapter(opts.signer))
        } catch {
          // Best-effort Blossom mirror when inline payload is already present.
        }
      }
      const event = this.channel.createCheckpointEvent(payload)
      const pool = new SimplePool({ enableReconnect: false })
      try {
        await Promise.allSettled(
          pool.publish(directoryRelays, event).map((p) =>
            Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Error('timeout')), 4500))]),
          ),
        )
      } finally {
        pool.destroy()
      }
    }

    return payload
  }

  async resolvePayloadBytes(payload: WorldCheckpointPayload): Promise<Uint8Array | undefined> {
    if (payload.inline) {
      try {
        const raw = base64ToBytes(payload.inline)
        if (raw.byteLength > 0) {
          // Cache locally in Hashtree IDB so offline reloads have it immediately.
          void hashtreeSaves.save(`${this.channel.slotId}:${payload.dTag}`, raw).catch(() => {})
          writeLocalCheckpointEntry(this.channel.slotId, payload)
          return raw
        }
      } catch {
        /* Fall back to Hashtree/Blossom read. */
      }
    }
    const mem = this.inMemory.get(payload.dTag)
    if (mem && mem.payload.nhash === payload.nhash) return mem.bytes
    try {
      const remote = this.target.kind === 'fips' ? createBlossomAdapter() : undefined
      return await hashtreeSaves.readByHash(payload.nhash, remote)
    } catch {
      return undefined
    }
  }

  async loadAll(signal: AbortSignal): Promise<ResolvedCheckpoint[]> {
    const byTag = new Map<string, WorldCheckpointPayload>()
    const upsert = (p: WorldCheckpointPayload) => {
      if (p.mode !== this.mode) return
      const prev = byTag.get(p.dTag)
      if (
        !prev ||
        p.rev > prev.rev ||
        (p.rev === prev.rev && p.updatedAt > prev.updatedAt) ||
        (p.rev === prev.rev && p.updatedAt === prev.updatedAt && p.nhash < prev.nhash)
      ) {
        byTag.set(p.dTag, p)
      }
    }

    for (const p of Object.values(readLocalCheckpointIndex(this.channel.slotId))) upsert(p)
    for (const { payload } of this.inMemory.values()) upsert(payload)

    if (this.target.kind === 'fips') {
      const pool = new SimplePool({ enableReconnect: false })
      const abort = AbortSignal.any([signal, AbortSignal.timeout(4000)])
      let sub: ReturnType<SimplePool['subscribe']> | undefined
      try {
        await new Promise<void>((resolve) => {
          let done = false
          const finish = () => {
            if (done) return
            done = true
            abort.removeEventListener('abort', finish)
            resolve()
          }
          abort.addEventListener('abort', finish, { once: true })
          sub = pool.subscribe(
            directoryRelays,
            {
              kinds: [WORLD_STATE_KIND],
              authors: [this.channel.publicKey],
              limit: 32,
            },
            {
              abort,
              maxWait: 3000,
              onevent: (ev) => {
                const dec = this.channel.decryptCheckpointEvent(ev)
                if (dec) upsert(dec)
              },
              oneose: finish,
              onclose: finish,
            },
          )
        })
      } catch {
        /* Fall back to local checkpoints if relays are temporarily unreachable. */
      } finally {
        await sub?.close()
        pool.destroy()
      }
    }

    const payloads = [...byTag.values()].sort(
      (a, b) => b.rev - a.rev || b.updatedAt - a.updatedAt || a.dTag.localeCompare(b.dTag),
    )
    const selected = this.mode === 'elected' ? payloads.slice(0, 1) : payloads.slice(0, 16)
    const resolved: ResolvedCheckpoint[] = []
    for (const p of selected) {
      if (signal.aborted) break
      const bytes = await this.resolvePayloadBytes(p)
      if (bytes && bytes.byteLength > 0) {
        resolved.push({
          dTag: p.dTag,
          nhash: p.nhash,
          rev: p.rev,
          updatedAt: p.updatedAt,
          bytes,
        })
      }
    }
    return resolved
  }
}

class WorldPresenceBus {
  private channel: WorldSharedChannel
  private bc?: BroadcastChannel
  private pool?: SimplePool
  private sub?: ReturnType<SimplePool['subscribe']>
  private seen = new Set<string>()
  private closed = false

  constructor(
    target: WorldTarget,
    channel: WorldSharedChannel,
    onMessage: (msg: WorldPresenceMessage) => void,
  ) {
    this.channel = channel

    const handleEvent = (ev: Event) => {
      if (this.closed || !ev?.id || this.seen.has(ev.id)) return
      const msg = this.channel.decryptPresenceEvent(ev)
      if (!msg) return
      this.seen.add(ev.id)
      if (this.seen.size > 2048) {
        const oldest = this.seen.values().next().value
        if (oldest) this.seen.delete(oldest)
      }
      onMessage(msg)
    }

    if (target.kind === 'local') {
      this.bc = new BroadcastChannel('iris-games/world-presence/' + target.secret)
      this.bc.onmessage = (ev: MessageEvent) => {
        if (ev.data && typeof ev.data === 'object') handleEvent(ev.data as Event)
      }
    } else {
      const relays = [onlineRoom, ...directoryRelays]
      this.pool = new SimplePool({ enableReconnect: true })
      this.sub = this.pool.subscribe(
        relays,
        {
          kinds: [WORLD_PRESENCE_KIND],
          authors: [this.channel.publicKey],
          '#p': [this.channel.publicKey],
          since: Math.floor(Date.now() / 1000) - 10,
        },
        {
          onevent: handleEvent,
        },
      )
    }
  }

  send(msg: WorldPresenceMessage) {
    if (this.closed) return
    const event = this.channel.createPresenceEvent(msg)
    this.seen.add(event.id)
    if (this.bc) {
      try {
        this.bc.postMessage(event)
      } catch {
        /* Channel closed. */
      }
    } else if (this.pool) {
      const relays = [onlineRoom, ...directoryRelays]
      for (const p of this.pool.publish(relays, event)) {
        void p.catch(() => {})
      }
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.bc?.close()
    this.bc = undefined
    void this.sub?.close()
    this.sub = undefined
    this.pool?.destroy()
    this.pool = undefined
    this.seen.clear()
  }
}

export type MeshCallbacks = {
  onStatus(status: NetSessionStatus, detail?: string): void
  onPeersChanged?(count: number): void
  onRemoteCheckpoint?(payload: WorldCheckpointPayload): void
}

/**
 * Option 1: Hostless P2P Mesh transport for CRDT voxel worlds (`iris-classic`).
 * Every peer discovers siblings over the encrypted SharedChannel, connects
 * directly via FIPS datagrams + WebRTC, and exchanges symmetric CRDT ops & poses.
 */
export class SandboxMeshNet implements NetSession {
  readonly role = ROLE_MESH
  readonly target: WorldTarget
  readonly channel: WorldSharedChannel
  readonly writerKey: string
  readonly writerId: number
  readonly writerTag: string

  private callbacks: MeshCallbacks
  private codec = new ReliableCodec()
  private inbox: NetInMessage[] = []
  private link?: RawLink
  private bus?: WorldPresenceBus
  private abort = new AbortController()
  private timer?: ReturnType<typeof setInterval>
  private closed = false

  private myPeerFull = ''
  private nextPeerId = 1
  private addrToPeer = new Map<string, { peerId: number; peerFull: string; seen: number }>()
  private peerToAddr = new Map<number, string>()
  private presencePeers = new Map<string, { peerFull: string; seen: number; lastDial: number }>()
  private lastHeartbeat = 0
  private lastPing = 0

  constructor(target: WorldTarget, callbacks: MeshCallbacks) {
    this.target = target
    this.channel = new WorldSharedChannel(target.secret)
    this.writerKey = getOrCreateWriterKey()
    this.writerId = writerIdFromKey(this.writerKey)
    this.writerTag = writerTagFromKey(this.writerKey)
    this.callbacks = callbacks
  }

  get peerId() {
    return this.writerId
  }

  get peerCount() {
    return this.addrToPeer.size
  }

  get isConnected() {
    return !this.closed && !!this.link
  }

  async start(): Promise<{ seed: number }> {
    this.callbacks.onStatus('connecting')
    if (this.target.kind === 'local') {
      const localId = 'local-' + bytesToHex(randomBytes(8))
      this.myPeerFull = localId
      this.link = createLocalLink('iris-games/world-fips/' + this.target.secret, localId, (from, data) =>
        this.onPacket(from, data),
      )
    } else {
      const fips = await createFipsLink(
        true,
        undefined,
        (key) => this.presencePeers.has(key) || this.addrToPeer.has(key),
        (from, data) => this.onPacket(from, data),
        this.abort.signal,
      )
      this.link = fips
      this.myPeerFull = fips.peerFull
    }

    this.bus = new WorldPresenceBus(this.target, this.channel, (msg) => this.onPresence(msg))
    this.sendHere()
    this.timer = setInterval(() => this.tick(), 120)
    this.callbacks.onStatus('connected')
    return { seed: this.channel.seed }
  }

  announceHead(payload: WorldCheckpointPayload) {
    if (this.closed || !this.myPeerFull) return
    this.bus?.send({
      v: 1,
      t: 'head',
      peer: this.myPeerFull,
      mode: 'mesh',
      dTag: payload.dTag,
      nhash: payload.nhash,
      rev: payload.rev,
      updatedAt: payload.updatedAt,
      ...(payload.inline ? { inline: payload.inline } : {}),
    })
  }

  private sendHere() {
    if (this.closed || !this.myPeerFull) return
    this.lastHeartbeat = performance.now()
    this.bus?.send({
      v: 1,
      t: 'here',
      peer: this.myPeerFull,
      mode: 'mesh',
      epoch: 0,
      hosting: false,
      rev: 0,
      sentAt: Date.now(),
    })
  }

  private onPresence(msg: WorldPresenceMessage) {
    if (this.closed || msg.peer === this.myPeerFull) return
    const now = performance.now()
    const short = peerShortOf(msg.peer)

    if (msg.t === 'bye') {
      this.presencePeers.delete(short)
      this.dropPeer(short)
      return
    }
    if (msg.t === 'head') {
      if (msg.mode === 'mesh') {
        this.callbacks.onRemoteCheckpoint?.({
          v: 1,
          mode: 'mesh',
          dTag: msg.dTag,
          nhash: msg.nhash,
          size: 0,
          rev: msg.rev,
          updatedAt: msg.updatedAt,
          ...(msg.inline ? { inline: msg.inline } : {}),
        })
      }
      return
    }
    if (msg.t === 'here' && msg.mode === 'mesh') {
      const isNew = !this.presencePeers.has(short)
      this.presencePeers.set(short, {
        peerFull: msg.peer,
        seen: now,
        lastDial: this.presencePeers.get(short)?.lastDial ?? 0,
      })
      this.link?.rememberPeerFull?.(msg.peer)
      if (!this.addrToPeer.has(short)) {
        this.dialPeer(short, msg.peer, now)
      }
      if (isNew) {
        // Greet new peer immediately so they learn our FIPS key right away.
        this.sendHere()
      }
    }
  }

  private dialPeer(short: string, peerFull: string, now: number) {
    if (!this.link || this.addrToPeer.size >= MAX_PEERS) return
    const p = this.presencePeers.get(short)
    if (p) p.lastDial = now
    this.link.rememberPeerFull?.(peerFull)
    this.link.send(short, wrapPacket(this.channel.fipsTag, TYPE_HELLO, utf8ToBytes(this.myPeerFull)))
    if (this.myPeerFull < peerFull) {
      this.link.tryDirect?.(peerFull)
    }
  }

  private ensurePeer(fromAddr: string, peerFull: string | undefined, now: number): number | undefined {
    const existing = this.addrToPeer.get(fromAddr)
    if (existing) {
      existing.seen = now
      if (peerFull && isValidPeerId(peerFull)) {
        existing.peerFull = peerFull
        this.link?.rememberPeerFull?.(peerFull)
      }
      return existing.peerId
    }
    if (this.addrToPeer.size >= MAX_PEERS) return undefined
    const resolvedFull =
      (peerFull && isValidPeerId(peerFull) ? peerFull : undefined) ??
      this.presencePeers.get(fromAddr)?.peerFull ??
      fromAddr
    this.link?.rememberPeerFull?.(resolvedFull)
    const peerId = this.nextPeerId++
    this.addrToPeer.set(fromAddr, { peerId, peerFull: resolvedFull, seen: now })
    this.peerToAddr.set(peerId, fromAddr)
    this.inbox.push({ peerId, kind: NET_JOIN })
    this.callbacks.onPeersChanged?.(this.addrToPeer.size)
    if (this.myPeerFull < resolvedFull) {
      this.link?.tryDirect?.(resolvedFull)
    }
    return peerId
  }

  private dropPeer(fromAddr: string) {
    const peer = this.addrToPeer.get(fromAddr)
    if (!peer) return
    this.addrToPeer.delete(fromAddr)
    this.peerToAddr.delete(peer.peerId)
    this.codec.dropPeer(fromAddr)
    this.inbox.push({ peerId: peer.peerId, kind: NET_LEAVE })
    this.callbacks.onPeersChanged?.(this.addrToPeer.size)
  }

  private onPacket(fromAddr: string, packet: Uint8Array) {
    if (this.closed || !sameTag(packet, this.channel.fipsTag)) return
    const type = packet[16]
    const body = packet.subarray(17)
    const now = performance.now()

    if (type === TYPE_HELLO || type === TYPE_WELCOME) {
      const announced = body.byteLength > 0 && body.byteLength <= 96 ? utf8Decoder.decode(body) : undefined
      const had = this.addrToPeer.has(fromAddr)
      const peerId = this.ensurePeer(fromAddr, announced, now)
      if (peerId !== undefined && (type === TYPE_HELLO || !had)) {
        this.link?.send(fromAddr, wrapPacket(this.channel.fipsTag, TYPE_WELCOME, utf8ToBytes(this.myPeerFull)))
      }
      return
    }
    if (type === TYPE_LEAVE) {
      this.presencePeers.delete(fromAddr)
      this.dropPeer(fromAddr)
      return
    }
    const peerId = this.ensurePeer(fromAddr, undefined, now)
    if (peerId === undefined) return

    if (type === TYPE_PING) {
      this.link?.send(fromAddr, wrapPacket(this.channel.fipsTag, TYPE_PONG))
    } else if (type === TYPE_UNRELIABLE && body.byteLength >= 1) {
      this.inbox.push({ peerId, kind: NET_DATA, flags: body[0], payload: body.slice(1) })
    } else if (type === TYPE_REL_ACK) {
      this.codec.onAck(fromAddr, body)
    } else if (type === TYPE_REL_FRAG) {
      const res = this.codec.onFrag(this.channel.fipsTag, fromAddr, body, now)
      if (!res) return
      this.link?.send(fromAddr, res.ack)
      if (res.completed) {
        this.inbox.push({
          peerId,
          kind: NET_DATA,
          flags: res.completed.channel,
          payload: res.completed.payload,
        })
      }
    }
  }

  private tick() {
    if (this.closed || !this.link) return
    const now = performance.now()
    this.codec.pollRetransmits(now, (addr, pkt) => this.link?.send(addr, pkt))

    if (now - this.lastHeartbeat >= PRESENCE_HEARTBEAT_MS) {
      this.sendHere()
    }

    for (const [short, info] of this.presencePeers) {
      if (now - info.seen > PRESENCE_TIMEOUT_MS) {
        this.presencePeers.delete(short)
        continue
      }
      if (!this.addrToPeer.has(short) && now - info.lastDial >= 700) {
        this.dialPeer(short, info.peerFull, now)
      }
    }

    for (const [short, peer] of [...this.addrToPeer.entries()]) {
      if (now - peer.seen > MESH_TIMEOUT_MS) {
        this.dropPeer(short)
      }
    }

    if (now - this.lastPing >= 2000) {
      this.lastPing = now
      const ping = wrapPacket(this.channel.fipsTag, TYPE_PING)
      for (const [short, peer] of this.addrToPeer) {
        this.link.send(short, ping)
        if (this.myPeerFull < peer.peerFull) this.link.tryDirect?.(peer.peerFull)
      }
    }
  }

  drainInbox(maxBytes = 32_768): NetInMessage[] {
    if (!this.inbox.length) return []
    const out: NetInMessage[] = []
    let used = 0
    let count = 0
    for (const msg of this.inbox) {
      const len = msg.payload?.byteLength ?? 0
      const frame = (8 + len + 3) & ~3
      if (count > 0 && used + frame > maxBytes) break
      out.push(msg)
      used += frame
      count++
    }
    this.inbox = count === this.inbox.length ? [] : this.inbox.slice(count)
    return out
  }

  sendOutbox(messages: NetOutMessage[]) {
    if (this.closed || !this.link || !messages.length) return
    const now = performance.now()
    for (const msg of messages) {
      if (msg.target === NET_BROADCAST) {
        for (const addr of this.addrToPeer.keys()) {
          this.sendToAddr(addr, msg, now)
        }
      } else {
        const addr = this.peerToAddr.get(msg.target)
        if (addr) this.sendToAddr(addr, msg, now)
      }
    }
  }

  private sendToAddr(addr: string, msg: NetOutMessage, now: number) {
    if (!msg.reliable && msg.payload.byteLength <= MAX_FRAG) {
      const body = new Uint8Array(1 + msg.payload.byteLength)
      body[0] = msg.channel & 0xff
      body.set(msg.payload, 1)
      this.link?.send(addr, wrapPacket(this.channel.fipsTag, TYPE_UNRELIABLE, body))
    } else {
      const packets = this.codec.encode(this.channel.fipsTag, addr, msg.channel, msg.payload, now)
      for (const pkt of packets) this.link?.send(addr, pkt)
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.abort.abort()
    if (this.timer !== undefined) clearInterval(this.timer)
    if (this.myPeerFull) {
      this.bus?.send({ v: 1, t: 'bye', peer: this.myPeerFull, sentAt: Date.now() })
    }
    this.bus?.close()
    this.bus = undefined
    if (this.link) {
      const bye = wrapPacket(this.channel.fipsTag, TYPE_LEAVE)
      for (const addr of this.addrToPeer.keys()) this.link.send(addr, bye)
      this.link.close()
      this.link = undefined
    }
    this.addrToPeer.clear()
    this.peerToAddr.clear()
    this.presencePeers.clear()
  }
}

export type ElectedCallbacks = {
  onStatus(status: NetSessionStatus, detail?: string): void
  onRoleChanged(role: number, detail?: string): void
  onPeersChanged?(count: number): void
}

type PresencePeer = {
  peer: string
  hosting: boolean
  epoch: number
  rev: number
  seen: number
}

/**
 * Option 2: Dynamic Host Election + Seamless Failover transport (`iris-voxel-survival`).
 * Runs one persistent FIPS/local link + SharedChannel presence. Whichever online peer
 * is elected host runs authoritative mobs/world simulation; if it leaves, the next
 * online peer promotes in-place (ROLE_CLIENT -> ROLE_HOST) without rebooting WASM.
 */
export class SandboxElectedNet implements NetSession {
  readonly target: WorldTarget
  readonly channel: WorldSharedChannel

  private callbacks: ElectedCallbacks
  private codec = new ReliableCodec()
  private inbox: NetInMessage[] = []
  private link?: RawLink
  private bus?: WorldPresenceBus
  private abort = new AbortController()
  private timer?: ReturnType<typeof setInterval>
  private closed = false

  private phase: 'discovering' | 'host' | 'client' = 'discovering'
  private currentRole = ROLE_CLIENT
  private myPeerFull = ''
  private epoch = 0
  private rev = 0
  private maxSeenEpoch = 0

  // Host state
  private nextPeerId = 1
  private addrToPeer = new Map<string, { peerId: number; seen: number }>()
  private peerToAddr = new Map<number, string>()

  // Client state
  private hostFull?: string
  private hostAddr = ''
  private assignedPeerId = 0
  private connected = false
  private lastHostSeen = 0
  private dialStartedAt = 0
  private lastHelloAt = 0
  private lastPing = 0

  // Presence & election state
  private presence = new Map<string, PresencePeer>()
  private deadPeers = new Map<string, number>()
  private lastHeartbeat = 0
  private lastQuickReply = 0

  constructor(target: WorldTarget, callbacks: ElectedCallbacks) {
    this.target = target
    this.channel = new WorldSharedChannel(target.secret)
    this.callbacks = callbacks
  }

  get role() {
    return this.currentRole
  }

  get peerId() {
    return this.currentRole === ROLE_CLIENT ? this.assignedPeerId : 0
  }

  get peerCount() {
    if (this.currentRole === ROLE_HOST) return this.addrToPeer.size
    return Math.max(this.connected ? 1 : 0, this.presence.size)
  }

  get isConnected() {
    if (this.closed || !this.link) return false
    return this.currentRole === ROLE_HOST ? true : this.connected
  }

  setCheckpointRev(rev: number) {
    if (rev > this.rev) {
      this.rev = rev
      if (this.phase === 'host') this.sendHere()
    }
  }

  async start(): Promise<{ role: number; peerId: number; seed: number }> {
    this.callbacks.onStatus('connecting')
    if (this.target.kind === 'local') {
      const localId = 'local-' + bytesToHex(randomBytes(8))
      this.myPeerFull = localId
      this.link = createLocalLink('iris-games/world-fips/' + this.target.secret, localId, (from, data) =>
        this.onPacket(from, data),
      )
    } else {
      const fips = await createFipsLink(
        true,
        undefined,
        () => this.phase === 'host',
        (from, data) => this.onPacket(from, data),
        this.abort.signal,
      )
      this.link = fips
      this.myPeerFull = fips.peerFull
    }

    let discoveredHost!: () => void
    const hostSeen = new Promise<void>((resolve) => {
      discoveredHost = resolve
    })

    this.bus = new WorldPresenceBus(this.target, this.channel, (msg) => {
      this.onPresence(msg)
      if (msg.t === 'here' && msg.mode === 'elected' && msg.hosting && msg.peer !== this.myPeerFull) {
        discoveredHost()
      }
    })

    // Announce ourselves so any active host immediately replies with its status.
    this.sendHere()

    const discoveryMs = this.target.kind === 'local' ? 350 : 1400
    await Promise.race([
      hostSeen,
      new Promise<void>((resolve) => setTimeout(resolve, discoveryMs)),
    ])
    this.abort.signal.throwIfAborted()

    this.timer = setInterval(() => this.tick(), 120)
    this.runElection(false)

    if (this.phase === 'host') {
      return { role: ROLE_HOST, peerId: 0, seed: this.channel.seed }
    }

    // Wait for initial client handshake with elected host (or failover if that host died).
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 18_000
      const check = setInterval(() => {
        if (this.closed) {
          clearInterval(check)
          reject(Error('World connection canceled.'))
          return
        }
        if (this.phase === 'host' || (this.phase === 'client' && this.connected)) {
          clearInterval(check)
          resolve()
          return
        }
        if (Date.now() > deadline) {
          clearInterval(check)
          // Fall back to hosting ourselves rather than failing forever.
          this.becomeHost(false)
          resolve()
        }
      }, 60)
    })

    return {
      role: this.currentRole,
      peerId: this.peerId,
      seed: this.channel.seed,
    }
  }

  private sendHere() {
    if (this.closed || !this.myPeerFull) return
    this.lastHeartbeat = performance.now()
    this.bus?.send({
      v: 1,
      t: 'here',
      peer: this.myPeerFull,
      mode: 'elected',
      epoch: this.epoch,
      hosting: this.phase === 'host',
      rev: this.rev,
      sentAt: Date.now(),
    })
  }

  private onPresence(msg: WorldPresenceMessage) {
    if (this.closed || msg.peer === this.myPeerFull) return
    const now = performance.now()

    if (msg.t === 'bye') {
      this.presence.delete(msg.peer)
      this.deadPeers.set(msg.peer, now + DEAD_PEER_TTL_MS)
      if (this.phase === 'client' && this.hostFull === msg.peer) {
        this.handleHostLost()
      } else if (this.phase === 'host') {
        this.dropHostClient(peerShortOf(msg.peer))
      }
      this.emitPeerCount()
      return
    }

    if (msg.t !== 'here' || msg.mode !== 'elected') return
    const deadUntil = this.deadPeers.get(msg.peer)
    if (deadUntil && now < deadUntil) return
    this.deadPeers.delete(msg.peer)

    if (msg.epoch > this.maxSeenEpoch) this.maxSeenEpoch = msg.epoch
    this.link?.rememberPeerFull?.(msg.peer)

    const prev = this.presence.get(msg.peer)
    this.presence.set(msg.peer, {
      peer: msg.peer,
      hosting: msg.hosting,
      epoch: msg.epoch,
      rev: msg.rev,
      seen: now,
    })

    // Active host immediately replies to newly discovered non-hosting peers for fast join!
    if (this.phase === 'host' && !msg.hosting && (!prev || now - this.lastQuickReply > 400)) {
      this.lastQuickReply = now
      this.sendHere()
    }

    // Re-evaluate election on split-brain (another host) or when waiting for a new host after failover.
    if (this.phase !== 'discovering') {
      if (msg.hosting && this.phase === 'client' && !this.connected && msg.peer === this.hostFull) {
        this.sendHelloToHost(now)
      } else if (msg.hosting && (this.phase === 'host' || msg.peer !== this.hostFull || !this.connected)) {
        this.runElection(true)
      }
    }
    this.emitPeerCount()
  }

  private runElection(liveTransition: boolean) {
    if (this.closed) return
    const now = performance.now()
    for (const [peer, info] of this.presence) {
      if (now - info.seen > PRESENCE_TIMEOUT_MS) this.presence.delete(peer)
    }

    const candidates: HostCandidate[] = [
      {
        peer: this.myPeerFull,
        hosting: this.phase === 'host',
        epoch: this.epoch,
        rev: this.rev,
      },
      ...[...this.presence.values()].map(({ peer, hosting, epoch, rev }) => ({
        peer,
        hosting,
        epoch,
        rev,
      })),
    ]

    const winner = electHost(candidates)
    if (!winner) return

    if (winner === this.myPeerFull) {
      if (this.phase !== 'host') {
        this.becomeHost(liveTransition)
      }
    } else {
      const switchingHost = this.phase !== 'client' || this.hostFull !== winner
      if (switchingHost) {
        this.becomeClient(winner, liveTransition)
      }
    }
  }

  private becomeHost(liveTransition: boolean) {
    const wasRole = this.currentRole
    const oldHostAddr = this.hostAddr
    if (oldHostAddr) this.codec.dropPeer(oldHostAddr)
    this.hostFull = this.myPeerFull
    this.hostAddr = ''
    this.connected = false
    this.assignedPeerId = 0
    this.addrToPeer.clear()
    this.peerToAddr.clear()
    this.nextPeerId = 1

    this.phase = 'host'
    this.currentRole = ROLE_HOST
    this.epoch = Math.max(this.epoch, this.maxSeenEpoch) + 1
    this.maxSeenEpoch = this.epoch
    this.sendHere()
    this.callbacks.onStatus('hosting')
    if (liveTransition && wasRole !== ROLE_HOST) {
      this.callbacks.onRoleChanged(ROLE_HOST, 'Host left — your browser took over as host.')
    }
    this.emitPeerCount()
  }

  private becomeClient(targetHostFull: string, liveTransition: boolean) {
    const wasRole = this.currentRole
    if (this.phase === 'host') {
      const bye = wrapPacket(this.channel.fipsTag, TYPE_LEAVE)
      for (const addr of this.addrToPeer.keys()) {
        this.link?.send(addr, bye)
        this.codec.dropPeer(addr)
      }
      this.addrToPeer.clear()
      this.peerToAddr.clear()
    } else if (this.hostAddr) {
      this.codec.dropPeer(this.hostAddr)
    }

    this.phase = 'client'
    this.currentRole = ROLE_CLIENT
    this.hostFull = targetHostFull
    this.hostAddr = peerShortOf(targetHostFull)
    this.connected = false
    this.assignedPeerId = 0
    this.lastHostSeen = performance.now()
    this.dialStartedAt = performance.now()
    this.lastHelloAt = 0
    this.link?.rememberPeerFull?.(targetHostFull)

    if (liveTransition && wasRole !== ROLE_CLIENT) {
      this.callbacks.onRoleChanged(ROLE_CLIENT, 'Connected to active world host.')
    }
    this.callbacks.onStatus('connecting', liveTransition ? 'Migrating to new host…' : undefined)
    this.sendHere()
    this.sendHelloToHost(performance.now())
  }

  private handleHostLost() {
    if (this.closed || this.phase !== 'client') return
    const dead = this.hostFull
    if (dead) {
      this.presence.delete(dead)
      this.deadPeers.set(dead, performance.now() + DEAD_PEER_TTL_MS)
    }
    if (this.hostAddr) this.codec.dropPeer(this.hostAddr)
    const wasConnected = this.connected
    this.connected = false
    this.hostFull = undefined
    this.hostAddr = ''
    if (wasConnected) {
      // Clear stale remote avatars in WASM while keeping full world & inventory in RAM.
      this.inbox.push({ peerId: 0, kind: NET_LEAVE })
    }
    this.runElection(true)
  }

  private sendHelloToHost(now: number) {
    if (!this.link || !this.hostAddr) return
    this.lastHelloAt = now
    this.link.send(this.hostAddr, wrapPacket(this.channel.fipsTag, TYPE_HELLO, utf8ToBytes(this.myPeerFull)))
  }

  private dropHostClient(addr: string) {
    const peer = this.addrToPeer.get(addr)
    if (!peer) return
    this.addrToPeer.delete(addr)
    this.peerToAddr.delete(peer.peerId)
    this.codec.dropPeer(addr)
    this.inbox.push({ peerId: peer.peerId, kind: NET_LEAVE })
    this.emitPeerCount()
  }

  private emitPeerCount() {
    this.callbacks.onPeersChanged?.(this.peerCount)
  }

  private onPacket(fromAddr: string, packet: Uint8Array) {
    if (this.closed || !sameTag(packet, this.channel.fipsTag)) return
    const type = packet[16]
    const body = packet.subarray(17)
    const now = performance.now()

    if (this.phase === 'host') {
      this.onHostPacket(fromAddr, type, body, now)
    } else if (this.phase === 'client' && fromAddr === this.hostAddr) {
      this.onClientPacket(type, body, now)
    }
  }

  private onHostPacket(fromAddr: string, type: number, body: Uint8Array, now: number) {
    if (type === TYPE_HELLO) {
      const announced = body.byteLength > 0 && body.byteLength <= 96 ? utf8Decoder.decode(body) : undefined
      if (announced && isValidPeerId(announced)) this.link?.rememberPeerFull?.(announced)
      let peer = this.addrToPeer.get(fromAddr)
      if (!peer) {
        if (this.addrToPeer.size >= MAX_PEERS) return
        const peerId = this.nextPeerId++
        peer = { peerId, seen: now }
        this.addrToPeer.set(fromAddr, peer)
        this.peerToAddr.set(peerId, fromAddr)
        this.inbox.push({ peerId, kind: NET_JOIN })
        this.emitPeerCount()
      } else {
        peer.seen = now
      }
      const wb = new Uint8Array(6)
      const view = new DataView(wb.buffer)
      view.setUint16(0, peer.peerId, true)
      view.setInt32(2, this.channel.seed, true)
      this.link?.send(fromAddr, wrapPacket(this.channel.fipsTag, TYPE_WELCOME, wb))
      return
    }

    const peer = this.addrToPeer.get(fromAddr)
    if (!peer) return
    peer.seen = now

    if (type === TYPE_LEAVE) {
      this.dropHostClient(fromAddr)
    } else if (type === TYPE_PING) {
      this.link?.send(fromAddr, wrapPacket(this.channel.fipsTag, TYPE_PONG))
    } else if (type === TYPE_UNRELIABLE && body.byteLength >= 1) {
      this.inbox.push({
        peerId: peer.peerId,
        kind: NET_DATA,
        flags: body[0],
        payload: body.slice(1),
      })
    } else if (type === TYPE_REL_ACK) {
      this.codec.onAck(fromAddr, body)
    } else if (type === TYPE_REL_FRAG) {
      const res = this.codec.onFrag(this.channel.fipsTag, fromAddr, body, now)
      if (!res) return
      this.link?.send(fromAddr, res.ack)
      if (res.completed) {
        this.inbox.push({
          peerId: peer.peerId,
          kind: NET_DATA,
          flags: res.completed.channel,
          payload: res.completed.payload,
        })
      }
    }
  }

  private onClientPacket(type: number, body: Uint8Array, now: number) {
    this.lastHostSeen = now
    if (type === TYPE_WELCOME && body.byteLength >= 6) {
      const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
      const peerId = view.getUint16(0, true)
      if (!this.connected) {
        this.assignedPeerId = peerId
        this.connected = true
        this.inbox.push({ peerId: 0, kind: NET_JOIN })
        this.callbacks.onStatus('connected')
        this.emitPeerCount()
        if (this.hostFull) this.link?.tryDirect?.(this.hostFull)
      }
    } else if (type === TYPE_LEAVE) {
      this.handleHostLost()
    } else if (type === TYPE_PONG) {
      if (this.hostFull) this.link?.tryDirect?.(this.hostFull)
    } else if (type === TYPE_UNRELIABLE && body.byteLength >= 1) {
      this.inbox.push({ peerId: 0, kind: NET_DATA, flags: body[0], payload: body.slice(1) })
    } else if (type === TYPE_REL_ACK) {
      this.codec.onAck(this.hostAddr, body)
    } else if (type === TYPE_REL_FRAG) {
      const res = this.codec.onFrag(this.channel.fipsTag, this.hostAddr, body, now)
      if (!res) return
      this.link?.send(this.hostAddr, res.ack)
      if (res.completed) {
        this.inbox.push({
          peerId: 0,
          kind: NET_DATA,
          flags: res.completed.channel,
          payload: res.completed.payload,
        })
      }
    }
  }

  private tick() {
    if (this.closed || !this.link) return
    const now = performance.now()
    this.codec.pollRetransmits(now, (addr, pkt) => this.link?.send(addr, pkt))

    if (now - this.lastHeartbeat >= PRESENCE_HEARTBEAT_MS) {
      this.sendHere()
    }

    for (const [peer, until] of this.deadPeers) {
      if (now >= until) this.deadPeers.delete(peer)
    }

    let presenceDropped = false
    for (const [peer, info] of this.presence) {
      if (now - info.seen > PRESENCE_TIMEOUT_MS) {
        this.presence.delete(peer)
        presenceDropped = true
      }
    }
    if (presenceDropped) this.emitPeerCount()

    if (this.phase === 'host') {
      for (const [addr, peer] of [...this.addrToPeer.entries()]) {
        if (now - peer.seen > FAILOVER_TIMEOUT_MS + 3000) {
          this.dropHostClient(addr)
        }
      }
    } else if (this.phase === 'client') {
      if (!this.connected) {
        if (now - this.dialStartedAt > 4500) {
          // Candidate host did not answer — mark unreachable and elect the next peer!
          this.handleHostLost()
          return
        }
        if (now - this.lastHelloAt >= 350) {
          this.sendHelloToHost(now)
        }
      } else {
        if (now - this.lastHostSeen > FAILOVER_TIMEOUT_MS) {
          this.handleHostLost()
          return
        }
        if (now - this.lastPing >= 1800) {
          this.lastPing = now
          this.link.send(this.hostAddr, wrapPacket(this.channel.fipsTag, TYPE_PING))
        }
      }
    }
  }

  drainInbox(maxBytes = 32_768): NetInMessage[] {
    if (!this.inbox.length) return []
    const out: NetInMessage[] = []
    let used = 0
    let count = 0
    for (const msg of this.inbox) {
      const len = msg.payload?.byteLength ?? 0
      const frame = (8 + len + 3) & ~3
      if (count > 0 && used + frame > maxBytes) break
      out.push(msg)
      used += frame
      count++
    }
    this.inbox = count === this.inbox.length ? [] : this.inbox.slice(count)
    return out
  }

  sendOutbox(messages: NetOutMessage[]) {
    if (this.closed || !this.link || !messages.length) return
    const now = performance.now()
    for (const msg of messages) {
      if (this.phase === 'host') {
        if (msg.target === NET_BROADCAST) {
          for (const addr of this.addrToPeer.keys()) {
            this.sendToAddr(addr, msg, now)
          }
        } else {
          const addr = this.peerToAddr.get(msg.target)
          if (addr) this.sendToAddr(addr, msg, now)
        }
      } else if (this.phase === 'client' && this.connected && this.hostAddr) {
        this.sendToAddr(this.hostAddr, msg, now)
      }
    }
  }

  private sendToAddr(addr: string, msg: NetOutMessage, now: number) {
    if (!msg.reliable && msg.payload.byteLength <= MAX_FRAG) {
      const body = new Uint8Array(1 + msg.payload.byteLength)
      body[0] = msg.channel & 0xff
      body.set(msg.payload, 1)
      this.link?.send(addr, wrapPacket(this.channel.fipsTag, TYPE_UNRELIABLE, body))
    } else {
      const packets = this.codec.encode(this.channel.fipsTag, addr, msg.channel, msg.payload, now)
      for (const pkt of packets) this.link?.send(addr, pkt)
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.connected = false
    this.abort.abort()
    if (this.timer !== undefined) clearInterval(this.timer)
    if (this.myPeerFull) {
      this.bus?.send({ v: 1, t: 'bye', peer: this.myPeerFull, sentAt: Date.now() })
    }
    this.bus?.close()
    this.bus = undefined
    if (this.link) {
      const bye = wrapPacket(this.channel.fipsTag, TYPE_LEAVE)
      if (this.phase === 'host') {
        for (const addr of this.addrToPeer.keys()) this.link.send(addr, bye)
      } else if (this.hostAddr) {
        this.link.send(this.hostAddr, bye)
      }
      this.link.close()
      this.link = undefined
    }
    this.addrToPeer.clear()
    this.peerToAddr.clear()
    this.presence.clear()
    this.deadPeers.clear()
  }
}
