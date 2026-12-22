/**
 * Non-blocking Public World publishing and visiting (`INPUT_PUBLIC_WORLDS`, ops 17 & 18).
 *
 * Design principles:
 * - Never wait on Nostr relays to publish, switch worlds, or visit another star.
 * - Publishing snapshots a prefix (e.g. `"public"`) of the active World Tree into a
 *   publicly readable CHK Hashtree locally right away (0 ms relay wait), then pushes
 *   only dirty Merkle diff blocks to Blossom and announces a Device-Key-signed
 *   `kind 30078` pointer across local cache, P2P `nostr-pubsub` over FIPS, and relays
 *   in the background.
 * - Visiting another player's star checks local cache immediately and kicks off a
 *   non-blocking `nostr-pubsub` lookup (verifying every event against the target's
 *   `NostrIdentity` kind `7368` roster so strangers can never spoof another player's
 *   worlds), returning `pending` (255) instantly while unresolved so games never stall.
 */
import {
  FallbackStore,
  HashTree,
  LinkType,
  fromHex,
  nhashDecode,
  nhashEncode,
  type CID,
  type Store,
} from '@hashtree/core'
import type { Filter } from 'nostr-tools/filter'
import { verifyEvent, type Event } from 'nostr-tools/pure'
import { publishPublicNostr, queryPublicNostr } from '../nostr-bus.ts'
import { createP2POnlyReadStore } from '../pack.ts'
import { MAX_IO_PAYLOAD, MAX_WORLD_READ_CHUNK } from './abi.ts'
import {
  advanceDeviceSlotClock,
  createDeviceAppSigner,
  getKnownAuthorizedPubkeysForOwner,
  prefetchDeviceKeyRoster,
  type DeviceKeyRelayTransport,
  type DeviceKeySession,
} from './device-key.ts'
import type { PermissionStorage } from './permissions.ts'
import { createBlossomAdapter, createBlossomAdapterForUser } from './storage.ts'
import { META_DIR, SAVE_CHUNK_SIZE, pushTreeDiff, type WorldCausalObservation } from './world-tree.ts'
import {
  MAX_WORLD_DEPTH,
  WorldTreeError,
  encodeWorldListResponse,
  encodeWorldReadResponse,
  isValidWorldFilePath,
  isValidWorldListPrefix,
  type WorldTreeListEntry,
  type WorldTreeSession,
} from './world-tree-session.ts'

export const PUBLIC_WORLD_EVENT_KIND = 30078
export const PUBLIC_WORLD_TAG_PREFIX = 'iris-games/public/v1/'
export const PUBLIC_WORLD_READY_BYTE = 0
export const PUBLIC_WORLD_PENDING_BYTE = 255

export const PUBLIC_WORLD_MODE_LIST = 0
export const PUBLIC_WORLD_MODE_READ = 1

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
const HEX_64 = /^[0-9a-f]{64}$/i
const ZERO_HASH = new Uint8Array(32)
const CACHE_TTL_MS = 30_000
const MISS_TTL_MS = 15_000
const LOOKUP_TIMEOUT_MS = 3_500
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function hexFrom32(bytes: Uint8Array, offset = 0): string {
  let out = ''
  for (let i = 0; i < 32; i++) out += HEX[bytes[offset + i]!]!
  return out
}

function isAllZero32(bytes: Uint8Array, offset = 0): boolean {
  for (let i = 0; i < 32; i++) if (bytes[offset + i] !== 0) return false
  return true
}

export function publicWorldNamespace(gameScopeId: string, saveFormat?: string): string {
  return saveFormat ? `fmt:${saveFormat}` : gameScopeId
}

export function publicWorldDTag(namespace: string): string {
  return `${PUBLIC_WORLD_TAG_PREFIX}${namespace}`
}

export interface PublicWorldPublishRequest {
  prefix: string
  unpublish: boolean
}

export type PublicWorldReadRequest =
  | {
      targetPubkey: string | null // null = all-zeros (self)
      mode: typeof PUBLIC_WORLD_MODE_LIST
      prefix: string
      startIndex: number
      maxEntries: number
    }
  | {
      targetPubkey: string | null
      mode: typeof PUBLIC_WORLD_MODE_READ
      path: string
      offset: number
      len: number
    }

export function parsePublicWorldPublishRequest(
  flags: number,
  payload: Uint8Array,
): PublicWorldPublishRequest | undefined {
  if (flags !== 0 && flags !== 1) return undefined
  if (payload.byteLength === 0) {
    return { prefix: '', unpublish: flags === 1 }
  }
  if (payload.byteLength < 2) return undefined
  const prefixLen = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint16(0, true)
  if (prefixLen > 256 || payload.byteLength !== 2 + prefixLen) return undefined
  let prefix = ''
  if (prefixLen > 0) {
    try {
      prefix = utf8Decoder.decode(payload.subarray(2, 2 + prefixLen))
    } catch {
      return undefined
    }
    if (!isValidWorldListPrefix(prefix)) return undefined
  }
  return { prefix, unpublish: flags === 1 }
}

export function encodePublicWorldPublishResponse(
  rootHash: Uint8Array | undefined,
  totalBytes: number,
  fileCount: number,
): Uint8Array {
  const out = new Uint8Array(44)
  const view = new DataView(out.buffer)
  out.set(rootHash && rootHash.byteLength === 32 ? rootHash : ZERO_HASH, 0)
  view.setBigUint64(32, BigInt(Math.max(0, Math.floor(totalBytes))), true)
  view.setUint32(40, Math.max(0, Math.floor(fileCount)) >>> 0, true)
  return out
}

export function parsePublicWorldReadRequest(
  flags: number,
  payload: Uint8Array,
): PublicWorldReadRequest | undefined {
  if (flags !== 0 || payload.byteLength < 35) return undefined
  const targetPubkey = isAllZero32(payload, 0) ? null : hexFrom32(payload, 0)
  const mode = payload[32]!
  const rest = payload.subarray(33)
  const view = new DataView(rest.buffer, rest.byteOffset, rest.byteLength)
  if (mode === PUBLIC_WORLD_MODE_LIST) {
    if (rest.byteLength < 8) return undefined
    const prefixLen = view.getUint16(0, true)
    if (prefixLen > 256 || rest.byteLength !== 2 + prefixLen + 6) return undefined
    let prefix = ''
    if (prefixLen > 0) {
      try {
        prefix = utf8Decoder.decode(rest.subarray(2, 2 + prefixLen))
      } catch {
        return undefined
      }
      if (!isValidWorldListPrefix(prefix)) return undefined
    }
    const startIndex = view.getUint32(2 + prefixLen, true)
    const maxEntries = view.getUint16(6 + prefixLen, true)
    if (maxEntries > 2048) return undefined
    return { targetPubkey, mode: PUBLIC_WORLD_MODE_LIST, prefix, startIndex, maxEntries }
  }
  if (mode === PUBLIC_WORLD_MODE_READ) {
    if (rest.byteLength < 11) return undefined
    const pathLen = view.getUint16(0, true)
    if (pathLen === 0 || pathLen > 256 || rest.byteLength !== 2 + pathLen + 8) return undefined
    let path: string
    try {
      path = utf8Decoder.decode(rest.subarray(2, 2 + pathLen))
    } catch {
      return undefined
    }
    if (!isValidWorldFilePath(path)) return undefined
    const offset = view.getUint32(2 + pathLen, true)
    const len = view.getUint32(6 + pathLen, true)
    if (len === 0 || len > MAX_WORLD_READ_CHUNK - 1) return undefined
    return { targetPubkey, mode: PUBLIC_WORLD_MODE_READ, path, offset, len }
  }
  return undefined
}

export function encodePublicWorldPending(): Uint8Array {
  return new Uint8Array([PUBLIC_WORLD_PENDING_BYTE])
}

export function encodePublicWorldReady(body: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + body.byteLength)
  out[0] = PUBLIC_WORLD_READY_BYTE
  out.set(body, 1)
  return out
}

interface PublicWorldPointerContent {
  v: 1
  ownerPubkey: string
  profileId?: string
  app_key_pubkey: string
  app_key_seq: number
  observed?: Record<string, WorldCausalObservation>
  nhash?: string
  unpublished?: boolean
  fileCount: number
  totalBytes: number
  updatedAt: number
}

interface ResolvedPublicWorld {
  ownerPubkey: string
  namespace: string
  cid?: CID
  nhash?: string
  fileCount: number
  totalBytes: number
  updatedAt: number
  seq: number
  writerPubkey: string
  unpublished: boolean
  checkedAt: number
  indexCache?: Map<string, { path: string; cid: CID; size: number; contentHash: Uint8Array }>
}

export interface PublicWorldHubOptions {
  namespace: string
  localStore: Store
  worldTree: WorldTreeSession
  getOwnPubkey: () => string | undefined
  ensureDeviceSession: () => Promise<DeviceKeySession>
  remoteReadStore?: Store
  remoteWriteStore?: Store
  transport?: DeviceKeyRelayTransport
  storage?: PermissionStorage | null
}

function createBusTransport(): DeviceKeyRelayTransport {
  return {
    async query(filter, signal) {
      const res = await queryPublicNostr([filter as Filter], {
        signal,
        cache: 'cache-first',
        includeP2P: true,
        includeIndex: true,
        timeoutMs: LOOKUP_TIMEOUT_MS,
      })
      return res.events.filter((ev) => verifyEvent(ev))
    },
    async publish(events) {
      for (const ev of events) {
        void publishPublicNostr(ev, { includeP2P: true }).catch(() => {})
      }
    },
  }
}

function parsePublicWorldEvent(
  ev: Event,
  expectedOwner: string,
  expectedDTag: string,
  authorizedAuthors: ReadonlySet<string>,
): Omit<ResolvedPublicWorld, 'namespace' | 'checkedAt'> | undefined {
  if (ev.kind !== PUBLIC_WORLD_EVENT_KIND || !authorizedAuthors.has(ev.pubkey)) return undefined
  const dTag = ev.tags.find((t) => t[0] === 'd')?.[1]
  if (dTag !== expectedDTag) return undefined
  let parsed: Partial<PublicWorldPointerContent>
  try {
    parsed = JSON.parse(ev.content) as Partial<PublicWorldPointerContent>
  } catch {
    return undefined
  }
  if (!parsed || parsed.v !== 1 || typeof parsed.ownerPubkey !== 'string') return undefined
  if (parsed.ownerPubkey.toLowerCase() !== expectedOwner.toLowerCase()) return undefined
  if (typeof parsed.app_key_pubkey === 'string' && parsed.app_key_pubkey.toLowerCase() !== ev.pubkey.toLowerCase()) {
    return undefined
  }
  const seq =
    typeof parsed.app_key_seq === 'number' && Number.isFinite(parsed.app_key_seq) && parsed.app_key_seq >= 0
      ? Math.floor(parsed.app_key_seq)
      : 0
  const updatedAt =
    typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
      ? Math.floor(parsed.updatedAt)
      : ev.created_at
  if (parsed.unpublished === true) {
    return {
      ownerPubkey: expectedOwner,
      fileCount: 0,
      totalBytes: 0,
      updatedAt,
      seq,
      writerPubkey: ev.pubkey,
      unpublished: true,
    }
  }
  if (typeof parsed.nhash !== 'string') return undefined
  let cid: CID
  try {
    cid = nhashDecode(parsed.nhash)
    if (!cid.key || nhashEncode(cid) !== parsed.nhash) return undefined
  } catch {
    return undefined
  }
  return {
    ownerPubkey: expectedOwner,
    cid,
    nhash: parsed.nhash,
    fileCount:
      typeof parsed.fileCount === 'number' && Number.isFinite(parsed.fileCount) && parsed.fileCount >= 0
        ? Math.floor(parsed.fileCount)
        : 0,
    totalBytes:
      typeof parsed.totalBytes === 'number' && Number.isFinite(parsed.totalBytes) && parsed.totalBytes >= 0
        ? Math.floor(parsed.totalBytes)
        : 0,
    updatedAt,
    seq,
    writerPubkey: ev.pubkey,
    unpublished: false,
  }
}

export class PublicWorldHub {
  private readonly opts: PublicWorldHubOptions
  private readonly transport: DeviceKeyRelayTransport
  private readonly resolved = new Map<string, ResolvedPublicWorld>()
  private readonly misses = new Map<string, number>()
  private readonly resolving = new Map<string, Promise<void>>()
  private readonly backgroundTasks = new Set<Promise<void>>()
  private readonly knownUploadedHashes = new Set<string>()
  private readonly readStore: Store
  private disposed = false

  constructor(opts: PublicWorldHubOptions) {
    this.opts = opts
    this.transport = opts.transport ?? createBusTransport()
    const fallbacks: Store[] = []
    if (opts.remoteReadStore) {
      fallbacks.push(opts.remoteReadStore)
    } else {
      fallbacks.push(createP2POnlyReadStore(), createBlossomAdapter())
    }
    this.readStore = new FallbackStore({ primary: opts.localStore, fallbacks })
  }

  private cacheKey(ownerPubkey: string): string {
    return `${ownerPubkey.toLowerCase()}:${this.opts.namespace}`
  }

  private localStorageHandle(): PermissionStorage | null {
    if (this.opts.storage !== undefined) return this.opts.storage
    try {
      return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null
    } catch {
      return null
    }
  }

  private localPointerKey(ownerPubkey: string): string {
    return `iris-games:public-world:v1:${ownerPubkey.toLowerCase()}:${this.opts.namespace}`
  }

  private saveLocalPointer(ownerPubkey: string, entry: ResolvedPublicWorld): void {
    const store = this.localStorageHandle()
    if (!store) return
    try {
      store.setItem(
        this.localPointerKey(ownerPubkey),
        JSON.stringify({
          v: 1,
          ownerPubkey: entry.ownerPubkey,
          nhash: entry.nhash,
          unpublished: entry.unpublished,
          fileCount: entry.fileCount,
          totalBytes: entry.totalBytes,
          updatedAt: entry.updatedAt,
          seq: entry.seq,
          writerPubkey: entry.writerPubkey,
        }),
      )
    } catch {
      /* Local cache is best-effort. */
    }
  }

  private loadLocalPointer(ownerPubkey: string): ResolvedPublicWorld | undefined {
    const store = this.localStorageHandle()
    if (!store) return undefined
    try {
      const raw = store.getItem(this.localPointerKey(ownerPubkey))
      if (!raw) return undefined
      const p = JSON.parse(raw) as Partial<ResolvedPublicWorld & { v: number }>
      if (p.v !== 1 || typeof p.ownerPubkey !== 'string') return undefined
      if (p.ownerPubkey.toLowerCase() !== ownerPubkey.toLowerCase()) return undefined
      if (p.unpublished === true) {
        return {
          ownerPubkey: ownerPubkey.toLowerCase(),
          namespace: this.opts.namespace,
          fileCount: 0,
          totalBytes: 0,
          updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : 0,
          seq: typeof p.seq === 'number' ? p.seq : 0,
          writerPubkey: typeof p.writerPubkey === 'string' ? p.writerPubkey : '',
          unpublished: true,
          checkedAt: 0,
        }
      }
      if (typeof p.nhash !== 'string') return undefined
      const cid = nhashDecode(p.nhash)
      if (!cid.key || nhashEncode(cid) !== p.nhash) return undefined
      return {
        ownerPubkey: ownerPubkey.toLowerCase(),
        namespace: this.opts.namespace,
        cid,
        nhash: p.nhash,
        fileCount: typeof p.fileCount === 'number' ? p.fileCount : 0,
        totalBytes: typeof p.totalBytes === 'number' ? p.totalBytes : 0,
        updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : 0,
        seq: typeof p.seq === 'number' ? p.seq : 0,
        writerPubkey: typeof p.writerPubkey === 'string' ? p.writerPubkey : '',
        unpublished: false,
        checkedAt: 0,
      }
    } catch {
      return undefined
    }
  }

  private trackBackground(promise: Promise<void>): void {
    this.backgroundTasks.add(promise)
    void promise.finally(() => {
      this.backgroundTasks.delete(promise)
    })
  }

  /**
   * Publish or unpublish the subtree under `req.prefix` from the active World Tree.
   * Commits locally immediately (0 ms relay wait) and fans out Blossom blocks +
   * Device-Key-signed `kind 30078` pointer over `nostr-pubsub` (P2P + relays) in
   * the background.
   */
  async publish(req: PublicWorldPublishRequest): Promise<Uint8Array> {
    if (!this.opts.worldTree.isWritable()) {
      throw new WorldTreeError('denied', 'Only solo or host can publish worlds.')
    }
    if (!this.opts.getOwnPubkey()) {
      throw new WorldTreeError('denied', 'Sign in to publish your world.')
    }
    let device: DeviceKeySession
    try {
      device = await this.opts.ensureDeviceSession()
    } catch (err) {
      if (err instanceof WorldTreeError) throw err
      throw new WorldTreeError(
        'denied',
        err instanceof Error ? err.message : 'Sign in to publish your world.',
      )
    }
    const owner = device.ownerPubkey
    const dTag = publicWorldDTag(this.opts.namespace)
    const now = Math.floor(Date.now() / 1000)
    const clock = advanceDeviceSlotClock(device, `public:${this.opts.namespace}`, this.opts.storage)

    if (req.unpublish) {
      const entry: ResolvedPublicWorld = {
        ownerPubkey: owner,
        namespace: this.opts.namespace,
        fileCount: 0,
        totalBytes: 0,
        updatedAt: now,
        seq: clock.seq,
        writerPubkey: device.appKeyPubkey,
        unpublished: true,
        checkedAt: Date.now(),
      }
      this.resolved.set(this.cacheKey(owner), entry)
      this.saveLocalPointer(owner, entry)
      this.misses.delete(this.cacheKey(owner))
      const pointer: PublicWorldPointerContent = {
        v: 1,
        ownerPubkey: owner,
        profileId: device.profileId,
        app_key_pubkey: device.appKeyPubkey,
        app_key_seq: clock.seq,
        unpublished: true,
        fileCount: 0,
        totalBytes: 0,
        updatedAt: now,
      }
      this.broadcastPointerInBackground(device, dTag, pointer, now)
      return encodePublicWorldPublishResponse(undefined, 0, 0)
    }

    const exported = await this.opts.worldTree.exportSubtree(req.prefix, this.opts.localStore)
    const entry: ResolvedPublicWorld = {
      ownerPubkey: owner,
      namespace: this.opts.namespace,
      cid: exported.cid,
      nhash: exported.nhash,
      fileCount: exported.fileCount,
      totalBytes: exported.totalBytes,
      updatedAt: now,
      seq: clock.seq,
      writerPubkey: device.appKeyPubkey,
      unpublished: false,
      checkedAt: Date.now(),
    }
    this.resolved.set(this.cacheKey(owner), entry)
    this.saveLocalPointer(owner, entry)
    this.misses.delete(this.cacheKey(owner))

    const pointer: PublicWorldPointerContent = {
      v: 1,
      ownerPubkey: owner,
      profileId: device.profileId,
      app_key_pubkey: device.appKeyPubkey,
      app_key_seq: clock.seq,
      observed: clock.observed,
      nhash: exported.nhash,
      fileCount: exported.fileCount,
      totalBytes: exported.totalBytes,
      updatedAt: now,
    }

    // Never wait on relays or Blossom before acknowledging local publish to the game.
    this.pushAndBroadcastInBackground(device, exported.cid, dTag, pointer, now)
    return encodePublicWorldPublishResponse(exported.cid.hash, exported.totalBytes, exported.fileCount)
  }

  private pushAndBroadcastInBackground(
    device: DeviceKeySession,
    cid: CID,
    dTag: string,
    pointer: PublicWorldPointerContent,
    createdAt: number,
  ): void {
    let task!: Promise<void>
    task = (async () => {
      try {
        const appSigner = createDeviceAppSigner(device)
        const remote =
          this.opts.remoteWriteStore ??
          (await createBlossomAdapterForUser(appSigner, { pubkey: device.ownerPubkey }))
        await pushTreeDiff(this.opts.localStore, cid, remote, this.knownUploadedHashes)
      } catch {
        /* Blocks remain locally available for P2P serving even if Blossom is unreachable. */
      }
      if (!this.disposed) {
        await this.signAndBroadcastPointer(device, dTag, pointer, createdAt)
      }
    })()
    this.trackBackground(task)
  }

  private async signAndBroadcastPointer(
    device: DeviceKeySession,
    dTag: string,
    pointer: PublicWorldPointerContent,
    createdAt: number,
  ): Promise<void> {
    try {
      const appSigner = createDeviceAppSigner(device)
      const ev = await appSigner.signEvent({
        kind: PUBLIC_WORLD_EVENT_KIND,
        created_at: createdAt,
        tags: [
          ['d', dTag],
          ['i', device.profileId],
          ['o', device.ownerPubkey],
          ['t', 'iris-world'],
        ],
        content: JSON.stringify(pointer),
      })
      await this.transport.publish([ev])
    } catch {
      /* Local publish already succeeded; network broadcast is best-effort. */
    }
  }

  private broadcastPointerInBackground(
    device: DeviceKeySession,
    dTag: string,
    pointer: PublicWorldPointerContent,
    createdAt: number,
  ): void {
    this.trackBackground(this.signAndBroadcastPointer(device, dTag, pointer, createdAt))
  }

  private kickBackgroundResolve(ownerPubkey: string): void {
    const key = this.cacheKey(ownerPubkey)
    if (this.resolving.has(key) || this.disposed) return
    const dTag = publicWorldDTag(this.opts.namespace)
    let task!: Promise<void>
    task = (async () => {
      try {
        // Resolve the target owner's authorized AppKeys via NostrIdentity (kind 7368).
        const roster = await prefetchDeviceKeyRoster(ownerPubkey, { transport: this.opts.transport })
        const known = getKnownAuthorizedPubkeysForOwner(ownerPubkey, {
          storage: this.opts.storage,
          transport: this.opts.transport,
        })
        const authorized = new Set<string>(known.authors)
        if (roster) {
          for (const facet of Object.values(roster.projection.active_facets)) {
            if (facet.purposes?.includes('app_key')) authorized.add(facet.pubkey)
          }
        }
        const authors = Array.from(authorized).sort()
        const events = await this.transport.query({
          kinds: [PUBLIC_WORLD_EVENT_KIND],
          authors,
          '#d': [dTag],
          limit: 16,
        })

        let best: Omit<ResolvedPublicWorld, 'namespace' | 'checkedAt'> | undefined
        for (const ev of events) {
          const parsed = parsePublicWorldEvent(ev, ownerPubkey, dTag, authorized)
          if (!parsed) continue
          if (
            !best ||
            parsed.updatedAt > best.updatedAt ||
            (parsed.updatedAt === best.updatedAt && parsed.seq > best.seq) ||
            (parsed.updatedAt === best.updatedAt &&
              parsed.seq === best.seq &&
              parsed.writerPubkey > best.writerPubkey)
          ) {
            best = parsed
          }
        }

        if (this.disposed) return
        if (best) {
          const prev = this.resolved.get(key)
          // Never regress a newer local publish with an older relay copy.
          if (
            prev &&
            (prev.updatedAt > best.updatedAt ||
              (prev.updatedAt === best.updatedAt && prev.seq > best.seq))
          ) {
            prev.checkedAt = Date.now()
            return
          }
          this.resolved.set(key, {
            ...best,
            namespace: this.opts.namespace,
            checkedAt: Date.now(),
          })
          this.misses.delete(key)
        } else if (!this.resolved.has(key)) {
          this.misses.set(key, Date.now())
        }
      } catch {
        if (!this.resolved.has(key)) this.misses.set(key, Date.now())
      } finally {
        if (this.resolving.get(key) === task) this.resolving.delete(key)
      }
    })()
    this.resolving.set(key, task)
  }

  /**
   * Non-blocking List / Read against any player's published public world tree.
   * Returns `pending` (1-byte `255`) immediately if discovery is still running
   * in the background — never stalls the caller waiting on relays.
   */
  async read(
    req: PublicWorldReadRequest,
    hasSocialGraphPerm: boolean,
  ): Promise<{ status: 'ok' | 'not_found' | 'denied'; payload?: Uint8Array }> {
    const own = this.opts.getOwnPubkey()?.toLowerCase()
    const target = req.targetPubkey?.toLowerCase() ?? own
    if (!target || !HEX_64.test(target)) {
      return { status: 'not_found' }
    }
    const isSelf = own !== undefined && target === own
    if (!isSelf && !hasSocialGraphPerm) {
      return { status: 'denied' }
    }

    const key = this.cacheKey(target)
    let cached = this.resolved.get(key)
    const now = Date.now()

    if (!cached && isSelf) {
      const persisted = this.loadLocalPointer(target)
      if (persisted) {
        this.resolved.set(key, persisted)
        cached = persisted
      }
    }

    if (!cached) {
      const missAt = this.misses.get(key)
      if (missAt !== undefined && now - missAt < MISS_TTL_MS) {
        return { status: 'not_found' }
      }
      this.kickBackgroundResolve(target)
      return { status: 'ok', payload: encodePublicWorldPending() }
    }

    if (now - cached.checkedAt > CACHE_TTL_MS) {
      this.kickBackgroundResolve(target)
    }

    if (cached.unpublished || !cached.cid) {
      return { status: 'not_found' }
    }

    const tree = new HashTree({ store: this.readStore, chunkSize: SAVE_CHUNK_SIZE })
    if (req.mode === PUBLIC_WORLD_MODE_LIST) {
      const index = await this.ensurePublicIndex(tree, cached)
      const matched: WorldTreeListEntry[] = []
      const dirPrefix = req.prefix ? `${req.prefix}/` : ''
      for (const entry of index.values()) {
        if (!req.prefix || entry.path === req.prefix || entry.path.startsWith(dirPrefix)) {
          matched.push({ path: entry.path, size: entry.size, contentHash: entry.contentHash })
        }
      }
      matched.sort((a, b) => cmpStr(a.path, b.path))
      const totalEntries = matched.length
      if (req.startIndex >= totalEntries) {
        return {
          status: 'ok',
          payload: encodePublicWorldReady(
            encodeWorldListResponse({ totalEntries, nextIndex: totalEntries, entries: [] }),
          ),
        }
      }
      const cap = req.maxEntries > 0 ? Math.min(req.maxEntries, 2048) : 2048
      const entries: WorldTreeListEntry[] = []
      let bytes = 11 // 1 ready byte + 10 list header bytes
      let idx = req.startIndex
      while (idx < totalEntries && entries.length < cap) {
        const item = matched[idx]!
        const entryBytes = 2 + utf8Encoder.encode(item.path).byteLength + 8 + 32
        if (bytes + entryBytes > MAX_IO_PAYLOAD) break
        entries.push(item)
        bytes += entryBytes
        idx++
      }
      return {
        status: 'ok',
        payload: encodePublicWorldReady(encodeWorldListResponse({ totalEntries, nextIndex: idx, entries })),
      }
    }

    // Mode 1: lazy byte-range read from the resolved public Hashtree.
    const index = await this.ensurePublicIndex(tree, cached)
    const found = index.get(req.path)
    if (!found) return { status: 'not_found' }
    if (req.offset >= found.size) {
      return { status: 'ok', payload: encodePublicWorldReady(encodeWorldReadResponse(found.size, new Uint8Array(0))) }
    }
    const end = Math.min(found.size, req.offset + req.len)
    const slice = await tree.readFileRange(found.cid, req.offset, end)
    if (!slice) return { status: 'not_found' }
    return { status: 'ok', payload: encodePublicWorldReady(encodeWorldReadResponse(found.size, slice)) }
  }

  private async ensurePublicIndex(
    tree: HashTree,
    entry: ResolvedPublicWorld,
  ): Promise<Map<string, { path: string; cid: CID; size: number; contentHash: Uint8Array }>> {
    if (entry.indexCache) return entry.indexCache
    const map = new Map<string, { path: string; cid: CID; size: number; contentHash: Uint8Array }>()
    if (entry.cid) {
      const walk = async (dirCid: CID, prefix: string, depth: number): Promise<void> => {
        if (depth > MAX_WORLD_DEPTH) return
        const items = await tree.listDirectory(dirCid)
        for (const item of items) {
          const full = prefix ? `${prefix}/${item.name}` : item.name
          if (full === META_DIR || full.startsWith(`${META_DIR}/`)) continue
          if (item.type === LinkType.Dir) {
            await walk(item.cid, full, depth + 1)
          } else if (isValidWorldFilePath(full)) {
            const rawMetaHash =
              typeof item.meta?.whole_file_hash === 'string' && HEX_64.test(item.meta.whole_file_hash)
                ? fromHex(item.meta.whole_file_hash)
                : undefined
            map.set(full, {
              path: full,
              cid: item.cid,
              size: item.size,
              contentHash: rawMetaHash ?? new Uint8Array(item.cid.hash),
            })
          }
        }
      }
      await walk(entry.cid, '', 0)
    }
    entry.indexCache = map
    return map
  }

  /** Wait for any active background discovery/publish (for deterministic unit tests). */
  async flushForTest(): Promise<void> {
    await Promise.allSettled([
      ...Array.from(this.resolving.values()),
      ...Array.from(this.backgroundTasks.values()),
    ])
  }

  dispose(): void {
    this.disposed = true
  }
}
