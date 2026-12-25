import { writable } from 'svelte/store'
import type { SocialGraph } from 'nostr-social-graph'
import type { Event } from 'nostr-tools/pure'
import {
  PUBLIC_SOCIAL_ROOT,
  OVERMUTE_THRESHOLD,
  MAX_DISCOVERY_LIKE_DISTANCE,
  computeRelationship,
  computeSocialContext,
  discoveryRoot,
  emptyRelationship,
  evaluateSessionAccess,
  isHexPubkey,
  isPubkeyAllowedInGraph,
  likeWeightInGraph,
  parseProfileEvent,
  type FollowedBySummary,
  type PublisherProfile,
  type PublisherRelationship,
  type SessionAccess,
  type SessionAdmission,
} from './publisher-trust.ts'
import { isBoundedGraphEvent, isNewerReplaceable, rememberVerifiedMuteList } from './social-lists.ts'
import { p2pActivity } from './p2p-policy.ts'
import { shelf } from './shelf.ts'

declare const __SOCIAL_GRAPH_SHA256__: string
declare const __SOCIAL_GRAPH_COMPLETED_AT__: number

function bundledCompletedAt(): number {
  return typeof __SOCIAL_GRAPH_COMPLETED_AT__ === 'number' && Number.isFinite(__SOCIAL_GRAPH_COMPLETED_AT__)
    ? __SOCIAL_GRAPH_COMPLETED_AT__
    : 0
}

export interface PublisherDirectoryState {
  viewer: string | null
  publicGraph: boolean
  graphReady: boolean
  profiles: Map<string, PublisherProfile>
  relationships: Map<string, PublisherRelationship>
  version: number
  graphVersion: number
}

const SELECTION_STORAGE_KEY = 'iris:shared-login:selection'
const DB_NAME = 'iris-games-social-graph'
const DB_VERSION = 1
const STORE_NAME = 'snapshots'
const RECORD_KEY = 'current'
const RECORD_META_KEY = 'meta'
const MAX_WATCHED = 512
const MAX_GRAPH_BYTES = 4 * 1024 * 1024
const PERSIST_COMPACT_USERS = 35_000
const PERSIST_COMPACT_EDGES = 220_000
const PERSIST_TARGET_USERS = 32_000
const PERSIST_TARGET_EDGES = 200_000
const PERSIST_IDLE_DELAY_MS = 2_500
const PERSIST_URGENT_DELAY_MS = 60
const MAX_PROFILE_AUTHORS = 40
const PROFILE_FOUND_TTL_MS = 5 * 60_000
const PROFILE_MISS_TTL_MS = 15_000

interface PersistedGraphMeta {
  snapshotCompletedAt?: number
  snapshotEventId?: string
  lastSnapshotCheckAt?: number
  lastNegentropySyncAt?: number
}

let graph: SocialGraph | undefined
let graphLoad: Promise<SocialGraph | undefined> | undefined
let graphDirty = false
let persistedBytes: Uint8Array | undefined
let graphMeta: PersistedGraphMeta = {}
let canPersist = true
let saving = Promise.resolve()
let persistTimer: ReturnType<typeof setTimeout> | undefined
let persistIdleId: number | undefined
let persistHooksInstalled = false
let backgroundSyncStarted = false
let backgroundSyncTimer: ReturnType<typeof setTimeout> | undefined
let backgroundSyncStop: (() => void) | undefined

let currentViewer: string | null = null
let lastEmittedViewer: string | null = null
let effectiveRoot = PUBLIC_SOCIAL_ROOT
const watched = new Set<string>()
const profiles = new Map<string, PublisherProfile>()
const profileEventIds = new Map<string, string>()
const relationships = new Map<string, PublisherRelationship>()
const profileFetchState = new Map<string, { at: number; found: boolean }>()
const fetchedRootLists = new Set<string>()
const fetchedSubjectFollows = new Set<string>()
let version = 0
let graphVersion = 0

function makeState(): PublisherDirectoryState {
  return {
    viewer: currentViewer,
    publicGraph: !currentViewer || effectiveRoot !== currentViewer,
    graphReady: Boolean(graph),
    profiles,
    relationships,
    version,
    graphVersion,
  }
}

export const publisherDirectory = writable<PublisherDirectoryState>(makeState())

function emit(graphChanged = false) {
  lastEmittedViewer = currentViewer
  version++
  if (graphChanged) graphVersion++
  publisherDirectory.set(makeState())
}

/**
 * Fast read-only check for untargeted Store discovery ingress (`beforeParse` / `beforeVerify`)
 * and catalog cache admission. Never allocates IDs in the social graph for unknown pubkeys.
 */
export function isStoreAuthorAllowed(pubkey: string): boolean {
  return isPubkeyAllowedInGraph(graph, pubkey, currentViewer, effectiveRoot, shelf.author)
}

/**
 * Read-only O(1) social-graph visibility check for comment authors and likers.
 * Only admits the signed-in viewer, optional allowedAuthor (unless muted), or non-muted,
 * non-overmuted accounts within MAX_VISIBLE_FOLLOW_DISTANCE of the active social graph root.
 */
export function isSocialGraphAuthorAllowed(pubkey: string, allowedAuthor?: string): boolean {
  return isPubkeyAllowedInGraph(graph, pubkey, currentViewer, effectiveRoot, allowedAuthor)
}

/** Read-only O(1) social-distance weight for a verified in-graph liker. */
export function likeWeightForAuthor(pubkey: string): number {
  return likeWeightInGraph(graph, pubkey, currentViewer, effectiveRoot)
}

/** A like can extend discovery for one listing only. It cannot override publisher moderation. */
export function canDiscoverByLike(pubkey: string): boolean {
  if (!graph || !isHexPubkey(pubkey) || isStoreAuthorAllowed(pubkey)) return false
  const { ids } = graph.getInternalData()
  if (!ids.has(pubkey)) return true
  const owner = currentViewer ?? effectiveRoot
  return !(ids.has(owner) && graph.isMuting(owner, pubkey)) && !graph.isOvermuted(pubkey, OVERMUTE_THRESHOLD)
}

export function isDiscoveryLiker(pubkey: string): boolean {
  return isPubkeyAllowedInGraph(graph, pubkey, currentViewer, effectiveRoot, undefined, MAX_DISCOVERY_LIKE_DISTANCE)
}

export function relationshipFor(state: PublisherDirectoryState, pubkey: string): PublisherRelationship {
  return state.relationships.get(pubkey) ?? emptyRelationship(pubkey, state.viewer, state.publicGraph)
}

export function socialContextFor(
  pubkey: string,
  limit = 3,
): { followedBy: FollowedBySummary; followsViewer: boolean } {
  if (!graph || !isHexPubkey(pubkey)) {
    return { followedBy: { pubkeys: [], total: 0 }, followsViewer: false }
  }
  return computeSocialContext(graph, pubkey, currentViewer, effectiveRoot, limit)
}

/** These are public edges in our graph, not a global follower count. */
export function profileConnections(subject: string) {
  const follows: string[] = []
  const followers: string[] = []
  const current = graph
  if (current && isHexPubkey(subject) && current.getInternalData().ids.has(subject)) {
    const owner = currentViewer ?? effectiveRoot
    const muted = current.getInternalData().ids.has(owner) ? current.getMutedByUser(owner) : new Set<string>()
    const visible = (pk: string) =>
      pk !== subject && isHexPubkey(pk) && !muted.has(pk) && !current.isOvermuted(pk, OVERMUTE_THRESHOLD)
    for (const pk of current.getFollowedByUser(subject)) if (visible(pk)) follows.push(pk)
    for (const pk of current.getFollowersByUser(subject)) if (visible(pk)) followers.push(pk)
  }
  return { follows, followers }
}

export function directFollowsFor(viewer: string | null): Set<string> {
  if (!graph || !viewer || !isHexPubkey(viewer)) return new Set()
  const { ids } = graph.getInternalData()
  if (!ids.has(viewer)) return new Set()
  const out = new Set<string>()
  for (const pk of graph.getFollowedByUser(viewer)) {
    if (isHexPubkey(pk) && pk !== viewer) out.add(pk)
  }
  return out
}

export function isDirectlyFollowing(viewer: string | null, subject: string): boolean {
  if (!graph || !viewer || !isHexPubkey(viewer) || !isHexPubkey(subject) || viewer === subject) return false
  const { ids } = graph.getInternalData()
  if (!ids.has(viewer) || !ids.has(subject)) return false
  return graph.isFollowing(viewer, subject)
}

export function readSavedSelection(): { pubkey: string; name?: string } | null {
  try {
    const raw = localStorage.getItem(SELECTION_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { kind?: unknown; pubkey?: unknown; name?: unknown }
    if (parsed.kind === 'shared' && isHexPubkey(parsed.pubkey)) {
      const name =
        typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim().slice(0, 80) : undefined
      return name ? { pubkey: parsed.pubkey, name } : { pubkey: parsed.pubkey }
    }
  } catch {
    /* Storage is optional. */
  }
  return null
}

export function readSavedViewer(): string | null {
  try {
    const raw = localStorage.getItem(SELECTION_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { kind?: unknown; pubkey?: unknown }
    if ((parsed.kind === 'shared' || parsed.kind === 'local') && isHexPubkey(parsed.pubkey)) {
      return parsed.pubkey
    }
  } catch {
    /* Storage is optional. */
  }
  return null
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB unavailable'))
  })
}

function parsePersistedMeta(raw: unknown): PersistedGraphMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const record = raw as Record<string, unknown>
  const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)
  const str = (value: unknown) => (typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : undefined)
  return {
    snapshotCompletedAt: num(record.snapshotCompletedAt),
    snapshotEventId: str(record.snapshotEventId),
    lastSnapshotCheckAt: num(record.lastSnapshotCheckAt),
    lastNegentropySyncAt: num(record.lastNegentropySyncAt),
  }
}

async function readSavedGraphState(): Promise<{ bytes?: Uint8Array; meta: PersistedGraphMeta }> {
  if (typeof indexedDB === 'undefined') return { meta: {} }
  const db = await openDb()
  try {
    const tx = db.transaction(STORE_NAME)
    const store = tx.objectStore(STORE_NAME)
    const [rawBytes, rawMeta] = await Promise.all([
      new Promise<unknown>((resolve, reject) => {
        const req = store.get(RECORD_KEY)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error ?? new Error('IndexedDB read failed'))
      }),
      new Promise<unknown>((resolve) => {
        const req = store.get(RECORD_META_KEY)
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => resolve(undefined)
      }),
    ])
    const bytes =
      rawBytes instanceof Uint8Array
        ? rawBytes
        : rawBytes instanceof ArrayBuffer
          ? new Uint8Array(rawBytes)
          : undefined
    return { bytes, meta: parsePersistedMeta(rawMeta) }
  } finally {
    db.close()
  }
}

function sameBytes(current: unknown, expected: Uint8Array | undefined): boolean {
  if (expected === undefined) return current === undefined
  const bytes =
    current instanceof Uint8Array
      ? current
      : current instanceof ArrayBuffer
        ? new Uint8Array(current)
        : null
  if (!bytes || bytes.length !== expected.length) return false
  const len = expected.length
  const wordCount = len >>> 2
  if (wordCount > 0 && (bytes.byteOffset & 3) === 0 && (expected.byteOffset & 3) === 0) {
    const a32 = new Uint32Array(bytes.buffer, bytes.byteOffset, wordCount)
    const b32 = new Uint32Array(expected.buffer, expected.byteOffset, wordCount)
    for (let i = 0; i < wordCount; i++) {
      if (a32[i] !== b32[i]) return false
    }
    for (let i = wordCount << 2; i < len; i++) {
      if (bytes[i] !== expected[i]) return false
    }
    return true
  }
  for (let i = 0; i < len; i++) {
    if (bytes[i] !== expected[i]) return false
  }
  return true
}

async function saveSavedGraph(
  bytes: Uint8Array,
  expected: Uint8Array | undefined,
  meta: PersistedGraphMeta,
): Promise<boolean> {
  if (typeof indexedDB === 'undefined') return false
  const db = await openDb()
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    let saved = false
    const read = store.get(RECORD_KEY)
    read.onsuccess = () => {
      if (sameBytes(read.result, expected)) {
        store.put(bytes, RECORD_KEY)
        store.put(meta, RECORD_META_KEY)
        saved = true
      }
    }
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'))
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB aborted'))
    })
    return saved
  } finally {
    db.close()
  }
}

function saveGraphMetaOnly(meta: PersistedGraphMeta): Promise<void> {
  if (!canPersist || typeof indexedDB === 'undefined') return Promise.resolve()
  const snapshot = { ...meta }
  const next = saving
    .then(async () => {
      if (!canPersist) return
      const db = await openDb()
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        tx.objectStore(STORE_NAME).put(snapshot, RECORD_META_KEY)
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error ?? new Error('IndexedDB meta write failed'))
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB meta aborted'))
        })
      } finally {
        db.close()
      }
    })
    .catch(() => {})
  saving = next
  return next
}

async function serializeGraph(current: SocialGraph): Promise<Uint8Array> {
  const size = current.size()
  if (size.users > PERSIST_COMPACT_USERS || size.follows + size.mutes > PERSIST_COMPACT_EDGES) {
    return current.toBinary(PERSIST_TARGET_USERS, PERSIST_TARGET_EDGES)
  }
  return current.toBinary()
}

function clearScheduledPersist(): void {
  if (persistTimer !== undefined) {
    clearTimeout(persistTimer)
    persistTimer = undefined
  }
  if (persistIdleId !== undefined && typeof cancelIdleCallback === 'function') {
    cancelIdleCallback(persistIdleId)
    persistIdleId = undefined
  }
}

function installPersistLifecycleHooks(): void {
  if (persistHooksInstalled || typeof globalThis === 'undefined') return
  persistHooksInstalled = true
  const flushIfDirty = () => {
    if (graphDirty && canPersist && graph) void persistNow()
  }
  globalThis.addEventListener?.('pagehide', flushIfDirty)
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) flushIfDirty()
    })
  }
  p2pActivity.subscribe((state) => {
    if (
      graphDirty &&
      canPersist &&
      !state.foregroundGame &&
      !state.multiplayerActive &&
      !state.streamActive &&
      persistTimer === undefined &&
      persistIdleId === undefined
    ) {
      schedulePersist(false)
    }
  })
}

function persistNow(): Promise<void> {
  clearScheduledPersist()
  if (!canPersist || !graphDirty || !graph) return Promise.resolve()
  const next = saving
    .then(async () => {
      if (!graph || !canPersist || !graphDirty) return
      const bytes = await serializeGraph(graph)
      const metaSnapshot = { ...graphMeta }
      if (await saveSavedGraph(bytes, persistedBytes, metaSnapshot)) {
        persistedBytes = bytes
        graphDirty = false
      } else {
        canPersist = false
      }
    })
    .catch(() => {
      canPersist = false
    })
  saving = next
  return next
}

function schedulePersist(urgent = false): void {
  if (!canPersist || !graphDirty || !graph) return
  installPersistLifecycleHooks()
  if (urgent) {
    clearScheduledPersist()
    persistTimer = setTimeout(() => {
      persistTimer = undefined
      void persistNow()
    }, PERSIST_URGENT_DELAY_MS)
    return
  }
  if (persistTimer !== undefined || persistIdleId !== undefined) return
  const runIfIdle = () => {
    persistTimer = undefined
    persistIdleId = undefined
    if (!graphDirty || !canPersist || !graph) return
    const state = p2pActivity.getState()
    if (state.foregroundGame || state.multiplayerActive || state.streamActive) return
    void persistNow()
  }
  if (typeof requestIdleCallback === 'function') {
    persistIdleId = requestIdleCallback(runIfIdle, { timeout: PERSIST_IDLE_DELAY_MS * 2 })
  } else {
    persistTimer = setTimeout(runIfIdle, PERSIST_IDLE_DELAY_MS)
  }
}

async function boundedBytes(response: Response): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.ok || !response.body) throw new Error('Social graph unavailable')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      length += value.length
      if (length > MAX_GRAPH_BYTES) throw new Error('Social graph exceeds size budget')
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  const result = new Uint8Array(new ArrayBuffer(length))
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

function sameRelationship(a: PublisherRelationship | undefined, b: PublisherRelationship): boolean {
  if (!a) return false
  return (
    a.self === b.self &&
    a.isRoot === b.isRoot &&
    a.follows === b.follows &&
    a.muted === b.muted &&
    a.distance === b.distance &&
    a.friendsCount === b.friendsCount &&
    a.overmuted === b.overmuted &&
    a.publicGraph === b.publicGraph
  )
}

async function recomputeAll(graphChanged = false, graphLoaded = false) {
  const prevRoot = effectiveRoot
  let relationshipsChanged = false
  if (graph) {
    const nextRoot = discoveryRoot(graph, currentViewer)
    if (graph.getRoot() !== nextRoot) {
      await graph.setRoot(nextRoot)
    }
    effectiveRoot = nextRoot
    for (const pubkey of watched) {
      const next = computeRelationship(graph, pubkey, currentViewer, effectiveRoot)
      if (!sameRelationship(relationships.get(pubkey), next)) {
        relationships.set(pubkey, next)
        relationshipsChanged = true
      }
    }
  } else {
    effectiveRoot = PUBLIC_SOCIAL_ROOT
    const publicGraph = !currentViewer || effectiveRoot !== currentViewer
    for (const pubkey of watched) {
      const next = emptyRelationship(pubkey, currentViewer, publicGraph)
      if (!sameRelationship(relationships.get(pubkey), next)) {
        relationships.set(pubkey, next)
        relationshipsChanged = true
      }
    }
  }
  const bumpGraph = graphChanged || graphLoaded || effectiveRoot !== prevRoot
  if (bumpGraph || relationshipsChanged || lastEmittedViewer !== currentViewer) {
    emit(bumpGraph)
  }
}

async function loadFromBytes(bytes: Uint8Array): Promise<SocialGraph> {
  const { SocialGraph } = await import('nostr-social-graph')
  const loaded = await SocialGraph.fromBinary(PUBLIC_SOCIAL_ROOT, bytes)
  if (loaded.getRoot() !== PUBLIC_SOCIAL_ROOT) {
    await loaded.setRoot(PUBLIC_SOCIAL_ROOT)
  }
  return loaded
}

/**
 * Hydrate viewer selection and any previously persisted social graph from
 * IndexedDB without making any network requests.
 */
export async function hydrateCached(): Promise<void> {
  const savedViewer = readSavedViewer()
  if (savedViewer && savedViewer !== currentViewer) {
    currentViewer = savedViewer
    await recomputeAll()
  }
  if (graph || graphLoad) return
  try {
    const saved = await readSavedGraphState()
    graphMeta = saved.meta
    if (!saved.bytes || graph || graphLoad) return
    persistedBytes = saved.bytes
    const loaded = await loadFromBytes(saved.bytes)
    if (loaded.size().users > 0 && !graph) {
      graph = loaded
      await recomputeAll(false, true)
    }
  } catch {
    /* Cached graph is optional. */
  }
}

/**
 * Ensure the verified 25k-user social graph is loaded (IndexedDB first, then
 * the same-origin bundled SHA-256-verified snapshot). Makes zero external requests.
 */
export function ensureGraph(): Promise<SocialGraph | undefined> {
  if (graph) return Promise.resolve(graph)
  if (graphLoad) return graphLoad
  graphLoad = (async () => {
    try {
      const saved = await readSavedGraphState().catch(() => {
        canPersist = false
        return { bytes: undefined, meta: {} as PersistedGraphMeta }
      })
      persistedBytes = saved.bytes
      graphMeta = saved.meta
      if (saved.bytes) {
        try {
          const loaded = await loadFromBytes(saved.bytes)
          if (loaded.size().users > 0) {
            graph = loaded
            await recomputeAll(false, true)
            return graph
          }
        } catch {
          canPersist = false
        }
      }
      const { default: snapshotUrl } = await import('nostr-social-graph/data/socialGraph.bin?url')
      const response = await fetch(snapshotUrl, { credentials: 'omit', cache: 'force-cache' })
      const bytes = await boundedBytes(response)
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
        b.toString(16).padStart(2, '0'),
      ).join('')
      if (digest !== __SOCIAL_GRAPH_SHA256__) throw new Error('Social graph hash mismatch')
      graph = await loadFromBytes(bytes)
      await recomputeAll(false, true)
      return graph
    } catch {
      return undefined
    } finally {
      if (!graph) graphLoad = undefined
    }
  })()
  return graphLoad
}

export function setViewer(pubkey: string | null) {
  const normalized = isHexPubkey(pubkey) ? pubkey : null
  if (normalized === currentViewer) return
  currentViewer = normalized
  void recomputeAll()
}

export function watchPublishers(pubkeys: Iterable<string>) {
  let changed = false
  const publicGraph = !currentViewer || effectiveRoot !== currentViewer
  for (const pubkey of pubkeys) {
    if (!isHexPubkey(pubkey)) continue
    if (!watched.has(pubkey)) {
      if (watched.size >= MAX_WATCHED) {
        const oldest = watched.values().next().value
        if (oldest) {
          watched.delete(oldest)
          relationships.delete(oldest)
        }
      }
      watched.add(pubkey)
      relationships.set(
        pubkey,
        graph
          ? computeRelationship(graph, pubkey, currentViewer, effectiveRoot)
          : emptyRelationship(pubkey, currentViewer, publicGraph),
      )
      changed = true
    }
  }
  if (changed) emit()
}

function isNewerProfileEvent(pubkey: string, createdAt: number, eventId: string): boolean {
  const prev = profiles.get(pubkey)
  if (!prev) return true
  const prevTs = prev.created_at ?? 0
  if (createdAt !== prevTs) return createdAt > prevTs
  const prevId = profileEventIds.get(pubkey)
  return !prevId || eventId < prevId
}

function shouldFetchProfile(pubkey: string, now: number, force = false): boolean {
  if (force) return true
  const state = profileFetchState.get(pubkey)
  if (!state) return true
  const ttl = state.found ? PROFILE_FOUND_TTL_MS : PROFILE_MISS_TTL_MS
  return now - state.at >= ttl
}

/**
 * Ingest an already-signed Nostr kind-0 profile event into the in-memory profile
 * directory after verifying bounds and signature.
 */
export async function ingestProfileEvent(event: Event): Promise<boolean> {
  if (event.kind !== 0 || !isHexPubkey(event.pubkey) || !isHexPubkey(event.id)) return false
  if (typeof event.sig !== 'string' || event.sig.length !== 128) return false
  if (typeof event.content !== 'string' || event.content.length > 65536) return false
  if (!Number.isSafeInteger(event.created_at) || event.created_at < 0 || event.created_at > Date.now() / 1000 + 300) {
    return false
  }
  const { verifyEvent } = await import('nostr-tools/pure')
  if (!verifyEvent(event)) return false
  if (!isNewerProfileEvent(event.pubkey, event.created_at, event.id)) return false
  const parsed = parseProfileEvent(event)
  if (!parsed) return false
  profiles.set(event.pubkey, parsed)
  profileEventIds.set(event.pubkey, event.id)
  profileFetchState.set(event.pubkey, { at: Date.now(), found: true })
  emit()
  return true
}

/**
 * Ingest already-signed Nostr kind-3 (follows) or kind-10000 (mutes) events
 * into the social graph after verifying signatures and bounds.
 */
export async function ingestGraphEvents(
  events: readonly Event[],
  options?: { urgentPersist?: boolean },
): Promise<void> {
  if (!events.length) return
  const { verifyEvent } = await import('nostr-tools/pure')
  const verified = events.filter((event) => isBoundedGraphEvent(event) && verifyEvent(event))
  if (!verified.length) return
  for (const event of verified) rememberVerifiedMuteList(event)
  const loaded = await ensureGraph()
  if (!loaded) return
  if (loaded.handleEvent([...verified], true)) {
    graphDirty = true
    await recomputeAll(true)
    if (options?.urgentPersist ?? true) {
      await persistNow()
    } else {
      schedulePersist(false)
    }
  } else {
    await recomputeAll()
  }
}

/**
 * Start idle-only background social graph freshness maintenance (24h signed
 * Hashtree snapshot check + bounded near-first NIP-77 Negentropy catch-up).
 * Lazy-loads the sync engine and pauses immediately during games, multiplayer,
 * live streams, or hidden tabs.
 */
export function ensureBackgroundGraphSync(): void {
  if (backgroundSyncStarted) return
  backgroundSyncStarted = true
  // Defer fetching/parsing the lazy sync chunk until after initial Store load settles.
  backgroundSyncTimer = setTimeout(() => {
    backgroundSyncTimer = undefined
    if (!backgroundSyncStarted) return
    void import('./social-graph-sync.ts')
      .then(({ startBackgroundGraphSyncController }) => {
        if (!backgroundSyncStarted) return
        backgroundSyncStop = startBackgroundGraphSyncController({
          getGraph: () => graph,
          getMeta: () => graphMeta,
          getBundledCompletedAt: bundledCompletedAt,
          startupDelayMs: 500,
          async onSnapshotMerged(candidate, info) {
            const current = graph
            if (!current) return
            await current.merge(candidate)
            graphMeta = {
              ...graphMeta,
              snapshotCompletedAt: Math.max(graphMeta.snapshotCompletedAt ?? 0, info.completedAt),
              snapshotEventId: info.eventId,
              lastSnapshotCheckAt: info.checkedAt,
            }
            graphDirty = true
            await recomputeAll(true)
            schedulePersist(false)
          },
          onSnapshotChecked(info) {
            graphMeta = {
              ...graphMeta,
              ...(info.completedAt !== undefined
                ? { snapshotCompletedAt: Math.max(graphMeta.snapshotCompletedAt ?? 0, info.completedAt) }
                : {}),
              ...(info.eventId ? { snapshotEventId: info.eventId } : {}),
              lastSnapshotCheckAt: info.checkedAt,
            }
            void saveGraphMetaOnly(graphMeta)
          },
          async onNegentropyEvents(events, checkedAt) {
            graphMeta = {
              ...graphMeta,
              lastNegentropySyncAt: checkedAt,
            }
            if (!events.length) {
              void saveGraphMetaOnly(graphMeta)
              return
            }
            let significant = false
            const current = graph
            for (const event of events) {
              rememberVerifiedMuteList(event)
              if (
                event.pubkey === effectiveRoot ||
                event.pubkey === currentViewer ||
                watched.has(event.pubkey) ||
                (current !== undefined && current.getFollowDistance(event.pubkey) <= 1)
              ) {
                significant = true
              }
            }
            graphDirty = true
            await recomputeAll(significant)
            schedulePersist(false)
          },
        })
      })
      .catch(() => {
        backgroundSyncStarted = false
      })
  }, 3_000)
}

export function stopBackgroundGraphSync(): void {
  backgroundSyncStarted = false
  if (backgroundSyncTimer !== undefined) {
    clearTimeout(backgroundSyncTimer)
    backgroundSyncTimer = undefined
  }
  backgroundSyncStop?.()
  backgroundSyncStop = undefined
}

/**
 * Fetch verified publisher profiles (kind 0) — and live follow/mute lists
 * (kinds 3 & 10000) for the active discovery root (public root and/or signed-in
 * viewer) — from the fixed directory relays, Hashtree index, and P2P pubsub.
 */
export async function fetchPublisherContext(
  authors: readonly string[],
  signal: AbortSignal,
  options?: { includeViewerLists?: boolean; force?: boolean; cache?: 'cache-first' | 'network-only' },
): Promise<void> {
  signal.throwIfAborted()
  const now = Date.now()
  const force = options?.force ?? false
  const uniqueAuthors: string[] = []
  for (const author of authors) {
    if (isHexPubkey(author) && shouldFetchProfile(author, now, force) && !uniqueAuthors.includes(author)) {
      uniqueAuthors.push(author)
      if (uniqueAuthors.length >= MAX_PROFILE_AUTHORS) break
    }
  }
  const includeViewerLists = options?.includeViewerLists ?? true
  const listAuthors: string[] = []
  if (includeViewerLists) {
    if (currentViewer && !fetchedRootLists.has(currentViewer)) {
      listAuthors.push(currentViewer)
    }
    if (
      (!currentViewer || effectiveRoot === PUBLIC_SOCIAL_ROOT) &&
      !fetchedRootLists.has(PUBLIC_SOCIAL_ROOT) &&
      !listAuthors.includes(PUBLIC_SOCIAL_ROOT)
    ) {
      listAuthors.push(PUBLIC_SOCIAL_ROOT)
    }
  }
  if (!uniqueAuthors.length && !listAuthors.length) return

  const { queryPublicNostr } = await import('./nostr-bus.ts')
  signal.throwIfAborted()

  const wantedProfiles = new Set(uniqueAuthors)
  const wantedListAuthors = new Set(listAuthors)
  const latestProfiles = new Map<string, Event>()
  const latestGraph = new Map<string, Event>()
  let budget = uniqueAuthors.length * 8 + listAuthors.length * 12

  const beforeVerify = (event: {
    id: string
    sig: string
    created_at: number
    kind: number
    pubkey: string
    content: string
    tags: string[][]
  }) => {
    if (--budget < 0 || !isHexPubkey(event.id) || typeof event.sig !== 'string' || event.sig.length !== 128)
      return false
    if (!Number.isSafeInteger(event.created_at) || event.created_at < 0 || event.created_at > Date.now() / 1000 + 300)
      return false
    if (event.kind === 0) {
      if (!wantedProfiles.has(event.pubkey)) return false
      if (typeof event.content !== 'string' || event.content.length > 65536) return false
      if (!Array.isArray(event.tags) || event.tags.length > 4096) return false
      let remaining = 131072
      if (
        !event.tags.every(
          (tag) =>
            Array.isArray(tag) &&
            tag.length <= 16 &&
            tag.every((item) => typeof item === 'string' && item.length <= 1024 && (remaining -= item.length) >= 0),
        )
      )
        return false
      return true
    }
    if ((event.kind === 3 || event.kind === 10000) && wantedListAuthors.has(event.pubkey)) {
      return isBoundedGraphEvent(event as Event)
    }
    return false
  }

  const recordEvents = (events: readonly Event[]) => {
    for (const event of events) {
      if (event.kind === 0) {
        if (isNewerReplaceable(event, latestProfiles.get(event.pubkey))) {
          latestProfiles.set(event.pubkey, event)
        }
      } else if (event.kind === 3 || event.kind === 10000) {
        const key = `${event.pubkey}:${event.kind}`
        if (isNewerReplaceable(event, latestGraph.get(key))) {
          latestGraph.set(key, event)
        }
      }
    }
  }

  const profileLimit = Math.min(256, Math.max(uniqueAuthors.length * 4, 8))
  const profileCache = options?.cache ?? (force ? 'network-only' : 'cache-first')
  const [profileRes, listRes] = await Promise.all([
    uniqueAuthors.length
      ? queryPublicNostr([{ kinds: [0], authors: uniqueAuthors, limit: profileLimit }], {
          signal,
          timeoutMs: 4500,
          includeIndex: true,
          includeP2P: true,
          cache: profileCache,
          beforeVerify,
        }).catch(() => ({ events: [] as Event[], settled: false, complete: false }))
      : Promise.resolve(undefined),
    listAuthors.length
      ? queryPublicNostr([{ kinds: [3, 10000], authors: listAuthors, limit: listAuthors.length * 2 }], {
          signal,
          timeoutMs: 4500,
          includeIndex: true,
          includeP2P: true,
          beforeVerify,
        }).catch(() => ({ events: [] as Event[], settled: false, complete: false }))
      : Promise.resolve(undefined),
  ])

  if (profileRes) recordEvents(profileRes.events)
  if (listRes) recordEvents(listRes.events)

  if (signal.aborted) return

  const finishedAt = Date.now()
  const profilesComplete = profileRes ? profileRes.complete : false
  let profilesChanged = false
  for (const [pubkey, event] of latestProfiles) {
    const parsed = parseProfileEvent(event)
    if (!parsed) continue
    profileFetchState.set(pubkey, { at: finishedAt, found: true })
    if (isNewerProfileEvent(pubkey, event.created_at, event.id)) {
      profiles.set(pubkey, parsed)
      profileEventIds.set(pubkey, event.id)
      profilesChanged = true
    }
  }
  if (profilesComplete) {
    for (const author of uniqueAuthors) {
      if (!latestProfiles.has(author)) {
        profileFetchState.set(author, { at: finishedAt, found: profiles.has(author) })
      }
    }
  }
  if (profilesChanged) emit()

  const listsSettled = listRes ? listRes.settled : false
  if (listAuthors.length && (listsSettled || latestGraph.size > 0)) {
    for (const author of listAuthors) fetchedRootLists.add(author)
    if (latestGraph.size > 0) {
      await ingestGraphEvents([...latestGraph.values()], { urgentPersist: true })
    }
  }
}

// Reverse lookups are opt-in when expanding the list. Bound verification
// work even when a popular account has thousands of contact lists.
export async function loadKnownFollowers(subject: string, signal: AbortSignal) {
  if (!isHexPubkey(subject)) return
  const { queryPublicNostr } = await import('./nostr-bus.ts')
  signal.throwIfAborted()
  let budget = 48
  let tags = 16384
  const { events } = await queryPublicNostr([{ kinds: [3], '#p': [subject], limit: 40 }], {
    signal,
    timeoutMs: 3500,
    includeIndex: true,
    includeP2P: true,
    beforeVerify(ev) {
      return --budget >= 0 && ev.kind === 3 && isBoundedGraphEvent(ev as Event) &&
        (tags -= ev.tags.length) >= 0 && ev.tags.some((t) => t[0] === 'p' && t[1] === subject)
    },
  })
  if (!signal.aborted) await ingestGraphEvents(events)
}

/**
 * Fetch one inspected user's latest kind-3 follow list on demand (e.g. when opening
 * their Profile Card) so "Follows you" reflects live relay/P2P/index data.
 */
export async function fetchSubjectFollowList(subject: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (!isHexPubkey(subject) || fetchedSubjectFollows.has(subject)) return
  const { queryPublicNostr } = await import('./nostr-bus.ts')
  signal.throwIfAborted()
  let newest: Event | null = null
  let budget = 8
  const { events, settled } = await queryPublicNostr(
    [{ kinds: [3], authors: [subject], limit: 1 }],
    {
      signal,
      timeoutMs: 3500,
      includeIndex: true,
      includeP2P: true,
      beforeVerify(ev) {
        if (--budget < 0 || ev.kind !== 3 || ev.pubkey !== subject) return false
        return isBoundedGraphEvent(ev as Event)
      },
    },
  )
  for (const ev of events) {
    if (!newest || ev.created_at > newest.created_at || (ev.created_at === newest.created_at && ev.id < newest.id)) {
      newest = ev
    }
  }
  if (signal.aborted) return
  if (settled || newest) fetchedSubjectFollows.add(subject)
  if (newest) await ingestGraphEvents([newest])
}

/**
 * Prepare the host's personal `nostr-social-graph` before admitting peers under
 * `follows` or `fof` access policies. Fetches the host's latest kind-3/10000
 * lists (and missing direct follows' kind-3 lists for `fof`) from fixed relays,
 * P2P pubsub, and the Hashtree Nostr index.
 */
export async function prepareHostSocialGraph(
  hostPubkey: string,
  access: SessionAccess,
  signal: AbortSignal,
): Promise<(guestPubkey: string) => SessionAdmission> {
  if (access === 'link' || access === 'open') {
    return () => ({ allowed: true })
  }
  if (!isHexPubkey(hostPubkey)) {
    throw Error('Sign in to host a social-graph session.')
  }
  setViewer(hostPubkey)
  let loaded = await ensureGraph()
  if (!loaded) {
    const { SocialGraph } = await import('nostr-social-graph')
    graph = new SocialGraph(hostPubkey)
    loaded = graph
  }
  await fetchPublisherContext([hostPubkey], signal).catch(() => {})
  signal.throwIfAborted()

  // For friends-of-friends, also fetch kind-3 follow lists for up to 48 direct
  // follows whose follow lists aren't already in the bundled/local graph.
  if (access === 'fof' && loaded) {
    const direct = [...loaded.getFollowedByUser(hostPubkey)].filter((pk) => isHexPubkey(pk))
    const missing = direct.filter((pk) => loaded!.getFollowedByUser(pk).size === 0).slice(0, 48)
    if (missing.length) {
      try {
        const { queryPublicNostr } = await import('./nostr-bus.ts')
        const latest = new Map<string, Event>()
        let budget = missing.length * 4
        const missingSet = new Set(missing)
        const { events } = await queryPublicNostr(
          [{ kinds: [3], authors: missing, limit: missing.length }],
          {
            signal,
            timeoutMs: 4000,
            includeIndex: true,
            includeP2P: true,
            beforeVerify(ev) {
              if (--budget < 0 || ev.kind !== 3 || !missingSet.has(ev.pubkey)) return false
              return isBoundedGraphEvent(ev as Event)
            },
          },
        )
        for (const ev of events) {
          const prev = latest.get(ev.pubkey)
          if (!prev || ev.created_at > prev.created_at || (ev.created_at === prev.created_at && ev.id < prev.id)) {
            latest.set(ev.pubkey, ev)
          }
        }
        if (latest.size > 0 && !signal.aborted) {
          await ingestGraphEvents([...latest.values()])
        }
      } catch {
        /* Fallback to bundled + local graph if relays are slow. */
      }
    }
  }

  // Ensure root is hostPubkey so distance calculations reflect the host's personal graph.
  if (loaded && loaded.getRoot() !== hostPubkey) {
    await loaded.setRoot(hostPubkey)
    await recomputeAll(true)
  }

  return (guestPubkey: string) => evaluateSessionAccess(graph, hostPubkey, guestPubkey, access)
}
