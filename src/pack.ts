import {
  BLOB_NO_RESULT,
  BlossomBlobRoute,
  blobData,
  hashEquals,
  sha256,
  toHex,
  type BlobRoute,
  type Hash,
  type Store,
} from '@hashtree/core'
import { BlockDownloadError } from './launch-error.ts'
import { BlobRouter } from '@hashtree/mesh'
import { getSharedBlockCache, MAX_CACHE_BLOCK_BYTES } from './block-cache.ts'
import {
  DEFAULT_P2P_DIRECT_TIMEOUT_MS,
  DEFAULT_P2P_FALLBACK_HTL,
  DEFAULT_P2P_FALLBACK_TIMEOUT_MS,
} from './p2p-policy.ts'

export type P2PBlockFetcher = (
  hash: Hash,
  limit: number,
  signal: AbortSignal,
  options?: { htl?: number; timeoutMs?: number },
) => Promise<Uint8Array | null>

let p2pBlockFetcher: P2PBlockFetcher | null = null
let sessionBlockFetcher: P2PBlockFetcher | null = null

export const DEFAULT_BLOSSOM_SERVERS = ['https://cdn.iris.to', 'https://blossom.primal.net'] as const

let blossomServersOverride: readonly string[] | undefined

function normalizeBlossomUrls(values: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    const trimmed = raw.trim().replace(/\/+$/, '')
    if (!trimmed) continue
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue
      const normalized = parsed.toString().replace(/\/+$/, '')
      if (!seen.has(normalized)) {
        seen.add(normalized)
        out.push(normalized)
      }
    } catch {
      /* Ignore malformed server entries. */
    }
  }
  return out
}

/**
 * Resolve configured Blossom mirrors:
 * - Unset (`undefined` / `null`): use public defaults (`cdn.iris.to`, `blossom.primal.net`).
 * - Explicitly empty (`""` or whitespace): return `[]` (Blossom-free P2P mode).
 * - Comma-separated URLs: return normalized HTTP(S) mirror URLs.
 */
export function resolveBlossomServers(raw?: string | null): string[] {
  if (raw === undefined || raw === null) return [...DEFAULT_BLOSSOM_SERVERS]
  const trimmed = raw.trim()
  if (!trimmed) return []
  return normalizeBlossomUrls(trimmed.split(','))
}

export function getBlossomServers(): string[] {
  if (blossomServersOverride !== undefined) return [...blossomServersOverride]
  const envRaw = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_BLOSSOM_SERVERS
  return resolveBlossomServers(envRaw)
}

// A block of a large file has 2 MiB. On a slow line that takes a while, so a server is given up only
// when nothing arrives any more, and the whole read has a generous limit.
const BLOSSOM_STALL_MS = 8_000
const REMOTE_ROUTER_TIMEOUT_MS = 60_000

const remoteRouter = new BlobRouter([], {
  id: 'iris-games-remote',
  requestTimeoutMs: REMOTE_ROUTER_TIMEOUT_MS,
  maxRoutes: 16,
  maxRouteAttempts: 16,
  maxInFlight: 2,
  hedgeDelayMs: 75,
  initialCooldownMs: 500,
  maxCooldownMs: 10_000,
})

let routerConfigured = false
let configuredServerKey = ''
let configuredFetcher: P2PBlockFetcher | null = null
let configuredSessionFetcher: P2PBlockFetcher | null = null
let cachedBlossomRoutes = new Map<string, BlossomBlobRoute>()
const MAX_SCOPED_ROUTERS = 8
const scopedRouters = new Map<string, BlobRouter>()

// Retain the CDN result only while that block is in flight.
const pendingReads = new Map<string, { readers: number; cdnStatus?: number }>()

// Neighbouring map tiles lie in the same 2 MiB block and are read at once. All who want a block at the same time
// share one download, which ends early only when none of them waits any more.
interface SharedRead {
  readers: number
  several: boolean
  loaded: number
  listeners: Set<(bytes: number) => void>
  stop: AbortController
  data: Promise<Uint8Array>
}
const sharedReads = new Map<string, SharedRead>()

/** Fetch that fails once no data has arrived for `stallMs`, however long the whole answer takes. */
export function fetchUntilStalled(fetchImpl: typeof fetch, stallMs = BLOSSOM_STALL_MS): typeof fetch {
  return async (input, init) => {
    const stalled = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const listen = () => {
      clearTimeout(timer)
      timer = setTimeout(() => stalled.abort(new DOMException('No data arrived', 'TimeoutError')), stallMs)
    }
    listen()
    const signal = init?.signal ? AbortSignal.any([init.signal, stalled.signal]) : stalled.signal
    let response: Response
    try {
      response = await fetchImpl(input, { ...init, signal })
    } finally {
      clearTimeout(timer)
    }
    if (!response.ok || !response.body) return response
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        start: listen,
        transform(chunk, controller) {
          listen()
          controller.enqueue(chunk)
        },
        flush: () => clearTimeout(timer),
      }),
    )
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  }
}

// A suffix-less fallback can fail without an HTTP response. Preserve the actual .bin result.
const fetchBlock = fetchUntilStalled((input, init) => fetch(input, init))
const fetchCdnBlock: typeof fetch = async (input, init) => {
  const response = await fetchBlock(input, init)
  const hash = typeof input === 'string' && /\/([a-f0-9]{64})\.bin$/.exec(input)?.[1]
  const pending = hash && pendingReads.get(hash)
  if (pending) pending.cdnStatus = response.ok ? undefined : response.status
  return response
}

function blossomRoute(server: string) {
  return new BlossomBlobRoute(server, {
    tier: 0,
    timeoutMs: REMOTE_ROUTER_TIMEOUT_MS,
    fetch: server === 'https://cdn.iris.to' ? fetchCdnBlock : fetchBlock,
    // Browsers remember a 404 for hours, also from before a block was uploaded.
    retry404Reload: true,
  })
}

function buildRoutesForServers(servers: readonly string[]): BlobRoute[] {
  const routes: BlobRoute[] = []
  const fetcher = p2pBlockFetcher
  if (fetcher) {
    routes.push(makeP2PRoute('p2p-direct', fetcher, 0, DEFAULT_P2P_DIRECT_TIMEOUT_MS, 0))
  }

  for (const server of servers) {
    let route = cachedBlossomRoutes.get(server)
    if (!route) {
      route = blossomRoute(server)
      cachedBlossomRoutes.set(server, route)
    }
    routes.push(route)
  }

  if (fetcher) {
    routes.push(
      makeP2PRoute('p2p-fallback', fetcher, DEFAULT_P2P_FALLBACK_HTL, DEFAULT_P2P_FALLBACK_TIMEOUT_MS, 1),
    )
  }
  // Players of the session hold what no server has. For everything else, leave their lines to the game.
  if (sessionBlockFetcher) {
    routes.push(makeP2PRoute('session', sessionBlockFetcher, 1, REMOTE_ROUTER_TIMEOUT_MS, 1))
  }

  return routes
}

function makeP2PRoute(
  id: string,
  fetcher: P2PBlockFetcher,
  htl: number,
  timeoutMs: number,
  tier: number,
): BlobRoute {
  return {
    id,
    groupId: tier === 0 ? 'p2p' : id,
    tier,
    async read(request, context) {
      const limit = context?.maxBytes ?? MAX_CACHE_BLOCK_BYTES
      const signal = context?.signal ?? new AbortController().signal
      const data = await fetcher(request.hash, limit, signal, { htl, timeoutMs })
      if (!data || data.byteLength <= 0 || data.byteLength > limit) {
        return BLOB_NO_RESULT
      }
      return blobData(data)
    },
  }
}

function syncRemoteRouter(resetLearned = false): void {
  const servers = getBlossomServers()
  const serverKey = servers.join('\0')
  if (
    !resetLearned &&
    routerConfigured &&
    serverKey === configuredServerKey &&
    p2pBlockFetcher === configuredFetcher &&
    sessionBlockFetcher === configuredSessionFetcher
  ) {
    return
  }
  if (resetLearned) {
    cachedBlossomRoutes = new Map()
    scopedRouters.clear()
  }

  const nextBlossom = new Map<string, BlossomBlobRoute>()
  for (const server of servers) {
    const existing = cachedBlossomRoutes.get(server)
    const route = existing ?? blossomRoute(server)
    nextBlossom.set(server, route)
  }
  cachedBlossomRoutes = nextBlossom

  remoteRouter.setRoutes(buildRoutesForServers(servers))
  scopedRouters.clear()
  routerConfigured = true
  configuredServerKey = serverKey
  configuredFetcher = p2pBlockFetcher
  configuredSessionFetcher = sessionBlockFetcher
}

function getScopedRouter(extraBlossomServers?: readonly string[]): BlobRouter {
  syncRemoteRouter()
  if (!extraBlossomServers || extraBlossomServers.length === 0) {
    return remoteRouter
  }
  const baseServers = getBlossomServers()
  const merged = normalizeBlossomUrls([...baseServers, ...extraBlossomServers])
  if (merged.length === baseServers.length) {
    return remoteRouter
  }
  const key = merged.join('\0')
  const existing = scopedRouters.get(key)
  if (existing) {
    scopedRouters.delete(key)
    scopedRouters.set(key, existing)
    return existing
  }
  const router = new BlobRouter(buildRoutesForServers(merged), {
    id: 'iris-games-scoped',
    requestTimeoutMs: REMOTE_ROUTER_TIMEOUT_MS,
    maxRoutes: 20,
    maxRouteAttempts: 20,
    maxInFlight: 2,
    hedgeDelayMs: 75,
    initialCooldownMs: 500,
    maxCooldownMs: 10_000,
  })
  if (scopedRouters.size >= MAX_SCOPED_ROUTERS) {
    const oldest = scopedRouters.keys().next().value
    if (oldest !== undefined) scopedRouters.delete(oldest)
  }
  scopedRouters.set(key, router)
  return router
}

export function registerP2PBlockFetcher(fetcher: P2PBlockFetcher | null): void {
  p2pBlockFetcher = fetcher
  syncRemoteRouter(true)
}

/** Blocks from the players of the current session. Returns how to take the source away again. */
export function registerSessionBlockFetcher(fetcher: P2PBlockFetcher): () => void {
  sessionBlockFetcher = fetcher
  return () => {
    if (sessionBlockFetcher === fetcher) sessionBlockFetcher = null
  }
}

/** Explicitly override Blossom mirror URLs (pass `[]` for Blossom-free mode, `undefined` to restore defaults/env). */
export function setBlossomServersOverride(servers: readonly string[] | undefined): void {
  blossomServersOverride = servers === undefined ? undefined : normalizeBlossomUrls(servers)
  syncRemoteRouter(true)
}

// Game packages use bounded, hash-verified remote blocks.
export async function checkedBlock(
  response: Response,
  hash: Hash,
  limit: number,
  onChunk?: (bytes: number) => void,
) {
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw Error('Missing block')
  }
  const reader = response.body.getReader()
  const buffer = new Uint8Array(limit)
  let length = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value.length > limit - length) throw Error('Oversized block')
      buffer.set(value, length)
      length += value.length
      onChunk?.(value.length)
    }
  } finally {
    await reader.cancel()
  }
  const data = buffer.subarray(0, length)
  if (!hashEquals(await sha256(data), hash)) throw Error('Block failed verification')
  return data
}

/**
 * Fetch a hash-verified Hashtree block by hash:
 * 1. Local bounded verified cache (RAM + IndexedDB LRU)
 * 2. Adaptive `@hashtree/mesh` `BlobRouter` over tier-0 sources (1-hop P2P + Blossom mirrors via
 *    `@hashtree/core` `BlossomBlobRoute`) with ETB-v3 source ranking and adaptive hedging
 * 3. Tier-1 bounded P2P fallback (`htl=2`) and the players of the current session, strictly after all
 *    tier-0 sources finish without data
 */
export interface RemoteBlockOptions {
  /** Scoped read-only author BUD-03 Blossom servers for this fetch only (never persisted globally). */
  extraBlossomServers?: readonly string[]
}

function formatDownloadFailure(extraBlossomServers?: readonly string[]): string {
  const tried = normalizeBlossomUrls([...getBlossomServers(), ...(extraBlossomServers ?? [])])
  if (tried.length === 0) return 'Game download failed.'
  const hosts = tried.map((url) => {
    try {
      return new URL(url).host
    } catch {
      return url.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
    }
  })
  return `Game download failed (Blossom servers tried: ${hosts.join(', ')}).`
}

export async function remoteBlock(
  hash: Uint8Array,
  limit: number,
  signal: AbortSignal,
  onChunk?: (bytes: number) => void,
  options?: RemoteBlockOptions,
) {
  signal.throwIfAborted()
  const cache = getSharedBlockCache()
  try {
    const cached = await cache.get(hash)
    if (cached && cached.byteLength > 0 && cached.byteLength <= limit) {
      onChunk?.(cached.byteLength)
      return cached
    }
  } catch {
    /* Cache read is best-effort. */
  }

  signal.throwIfAborted()
  const id = [toHex(hash), limit, ...(options?.extraBlossomServers ?? [])].join(' ')
  let read = sharedReads.get(id)
  if (read) read.several = true
  else {
    const listeners = new Set<(bytes: number) => void>()
    const stop = new AbortController()
    const started: SharedRead = {
      readers: 0,
      several: false,
      loaded: 0,
      listeners,
      stop,
      data: download(hash, limit, stop.signal, (bytes) => {
        started.loaded += bytes
        for (const heard of listeners) heard(bytes)
      }, options).finally(() => {
        if (sharedReads.get(id) === started) sharedReads.delete(id)
      }),
    }
    // Whoever leaves early no longer hears how it ends.
    started.data.catch(() => {})
    sharedReads.set(id, (read = started))
  }
  const shared = read
  shared.readers++
  if (onChunk) {
    if (shared.loaded > 0) onChunk(shared.loaded)
    shared.listeners.add(onChunk)
  }
  let leave: (() => void) | undefined
  try {
    const left = new Promise<never>((_, reject) => {
      leave = () => reject(signal.reason)
      signal.addEventListener('abort', leave, { once: true })
    })
    const data = await Promise.race([shared.data, left])
    // A reader may hand its bytes on to a worker, which takes them away from here.
    return shared.several ? data.slice() : data
  } finally {
    if (leave) signal.removeEventListener('abort', leave)
    if (onChunk) shared.listeners.delete(onChunk)
    if (--shared.readers === 0) {
      if (sharedReads.get(id) === shared) sharedReads.delete(id)
      shared.stop.abort(new DOMException('Nobody waits for this block', 'AbortError'))
    }
  }
}

async function download(
  hash: Uint8Array,
  limit: number,
  signal: AbortSignal,
  onChunk: (bytes: number) => void,
  options?: RemoteBlockOptions,
): Promise<Uint8Array> {
  const router = getScopedRouter(options?.extraBlossomServers)

  const key = toHex(hash)
  const pending = pendingReads.get(key) ?? { readers: 0 }
  pending.readers++
  pendingReads.set(key, pending)
  let result: { data: Uint8Array; routeId: string } | null = null
  try {
    result = await router.getDetailed(hash as Hash, {
      maxBytes: limit,
      expectedBytes: Math.min(limit, MAX_CACHE_BLOCK_BYTES),
      onChunk,
      context: {
        signal,
        deadlineMs: Date.now() + REMOTE_ROUTER_TIMEOUT_MS,
        attemptBudget: 20,
      },
    })
  } catch {
    signal.throwIfAborted()
  } finally {
    if (--pending.readers === 0) pendingReads.delete(key)
  }

  signal.throwIfAborted()
  if (result && result.data.byteLength > 0 && result.data.byteLength <= limit) {
    if (result.data.byteLength <= MAX_CACHE_BLOCK_BYTES) {
      void getSharedBlockCache().putVerified(hash, result.data).catch(() => {})
    }
    return result.data
  }

  throw new BlockDownloadError(formatDownloadFailure(options?.extraBlossomServers), key, pending.cdnStatus)
}

/** Read-only Store adapter checking local cache and direct 1-hop P2P peers (without Blossom HTTP). */
export function createP2POnlyReadStore(maxBlockBytes = MAX_CACHE_BLOCK_BYTES): Store {
  const cache = getSharedBlockCache()
  return {
    async get(hash: Hash): Promise<Uint8Array | null> {
      try {
        const cached = await cache.get(hash)
        if (cached && cached.byteLength > 0 && cached.byteLength <= maxBlockBytes) return cached
      } catch {
        /* Cache read is best-effort. */
      }
      const p2p = p2pBlockFetcher
      if (!p2p) return null
      try {
        return await p2p(hash, maxBlockBytes, AbortSignal.timeout(DEFAULT_P2P_DIRECT_TIMEOUT_MS), {
          htl: 0,
          timeoutMs: DEFAULT_P2P_DIRECT_TIMEOUT_MS,
        })
      } catch {
        return null
      }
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
