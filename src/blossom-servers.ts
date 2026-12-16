import {
  BLOSSOM_SERVER_LIST_KIND,
  isNewerReplaceableEvent,
  mergeBlossomServersWithAuthorReadServers,
  parseAuthorBlossomServerListEvent,
  type BlossomServerConfigLike,
} from '@hashtree/nostr'
import { verifyEvent, type Event } from 'nostr-tools/pure'
import { queryPublicNostr } from './nostr-bus.ts'
import { isHexPubkey } from './publisher-trust.ts'

const SETTINGS_STORAGE_KEY = 'iris-games.settings.v1'
const CACHE_MAX_ENTRIES = 64
const CACHE_FRESH_MS = 5 * 60 * 1000
const DEFAULT_LOOKUP_TIMEOUT_MS = 1800
const DEFAULT_COLD_HEAD_START_MS = 350

export interface BlossomServerEntry extends BlossomServerConfigLike {
  url: string
  read?: boolean
  write?: boolean
}

interface CachedBlossomList {
  createdAt: number
  id: string
  servers: string[]
  checkedAt: number
}

const cache = new Map<string, CachedBlossomList>()
const inFlightRevalidations = new Map<string, Promise<string[]>>()

let discoverOverride: boolean | undefined
let allowLoopbackOverride = false
let customQueryFn:
  | ((pubkey: string, signal?: AbortSignal) => Promise<readonly Event[]>)
  | undefined

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

/**
 * Whether BUD-03 kind 10063 Blossom server discovery is enabled (defaults to true;
 * opt-out via `discoverBlossomServers: false` in `iris-games.settings.v1`).
 */
export function getDiscoverNostrBlossomServers(): boolean {
  if (discoverOverride !== undefined) return discoverOverride
  try {
    const raw = globalThis.localStorage?.getItem(SETTINGS_STORAGE_KEY)
    if (!raw || raw.length > 4096) return true
    const parsed = JSON.parse(raw) as { discoverBlossomServers?: unknown }
    return typeof parsed?.discoverBlossomServers === 'boolean' ? parsed.discoverBlossomServers : true
  } catch {
    return true
  }
}

export function setDiscoverNostrBlossomServers(enabled: boolean): void {
  discoverOverride = enabled
  try {
    const raw = globalThis.localStorage?.getItem(SETTINGS_STORAGE_KEY)
    const parsed =
      raw && raw.length <= 4096
        ? (JSON.parse(raw) as Record<string, unknown>)
        : {}
    const next = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    next.discoverBlossomServers = enabled
    globalThis.localStorage?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next))
  } catch {
    /* Storage optional. */
  }
}

export function resetBlossomServerDiscoveryForTest(options?: {
  discover?: boolean
  allowLoopbackHttp?: boolean
  queryFn?: (pubkey: string, signal?: AbortSignal) => Promise<readonly Event[]>
}): void {
  cache.clear()
  inFlightRevalidations.clear()
  discoverOverride = options?.discover
  allowLoopbackOverride = options?.allowLoopbackHttp === true
  customQueryFn = options?.queryFn
}

function setCachedEntry(pubkey: string, entry: CachedBlossomList): void {
  if (cache.has(pubkey)) {
    cache.delete(pubkey)
  } else if (cache.size >= CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(pubkey, entry)
}

/**
 * Ingest a verified BUD-03 kind 10063 event into the bounded in-memory replaceable cache.
 * Newer replaceable events (including lists that remove servers or are empty) replace older ones.
 */
export function ingestBlossomServerListEvent(event: Event): string[] | null {
  if (!event || event.kind !== BLOSSOM_SERVER_LIST_KIND || !isHexPubkey(event.pubkey)) return null
  const pubkey = event.pubkey.toLowerCase()
  const existing = cache.get(pubkey)
  if (!isNewerReplaceableEvent(event, existing)) {
    if (existing) {
      setCachedEntry(pubkey, { ...existing, checkedAt: Date.now() })
      return [...existing.servers]
    }
    return null
  }
  const urls = parseAuthorBlossomServerListEvent(event, {
    expectedPubkey: pubkey,
    allowLoopbackHttp: allowLoopbackOverride,
  })
  if (urls === null) return null
  setCachedEntry(pubkey, {
    createdAt: typeof event.created_at === 'number' ? event.created_at : 0,
    id: typeof event.id === 'string' ? event.id : '',
    servers: urls,
    checkedAt: Date.now(),
  })
  return [...urls]
}

async function queryBlossomEvents(pubkey: string, signal?: AbortSignal): Promise<readonly Event[]> {
  if (customQueryFn) return customQueryFn(pubkey, signal)
  const { events } = await queryPublicNostr(
    [{ kinds: [BLOSSOM_SERVER_LIST_KIND], authors: [pubkey], limit: 1 }],
    {
      signal,
      timeoutMs: DEFAULT_LOOKUP_TIMEOUT_MS,
      maxEvents: 8,
      includeIndex: true,
      includeP2P: true,
      cache: 'cache-first',
      settle: { sources: 2, graceMs: 200 },
      beforeVerify(ev) {
        return (
          ev.kind === BLOSSOM_SERVER_LIST_KIND &&
          ev.pubkey === pubkey &&
          Array.isArray(ev.tags) &&
          ev.tags.length <= 100 &&
          typeof ev.content === 'string' &&
          ev.content.length <= 4096
        )
      },
    },
  )
  return events
}

function revalidateBlossomServers(pubkey: string, signal?: AbortSignal): Promise<string[]> {
  const existingInFlight = inFlightRevalidations.get(pubkey)
  if (existingInFlight) return existingInFlight

  const promise = (async () => {
    try {
      const events = await queryBlossomEvents(pubkey, signal)
      let latest: Event | null = null
      for (const ev of events) {
        if (ev.kind !== BLOSSOM_SERVER_LIST_KIND || ev.pubkey !== pubkey) continue
        if (!verifyEvent(ev)) continue
        if (
          !latest ||
          isNewerReplaceableEvent(ev, { createdAt: latest.created_at, id: latest.id })
        ) {
          latest = ev
        }
      }
      if (latest) {
        const updated = ingestBlossomServerListEvent(latest)
        if (updated) return updated
      } else {
        const existing = cache.get(pubkey)
        setCachedEntry(
          pubkey,
          existing
            ? { ...existing, checkedAt: Date.now() }
            : { createdAt: 0, id: '', servers: [], checkedAt: Date.now() },
        )
      }
      return [...(cache.get(pubkey)?.servers ?? [])]
    } catch {
      return [...(cache.get(pubkey)?.servers ?? [])]
    } finally {
      inFlightRevalidations.delete(pubkey)
    }
  })()

  inFlightRevalidations.set(pubkey, promise)
  return promise
}

export interface ResolveBlossomOptions {
  signal?: AbortSignal
  /** Max time to wait on a cold cache before returning while revalidation finishes in background. */
  headStartMs?: number
  /** Optional trust check for remote author read discovery (e.g. social graph). */
  isAuthorTrusted?: (pubkey: string) => boolean
}

export interface StaleWhileRevalidateLookup {
  /** Immediately available (cached or fast-settled) sanitized Blossom URLs. */
  initial: string[]
  /** Resolves once background relay revalidation completes. */
  settled: Promise<string[]>
}

/**
 * Stale-while-revalidate BUD-03 kind 10063 lookup backed by `nostr-pubsub` cache-first + quorum settle.
 * - Fresh cache hits return in 0ms.
 * - Stale cache hits return cached URLs immediately and revalidate in the background.
 * - Cold misses wait at most `headStartMs` (default 350ms) so slow relays never stall UI/downloads.
 */
export async function lookupBlossomServersSWR(
  pubkey: string,
  options: ResolveBlossomOptions = {},
): Promise<StaleWhileRevalidateLookup> {
  if (!getDiscoverNostrBlossomServers() || !isHexPubkey(pubkey)) {
    return { initial: [], settled: Promise.resolve([]) }
  }
  const normalized = pubkey.toLowerCase()
  if (options.isAuthorTrusted && !options.isAuthorTrusted(normalized)) {
    return { initial: [], settled: Promise.resolve([]) }
  }

  const now = Date.now()
  const cached = cache.get(normalized)
  if (cached) {
    if (now - cached.checkedAt < CACHE_FRESH_MS) {
      return { initial: [...cached.servers], settled: Promise.resolve([...cached.servers]) }
    }
    const settled = revalidateBlossomServers(normalized)
    return { initial: [...cached.servers], settled }
  }

  const settled = revalidateBlossomServers(normalized, options.signal)
  const headStartMs = options.headStartMs ?? DEFAULT_COLD_HEAD_START_MS
  if (headStartMs <= 0) {
    return { initial: [], settled }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const initial = await Promise.race([
    settled,
    new Promise<string[]>((resolve) => {
      timer = setTimeout(() => resolve([]), headStartMs)
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })

  return { initial, settled }
}

/**
 * Merge locally configured Blossom servers with the signed-in user's own BUD-03 kind 10063 servers.
 * Promotes a matching default read-only server (e.g. blossom.primal.net) to `write: true`
 * and appends additional user servers as `{ read: true, write: true }`.
 */
export function mergeOwnBlossomServers<T extends BlossomServerConfigLike>(
  configuredServers: readonly T[],
  ownUrls: readonly string[],
): T[] {
  const merged: T[] = configuredServers.map((s) => ({ ...s }))
  if (ownUrls.length === 0) return merged

  const indexByUrl = new Map<string, number>()
  for (let i = 0; i < merged.length; i++) {
    const norm = normalizeUrl(merged[i].url)
    if (norm && !indexByUrl.has(norm)) indexByUrl.set(norm, i)
  }

  for (const raw of ownUrls) {
    const norm = normalizeUrl(raw)
    if (!norm) continue
    const idx = indexByUrl.get(norm)
    if (idx !== undefined) {
      if (!merged[idx].write) {
        merged[idx] = { ...merged[idx], write: true }
      }
      continue
    }
    indexByUrl.set(norm, merged.length)
    merged.push({ url: norm, read: true, write: true } as T)
  }
  return merged
}

/**
 * Resolve the signed-in user's effective Blossom server list (defaults + own kind 10063 write servers).
 */
export async function resolveOwnBlossomServers(
  pubkey: string,
  baseServers: readonly BlossomServerEntry[],
  options: ResolveBlossomOptions = {},
): Promise<BlossomServerEntry[]> {
  const { initial } = await lookupBlossomServersSWR(pubkey, {
    headStartMs: options.headStartMs ?? 600,
    signal: options.signal,
  })
  return mergeOwnBlossomServers(baseServers, initial)
}

/**
 * Resolve the signed-in user's write server URLs (own kind 10063 servers + fallback default).
 */
export async function resolveOwnBlossomWriteUrls(
  pubkey: string,
  defaultWriteUrl: string,
  options: ResolveBlossomOptions = {},
): Promise<string[]> {
  const fallback = normalizeUrl(defaultWriteUrl)
  const { initial } = await lookupBlossomServersSWR(pubkey, {
    headStartMs: options.headStartMs ?? 600,
    signal: options.signal,
  })
  const out: string[] = []
  const seen = new Set<string>()
  for (const url of [fallback, ...initial]) {
    const norm = normalizeUrl(url)
    if (!norm || seen.has(norm)) continue
    seen.add(norm)
    out.push(norm)
  }
  return out
}

/**
 * Resolve an author's read-only BUD-03 kind 10063 Blossom servers (stale-while-revalidate).
 */
export async function resolveAuthorBlossomReadServers(
  authorPubkey: string,
  options: ResolveBlossomOptions = {},
): Promise<StaleWhileRevalidateLookup> {
  return lookupBlossomServersSWR(authorPubkey, options)
}

export { mergeBlossomServersWithAuthorReadServers }
