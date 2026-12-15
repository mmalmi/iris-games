import { sha256, hashEquals, toHex, type Hash, type Store } from '@hashtree/core'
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

const P2P_HEDGE_DELAY_MS = 120
const P2P_MISS_STREAK_HEDGE_MS = 25
const P2P_MISS_STREAK_RESET_MS = 15_000

let p2pBlockFetcher: P2PBlockFetcher | null = null
let p2pConsecutiveMisses = 0
let p2pLastMissAt = 0

export function registerP2PBlockFetcher(fetcher: P2PBlockFetcher | null): void {
  p2pBlockFetcher = fetcher
  p2pConsecutiveMisses = 0
  p2pLastMissAt = 0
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

/** Explicitly override Blossom mirror URLs (pass `[]` for Blossom-free mode, `undefined` to restore defaults/env). */
export function setBlossomServersOverride(servers: readonly string[] | undefined): void {
  blossomServersOverride = servers === undefined ? undefined : normalizeBlossomUrls(servers)
}

export function getBlossomServers(): string[] {
  if (blossomServersOverride !== undefined) return [...blossomServersOverride]
  const envRaw = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_BLOSSOM_SERVERS
  return resolveBlossomServers(envRaw)
}

async function fetchFromBlossom(
  hash: Uint8Array,
  hex: string,
  limit: number,
  servers: readonly string[],
  cache: ReturnType<typeof getSharedBlockCache>,
  signal: AbortSignal,
  onChunk?: (bytes: number) => void,
): Promise<Uint8Array | null> {
  const perReqTimeoutMs = limit <= 64 * 1024 ? 3500 : 8000
  for (const server of servers) {
    for (const suffix of ['.bin', '']) {
      if (signal.aborted) return null
      try {
        const response = await fetch(server + '/' + hex + suffix, {
          redirect: 'error',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          signal: AbortSignal.any([signal, AbortSignal.timeout(perReqTimeoutMs)]),
        })
        if (response.status === 404 && suffix) {
          await response.body?.cancel()
          continue
        }
        const data = await checkedBlock(response, hash, limit, onChunk)
        if (data.byteLength <= MAX_CACHE_BLOCK_BYTES) {
          void cache.putVerified(hash, data).catch(() => {})
        }
        return data
      } catch {
        break
      }
    }
  }
  return null
}

function recordP2PMiss() {
  const now = Date.now()
  if (now - p2pLastMissAt > P2P_MISS_STREAK_RESET_MS) {
    p2pConsecutiveMisses = 1
  } else {
    p2pConsecutiveMisses++
  }
  p2pLastMissAt = now
}

function p2pHedgeDelayMs(): number {
  if (p2pConsecutiveMisses >= 2 && Date.now() - p2pLastMissAt <= P2P_MISS_STREAK_RESET_MS) {
    return P2P_MISS_STREAK_HEDGE_MS
  }
  return P2P_HEDGE_DELAY_MS
}

/**
 * Fetch a hash-verified Hashtree block by hash:
 * 1. Local bounded verified cache (RAM + IndexedDB LRU)
 * 2. 1-hop direct P2P peers (htl=0), hedged in parallel with Blossom/CDN mirrors after a brief head-start
 *    so slow/cold P2P peers never stall multi-hop tree discovery
 * 3. Fixed Blossom/CDN mirrors (caching verified blocks for future local-only P2P sharing)
 * 4. Optional bounded P2P fallback (htl=2) strictly when all Blossom/CDN mirrors fail
 */
export async function remoteBlock(
  hash: Uint8Array,
  limit: number,
  signal: AbortSignal,
  onChunk?: (bytes: number) => void,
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
  const p2p = p2pBlockFetcher
  const servers = getBlossomServers()
  const hex = toHex(hash)

  if (p2p && servers.length > 0) {
    const p2pAbort = new AbortController()
    const httpAbort = new AbortController()
    const onAbort = () => {
      if (!p2pAbort.signal.aborted) p2pAbort.abort(signal.reason)
      if (!httpAbort.signal.aborted) httpAbort.abort(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })

    let hedgeTimer: ReturnType<typeof setTimeout> | undefined
    try {
      const p2pPromise = p2p(hash, limit, p2pAbort.signal, {
        htl: 0,
        timeoutMs: DEFAULT_P2P_DIRECT_TIMEOUT_MS,
      })
        .then((d) => (d && d.byteLength > 0 && d.byteLength <= limit ? d : null))
        .catch(() => null)

      const HEDGE = Symbol('hedge')
      const headStart = await Promise.race([
        p2pPromise,
        new Promise<typeof HEDGE>((resolve) => {
          hedgeTimer = setTimeout(() => resolve(HEDGE), p2pHedgeDelayMs())
        }),
      ])
      if (hedgeTimer !== undefined) {
        clearTimeout(hedgeTimer)
        hedgeTimer = undefined
      }
      signal.throwIfAborted()

      if (headStart !== HEDGE) {
        if (headStart) {
          p2pConsecutiveMisses = 0
          onChunk?.(headStart.byteLength)
          return headStart
        }
        recordP2PMiss()
        const httpData = await fetchFromBlossom(hash, hex, limit, servers, cache, httpAbort.signal, onChunk)
        signal.throwIfAborted()
        if (httpData) return httpData
      } else {
        let httpReported = 0
        const httpOnChunk = onChunk
          ? (delta: number) => {
              httpReported += delta
              onChunk(delta)
            }
          : undefined
        const httpPromise = fetchFromBlossom(hash, hex, limit, servers, cache, httpAbort.signal, httpOnChunk)
        const winner = await new Promise<{ source: 'p2p' | 'http'; data: Uint8Array } | null>((resolve) => {
          let settled = false
          let remaining = 2
          const finish = (res: { source: 'p2p' | 'http'; data: Uint8Array } | null) => {
            if (settled) return
            settled = true
            resolve(res)
          }
          void p2pPromise.then((data) => {
            if (data) finish({ source: 'p2p', data })
            else if (--remaining === 0) finish(null)
          })
          void httpPromise.then((data) => {
            if (data) finish({ source: 'http', data })
            else if (--remaining === 0) finish(null)
          })
        })
        signal.throwIfAborted()
        if (winner) {
          if (winner.source === 'p2p') {
            if (!httpAbort.signal.aborted) httpAbort.abort('p2p-won')
            p2pConsecutiveMisses = 0
            const rem = winner.data.byteLength - httpReported
            if (rem > 0) onChunk?.(rem)
          } else {
            if (!p2pAbort.signal.aborted) p2pAbort.abort('http-won')
            recordP2PMiss()
          }
          return winner.data
        }
        recordP2PMiss()
      }
    } finally {
      if (hedgeTimer !== undefined) clearTimeout(hedgeTimer)
      signal.removeEventListener('abort', onAbort)
    }
  } else {
    if (p2p) {
      const direct = await p2p(hash, limit, signal, {
        htl: 0,
        timeoutMs: DEFAULT_P2P_DIRECT_TIMEOUT_MS,
      }).catch(() => null)
      signal.throwIfAborted()
      if (direct && direct.byteLength > 0 && direct.byteLength <= limit) {
        p2pConsecutiveMisses = 0
        onChunk?.(direct.byteLength)
        return direct
      }
      recordP2PMiss()
    }
    if (servers.length > 0) {
      const httpData = await fetchFromBlossom(hash, hex, limit, servers, cache, signal, onChunk)
      signal.throwIfAborted()
      if (httpData) return httpData
    }
  }

  // Last-resort bounded multihop query only when all Blossom mirrors failed,
  // letting upstream htree daemons forward without browser tabs acting as transit relays.
  signal.throwIfAborted()
  if (p2p) {
    const fallback = await p2p(hash, limit, signal, {
      htl: DEFAULT_P2P_FALLBACK_HTL,
      timeoutMs: DEFAULT_P2P_FALLBACK_TIMEOUT_MS,
    }).catch(() => null)
    signal.throwIfAborted()
    if (fallback && fallback.byteLength > 0 && fallback.byteLength <= limit) {
      onChunk?.(fallback.byteLength)
      return fallback
    }
  }

  throw Error('Game download failed.')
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
