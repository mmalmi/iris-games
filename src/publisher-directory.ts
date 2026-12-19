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
  parseProfileEvent,
  type FollowedBySummary,
  type PublisherProfile,
  type PublisherRelationship,
  type SessionAccess,
  type SessionAdmission,
} from './publisher-trust.ts'
import { shelf } from './shelf.ts'

declare const __SOCIAL_GRAPH_SHA256__: string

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
const MAX_WATCHED = 512
const MAX_GRAPH_BYTES = 4 * 1024 * 1024
const MAX_PROFILE_AUTHORS = 40
const PROFILE_FOUND_TTL_MS = 5 * 60_000
const PROFILE_MISS_TTL_MS = 15_000

let graph: SocialGraph | undefined
let graphLoad: Promise<SocialGraph | undefined> | undefined
let graphDirty = false
let persistedBytes: Uint8Array | undefined
let canPersist = true
let saving = Promise.resolve()

let currentViewer: string | null = null
let effectiveRoot = PUBLIC_SOCIAL_ROOT
const watched = new Set<string>()
const profiles = new Map<string, PublisherProfile>()
const profileEventIds = new Map<string, string>()
const relationships = new Map<string, PublisherRelationship>()
const profileFetchState = new Map<string, { at: number; found: boolean }>()
const fetchedViewerLists = new Set<string>()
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

async function readSavedGraph(): Promise<Uint8Array | undefined> {
  if (typeof indexedDB === 'undefined') return undefined
  const db = await openDb()
  try {
    const raw = await new Promise<unknown>((resolve, reject) => {
      const req = db.transaction(STORE_NAME).objectStore(STORE_NAME).get(RECORD_KEY)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error ?? new Error('IndexedDB read failed'))
    })
    if (raw instanceof Uint8Array) return raw
    if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
    return undefined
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
  for (let i = 0; i < expected.length; i++) {
    if (bytes[i] !== expected[i]) return false
  }
  return true
}

async function saveSavedGraph(bytes: Uint8Array, expected: Uint8Array | undefined): Promise<boolean> {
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

function persistNow(): Promise<void> {
  if (!canPersist || !graphDirty || !graph) return Promise.resolve()
  const next = saving
    .then(async () => {
      if (!graph || !canPersist || !graphDirty) return
      const bytes = await graph.toBinary()
      if (await saveSavedGraph(bytes, persistedBytes)) {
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

async function recomputeAll(recalculate = false, graphLoaded = false) {
  const prevRoot = effectiveRoot
  if (graph) {
    const nextRoot = discoveryRoot(graph, currentViewer)
    if (graph.getRoot() !== nextRoot) {
      await graph.setRoot(nextRoot)
    } else if (recalculate) {
      await graph.recalculateFollowDistances(5000, 100000, () => {})
    }
    effectiveRoot = nextRoot
    for (const pubkey of watched) {
      relationships.set(pubkey, computeRelationship(graph, pubkey, currentViewer, effectiveRoot))
    }
  } else {
    effectiveRoot = PUBLIC_SOCIAL_ROOT
    const publicGraph = !currentViewer || effectiveRoot !== currentViewer
    for (const pubkey of watched) {
      relationships.set(pubkey, emptyRelationship(pubkey, currentViewer, publicGraph))
    }
  }
  emit(recalculate || graphLoaded || effectiveRoot !== prevRoot)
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
    const local = await readSavedGraph()
    if (!local || graph || graphLoad) return
    persistedBytes = local
    const loaded = await loadFromBytes(local)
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
      const local = await readSavedGraph().catch(() => {
        canPersist = false
        return undefined
      })
      persistedBytes = local
      if (local) {
        try {
          const loaded = await loadFromBytes(local)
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

function isBoundedGraphEvent(event: Event): boolean {
  if ((event.kind !== 3 && event.kind !== 10000) || !isHexPubkey(event.pubkey)) return false
  if (!isHexPubkey(event.id) || typeof event.sig !== 'string' || event.sig.length !== 128) return false
  if (typeof event.content !== 'string' || event.content.length > 16384) return false
  if (!Number.isSafeInteger(event.created_at) || event.created_at < 0 || event.created_at > Date.now() / 1000 + 300)
    return false
  if (!Array.isArray(event.tags) || event.tags.length > 8192) return false
  let remaining = 1024 * 1024
  return event.tags.every(
    (tag) =>
      Array.isArray(tag) &&
      tag.length <= 16 &&
      tag.every((item) => typeof item === 'string' && item.length <= 1024 && (remaining -= item.length) >= 0),
  )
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
export async function ingestGraphEvents(events: readonly Event[]): Promise<void> {
  if (!events.length) return
  const { verifyEvent } = await import('nostr-tools/pure')
  const verified = events.filter((event) => isBoundedGraphEvent(event) && verifyEvent(event))
  if (!verified.length) return
  const loaded = await ensureGraph()
  if (!loaded) return
  if (loaded.handleEvent([...verified], true)) {
    graphDirty = true
    await persistNow()
    await recomputeAll(true)
  } else {
    await recomputeAll()
  }
}

/**
 * Fetch verified publisher profiles (kind 0) — and the signed-in viewer's
 * follow/mute lists (kinds 3 & 10000) when signed in — from the fixed directory
 * relays when loading discovered store listings or open sessions.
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
  const viewerToFetch =
    includeViewerLists && currentViewer && !fetchedViewerLists.has(currentViewer) ? currentViewer : null
  if (!uniqueAuthors.length && !viewerToFetch) return

  const { queryPublicNostr } = await import('./nostr-bus.ts')
  signal.throwIfAborted()

  const wantedProfiles = new Set(uniqueAuthors)
  const latestProfiles = new Map<string, Event>()
  const latestGraph = new Map<string, Event>()
  let budget = uniqueAuthors.length * 8 + (viewerToFetch ? 12 : 0)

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
    if ((event.kind === 3 || event.kind === 10000) && viewerToFetch && event.pubkey === viewerToFetch) {
      return isBoundedGraphEvent(event as Event)
    }
    return false
  }

  const recordEvents = (events: readonly Event[]) => {
    for (const event of events) {
      if (event.kind === 0) {
        const old = latestProfiles.get(event.pubkey)
        if (
          !old ||
          event.created_at > old.created_at ||
          (event.created_at === old.created_at && event.id < old.id)
        ) {
          latestProfiles.set(event.pubkey, event)
        }
      } else if (event.kind === 3 || event.kind === 10000) {
        const key = `${event.pubkey}:${event.kind}`
        const old = latestGraph.get(key)
        if (
          !old ||
          event.created_at > old.created_at ||
          (event.created_at === old.created_at && event.id < old.id)
        ) {
          latestGraph.set(key, event)
        }
      }
    }
  }

  const profileLimit = Math.min(256, Math.max(uniqueAuthors.length * 4, 8))
  const profileCache = options?.cache ?? (force ? 'network-only' : 'cache-first')
  const [profileRes, viewerRes] = await Promise.all([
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
    viewerToFetch
      ? queryPublicNostr([{ kinds: [3, 10000], authors: [viewerToFetch], limit: 2 }], {
          signal,
          timeoutMs: 4500,
          includeIndex: true,
          includeP2P: true,
          beforeVerify,
        }).catch(() => ({ events: [] as Event[], settled: false, complete: false }))
      : Promise.resolve(undefined),
  ])

  if (profileRes) recordEvents(profileRes.events)
  if (viewerRes) recordEvents(viewerRes.events)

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

  const viewerSettled = viewerRes ? viewerRes.settled : false
  if (viewerToFetch && (viewerSettled || latestGraph.size > 0)) {
    fetchedViewerLists.add(viewerToFetch)
    if (latestGraph.size > 0) {
      await ingestGraphEvents([...latestGraph.values()])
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
