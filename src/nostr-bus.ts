import {
  createNostrRuntime,
  localIndexSource,
  MemoryEventStore,
  type NostrEvent,
  type NostrFilter,
  type NostrRuntime,
  type RuntimeBeforeParse,
  type RuntimeBeforeVerify,
  type RuntimeEventInfo,
  type RuntimeSource,
  type RuntimeSubscription,
} from 'nostr-pubsub'
import type { HashtreeNostrRootEntry } from '@hashtree/nostr-pubsub'
import type { Hash, Store } from '@hashtree/core'
import type { Filter } from 'nostr-tools/filter'
import { verifyEvent, type Event } from 'nostr-tools/pure'
import { directoryRelays } from './relays.ts'
import { getSharedBlockCache, MAX_CACHE_BLOCK_BYTES } from './block-cache.ts'
import { remoteBlock } from './pack.ts'
import {
  isIndexableNostrFilter,
  isPublicP2PEvent,
  MAX_P2P_SEEDED_EVENT_BYTES,
  p2pActivity,
} from './p2p-policy.ts'

export const HASHTREE_INDEX_ROOT_KIND = 30064
export const HASHTREE_INDEX_ROOT_KINDS = [30064, 30078] as const
export const HASHTREE_INDEX_ARCHIVE_AUTHOR =
  '2431b9cfad1ed9d0e5fb6204931784fab5eb7e77110e29c07a243e772cd34041'
export const HASHTREE_INDEX_NAME = 'nostr-event-index'
export const HASHTREE_INDEX_SOURCE_ID = 'hashtree-index'
export const P2P_NOSTR_SOURCE_ID = 'fips'

const MAX_INDEX_BLOCKS_PER_QUERY = 64
const MAX_INDEX_BYTES_PER_QUERY = 4 * 1024 * 1024
const INDEX_ROOT_DEADLINE_MS = 2500
const INDEX_ROOT_GRACE_MS = 250
const INDEX_ROOT_RETRY_BACKOFF_MS = 30_000
const MAX_SEEDED_EVENTS = 32

let runtime: NostrRuntime | null = null
const scopedRuntimes = new Set<NostrRuntime>()
let p2pSource: RuntimeSource | null = null
let p2pPeerHintObserver: ((peerId: string | undefined) => void) | null = null
let customWebSocket: typeof WebSocket | undefined
let indexAuthorOverride: string | undefined
let indexEnabledOverride: boolean | undefined
let indexBlockReaderOverride:
  | ((hash: Hash, limit: number, signal: AbortSignal) => Promise<Uint8Array>)
  | undefined
let seededIds = new Set<string>()
let rootWatcherCleanup: (() => void) | null = null
let p2pRootSubCleanup: (() => void) | null = null
let rootResolver: IndexRootResolver | null = null

function normalizeRelays(list: readonly string[]): string[] {
  return [...new Set(list.map((url) => url.trim().replace(/\/+$/, '')).filter(Boolean))]
}

function isDefaultRelays(list?: readonly string[]): boolean {
  if (!list) return true
  const a = normalizeRelays(list)
  const b = normalizeRelays(directoryRelays)
  return a.length === b.length && a.every((url, idx) => url === b[idx])
}

function isIndexRootCandidate(event: NostrEvent, author: string): boolean {
  if (!HASHTREE_INDEX_ROOT_KINDS.includes(event.kind as (typeof HASHTREE_INDEX_ROOT_KINDS)[number])) {
    return false
  }
  if (event.pubkey !== author) return false
  const dTags = event.tags.filter((t) => t[0] === 'd')
  return dTags.length === 1 && dTags[0][1] === HASHTREE_INDEX_NAME
}

function extractFipsPeerHint(source?: { kind?: string; id?: string } | string): string | undefined {
  if (!source) return undefined
  if (typeof source === 'object') {
    return source.kind === 'fips-endpoint' && source.id ? source.id : undefined
  }
  return /^(02|03)?[0-9a-f]{64}$/i.test(source) ? source : undefined
}

/**
 * Watches signed kind-30064/30078 `nostr-event-index` roots from both fixed relays AND P2P nostr-pubsub peers
 * (without recursing into the hashtree-index source itself).
 */
class IndexRootResolver {
  private readonly author: string
  private readonly partitionId: string
  private latest: { id: string; created_at: number; event: NostrEvent } | null = null
  private resolved: { id: string; entry?: HashtreeNostrRootEntry } | null = null
  private ready: Promise<void> | null = null
  private sub: RuntimeSubscription | null = null
  private missUntil = 0
  private closed = false

  constructor(author: string) {
    this.author = author
    this.partitionId = `${author}/${HASHTREE_INDEX_NAME}`
  }

  ingest(event: NostrEvent, peerHint?: string): void {
    if (this.closed) return
    if (!isIndexRootCandidate(event, this.author)) return
    if (peerHint) p2pPeerHintObserver?.(peerHint)
    if (
      this.latest &&
      (this.latest.created_at > event.created_at ||
        (this.latest.created_at === event.created_at && this.latest.id <= event.id))
    ) {
      return
    }
    this.latest = { id: event.id, created_at: event.created_at, event }
    this.resolved = null
    this.missUntil = 0
  }

  private async resolveLatestEntry(): Promise<HashtreeNostrRootEntry | undefined> {
    if (!this.latest) return undefined
    if (this.resolved?.id === this.latest.id) return this.resolved.entry
    const current = this.latest
    const { parseHashtreeRootEvent } = await import('@hashtree/nostr')
    if (this.closed) return undefined
    const parsed = parseHashtreeRootEvent(current.event)
    const entry =
      parsed?.visibility === 'public'
        ? { partitionId: this.partitionId, root: parsed.rootCid }
        : undefined
    if (this.latest?.id === current.id) {
      this.resolved = { id: current.id, entry }
    }
    return entry
  }

  async snapshot(rt: NostrRuntime, signal?: AbortSignal): Promise<HashtreeNostrRootEntry[]> {
    if (this.closed) return []
    signal?.throwIfAborted()
    if (this.latest) {
      const entry = await this.resolveLatestEntry()
      if (entry) return [entry]
    }
    if (!this.ready && Date.now() < this.missUntil) return []

    if (!this.ready) {
      const filters: NostrFilter[] = [
        { kinds: [...HASHTREE_INDEX_ROOT_KINDS], authors: [this.author], '#d': [HASHTREE_INDEX_NAME], limit: 1 },
      ]
      this.ready = new Promise<void>((resolve) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          resolve()
        }
        const relayCount = rt.getRelayStats().length
        this.sub = rt.subscribe(
          filters,
          {
            onEvent: (event, info) => {
              this.ingest(event, extractFipsPeerHint(info.source))
              if (this.latest) done()
            },
            onEose: done,
            onError: () => {},
          },
          {
            sources: [P2P_NOSTR_SOURCE_ID],
            isolated: true,
            localEcho: false,
            deadline: Date.now() + INDEX_ROOT_DEADLINE_MS,
            settle: { sources: Math.max(1, relayCount - 1), graceMs: INDEX_ROOT_GRACE_MS },
          },
        )
      }).finally(() => {
        // If no root was found yet, back off before retrying so repeated queries stay fast.
        if (!this.latest && !this.closed) {
          this.sub?.close()
          this.sub = null
          this.ready = null
          this.missUntil = Date.now() + INDEX_ROOT_RETRY_BACKOFF_MS
        }
      })
    }

    if (signal) {
      await Promise.race([
        this.ready,
        new Promise<void>((_resolve, reject) => {
          const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        }),
      ])
    } else {
      await this.ready
    }
    const entry = await this.resolveLatestEntry()
    return entry ? [entry] : []
  }

  close(): void {
    this.closed = true
    this.sub?.close()
    this.sub = null
    this.ready = null
    this.latest = null
    this.resolved = null
  }
}

/**
 * Per-query bounded read-only Store for HashtreeNostrEventReader.
 * Reads blocks through the shared cache -> 1-hop P2P -> Blossom -> bounded htl=2 path,
 * enforcing strict per-query block & byte budgets so an index tree can never flood bandwidth.
 */
function createBoundedIndexStore(signal?: AbortSignal): Store {
  let blocksLeft = MAX_INDEX_BLOCKS_PER_QUERY
  let bytesLeft = MAX_INDEX_BYTES_PER_QUERY
  const cache = getSharedBlockCache()
  const fetchBlock = indexBlockReaderOverride ?? remoteBlock
  const inflight = new Map<string, Promise<Uint8Array | null>>()

  return {
    async get(hash: Hash): Promise<Uint8Array | null> {
      if (signal?.aborted) return null
      const key = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')
      let pending = inflight.get(key)
      if (!pending) {
        if (--blocksLeft < 0 || bytesLeft <= 0) return null
        const limit = Math.min(MAX_CACHE_BLOCK_BYTES, bytesLeft)
        const reqSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(4500)])
          : AbortSignal.timeout(4500)
        pending = fetchBlock(hash, limit, reqSignal)
          .then((bytes) => {
            bytesLeft = Math.max(0, bytesLeft - bytes.byteLength)
            return bytes
          })
          .catch(() => null)
        inflight.set(key, pending)
      }
      return pending
    },
    has(hash: Hash): Promise<boolean> {
      return cache.has(hash)
    },
    async put(): Promise<boolean> {
      return false
    },
    async delete(): Promise<boolean> {
      return false
    },
  }
}

function createHashtreeIndexSource(rt: () => NostrRuntime, resolver: IndexRootResolver): RuntimeSource {
  return {
    id: HASHTREE_INDEX_SOURCE_ID,
    durable: true,
    supports(filters) {
      if (indexEnabledOverride === false) return false
      return filters.some((f) => isIndexableNostrFilter(f as Filter))
    },
    async query(filters, options = {}) {
      if (indexEnabledOverride === false) return { events: [], complete: false }
      const supported = filters.filter((f) => isIndexableNostrFilter(f as Filter))
      if (!supported.length) return { events: [], complete: true }

      const entries = await resolver.snapshot(rt(), options.signal)
      if (!entries.length) return { events: [], complete: false }

      const { HashtreeNostrEventReader } = await import('@hashtree/nostr-pubsub')
      const reader = new HashtreeNostrEventReader({
        sourceId: HASHTREE_INDEX_SOURCE_ID,
        roots: entries,
        store: createBoundedIndexStore(options.signal),
        maxConcurrentPartitions: 2,
      })
      const limit = Math.min(options.limit ?? 64, 120)
      const report = await reader.query(supported, { ...options, limit })
      return {
        events: report.events,
        complete: report.complete && report.partitions.length > 0,
      }
    },
  }
}

export function getNostrRuntime(): NostrRuntime {
  if (runtime) return runtime
  const resolver = new IndexRootResolver(indexAuthorOverride ?? HASHTREE_INDEX_ARCHIVE_AUTHOR)
  rootResolver = resolver
  let created!: NostrRuntime
  const indexSource = createHashtreeIndexSource(() => created, resolver)
  const sources: RuntimeSource[] = [indexSource]
  if (p2pSource) sources.push(p2pSource)

  created = createNostrRuntime({
    relays: [...directoryRelays],
    store: new MemoryEventStore(1024, 32),
    sources,
    ...(customWebSocket ? { websocketImplementation: customWebSocket } : {}),
    maxSubscriptions: 64,
    maxSeenEventsPerSubscription: 1024,
    batchWindowMs: 0,
    maxFiltersPerBatch: 8,
    historyTimeoutMs: 4500,
    publishTimeoutMs: 5000,
    transientIdleTimeoutMs: 15_000,
    onError: () => {
      /* Network/peer errors are surfaced via query completion or ignored gracefully. */
    },
  })
  runtime = created
  rootWatcherCleanup = () => resolver.close()
  return created
}

function attachP2PRootListener(source: RuntimeSource): void {
  p2pRootSubCleanup?.()
  p2pRootSubCleanup = null
  if (!source.subscribe) return
  const author = indexAuthorOverride ?? HASHTREE_INDEX_ARCHIVE_AUTHOR
  let closed = false
  let handle: { close(): void } | undefined
  void Promise.resolve(
    source.subscribe(
      [{ kinds: [...HASHTREE_INDEX_ROOT_KINDS], authors: [author], '#d': [HASHTREE_INDEX_NAME] }],
      (record) => {
        if (closed) return
        const peerHint = extractFipsPeerHint(record.source)
        if (rootResolver) {
          rootResolver.ingest(record.event, peerHint)
        } else if (peerHint && isIndexRootCandidate(record.event, author)) {
          p2pPeerHintObserver?.(peerHint)
        }
      },
    ),
  )
    .then((sub) => {
      if (closed) sub.close()
      else handle = sub
    })
    .catch(() => {})
  p2pRootSubCleanup = () => {
    closed = true
    handle?.close()
    handle = undefined
  }
}

function createScopedRuntime(relays: readonly string[], includeIndex: boolean): NostrRuntime {
  const sources: RuntimeSource[] = []
  let scoped!: NostrRuntime
  if (includeIndex) {
    const resolver = rootResolver ?? new IndexRootResolver(indexAuthorOverride ?? HASHTREE_INDEX_ARCHIVE_AUTHOR)
    sources.push(createHashtreeIndexSource(() => runtime ?? scoped, resolver))
  }
  if (p2pSource) sources.push(p2pSource)
  scoped = createNostrRuntime({
    relays: [...relays],
    store: new MemoryEventStore(256, 16),
    sources,
    ...(customWebSocket ? { websocketImplementation: customWebSocket } : {}),
    maxSubscriptions: 16,
    maxSeenEventsPerSubscription: 512,
    batchWindowMs: 0,
    maxFiltersPerBatch: 8,
    historyTimeoutMs: 4500,
    publishTimeoutMs: 5000,
    transientIdleTimeoutMs: 0,
    onError: () => {},
  })
  scopedRuntimes.add(scoped)
  return scoped
}

function closeScopedRuntime(scoped: NostrRuntime): void {
  scopedRuntimes.delete(scoped)
  void scoped.close().catch(() => {})
}

export interface AttachP2PNostrSourceOptions {
  observePeerHint?: (peerId: string | undefined) => void
}

export function attachP2PNostrSource(
  source: RuntimeSource,
  options?: AttachP2PNostrSourceOptions,
): void {
  p2pSource = source
  p2pPeerHintObserver = options?.observePeerHint ?? null
  attachP2PRootListener(source)
  if (runtime) {
    runtime.addSource(source)
  }
  for (const scoped of scopedRuntimes) {
    scoped.addSource(source)
  }
}

export function detachP2PNostrSource(): void {
  p2pRootSubCleanup?.()
  p2pRootSubCleanup = null
  p2pPeerHintObserver = null
  const prevId = p2pSource?.id ?? P2P_NOSTR_SOURCE_ID
  p2pSource = null
  if (runtime) {
    runtime.removeSource(prevId)
  }
  for (const scoped of scopedRuntimes) {
    scoped.removeSource(prevId)
  }
}

export interface QueryPublicNostrOptions {
  signal?: AbortSignal
  timeoutMs?: number
  relays?: readonly string[]
  includeIndex?: boolean
  includeP2P?: boolean
  cache?: 'cache-first' | 'network-only' | 'cache-only'
  beforeParse?: RuntimeBeforeParse
  beforeVerify?: RuntimeBeforeVerify
  limit?: number
  maxEvents?: number
  settle?: { sources?: number; graceMs?: number; ids?: boolean }
  onEvent?: (event: Event, info: RuntimeEventInfo) => void
}

export interface QueryPublicNostrResult {
  events: Event[]
  settled: boolean
  complete: boolean
}

function buildSourceList(
  filters: readonly Filter[],
  options: { relays?: readonly string[]; includeIndex?: boolean; includeP2P?: boolean },
): string[] {
  const useDefaultRelays = isDefaultRelays(options.relays)
  const wantP2P = options.includeP2P !== false
  const wantIndex =
    options.includeIndex ?? (useDefaultRelays && filters.some((f) => isIndexableNostrFilter(f)))
  const sources: string[] = []
  if (wantP2P) sources.push(P2P_NOSTR_SOURCE_ID)
  if (wantIndex) sources.push(HASHTREE_INDEX_SOURCE_ID)
  return sources
}

/**
 * Query signed public Nostr events across local cache, P2P nostr-pubsub,
 * the Hashtree Nostr event index (@hashtree/nostr-pubsub), and fixed relays.
 */
export async function queryPublicNostr(
  filters: readonly Filter[],
  options: QueryPublicNostrOptions = {},
): Promise<QueryPublicNostrResult> {
  options.signal?.throwIfAborted()
  if (!filters.length) return { events: [], settled: true, complete: true }

  const useDefaultRelays = isDefaultRelays(options.relays)
  const sources = buildSourceList(filters, options)
  const scoped = useDefaultRelays
    ? null
    : createScopedRuntime(options.relays!, sources.includes(HASHTREE_INDEX_SOURCE_ID))
  const rt = scoped ?? getNostrRuntime()
  const timeoutMs = options.timeoutMs ?? 4500
  const deadline = Date.now() + timeoutMs
  const maxEvents = options.maxEvents ?? 256
  const collected = new Map<string, Event>()

  const innerAbort = new AbortController()
  const onOuterAbort = () => {
    if (!innerAbort.signal.aborted) innerAbort.abort(options.signal?.reason)
  }
  options.signal?.addEventListener('abort', onOuterAbort, { once: true })

  let receivedNonCached = false
  try {
    const result = await rt.query(filters as NostrFilter[], {
      signal: innerAbort.signal,
      deadline,
      cache: options.cache ?? 'cache-first',
      isolated: true,
      sources,
      limit: options.limit,
      beforeParse: options.beforeParse,
      beforeVerify: options.beforeVerify,
      settle: options.settle,
      onEvent: (event, info) => {
        if (!info.cached) receivedNonCached = true
        if (!collected.has(event.id) && collected.size < maxEvents) {
          collected.set(event.id, event as Event)
          options.onEvent?.(event as Event, info)
          if (collected.size >= maxEvents && !innerAbort.signal.aborted) {
            innerAbort.abort('max-events')
          }
        }
      },
    })
    for (const ev of result.events) {
      if (!collected.has(ev.id) && collected.size < maxEvents) {
        collected.set(ev.id, ev as Event)
      }
    }
    const anySourceCompleted = result.sources.some((s) => s.complete)
    const settled = anySourceCompleted || receivedNonCached || result.complete
    return {
      events: [...collected.values()],
      settled,
      complete: result.complete,
    }
  } catch (err) {
    if (options.signal?.aborted) throw err
    if (innerAbort.signal.reason === 'max-events') {
      return { events: [...collected.values()], settled: true, complete: false }
    }
    throw err
  } finally {
    options.signal?.removeEventListener('abort', onOuterAbort)
    if (scoped) closeScopedRuntime(scoped)
  }
}

export interface SubscribePublicNostrOptions {
  relays?: readonly string[]
  includeIndex?: boolean
  includeP2P?: boolean
  cache?: 'cache-first' | 'network-only' | 'cache-only'
  beforeParse?: RuntimeBeforeParse
  beforeVerify?: RuntimeBeforeVerify
  deadline?: number
  settle?: { sources?: number; graceMs?: number; ids?: boolean }
}

export interface SubscribePublicNostrHandlers {
  onEvent: (event: Event, info: RuntimeEventInfo) => void
  onEose?: (status: { complete: boolean; anySourceCompleted: boolean }) => void
  onError?: (error: Error) => void
}

/**
 * Subscribe to live signed public Nostr events across fixed relays and P2P nostr-pubsub
 * (and optionally the Hashtree Nostr event index for durable kinds).
 */
export function subscribePublicNostr(
  filters: readonly Filter[],
  handlers: SubscribePublicNostrHandlers,
  options: SubscribePublicNostrOptions = {},
): { close: () => void } {
  if (!filters.length) return { close() {} }
  const useDefaultRelays = isDefaultRelays(options.relays)
  const sources = buildSourceList(filters, {
    relays: options.relays,
    includeP2P: options.includeP2P,
    includeIndex: options.includeIndex ?? false,
  })
  const scoped = useDefaultRelays
    ? null
    : createScopedRuntime(options.relays!, sources.includes(HASHTREE_INDEX_SOURCE_ID))
  const rt = scoped ?? getNostrRuntime()
  const seen = new Set<string>()
  const sub = rt.subscribe(
    filters as NostrFilter[],
    {
      onEvent: (event, info) => {
        if (seen.has(event.id)) return
        seen.add(event.id)
        if (seen.size > 1024) seen.delete(seen.values().next().value!)
        handlers.onEvent(event as Event, info)
      },
      onEose: (completion) =>
        handlers.onEose?.({
          complete: completion.complete,
          anySourceCompleted: completion.sources.some((s) => s.complete),
        }),
      onError: handlers.onError,
    },
    {
      sources,
      cache: options.cache ?? 'cache-first',
      isolated: true,
      beforeParse: options.beforeParse,
      beforeVerify: options.beforeVerify,
      deadline: options.deadline,
      settle: options.settle,
    },
  )
  return {
    close() {
      sub.close()
      if (scoped) closeScopedRuntime(scoped)
    },
  }
}

export interface PublishPublicNostrOptions {
  relays?: readonly string[]
  includeP2P?: boolean
  timeoutMs?: number
}

export interface PublishPublicNostrResult {
  accepted: boolean
  relayAccepted: boolean
  p2pAccepted: boolean
}

/**
 * Publish a signed public Nostr event to relays AND connected P2P nostr-pubsub peers.
 * Strictly blocks private/ephemeral/oversized events from entering the public P2P feed.
 */
export async function publishPublicNostr(
  event: Event,
  options: PublishPublicNostrOptions = {},
): Promise<PublishPublicNostrResult> {
  if (!verifyEvent(event)) return { accepted: false, relayAccepted: false, p2pAccepted: false }
  const useDefaultRelays = isDefaultRelays(options.relays)
  const allowP2P = options.includeP2P !== false && isPublicP2PEvent(event)
  const sources = allowP2P ? [P2P_NOSTR_SOURCE_ID] : []
  const scoped = useDefaultRelays ? null : createScopedRuntime(options.relays!, false)
  const rt = scoped ?? getNostrRuntime()

  try {
    const result = await rt.publish(event as NostrEvent, {
      sources,
      requireAck: true,
      queue: false,
      localEcho: true,
    })
    const p2pAccepted = result.sources.some(
      (s) => s.id === P2P_NOSTR_SOURCE_ID && (s.accepted || s.queued),
    )
    const relayAccepted = result.remoteAccepted
    if (p2pAccepted && !relayAccepted) {
      await rt.ingest(event as NostrEvent, 'local-publish').catch(() => {})
    }
    if (p2pAccepted || relayAccepted) {
      rootResolver?.ingest(event as NostrEvent)
      if (scoped && runtime) {
        await runtime.ingest(event as NostrEvent, 'local-publish').catch(() => {})
      }
    }
    return {
      accepted: relayAccepted || p2pAccepted,
      relayAccepted,
      p2pAccepted,
    }
  } finally {
    if (scoped) closeScopedRuntime(scoped)
  }
}

/**
 * Seed a small, verified public event (e.g. a discovered game listing) into the local P2P feed
 * when idle so peers connecting without working relays can still discover it.
 * Strictly bounded in count and byte size; never sends private events or runs during gameplay.
 */
export function seedPublicEventToP2P(event: Event): void {
  if (!p2pSource?.publish) return
  if (!p2pActivity.getBudget().allowBackgroundWork) return
  if (seededIds.has(event.id) || seededIds.size >= MAX_SEEDED_EVENTS) return
  if (!isPublicP2PEvent(event)) return
  if (event.content.length > MAX_P2P_SEEDED_EVENT_BYTES) return
  if (!verifyEvent(event)) return

  seededIds.add(event.id)
  void p2pSource.publish(event as NostrEvent, localIndexSource('iris-games-seed')).catch(() => {
    seededIds.delete(event.id)
  })
}

export function useNostrWebSocketImplementation(impl?: typeof WebSocket): void {
  customWebSocket = impl
}

export function configureNostrBusForTests(options: {
  indexAuthor?: string
  indexEnabled?: boolean
  indexBlockReader?: (hash: Hash, limit: number, signal: AbortSignal) => Promise<Uint8Array>
}): void {
  indexAuthorOverride = options.indexAuthor
  indexEnabledOverride = options.indexEnabled
  indexBlockReaderOverride = options.indexBlockReader
}

export async function resetNostrBusForTests(): Promise<void> {
  p2pRootSubCleanup?.()
  p2pRootSubCleanup = null
  rootWatcherCleanup?.()
  rootWatcherCleanup = null
  rootResolver = null
  seededIds = new Set()
  const prev = runtime
  runtime = null
  const prevScoped = [...scopedRuntimes]
  scopedRuntimes.clear()
  p2pSource = null
  p2pPeerHintObserver = null
  indexAuthorOverride = undefined
  indexEnabledOverride = undefined
  indexBlockReaderOverride = undefined
  await Promise.allSettled([
    ...(prev ? [prev.close()] : []),
    ...prevScoped.map((s) => s.close()),
  ])
}
