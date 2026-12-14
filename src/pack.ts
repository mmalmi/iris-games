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

let p2pBlockFetcher: P2PBlockFetcher | null = null

export function registerP2PBlockFetcher(fetcher: P2PBlockFetcher | null): void {
  p2pBlockFetcher = fetcher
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

/**
 * Fetch a hash-verified Hashtree block by hash:
 * 1. Local bounded verified cache (RAM + IndexedDB LRU)
 * 2. 1-hop direct P2P peers (htl=0, snappy timeout)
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
  if (p2p) {
    const direct = await p2p(hash, limit, signal, {
      htl: 0,
      timeoutMs: DEFAULT_P2P_DIRECT_TIMEOUT_MS,
    }).catch(() => null)
    signal.throwIfAborted()
    if (direct && direct.byteLength > 0 && direct.byteLength <= limit) {
      onChunk?.(direct.byteLength)
      return direct
    }
  }

  const hex = toHex(hash)
  for (const server of getBlossomServers()) {
    for (const suffix of ['.bin', '']) {
      signal.throwIfAborted()
      try {
        const response = await fetch(server + '/' + hex + suffix, {
          redirect: 'error',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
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
