import {
  BLOB_NO_RESULT,
  BlossomBlobRoute,
  blobData,
  toHex,
  type BlobRoute,
  type Hash,
  type Store,
} from '@hashtree/core'
import { BlobRouter, RoutedStore } from '@hashtree/mesh'
import { BlockDownloadError } from './launch-error.ts'
import { getSharedBlockCache, MAX_CACHE_BLOCK_BYTES, type BoundedBlockStore } from './block-cache.ts'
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
const MAX_CDN_STATUS_ENTRIES = 64
const SESSION_PEER_RE = /^0[23][0-9a-f]{64}$/i
const MAX_OBSERVED_SESSION_PEERS = 8
const SESSION_PEER_TTL_MS = 10 * 60_000

const observedSessionPeers = new Map<string, number>()
let sessionPeerHintListener: ((peerId: string) => void) | null = null

/** Record a verified session FIPS peer (e.g. open session or invite host) as a candidate P2P source. */
export function observeSessionPeer(peerFull: string | undefined, options?: { hint?: boolean }): void {
  if (!peerFull) return
  const normalized = peerFull.trim().toLowerCase()
  if (!SESSION_PEER_RE.test(normalized)) return
  const now = Date.now()
  observedSessionPeers.delete(normalized)
  observedSessionPeers.set(normalized, now + SESSION_PEER_TTL_MS)
  for (const [peer, expiresAt] of observedSessionPeers) {
    if (expiresAt <= now || observedSessionPeers.size > MAX_OBSERVED_SESSION_PEERS) {
      observedSessionPeers.delete(peer)
    } else {
      break
    }
  }
  if (options?.hint) {
    sessionPeerHintListener?.(normalized)
  }
}

/** Active candidate session FIPS peers (most recently observed first). */
export function getObservedSessionPeers(now = Date.now()): string[] {
  const out: string[] = []
  for (const [peer, expiresAt] of observedSessionPeers) {
    if (expiresAt <= now) {
      observedSessionPeers.delete(peer)
    } else {
      out.push(peer)
    }
  }
  return out.reverse()
}

export function setSessionPeerHintListener(listener: ((peerId: string) => void) | null): void {
  sessionPeerHintListener = listener
}

export function clearObservedSessionPeersForTests(): void {
  observedSessionPeers.clear()
}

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
const cdnStatuses = new Map<string, number>()

let sharedRoutedStore: RoutedStore | undefined
let sharedRoutedPrimary: BoundedBlockStore | undefined

function recordCdnStatus(hash: string, status: number | undefined): void {
  cdnStatuses.delete(hash)
  if (status === undefined) return
  if (cdnStatuses.size >= MAX_CDN_STATUS_ENTRIES) {
    const oldest = cdnStatuses.keys().next().value
    if (oldest !== undefined) cdnStatuses.delete(oldest)
  }
  cdnStatuses.set(hash, status)
}

function blossomRoute(server: string): BlossomBlobRoute {
  return new BlossomBlobRoute(server, {
    tier: 0,
    timeoutMs: REMOTE_ROUTER_TIMEOUT_MS,
    stallTimeoutMs: BLOSSOM_STALL_MS,
    maxAttempts: 3,
    // Browsers remember a 404 for hours, also from before a block was uploaded.
    retry404Reload: true,
    logger:
      server === 'https://cdn.iris.to'
        ? (entry) => {
            if (entry.operation !== 'get') return
            if (entry.success) {
              recordCdnStatus(entry.hash, undefined)
              return
            }
            const code = entry.error && /^\d{3}$/.test(entry.error) ? Number(entry.error) : undefined
            if (code !== undefined) recordCdnStatus(entry.hash, code)
          }
        : undefined,
  })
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
    groupId: id,
    tier,
    async read(request, context) {
      const limit = context?.maxBytes ?? MAX_CACHE_BLOCK_BYTES
      const signal = context?.signal ?? new AbortController().signal
      if (signal.aborted) return BLOB_NO_RESULT
      const data = await fetcher(request.hash, limit, signal, { htl, timeoutMs })
      if (!data || data.byteLength <= 0 || data.byteLength > limit) {
        return BLOB_NO_RESULT
      }
      return blobData(data)
    },
  }
}

function buildRoutesForServers(servers: readonly string[]): BlobRoute[] {
  const routes: BlobRoute[] = []
  if (p2pBlockFetcher) {
    routes.push(
      makeP2PRoute('p2p', p2pBlockFetcher, DEFAULT_P2P_FALLBACK_HTL, DEFAULT_P2P_FALLBACK_TIMEOUT_MS, 0),
    )
  }

  for (const server of servers) {
    let route = cachedBlossomRoutes.get(server)
    if (!route) {
      route = blossomRoute(server)
      cachedBlossomRoutes.set(server, route)
    }
    routes.push(route)
  }

  // Players of the session hold what no server has. For everything else, leave their lines to the game.
  if (sessionBlockFetcher) {
    routes.push(makeP2PRoute('session', sessionBlockFetcher, 1, REMOTE_ROUTER_TIMEOUT_MS, 1))
  }

  return routes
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
    cdnStatuses.clear()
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

export function getScopedBlobRouter(extraBlossomServers?: readonly string[]): BlobRouter {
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
    id: `iris-games-scoped:${key}`,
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

/**
 * Shared Hashtree `RoutedStore` combining the local verified block cache with the adaptive
 * multi-adapter `BlobRouter` (FIPS P2P mesh + Blossom mirrors at default tier, plus active
 * session peers) with in-flight coalescing.
 */
export function getRoutedBlockStore(): RoutedStore {
  syncRemoteRouter()
  const primary = getSharedBlockCache()
  if (!sharedRoutedStore || sharedRoutedPrimary !== primary) {
    sharedRoutedPrimary = primary
    sharedRoutedStore = new RoutedStore({
      primary,
      router: remoteRouter,
      maxCacheBytes: MAX_CACHE_BLOCK_BYTES,
      requestTimeoutMs: REMOTE_ROUTER_TIMEOUT_MS,
      attemptBudget: 20,
    })
  }
  return sharedRoutedStore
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

/**
 * Fetch a hash-verified Hashtree block through the shared `RoutedStore`
 * (local verified cache -> 1-hop P2P + Blossom mirrors -> bounded `htl=2` P2P + session peers).
 */
export async function remoteBlock(
  hash: Uint8Array,
  limit: number,
  signal: AbortSignal,
  onChunk?: (bytes: number) => void,
  options?: RemoteBlockOptions,
): Promise<Uint8Array> {
  signal.throwIfAborted()
  const store = getRoutedBlockStore()
  const router = getScopedBlobRouter(options?.extraBlossomServers)
  const key = toHex(hash)
  const triedServers = normalizeBlossomUrls([...getBlossomServers(), ...(options?.extraBlossomServers ?? [])])

  let data: Uint8Array | null = null
  try {
    data = await store.read(hash as Hash, {
      signal,
      maxBytes: limit,
      expectedBytes: Math.min(limit, MAX_CACHE_BLOCK_BYTES),
      onChunk,
      router,
    })
  } catch {
    signal.throwIfAborted()
  }

  signal.throwIfAborted()
  if (data && data.byteLength > 0 && data.byteLength <= limit) {
    return data
  }

  const cdnStatus = triedServers.includes('https://cdn.iris.to') ? cdnStatuses.get(key) : undefined
  throw new BlockDownloadError(formatDownloadFailure(options?.extraBlossomServers), key, cdnStatus)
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
