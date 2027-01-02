import { nhashDecode, nhashEncode, type Store } from '@hashtree/core'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import * as nip44 from 'nostr-tools/nip44'
import { SimplePool } from 'nostr-tools/pool'
import { finalizeEvent, getPublicKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { directoryRelays, onlineRoom } from '../relays.ts'
import { extractHashParam } from '../haps-address.ts'
import {
  NET_DATA,
  NET_JOIN,
  NET_LEAVE,
  ROLE_CLIENT,
  ROLE_HOST,
  ROLE_MESH,
  type NetInMessage,
  type NetOutMessage,
} from './abi.ts'
import { NetInbox, dispatchOutbox } from './net-frames.ts'
import {
  MAX_FRAG,
  MAX_MESH_PEERS,
  MAX_PEERS,
  ReliableCodec,
  TYPE_HELLO,
  TYPE_LEAVE,
  TYPE_PEER_DIRECTORY,
  TYPE_PING,
  TYPE_PONG,
  TYPE_REL_ACK,
  TYPE_REL_FRAG,
  TYPE_UNRELIABLE,
  TYPE_WELCOME,
  acceptPongProbe,
  attachVoiceMesh,
  createFipsLink,
  createPingTracker,
  isMobileVoiceViewport,
  pongEchoBody,
  sameTag,
  sendPingProbe,
  summarizeLinkStats,
  wrapPacket,
  type ConnectedPeer,
  type NetLinkStats,
  type NetSession,
  type NetSessionStatus,
  type PingTracker,
  type RawLink,
  type SessionVoiceMeshMetrics,
} from './net.ts'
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
  decodePeerDirectory,
  encodePeerDirectory,
  type PeerDirectoryEntry,
  type SessionVoicePacket,
} from './session-voice.ts'
import { attachSessionFiles, type SessionFiles } from './session-files.ts'
import type { SessionVoiceMesh } from './voice-mesh.ts'
import { getHashtreeInstance } from '../hashtree.ts'
import { createBlossomAdapterForUser, hashtreeSaves, type LoadedSaveRoot, type SaveSigner } from './storage.ts'
import { pushTreeDiff } from './world-tree.ts'
import type { WorldTreeSession } from './world-tree-session.ts'
import {
  PeerBlockSync,
  TYPE_BLOCK_REQ,
  TYPE_BLOCK_RES,
  TYPE_SYNC_HEAD,
  decodeSyncHead,
  encodeSyncHead,
  type SyncHeadMessage,
} from './world-sync.ts'

export type WorldMode = 'mesh' | 'elected'

export type WorldTarget = { kind: 'fips'; secret: string }

export const WORLD_PRESENCE_KIND = 20078
export const WORLD_STATE_KIND = 30078
export const WORLD_INLINE_MAX_BYTES = 28_000

const PRESENCE_HEARTBEAT_MS = 2200
const PRESENCE_TIMEOUT_MS = 7500
const FAILOVER_TIMEOUT_MS = 7000
const MESH_TIMEOUT_MS = 12_000
const DEAD_PEER_TTL_MS = 10_000
const PRESENCE_MAX_AGE_S = 90
const REMOTE_PUBLISH_MIN_MS = 10_000
const LOCAL_INDEX_PREFIX = 'iris-games.world.checkpoints.v1.'
const WRITER_STORAGE_KEY = 'iris-games.world.writer.v1'

const utf8Decoder = new TextDecoder()

export function parseWorldHash(hash: string): WorldTarget | undefined {
  const raw = extractHashParam(hash, 'world')
  const fips = raw ? /^([0-9a-f]{32,64})$/.exec(raw) : null
  if (fips) return { kind: 'fips', secret: fips[1] }
  return undefined
}

export function formatWorldHash(target: WorldTarget): string {
  return `#world=${target.secret}`
}

export function createWorldTarget(): WorldTarget {
  return { kind: 'fips', secret: bytesToHex(randomBytes(32)) }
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
  worldTree?: boolean
  cid?: LoadedSaveRoot['cid']
  remoteStore?: Store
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
  private readonly remoteSync: boolean
  private readonly remoteThrottleMs: number
  private inMemory = new Map<string, { payload: WorldCheckpointPayload; bytes: Uint8Array }>()
  private lastSavedNhash = new Map<string, string>()
  private lastRemotePublishAt = new Map<string, number>()
  private pushedHashes = new Set<string>()

  constructor(
    target: WorldTarget,
    channel: WorldSharedChannel,
    mode: WorldMode,
    remoteSync = true,
    remoteThrottleMs = REMOTE_PUBLISH_MIN_MS,
  ) {
    this.target = target
    this.channel = channel
    this.mode = mode
    this.remoteSync = remoteSync
    this.remoteThrottleMs = remoteThrottleMs
  }

  async saveCheckpoint(
    bytes: Uint8Array,
    opts: {
      dTag: string
      rev: number
      signer?: SaveSigner
      forceRemote?: boolean
      remote?: Store
      worldTree?: WorldTreeSession
    },
  ): Promise<WorldCheckpointPayload & { remotePublished?: boolean; skippedUnchanged?: boolean }> {
    const slot = `${this.channel.slotId}:${opts.dTag}`
    const useTree = Boolean(opts.worldTree?.isActive())
    const record = useTree && opts.worldTree
      ? await hashtreeSaves.saveWorldTree(slot, opts.worldTree, bytes)
      : await hashtreeSaves.save(slot, bytes)
    const prevNhash = this.lastSavedNhash.get(opts.dTag)
    const prevMem = this.inMemory.get(opts.dTag)
    if (prevNhash === record.nhash && prevMem && !opts.forceRemote) {
      return { ...prevMem.payload, remotePublished: false, skippedUnchanged: true }
    }
    this.lastSavedNhash.set(opts.dTag, record.nhash)
    const inline = !useTree && bytes.byteLength <= WORLD_INLINE_MAX_BYTES ? bytesToBase64(bytes) : undefined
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

    let remotePublished = false
    const now = Date.now()
    const lastPub = this.lastRemotePublishAt.get(opts.dTag) ?? 0
    const dueForRemote =
      opts.forceRemote || lastPub === 0 || now - lastPub >= this.remoteThrottleMs
    if (this.remoteSync && dueForRemote) {
      if (opts.remote || opts.signer || !inline) {
        try {
          const targetRemote = opts.remote ?? (await createBlossomAdapterForUser(opts.signer))
          const sourceStore = useTree ? hashtreeSaves.local : record.staged
          await pushTreeDiff(sourceStore, record.cid, targetRemote, this.pushedHashes)
        } catch {
          // Best-effort Blossom mirror when inline payload or peer block sync is available.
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
        remotePublished = true
        this.lastRemotePublishAt.set(opts.dTag, now)
      } finally {
        pool.destroy()
      }
    }

    return { ...payload, remotePublished, skippedUnchanged: false }
  }

  async resolvePayloadRoot(
    payload: WorldCheckpointPayload,
    peerStore?: Store,
  ): Promise<LoadedSaveRoot | undefined> {
    if (payload.inline) {
      try {
        const raw = base64ToBytes(payload.inline)
        if (raw.byteLength > 0) {
          void hashtreeSaves.save(`${this.channel.slotId}:${payload.dTag}`, raw).catch(() => {})
          writeLocalCheckpointEntry(this.channel.slotId, payload)
          return {
            bytes: raw,
            nhash: payload.nhash,
            cid: nhashDecode(payload.nhash),
            worldTree: false,
            totalBytes: raw.byteLength,
          }
        }
      } catch {
        /* Fall back to Hashtree/Peer/Blossom read. */
      }
    }
    const mem = this.inMemory.get(payload.dTag)
    if (mem && mem.payload.nhash === payload.nhash) {
      const local = await hashtreeSaves.readRootByHash(payload.nhash).catch(() => undefined)
      if (local) return local
      return {
        bytes: mem.bytes,
        nhash: payload.nhash,
        cid: nhashDecode(payload.nhash),
        worldTree: false,
        totalBytes: mem.bytes.byteLength,
      }
    }
    try {
      const remote = this.remoteSync ? getHashtreeInstance().createRoutedReadStore() : undefined
      return await hashtreeSaves.readRootByHash(payload.nhash, remote, peerStore)
    } catch {
      return undefined
    }
  }

  async resolvePayloadBytes(
    payload: WorldCheckpointPayload,
    peerStore?: Store,
  ): Promise<Uint8Array | undefined> {
    const loaded = await this.resolvePayloadRoot(payload, peerStore)
    return loaded?.bytes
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

    if (this.remoteSync) {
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
        await Promise.resolve()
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
      const loaded = await this.resolvePayloadRoot(p)
      if (loaded && (loaded.bytes.byteLength > 0 || loaded.worldTree)) {
        resolved.push({
          dTag: p.dTag,
          nhash: p.nhash,
          rev: p.rev,
          updatedAt: p.updatedAt,
          bytes: loaded.bytes,
          worldTree: loaded.worldTree,
          cid: loaded.cid,
          remoteStore: loaded.remoteStore,
        })
      }
    }
    return resolved
  }
}

class WorldPresenceBus {
  private channel: WorldSharedChannel
  private pool?: SimplePool
  private sub?: ReturnType<SimplePool['subscribe']>
  private seen = new Set<string>()
  private closed = false

  constructor(
    _target: WorldTarget,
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

  send(msg: WorldPresenceMessage) {
    if (this.closed) return
    const event = this.channel.createPresenceEvent(msg)
    this.seen.add(event.id)
    if (this.pool) {
      const relays = [onlineRoom, ...directoryRelays]
      for (const p of this.pool.publish(relays, event)) {
        void p.catch(() => {})
      }
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    const sub = this.sub
    const pool = this.pool
    this.sub = undefined
    this.pool = undefined
    this.seen.clear()
    void Promise.resolve(sub?.close()).finally(() => pool?.destroy())
  }
}

export type PresenceBusLike = {
  send(msg: WorldPresenceMessage): void
  close(): void
}

export type WorldStartOptions = {
  createLink?: (onPacket: (fromAddr: string, data: Uint8Array) => void) => RawLink & { peerFull: string }
  createBus?: (onMessage: (msg: WorldPresenceMessage) => void) => PresenceBusLike
  discoveryWaitMs?: number
  maxPlayers?: number
}

export type MeshCallbacks = {
  onStatus(status: NetSessionStatus, detail?: string): void
  onPeersChanged?(count: number, peers: ConnectedPeer[]): void
  onRemoteCheckpoint?(payload: WorldCheckpointPayload): void
  onSyncHead?(head: SyncHeadMessage): void
  onChat?(msg: SessionChatMessage): void
  onChatDeliveryFailed?(id: string): void
  onVoice?(packet: SessionVoicePacket): void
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
  private blockSync: PeerBlockSync
  private chatQueue = new SessionChatQueue()
  private voiceMesh?: SessionVoiceMesh
  private files?: SessionFiles
  private detachVoiceDirect?: () => void
  private voiceListen = true
  private voiceSpeakArmed = false
  private voiceBackground = typeof document !== 'undefined' ? document.visibilityState !== 'visible' : false
  private inbox = new NetInbox()
  private link?: RawLink
  private bus?: PresenceBusLike
  private abort = new AbortController()
  private timer?: ReturnType<typeof setInterval>
  private closed = false

  private myPeerFull = ''
  private nextPeerId = 1
  private maxPeers = MAX_MESH_PEERS
  private addrToPeer = new Map<
    string,
    { peerId: number; peerFull: string; seen: number; ping: PingTracker; direct?: boolean }
  >()
  private peerToAddr = new Map<number, string>()
  private presencePeers = new Map<string, { peerFull: string; seen: number; lastDial: number }>()
  private lastHeartbeat = 0

  constructor(target: WorldTarget, callbacks: MeshCallbacks) {
    this.target = target
    this.channel = new WorldSharedChannel(target.secret)
    this.writerKey = getOrCreateWriterKey()
    this.writerId = writerIdFromKey(this.writerKey)
    this.writerTag = writerTagFromKey(this.writerKey)
    this.callbacks = callbacks
    this.blockSync = new PeerBlockSync(this.channel.fipsTag, hashtreeSaves.local, () => this.link)
  }

  getPeerBlockStore(): Store {
    return this.blockSync.createPeerReadStore(() => [...this.addrToPeer.keys()])
  }

  announceSyncHead(rev: number, nhash: string) {
    if (this.closed || !this.link || this.addrToPeer.size === 0) return
    const pkt = encodeSyncHead(this.channel.fipsTag, { rev, nhash })
    if (!pkt) return
    for (const addr of this.addrToPeer.keys()) this.link.send(addr, pkt)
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

  async start(options?: WorldStartOptions): Promise<{ seed: number }> {
    this.maxPeers =
      options?.maxPlayers !== undefined && Number.isFinite(options.maxPlayers)
        ? Math.max(1, Math.min(MAX_MESH_PEERS, Math.round(options.maxPlayers) - 1))
        : MAX_MESH_PEERS
    this.callbacks.onStatus('connecting')
    const fips = options?.createLink
      ? options.createLink((from, data) => this.onPacket(from, data))
      : await createFipsLink(
          true,
          undefined,
          (key) => this.presencePeers.has(key) || this.addrToPeer.has(key),
          (from, data) => this.onPacket(from, data),
          this.abort.signal,
          this.maxPeers,
        )
    if (this.closed || this.abort.signal.aborted) {
      fips.close()
      throw new DOMException('Connection canceled.', 'AbortError')
    }
    this.link = fips
    this.link.setDirectListener?.((addr, direct) => {
      const peer = this.addrToPeer.get(addr)
      if (!peer || peer.direct === direct) return
      peer.direct = direct
      sendPingProbe(peer.ping, this.link, addr, this.channel.fipsTag, performance.now())
      this.emitPeers()
    })
    this.myPeerFull = fips.peerFull
    const attached = attachVoiceMesh(fips, bytesToHex(this.channel.fipsTag), {
      isGameHost: false,
      localPeerId: this.writerId & 0xffff,
      listenEnabled: this.voiceListen,
      background: this.voiceBackground,
      onVoice: (pkt) => this.callbacks.onVoice?.(pkt),
    })
    this.files = attachSessionFiles(fips, { members: () => this.addrToPeer.keys() })
    if (attached) {
      this.voiceMesh = attached.mesh
      this.detachVoiceDirect = attached.detachDirect
      if (this.voiceSpeakArmed) this.voiceMesh.setSpeakArmed(true)
    }

    this.bus = options?.createBus
      ? options.createBus((msg) => this.onPresence(msg))
      : new WorldPresenceBus(this.target, this.channel, (msg) => this.onPresence(msg))
    this.sendHere()
    this.timer = setInterval(() => this.tick(), 120)
    this.callbacks.onStatus('connected')
    return { seed: this.channel.seed }
  }

  sendChat(text: string, displayName?: string): SessionChatMessage | null {
    if (this.closed || !this.link || this.addrToPeer.size === 0) return null
    const cleanText = sanitizeChatText(text)
    if (!cleanText) return null
    const cleanName = sanitizeChatName(displayName)
    const id = randomChatId()
    const pkt = encodeChatPacket(this.channel.fipsTag, {
      id,
      text: cleanText,
      ...(cleanName ? { name: cleanName } : {}),
    })
    if (!pkt) return null
    const now = performance.now()
    this.chatQueue.trackLocal(id, this.addrToPeer.size)
    for (const addr of this.addrToPeer.keys()) {
      this.chatQueue.trackSend(addr, id, pkt, now)
      this.link.send(addr, pkt)
    }
    return {
      id,
      peerId: this.writerId,
      isHost: false,
      name: cleanName || 'You',
      text: cleanText,
      mine: true,
      createdAt: Date.now(),
    }
  }

  sendVoice(opusBytes: Uint8Array, seq: number, timestampMs: number): void {
    if (this.closed || !this.voiceMesh || this.addrToPeer.size === 0) return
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
    if (!this.link || this.addrToPeer.size >= this.maxPeers) return
    const p = this.presencePeers.get(short)
    if (p) p.lastDial = now
    this.link.rememberPeerFull?.(peerFull)
    this.link.send(short, wrapPacket(this.channel.fipsTag, TYPE_HELLO, utf8ToBytes(this.myPeerFull)))
    if (this.myPeerFull < peerFull) {
      this.link.tryDirect?.(peerFull)
    }
  }

  getLinkStats(): NetLinkStats {
    return summarizeLinkStats(
      [...this.addrToPeer.values()].map(({ ping, direct }) => ({
        rttMs: ping.rttMs,
        direct,
      })),
    )
  }

  private emitPeers() {
    this.callbacks.onPeersChanged?.(
      this.addrToPeer.size,
      [...this.addrToPeer.values()].map(({ peerId, ping, direct }) => ({
        peerId,
        ...(ping.rttMs !== undefined ? { rttMs: ping.rttMs } : {}),
        ...(direct !== undefined ? { direct } : {}),
      })),
    )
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
    if (this.addrToPeer.size >= this.maxPeers) return undefined
    const resolvedFull =
      (peerFull && isValidPeerId(peerFull) ? peerFull : undefined) ??
      this.presencePeers.get(fromAddr)?.peerFull ??
      fromAddr
    this.link?.rememberPeerFull?.(resolvedFull)
    const peerId = this.nextPeerId++
    const peer = {
      peerId,
      peerFull: resolvedFull,
      seen: now,
      ping: createPingTracker(),
      direct: this.link?.isDirect?.(fromAddr),
    }
    this.addrToPeer.set(fromAddr, peer)
    this.peerToAddr.set(peerId, fromAddr)
    this.voiceMesh?.admitPeer(peerId, fromAddr)
    this.inbox.push({ peerId, kind: NET_JOIN })
    sendPingProbe(peer.ping, this.link, fromAddr, this.channel.fipsTag, now)
    this.emitPeers()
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
    this.blockSync.dropPeer(fromAddr)
    this.chatQueue.dropPeer(fromAddr)
    this.voiceMesh?.removePeer(fromAddr)
    this.link?.closeDirect?.(fromAddr)
    this.inbox.push({ peerId: peer.peerId, kind: NET_LEAVE })
    this.emitPeers()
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
      this.link?.send(fromAddr, wrapPacket(this.channel.fipsTag, TYPE_PONG, pongEchoBody(body)))
    } else if (type === TYPE_PONG) {
      const peer = this.addrToPeer.get(fromAddr)
      if (peer && acceptPongProbe(peer.ping, body, now)) this.emitPeers()
    } else if (type === TYPE_CHAT_ACK) {
      const ackId = decodeChatAck(body)
      if (ackId) this.chatQueue.onAck(fromAddr, ackId)
    } else if (type === TYPE_CHAT) {
      const decoded = decodeChatPacket(body)
      if (!decoded) return
      const ack = encodeChatAck(this.channel.fipsTag, decoded.id)
      if (this.chatQueue.hasSeen(fromAddr, decoded.id)) {
        if (ack) this.link?.send(fromAddr, ack)
        return
      }
      if (!this.chatQueue.allowInbound(fromAddr, now)) return
      this.chatQueue.markSeen(fromAddr, decoded.id)
      if (ack) this.link?.send(fromAddr, ack)
      this.callbacks.onChat?.({
        id: decoded.id,
        peerId,
        isHost: false,
        name: decoded.name || `Player ${peerId}`,
        text: decoded.text,
        mine: false,
        createdAt: Date.now(),
      })
    } else if (type === TYPE_UNRELIABLE && body.byteLength >= 1) {
      this.inbox.push({ peerId, kind: NET_DATA, flags: body[0], payload: body.subarray(1) }, false)
    } else if (type === TYPE_BLOCK_REQ) {
      this.blockSync.onBlockReq(fromAddr, body)
    } else if (type === TYPE_BLOCK_RES) {
      this.blockSync.onBlockRes(fromAddr, body)
    } else if (type === TYPE_SYNC_HEAD) {
      const head = decodeSyncHead(body)
      if (head) this.callbacks.onSyncHead?.(head)
    } else if (type === TYPE_REL_ACK) {
      this.codec.onAck(fromAddr, body)
    } else if (type === TYPE_REL_FRAG) {
      const res = this.codec.onFrag(this.channel.fipsTag, fromAddr, body, now)
      if (!res) return
      this.link?.send(fromAddr, res.ack)
      for (const msg of res.delivered ?? []) {
        this.inbox.push({
          peerId,
          kind: NET_DATA,
          flags: msg.channel,
          payload: msg.payload,
        })
      }
    }
  }

  private tick() {
    if (this.closed || !this.link) return
    const now = performance.now()
    this.codec.pollRetransmits(
      now,
      (addr, pkt) => this.link?.send(addr, pkt),
      (fromAddr, msg) => {
        const peer = this.addrToPeer.get(fromAddr)
        if (peer) {
          this.inbox.push({ peerId: peer.peerId, kind: NET_DATA, flags: msg.channel, payload: msg.payload })
        }
      },
    )
    this.chatQueue.pollRetransmits(
      now,
      (addr, pkt) => this.link?.send(addr, pkt),
      (id) => this.callbacks.onChatDeliveryFailed?.(id),
    )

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

    let linkUpdated = false
    for (const [short, peer] of [...this.addrToPeer.entries()]) {
      if (now - peer.seen > MESH_TIMEOUT_MS) {
        this.dropPeer(short)
        continue
      }
      const nextDirect = this.link.isDirect?.(short)
      if (nextDirect !== undefined && peer.direct !== nextDirect) {
        peer.direct = nextDirect
        linkUpdated = true
      }
      if (now - peer.ping.lastSentAt >= 2000) {
        sendPingProbe(peer.ping, this.link, short, this.channel.fipsTag, now)
        if (this.myPeerFull < peer.peerFull) this.link.tryDirect?.(peer.peerFull)
      }
    }
    if (linkUpdated) this.emitPeers()
  }

  drainInbox(maxBytes = 65_536): NetInMessage[] {
    return this.inbox.drain(maxBytes)
  }

  sendOutbox(messages: NetOutMessage[] | ArrayBuffer) {
    dispatchOutbox(messages, {
      closed: this.closed,
      link: this.link,
      codec: this.codec,
      tag: this.channel.fipsTag,
      typeUnreliable: TYPE_UNRELIABLE,
      maxFrag: MAX_FRAG,
      broadcast: true,
      addrToPeer: this.addrToPeer,
      peerToAddr: this.peerToAddr,
    })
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
    this.blockSync.close()
    this.detachVoiceDirect?.()
    this.detachVoiceDirect = undefined
    this.voiceMesh?.close()
    this.voiceMesh = undefined
    this.files?.close()
    this.files = undefined
    if (this.link) {
      const bye = wrapPacket(this.channel.fipsTag, TYPE_LEAVE)
      for (const addr of this.addrToPeer.keys()) this.link.send(addr, bye)
      this.link.close()
      this.link = undefined
    }
    this.addrToPeer.clear()
    this.peerToAddr.clear()
    this.presencePeers.clear()
    this.chatQueue.clear()
  }
}

export type ElectedCallbacks = {
  onStatus(status: NetSessionStatus, detail?: string): void
  onRoleChanged(role: number, detail?: string): void
  onPeersChanged?(count: number, peers: ConnectedPeer[]): void
  onSyncHead?(head: SyncHeadMessage): void
  onChat?(msg: SessionChatMessage): void
  onChatDeliveryFailed?(id: string): void
  onVoice?(packet: SessionVoicePacket): void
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
  private blockSync: PeerBlockSync
  private latestSyncHead?: SyncHeadMessage
  private chatQueue = new SessionChatQueue()
  private voiceMesh?: SessionVoiceMesh
  private files?: SessionFiles
  private detachVoiceDirect?: () => void
  private voiceListen = true
  private voiceSpeakArmed = false
  private voiceBackground = typeof document !== 'undefined' ? document.visibilityState !== 'visible' : false
  private voicePeerAddrs = new Set<string>()
  private inbox = new NetInbox()
  private link?: RawLink
  private bus?: PresenceBusLike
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
  private maxPeers = MAX_PEERS
  private addrToPeer = new Map<string, { peerId: number; seen: number; ping: PingTracker; direct?: boolean }>()
  private peerToAddr = new Map<number, string>()

  // Client state
  private hostFull?: string
  private hostAddr = ''
  private assignedPeerId = 0
  private connected = false
  private lastHostSeen = 0
  private dialStartedAt = 0
  private lastHelloAt = 0
  private hostPing = createPingTracker()
  private hostDirect?: boolean
  private clientPeerIds = new Set<number>()

  // Presence & election state
  private presence = new Map<string, PresencePeer>()
  private deadPeers = new Map<string, number>()
  private lastHeartbeat = 0
  private lastQuickReply = 0

  constructor(target: WorldTarget, callbacks: ElectedCallbacks) {
    this.target = target
    this.channel = new WorldSharedChannel(target.secret)
    this.callbacks = callbacks
    this.blockSync = new PeerBlockSync(this.channel.fipsTag, hashtreeSaves.local, () => this.link)
  }

  getPeerBlockStore(): Store {
    return this.blockSync.createPeerReadStore(() =>
      this.phase === 'client' && this.connected && this.hostAddr
        ? [this.hostAddr]
        : [...this.addrToPeer.keys()],
    )
  }

  announceSyncHead(rev: number, nhash: string) {
    this.latestSyncHead = { rev, nhash }
    if (this.closed || !this.link || this.phase !== 'host' || this.addrToPeer.size === 0) return
    const pkt = encodeSyncHead(this.channel.fipsTag, this.latestSyncHead)
    if (!pkt) return
    for (const addr of this.addrToPeer.keys()) this.link.send(addr, pkt)
  }

  get role() {
    return this.currentRole
  }

  get peerId() {
    return this.currentRole === ROLE_CLIENT ? this.assignedPeerId : 0
  }

  get peerCount() {
    if (this.currentRole === ROLE_HOST) return this.addrToPeer.size
    return Math.max(this.connected ? 1 + this.clientPeerIds.size : 0, this.presence.size)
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

  async start(options?: WorldStartOptions): Promise<{ role: number; peerId: number; seed: number }> {
    this.maxPeers =
      options?.maxPlayers !== undefined && Number.isFinite(options.maxPlayers)
        ? Math.max(1, Math.min(MAX_PEERS, Math.round(options.maxPlayers) - 1))
        : MAX_PEERS
    this.callbacks.onStatus('connecting')
    const fips = options?.createLink
      ? options.createLink((from, data) => this.onPacket(from, data))
      : await createFipsLink(
          true,
          undefined,
          (key) =>
            this.phase === 'host' ||
            key === this.hostAddr ||
            this.voicePeerAddrs.has(key) ||
            this.presence.has('02' + key) ||
            this.presence.has('03' + key),
          (from, data) => this.onPacket(from, data),
          this.abort.signal,
          isMobileVoiceViewport() ? Math.min(8, this.maxPeers) : this.maxPeers,
        )
    this.link = fips
    this.link.setDirectListener?.((addr, direct) => {
      if (this.closed || !this.link) return
      const now = performance.now()
      if (this.phase === 'host') {
        const peer = this.addrToPeer.get(addr)
        if (!peer || peer.direct === direct) return
        peer.direct = direct
        sendPingProbe(peer.ping, this.link, addr, this.channel.fipsTag, now)
        this.emitPeerCount()
      } else if (this.phase === 'client' && this.connected && addr === this.hostAddr) {
        if (this.hostDirect === direct) return
        this.hostDirect = direct
        sendPingProbe(this.hostPing, this.link, this.hostAddr, this.channel.fipsTag, now)
        this.emitPeerCount()
      }
    })
    this.myPeerFull = fips.peerFull
    const attached = attachVoiceMesh(fips, bytesToHex(this.channel.fipsTag), {
      isGameHost: false,
      localPeerId: 0,
      listenEnabled: this.voiceListen,
      background: this.voiceBackground,
      onVoice: (pkt) => this.callbacks.onVoice?.(pkt),
    })
    this.files = attachSessionFiles(fips, {
      members: () => (this.phase === 'client' && this.connected ? this.voicePeerAddrs : this.addrToPeer.keys()),
      hub: () => (this.phase === 'client' && this.connected ? this.hostAddr : undefined),
    })
    if (attached) {
      this.voiceMesh = attached.mesh
      this.detachVoiceDirect = attached.detachDirect
      if (this.voiceSpeakArmed) this.voiceMesh.setSpeakArmed(true)
    }

    let discoveredHost!: () => void
    const hostSeen = new Promise<void>((resolve) => {
      discoveredHost = resolve
    })

    const handlePresence = (msg: WorldPresenceMessage) => {
      this.onPresence(msg)
      if (msg.t === 'here' && msg.mode === 'elected' && msg.hosting && msg.peer !== this.myPeerFull) {
        discoveredHost()
      }
    }
    this.bus = options?.createBus
      ? options.createBus(handlePresence)
      : new WorldPresenceBus(this.target, this.channel, handlePresence)

    // Announce ourselves so any active host immediately replies with its status.
    this.sendHere()

    await Promise.race([
      hostSeen,
      new Promise<void>((resolve) => {
        if (this.abort.signal.aborted) {
          resolve()
          return
        }
        const onAbort = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          this.abort.signal.removeEventListener('abort', onAbort)
          resolve()
        }, options?.discoveryWaitMs ?? 1400)
        this.abort.signal.addEventListener('abort', onAbort, { once: true })
      }),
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
      const short = peerShortOf(msg.peer)
      this.presence.delete(msg.peer)
      this.deadPeers.set(msg.peer, now + DEAD_PEER_TTL_MS)
      this.voicePeerAddrs.delete(short)
      this.voiceMesh?.removePeer(short)
      if (short !== this.hostAddr) this.link?.closeDirect?.(short)
      if (this.phase === 'client' && this.hostFull === msg.peer) {
        this.handleHostLost()
      } else if (this.phase === 'host') {
        this.dropHostClient(short)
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
    const short = peerShortOf(msg.peer)
    this.voicePeerAddrs.add(short)
    const knownHostPeer = this.addrToPeer.get(short)
    const fallbackPeerId = msg.hosting
      ? 0
      : (knownHostPeer?.peerId ?? (0x8000 | (parseInt(short.slice(0, 4), 16) & 0x7fff)))
    if (knownHostPeer || msg.hosting || !prev) {
      this.voiceMesh?.admitPeer(fallbackPeerId, short)
    }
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
      if (now - info.seen > PRESENCE_TIMEOUT_MS) {
        this.presence.delete(peer)
        const short = peerShortOf(peer)
        if (short !== this.hostAddr && !this.addrToPeer.has(short)) {
          this.voicePeerAddrs.delete(short)
          this.voiceMesh?.removePeer(short)
        }
      }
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
    if (this.phase === 'host') {
      if (this.addrToPeer.size === 0) return null
      const pkt = encodeChatPacket(this.channel.fipsTag, {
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
        isHost: true,
        name: cleanName || 'Host',
        text: cleanText,
        mine: true,
        createdAt,
      }
    }
    if (this.phase === 'client' && this.connected && this.hostAddr) {
      const pkt = encodeChatPacket(this.channel.fipsTag, {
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
        isHost: false,
        name: cleanName || `Guest ${this.assignedPeerId}`,
        text: cleanText,
        mine: true,
        createdAt,
      }
    }
    return null
  }

  private sendPeerDirectoryTo(dstAddr: string) {
    if (!this.link) return
    const entries: PeerDirectoryEntry[] = [{ peerId: 0, addr: this.link.localAddr }]
    for (const [addr, peer] of this.addrToPeer) {
      if (addr !== dstAddr) entries.push({ peerId: peer.peerId, addr })
    }
    for (const pkt of encodePeerDirectory(this.channel.fipsTag, entries, false)) {
      this.link.send(dstAddr, pkt)
    }
  }

  private broadcastPeerDirectoryEntry(peerId: number, peerAddr: string, remove = false) {
    if (!this.link) return
    const packets = encodePeerDirectory(this.channel.fipsTag, [{ peerId, addr: peerAddr }], remove)
    for (const addr of this.addrToPeer.keys()) {
      if (addr !== peerAddr) {
        for (const pkt of packets) this.link.send(addr, pkt)
      }
    }
  }

  sendVoice(opusBytes: Uint8Array, seq: number, timestampMs: number): void {
    if (this.closed || !this.voiceMesh) return
    if (this.phase === 'host' && this.addrToPeer.size === 0 && this.presence.size === 0) return
    if (this.phase === 'client' && !this.connected && this.presence.size === 0) return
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

  private becomeHost(liveTransition: boolean) {
    const wasRole = this.currentRole
    const oldHostAddr = this.hostAddr
    if (oldHostAddr) {
      this.codec.dropPeer(oldHostAddr)
      this.blockSync.dropPeer(oldHostAddr)
      this.chatQueue.dropPeer(oldHostAddr)
    }
    this.hostFull = this.myPeerFull
    this.hostAddr = ''
    this.connected = false
    this.assignedPeerId = 0
    this.clientPeerIds.clear()
    this.addrToPeer.clear()
    this.peerToAddr.clear()
    this.nextPeerId = 1

    this.phase = 'host'
    this.currentRole = ROLE_HOST
    this.voiceMesh?.setLocalRole(true, 0)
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
        this.blockSync.dropPeer(addr)
        this.chatQueue.dropPeer(addr)
      }
      this.addrToPeer.clear()
      this.peerToAddr.clear()
    } else if (this.hostAddr) {
      this.codec.dropPeer(this.hostAddr)
      this.blockSync.dropPeer(this.hostAddr)
      this.chatQueue.dropPeer(this.hostAddr)
    }

    this.phase = 'client'
    this.currentRole = ROLE_CLIENT
    this.hostFull = targetHostFull
    this.hostAddr = peerShortOf(targetHostFull)
    this.voiceMesh?.setLocalRole(false, 0)
    this.voicePeerAddrs.add(this.hostAddr)
    this.voiceMesh?.admitPeer(0, this.hostAddr)
    this.connected = false
    this.assignedPeerId = 0
    this.clientPeerIds.clear()
    this.hostPing = createPingTracker()
    this.hostDirect = undefined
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
      const deadShort = peerShortOf(dead)
      this.presence.delete(dead)
      this.deadPeers.set(dead, performance.now() + DEAD_PEER_TTL_MS)
      this.voicePeerAddrs.delete(deadShort)
      this.voiceMesh?.removePeer(deadShort)
      this.link?.closeDirect?.(deadShort)
    }
    if (this.hostAddr) {
      this.codec.dropPeer(this.hostAddr)
      this.blockSync.dropPeer(this.hostAddr)
      this.chatQueue.dropPeer(this.hostAddr)
    }
    const wasConnected = this.connected
    this.connected = false
    this.clientPeerIds.clear()
    this.hostFull = undefined
    this.hostAddr = ''
    this.hostPing = createPingTracker()
    this.hostDirect = undefined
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
    this.blockSync.dropPeer(addr)
    this.chatQueue.dropPeer(addr)
    this.voicePeerAddrs.delete(addr)
    this.voiceMesh?.removePeer(addr)
    this.link?.closeDirect?.(addr)
    this.broadcastPeerDirectoryEntry(peer.peerId, addr, true)
    this.inbox.push({ peerId: peer.peerId, kind: NET_LEAVE })
    this.emitPeerCount()
  }

  getLinkStats(): NetLinkStats {
    if (this.currentRole === ROLE_HOST) {
      return summarizeLinkStats(
        [...this.addrToPeer.values()].map(({ ping, direct }) => ({
          rttMs: ping.rttMs,
          direct,
        })),
      )
    }
    if (!this.connected) return {}
    return {
      ...(this.hostPing.rttMs !== undefined ? { rttMs: this.hostPing.rttMs } : {}),
      ...(this.hostDirect !== undefined ? { direct: this.hostDirect } : {}),
    }
  }

  private emitPeerCount() {
    const peers: ConnectedPeer[] =
      this.currentRole === ROLE_HOST
        ? [...this.addrToPeer.values()].map(({ peerId, ping, direct }) => ({
            peerId,
            ...(ping.rttMs !== undefined ? { rttMs: ping.rttMs } : {}),
            ...(direct !== undefined ? { direct } : {}),
          }))
        : this.connected
          ? [
              {
                peerId: 0,
                isHost: true,
                ...(this.hostPing.rttMs !== undefined ? { rttMs: this.hostPing.rttMs } : {}),
                ...(this.hostDirect !== undefined ? { direct: this.hostDirect } : {}),
              },
              ...[...this.clientPeerIds]
                .filter((peerId) => peerId !== 0 && peerId !== this.assignedPeerId)
                .sort((a, b) => a - b)
                .map((peerId) => ({ peerId })),
            ]
          : []
    this.callbacks.onPeersChanged?.(this.peerCount, peers)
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
      let isNew = false
      if (!peer) {
        if (this.addrToPeer.size >= this.maxPeers) return
        isNew = true
        const peerId = this.nextPeerId++
        peer = {
          peerId,
          seen: now,
          ping: createPingTracker(),
          direct: this.link?.isDirect?.(fromAddr),
        }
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
      if (isNew) {
        sendPingProbe(peer.ping, this.link, fromAddr, this.channel.fipsTag, now)
        this.voicePeerAddrs.add(fromAddr)
        this.voiceMesh?.admitPeer(peer.peerId, fromAddr)
        this.broadcastPeerDirectoryEntry(peer.peerId, fromAddr, false)
      }
      this.sendPeerDirectoryTo(fromAddr)
      if (this.latestSyncHead) {
        const headPkt = encodeSyncHead(this.channel.fipsTag, this.latestSyncHead)
        if (headPkt) this.link?.send(fromAddr, headPkt)
      }
      return
    }

    const peer = this.addrToPeer.get(fromAddr)
    if (!peer) return
    peer.seen = now

    if (type === TYPE_LEAVE) {
      this.dropHostClient(fromAddr)
    } else if (type === TYPE_CHAT_ACK) {
      const ackId = decodeChatAck(body)
      if (ackId) this.chatQueue.onAck(fromAddr, ackId)
    } else if (type === TYPE_CHAT) {
      const decoded = decodeChatPacket(body)
      if (!decoded) return
      const ack = encodeChatAck(this.channel.fipsTag, decoded.id)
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
        isHost: false,
        name: decoded.name || `Guest ${peer.peerId}`,
        text: decoded.text,
        mine: false,
        createdAt: Date.now(),
      })
      const relayPkt = encodeChatPacket(this.channel.fipsTag, {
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
    } else if (type === TYPE_PING) {
      this.link?.send(fromAddr, wrapPacket(this.channel.fipsTag, TYPE_PONG, pongEchoBody(body)))
    } else if (type === TYPE_PONG) {
      if (acceptPongProbe(peer.ping, body, now)) this.emitPeerCount()
    } else if (type === TYPE_UNRELIABLE && body.byteLength >= 1) {
      this.inbox.push(
        {
          peerId: peer.peerId,
          kind: NET_DATA,
          flags: body[0],
          payload: body.subarray(1),
        },
        false,
      )
    } else if (type === TYPE_BLOCK_REQ) {
      this.blockSync.onBlockReq(fromAddr, body)
    } else if (type === TYPE_BLOCK_RES) {
      this.blockSync.onBlockRes(fromAddr, body)
    } else if (type === TYPE_REL_ACK) {
      this.codec.onAck(fromAddr, body)
    } else if (type === TYPE_REL_FRAG) {
      const res = this.codec.onFrag(this.channel.fipsTag, fromAddr, body, now)
      if (!res) return
      this.link?.send(fromAddr, res.ack)
      for (const msg of res.delivered ?? []) {
        this.inbox.push({
          peerId: peer.peerId,
          kind: NET_DATA,
          flags: msg.channel,
          payload: msg.payload,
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
        this.hostDirect = this.link?.isDirect?.(this.hostAddr)
        this.voiceMesh?.setLocalRole(false, peerId)
        this.voicePeerAddrs.add(this.hostAddr)
        this.voiceMesh?.admitPeer(0, this.hostAddr)
        this.inbox.push({ peerId: 0, kind: NET_JOIN })
        this.callbacks.onStatus('connected')
        sendPingProbe(this.hostPing, this.link, this.hostAddr, this.channel.fipsTag, now)
        this.emitPeerCount()
        if (this.hostFull) this.link?.tryDirect?.(this.hostFull)
      }
    } else if (type === TYPE_PEER_DIRECTORY) {
      const dir = decodePeerDirectory(body)
      if (!dir) return
      const localAddr = this.link?.localAddr ?? ''
      let rosterChanged = false
      for (const entry of dir.entries) {
        if (!entry.addr || entry.addr === localAddr) continue
        if (dir.remove) {
          this.voicePeerAddrs.delete(entry.addr)
          this.voiceMesh?.removePeer(entry.addr)
          if (entry.addr !== this.hostAddr) this.link?.closeDirect?.(entry.addr)
          if (this.clientPeerIds.delete(entry.peerId)) rosterChanged = true
        } else {
          this.voicePeerAddrs.add(entry.addr)
          this.voiceMesh?.admitPeer(entry.peerId, entry.addr)
          if (entry.peerId !== 0 && entry.peerId !== this.assignedPeerId && !this.clientPeerIds.has(entry.peerId)) {
            this.clientPeerIds.add(entry.peerId)
            rosterChanged = true
          }
        }
      }
      if (rosterChanged) this.emitPeerCount()
    } else if (type === TYPE_CHAT_ACK) {
      const ackId = decodeChatAck(body)
      if (ackId) this.chatQueue.onAck(this.hostAddr, ackId)
    } else if (type === TYPE_CHAT) {
      if (!this.connected) return
      const decoded = decodeChatPacket(body)
      if (!decoded) return
      const ack = encodeChatAck(this.channel.fipsTag, decoded.id)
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
      const isHost = senderPeerId === 0
      this.callbacks.onChat?.({
        id: decoded.id,
        peerId: senderPeerId,
        isHost,
        name: decoded.name || (isHost ? 'Host' : `Guest ${senderPeerId}`),
        text: decoded.text,
        mine: false,
        createdAt: Date.now(),
      })
    } else if (type === TYPE_LEAVE) {
      this.handleHostLost()
    } else if (type === TYPE_PING) {
      if (this.connected) {
        this.link?.send(this.hostAddr, wrapPacket(this.channel.fipsTag, TYPE_PONG, pongEchoBody(body)))
      }
    } else if (type === TYPE_PONG) {
      if (acceptPongProbe(this.hostPing, body, now)) this.emitPeerCount()
      if (this.hostFull) this.link?.tryDirect?.(this.hostFull)
    } else if (type === TYPE_UNRELIABLE && body.byteLength >= 1) {
      this.inbox.push({ peerId: 0, kind: NET_DATA, flags: body[0], payload: body.subarray(1) }, false)
    } else if (type === TYPE_BLOCK_REQ) {
      this.blockSync.onBlockReq(this.hostAddr, body)
    } else if (type === TYPE_BLOCK_RES) {
      this.blockSync.onBlockRes(this.hostAddr, body)
    } else if (type === TYPE_SYNC_HEAD) {
      const head = decodeSyncHead(body)
      if (head) this.callbacks.onSyncHead?.(head)
    } else if (type === TYPE_REL_ACK) {
      this.codec.onAck(this.hostAddr, body)
    } else if (type === TYPE_REL_FRAG) {
      const res = this.codec.onFrag(this.channel.fipsTag, this.hostAddr, body, now)
      if (!res) return
      this.link?.send(this.hostAddr, res.ack)
      for (const msg of res.delivered ?? []) {
        this.inbox.push({
          peerId: 0,
          kind: NET_DATA,
          flags: msg.channel,
          payload: msg.payload,
        })
      }
    }
  }

  private tick() {
    if (this.closed || !this.link) return
    const now = performance.now()
    this.codec.pollRetransmits(
      now,
      (addr, pkt) => this.link?.send(addr, pkt),
      (fromAddr, msg) => {
        if (this.phase === 'host') {
          const peer = this.addrToPeer.get(fromAddr)
          if (peer) {
            this.inbox.push({ peerId: peer.peerId, kind: NET_DATA, flags: msg.channel, payload: msg.payload })
          }
        } else if (this.phase === 'client' && fromAddr === this.hostAddr) {
          this.inbox.push({ peerId: 0, kind: NET_DATA, flags: msg.channel, payload: msg.payload })
        }
      },
    )
    this.chatQueue.pollRetransmits(
      now,
      (addr, pkt) => this.link?.send(addr, pkt),
      (id) => this.callbacks.onChatDeliveryFailed?.(id),
    )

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
        const short = peerShortOf(peer)
        if (short !== this.hostAddr && !this.addrToPeer.has(short)) {
          this.voicePeerAddrs.delete(short)
          this.voiceMesh?.removePeer(short)
        }
        presenceDropped = true
      }
    }
    if (presenceDropped) this.emitPeerCount()

    if (this.phase === 'host') {
      let linkUpdated = false
      for (const [addr, peer] of [...this.addrToPeer.entries()]) {
        if (now - peer.seen > FAILOVER_TIMEOUT_MS + 3000) {
          this.dropHostClient(addr)
          continue
        }
        const nextDirect = this.link.isDirect?.(addr)
        if (nextDirect !== undefined && peer.direct !== nextDirect) {
          peer.direct = nextDirect
          linkUpdated = true
        }
        if (now - peer.ping.lastSentAt >= 2000) {
          sendPingProbe(peer.ping, this.link, addr, this.channel.fipsTag, now)
        }
      }
      if (linkUpdated) this.emitPeerCount()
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
        const nextDirect = this.link.isDirect?.(this.hostAddr)
        if (nextDirect !== undefined && this.hostDirect !== nextDirect) {
          this.hostDirect = nextDirect
          this.emitPeerCount()
        }
        if (now - this.hostPing.lastSentAt >= 1800) {
          sendPingProbe(this.hostPing, this.link, this.hostAddr, this.channel.fipsTag, now)
        }
      }
    }
  }

  drainInbox(maxBytes = 65_536): NetInMessage[] {
    return this.inbox.drain(maxBytes)
  }

  sendOutbox(messages: NetOutMessage[] | ArrayBuffer) {
    dispatchOutbox(messages, {
      closed: this.closed,
      link: this.link,
      codec: this.codec,
      tag: this.channel.fipsTag,
      typeUnreliable: TYPE_UNRELIABLE,
      maxFrag: MAX_FRAG,
      broadcast: this.phase === 'host',
      addrToPeer: this.addrToPeer,
      peerToAddr: this.peerToAddr,
      clientHostAddr: this.phase === 'client' && this.connected && this.hostAddr ? this.hostAddr : undefined,
    })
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
    this.blockSync.close()
    this.detachVoiceDirect?.()
    this.detachVoiceDirect = undefined
    this.voiceMesh?.close()
    this.voiceMesh = undefined
    this.files?.close()
    this.files = undefined
    this.voicePeerAddrs.clear()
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
    this.clientPeerIds.clear()
    this.chatQueue.clear()
  }
}
