import { verifyEvent, type Event } from 'nostr-tools/pure'
import type { Filter } from 'nostr-tools/filter'
import { parseHapsSource, parseSourceRepoUrl, type HapsSourceInfo } from './game-source.ts'
import { isHexPubkey } from './publisher-trust.ts'
import {
  decodeJoinToken,
  extractHashParam,
  gameTarget,
  manifestHash,
  manifestCid,
  type GameAddress,
} from './haps-address.ts'
import {
  formatListingDate,
  formatListingDateTime,
  formatListingUpdated,
  isDeletedListingEvent,
  isListingImage,
  listingImageSource,
  isNewerListing,
  isNewerPlayableRelease,
  listingReleaseKey,
  mergeListings,
  plainSummary,
  selectGames,
  type Listing,
  type Pointer,
} from './haps-listing.ts'
export {
  formatListingDate,
  formatListingDateTime,
  formatListingUpdated,
  isDeletedListingEvent,
  isListingImage,
  listingImageSource,
  isNewerListing,
  isNewerPlayableRelease,
  listingReleaseKey,
  mergeListings,
  plainSummary,
  selectGames,
  type Listing,
  type Pointer,
}
import {
  hapsPayloadReader,
  readHapsFiles,
  readHapsJson,
  readHapsManifest,
  type LoadProgress,
} from './haps-files.ts'
export type { LoadProgress }
import { observeSessionPeer, remoteBlock } from './pack.ts'
import { resolveAuthorBlossomReadServers } from './blossom-servers.ts'
import {
  HASHTREE_INDEX_SOURCE_ID,
  P2P_NOSTR_SOURCE_ID,
  queryPublicNostr,
  seedPublicEventToP2P,
  subscribePublicNostr,
} from './nostr-bus.ts'

// A 512 MiB game takes over seven minutes at 10 Mbit/s. Individual
// requests still have short deadlines and the player can cancel at any time.
export const GAME_DOWNLOAD_MS = 10 * 60 * 1000

const LIVE_RELAY_MULTI_SETTLE_MS = 250

function isLiveRelaySource(info: { cached: boolean; source: string }): boolean {
  return !info.cached && info.source !== HASHTREE_INDEX_SOURCE_ID && info.source !== P2P_NOSTR_SOURCE_ID
}

export interface DiscoverGamesOptions {
  /** Pre-parse / pre-verify author filter for untargeted store discovery (skipped for direct links). */
  allowAuthor?: (pubkey: string) => boolean
  cache?: 'cache-first' | 'network-only' | 'cache-only'
}

// A lookup is always initiated by the player. Ignore relay hints and URLs in
// third-party events, including any r tags meant for external clients.
async function lookup(
  signal: AbortSignal,
  filter: Filter,
  options?: {
    settleOnLiveMatchMs?: number
    allowAuthor?: (pubkey: string) => boolean
    allowEvent?: (event: Event) => boolean
    cache?: 'cache-first' | 'network-only' | 'cache-only'
  },
) {
  signal.throwIfAborted()
  let budget = 240
  const settleOnLiveMatchMs = options?.settleOnLiveMatchMs
  const allowAuthor = options?.allowAuthor
  const inner = settleOnLiveMatchMs ? new AbortController() : undefined
  const collected = inner ? new Map<string, Event>() : undefined
  const liveRelaySources = inner ? new Set<string>() : undefined
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let graceDeadline = 0
  const scheduleGrace = (ms: number) => {
    if (!inner || inner.signal.aborted) return
    const nextDeadline = Date.now() + ms
    if (graceTimer !== undefined && nextDeadline >= graceDeadline) return
    if (graceTimer !== undefined) clearTimeout(graceTimer)
    graceDeadline = nextDeadline
    graceTimer = setTimeout(() => {
      if (!inner.signal.aborted) inner.abort('fast-settle')
    }, ms)
  }
  const querySignal = inner ? AbortSignal.any([signal, inner.signal]) : signal
  try {
    const { events } = await queryPublicNostr([filter], {
      signal: querySignal,
      timeoutMs: 4500,
      maxEvents: 120,
      includeIndex: true,
      includeP2P: true,
      cache: options?.cache,
      beforeParse: allowAuthor ? (header) => allowAuthor(header.pubkey) : undefined,
      beforeVerify(event) {
        if (allowAuthor && !allowAuthor(event.pubkey)) return false
        return (
          --budget >= 0 &&
          typeof event.content === 'string' &&
          event.content.length <= 16384 &&
          Array.isArray(event.tags) &&
          event.tags.length <= 100 &&
          (!options?.allowEvent || options.allowEvent(event as Event))
        )
      },
      onEvent: inner
        ? (event, info) => {
            collected!.set(event.id, event)
            if (isLiveRelaySource(info)) {
              liveRelaySources!.add(info.source)
              const waitMs =
                liveRelaySources!.size >= 2
                  ? Math.min(settleOnLiveMatchMs!, LIVE_RELAY_MULTI_SETTLE_MS)
                  : settleOnLiveMatchMs!
              scheduleGrace(waitMs)
            }
          }
        : undefined,
    })
    signal.throwIfAborted()
    return events
  } catch (err) {
    if (inner?.signal.reason === 'fast-settle' && !signal.aborted) {
      return [...collected!.values()]
    }
    throw err
  } finally {
    if (graceTimer !== undefined) clearTimeout(graceTimer)
  }
}

export async function discoverGames(
  signal: AbortSignal,
  address?: GameAddress,
  options?: DiscoverGamesOptions,
) {
  const allowAuthor = address ? undefined : options?.allowAuthor
  const events = await lookup(
    signal,
    {
      kinds: [32267],
      ...(address
        ? { authors: [address.author], '#d': [address.name], limit: 1 }
        : { '#t': ['iris-game'], limit: 100 }),
    },
    {
      settleOnLiveMatchMs: address ? 750 : undefined,
      allowAuthor,
      cache: options?.cache,
    },
  )
  const matches = selectGames(events, address)
  if (address && !address.version && !matches.length) {
    const hasAddressMatch = events.some(
      (ev) =>
        ev.kind === 32267 &&
        ev.pubkey === address.author &&
        ev.tags.some((t) => t[0] === 'd' && t[1] === address.name),
    )
    if (hasAddressMatch) removeCachedListing(address.author, address.name)
  }
  // Seed verified public listings into the P2P feed when idle so peers without relays can discover them.
  if (!address && matches.length) {
    const matchedKeys = new Set(matches.map((m) => m.author + '/' + m.name))
    for (const ev of events) {
      const name = ev.tags.find((t) => t[0] === 'd')?.[1]
      if (name && matchedKeys.has(ev.pubkey + '/' + name)) seedPublicEventToP2P(ev)
    }
  }
  if (matches.length || !address?.version) return matches

  // Package heads retain a bounded set of recent releases. An older version
  // can still be found by its exact release event, using the same catalog.
  const { author, name, version } = address
  const head = selectGames(events, { author, name })[0]
  if (!head) return []
  const tag = 'haps/release/' + name + '/' + version + '/' + gameTarget
  const releases = await lookup(
    signal,
    { kinds: [30078], authors: [author], '#d': [tag], limit: 1 },
    { settleOnLiveMatchMs: 300 },
  )
  const release = releases
    .filter(
      (e) => e.kind === 30078 && e.pubkey === author && e.tags.some((t) => t[0] === 'd' && t[1] === tag),
    )
    .sort((a, b) => b.created_at - a.created_at)[0]
  return release ? [{ ...head, version, release }] : []
}

// A relay filter with multiple authors and names matches their cross product.
// Restrict it to the liked pairs, then resolve replacements (including deletions)
// before requiring the winning listing to opt in to public game discovery.
export async function discoverLikedGames(signal: AbortSignal, targets: GameAddress[]) {
  if (!targets.length) return []
  const authors = new Set(targets.map(t => t.author))
  const names = new Set(targets.map(t => t.name))
  const keys = new Set(targets.map(t => t.author + '/' + t.name))
  const matches = (event: Event) => {
    const name = event.tags.find(t => t[0] === 'd')?.[1]
    return !!name && keys.has(event.pubkey + '/' + name)
  }
  const events = await lookup(
    signal,
    { kinds: [32267], authors: [...authors], '#d': [...names], limit: 80 },
    { allowAuthor: pk => authors.has(pk), allowEvent: matches },
  )
  const publicIds = new Set(events.filter(e => e.tags.some(t => t[0] === 't' && t[1] === 'iris-game')).map(e => e.id))
  return selectGames(events.filter(matches)).filter(game => game.headId && publicIds.has(game.headId))
}

export async function discoverAuthorGames(signal: AbortSignal, author: string) {
  const events = await lookup(signal, {
    kinds: [32267],
    authors: [author],
    '#t': ['iris-game'],
    limit: 40,
  })
  return selectGames(events).filter((item) => item.author === author)
}

/**
 * Watch for newly discovered public game listings arriving over P2P nostr-pubsub
 * without opening duplicate relay subscriptions.
 */
export function subscribePeerGames(
  onListings: (listings: Listing[]) => void,
  options?: { allowAuthor?: (pubkey: string) => boolean },
): { close: () => void } {
  const allowAuthor = options?.allowAuthor
  const seen = new Map<string, Event>()
  let budget = 240
  return subscribePublicNostr(
    [{ kinds: [32267], '#t': ['iris-game'], limit: 40 }],
    {
      onEvent(event) {
        if (allowAuthor && !allowAuthor(event.pubkey)) return
        if (seen.has(event.id) || seen.size >= 120) return
        seen.set(event.id, event)
        const listings = selectGames([...seen.values()])
        if (listings.length) onListings(listings)
      },
    },
    {
      relays: [],
      includeIndex: false,
      includeP2P: true,
      beforeParse: allowAuthor ? (header) => allowAuthor(header.pubkey) : undefined,
      beforeVerify(event) {
        if (allowAuthor && !allowAuthor(event.pubkey)) return false
        return (
          --budget >= 0 &&
          event.kind === 32267 &&
          typeof event.content === 'string' &&
          event.content.length <= 16384 &&
          Array.isArray(event.tags) &&
          event.tags.length <= 100
        )
      },
    },
  )
}
export interface SubscribeGameListingHandlers {
  onListing: (listing: Listing, info: { live: boolean }) => void
  onRemoved?: (info: { updatedAt: number; live: boolean }) => void
  onEose?: (status: { complete: boolean; anySourceCompleted: boolean }) => void
}

export interface SubscribeGameListingOptions {
  includeIndex?: boolean
  cache?: 'cache-first' | 'network-only' | 'cache-only'
  deadlineMs?: number
}

/**
 * Watch a single game's kind-32267 package head across relays and P2P pubsub so
 * listing pages and active games learn about newly published releases in real time.
 */
export function subscribeGameListing(
  address: Pick<GameAddress, 'author' | 'name'>,
  handlers: SubscribeGameListingHandlers,
  options: SubscribeGameListingOptions = {},
): { close: () => void } {
  let latestEvent: Event | undefined
  let hadListing = false
  let budget = 240
  return subscribePublicNostr(
    [{ kinds: [32267], authors: [address.author], '#d': [address.name], limit: 1 }],
    {
      onEvent(event, info) {
        if (event.kind !== 32267 || event.pubkey !== address.author) return
        const dTags = event.tags.filter((t) => t[0] === 'd')
        if (dTags.length !== 1 || dTags[0][1] !== address.name) return
        if (
          latestEvent &&
          (event.created_at < latestEvent.created_at ||
            (event.created_at === latestEvent.created_at && event.id >= latestEvent.id))
        ) {
          return
        }
        latestEvent = event
        const live = !info.cached && info.source !== HASHTREE_INDEX_SOURCE_ID
        const matched = selectGames([event], address)[0]
        if (matched) {
          hadListing = true
          handlers.onListing(matched, { live })
        } else if (hadListing || isDeletedListingEvent(event)) {
          hadListing = false
          handlers.onRemoved?.({ updatedAt: event.created_at, live })
        }
      },
      onEose: handlers.onEose,
    },
    {
      includeIndex: options.includeIndex ?? false,
      includeP2P: true,
      cache: options.cache ?? 'cache-first',
      deadline: Date.now() + (options.deadlineMs ?? 4500),
      beforeVerify(event) {
        return (
          --budget >= 0 &&
          event.kind === 32267 &&
          event.pubkey === address.author &&
          typeof event.content === 'string' &&
          event.content.length <= 16384 &&
          Array.isArray(event.tags) &&
          event.tags.length <= 100
        )
      },
    },
  )
}

export const DISCOVERY_CACHE_KEY = 'iris-games.discovered.v2'

function isStoredListing(item: unknown): item is Listing {
  if (!item || typeof item !== 'object') return false
  const row = item as Partial<Listing>
  return (
    isHexPubkey(row.author) &&
    typeof row.name === 'string' &&
    typeof row.version === 'string' &&
    typeof row.payload === 'string' &&
    typeof row.updatedAt === 'number' &&
    Number.isFinite(row.updatedAt) &&
    (row.icon === undefined || isListingImage(row.icon)) &&
    (row.repository === undefined || parseSourceRepoUrl(row.repository) !== undefined) &&
    Array.isArray(row.images) &&
    row.images.every((img) => isListingImage(img)) &&
    Boolean(row.release && typeof row.release === 'object' && typeof row.release.id === 'string')
  )
}

export function readCachedListings(): Listing[] {
  try {
    const raw = JSON.parse(sessionStorage.getItem(DISCOVERY_CACHE_KEY) || 'null')
    if (Array.isArray(raw)) return raw.filter(isStoredListing)
  } catch {
    /* Cache optional. */
  }
  return []
}

export function writeCachedListings(listings: readonly Listing[]): void {
  try {
    sessionStorage.setItem(DISCOVERY_CACHE_KEY, JSON.stringify(listings))
  } catch {
    /* Cache optional. */
  }
}

export function cacheDiscoveredListings(incoming: readonly Listing[]): Listing[] {
  const existing = readCachedListings()
  const { listings, changed } = mergeListings(existing, incoming)
  if (changed) writeCachedListings(listings)
  return listings
}

export function removeCachedListing(author: string, name: string): Listing[] {
  const existing = readCachedListings()
  const filtered = existing.filter((item) => !(item.author === author && item.name === name))
  if (filtered.length !== existing.length) writeCachedListings(filtered)
  return filtered
}

export { P2P_NOSTR_SOURCE_ID }

const MAX_RELEASE_SOURCE_CACHE = 60
const releaseSourceCache = new Map<string, HapsSourceInfo | null>()

function releaseSourceKey(author: string, name: string, releaseId: string): string {
  return `${author}/${name}:${releaseId}`
}

function writeCachedReleaseSource(
  author: string,
  name: string,
  releaseId: string,
  source: HapsSourceInfo | null,
): void {
  const key = releaseSourceKey(author, name, releaseId)
  releaseSourceCache.delete(key)
  releaseSourceCache.set(key, source)
  if (releaseSourceCache.size > MAX_RELEASE_SOURCE_CACHE) {
    const oldest = releaseSourceCache.keys().next().value
    if (oldest !== undefined) releaseSourceCache.delete(oldest)
  }
}

export function getCachedReleaseSource(
  author: string,
  name: string,
  releaseId: string | undefined,
): HapsSourceInfo | null | undefined {
  if (!releaseId) return undefined
  const key = releaseSourceKey(author, name, releaseId)
  if (!releaseSourceCache.has(key)) return undefined
  const cached = releaseSourceCache.get(key) ?? null
  releaseSourceCache.delete(key)
  releaseSourceCache.set(key, cached)
  return cached
}

async function createAuthorScopedRemoteBlock(author: string, signal: AbortSignal) {
  // Stale-while-revalidate lookup of the game author's BUD-03 kind 10063 read servers:
  // 0ms when cached, <= 350ms head-start when cold, and late-arriving servers still rescue misses.
  const authorLookup = await resolveAuthorBlossomReadServers(author, { signal })
  let currentAuthorServers = authorLookup.initial
  void authorLookup.settled.then((servers) => {
    if (servers.length > 0) currentAuthorServers = servers
  })
  return async (
    hash: Uint8Array,
    limit: number,
    reqSignal: AbortSignal,
    onChunk?: (bytes: number) => void,
  ): Promise<Uint8Array> => {
    const tried = currentAuthorServers
    try {
      return await remoteBlock(hash, limit, reqSignal, onChunk, {
        extraBlossomServers: tried,
      })
    } catch (err) {
      reqSignal.throwIfAborted()
      const settled = await authorLookup.settled
      if (settled.length > 0 && settled.join('\0') !== tried.join('\0')) {
        currentAuthorServers = settled
        return await remoteBlock(hash, limit, reqSignal, onChunk, {
          extraBlossomServers: settled,
        })
      }
      throw err
    }
  }
}

function verifyReleaseMetadata(game: Listing, event: Event) {
  const data = JSON.parse(event.content)
  if (
    event.kind !== 30078 ||
    event.id !== game.release.id ||
    !verifyEvent(event) ||
    event.pubkey !== game.author ||
    data.package?.name !== game.name ||
    data.package?.version !== game.version ||
    data.package?.target !== gameTarget
  )
    throw Error('Game and listing differ.')
  const source = parseHapsSource(data.package?.source) ?? null
  writeCachedReleaseSource(game.author, game.name, game.release.id, source)
  return { data, source }
}

/**
 * Resolve optional pinned Git source metadata (`package.source`) from a game's
 * signed kind-30078 release JSON without downloading the file manifest, WASM, or assets.
 */
export async function resolveReleaseSource(
  game: Listing,
  signal: AbortSignal,
): Promise<HapsSourceInfo | null> {
  const cached = getCachedReleaseSource(game.author, game.name, game.release.id)
  if (cached !== undefined) return cached
  const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(6000)])
  const event =
    'cid' in game.release
      ? ((await readHapsJson(
          game.release.cid,
          hapsPayloadReader(game.payload, await createAuthorScopedRemoteBlock(game.author, reqSignal), reqSignal),
          reqSignal,
        )) as Event)
      : game.release
  return verifyReleaseMetadata(game, event).source
}

function observeInvitePeerFromLocation(): void {
  if (typeof location === 'undefined') return
  const raw = extractHashParam(location.hash, 'join')
  const decoded = raw ? decodeJoinToken(raw) : undefined
  if (decoded?.peer) observeSessionPeer(decoded.peer, { hint: true })
}

export async function downloadGame(
  game: Listing,
  signal: AbortSignal,
  onProgress?: (progress: LoadProgress) => void,
) {
  onProgress?.({ phase: 'discover' })
  observeInvitePeerFromLocation()
  const scopedRemoteBlock = await createAuthorScopedRemoteBlock(game.author, signal)
  const read = hapsPayloadReader(game.payload, scopedRemoteBlock, signal)
  const lazyRead = hapsPayloadReader(game.payload, scopedRemoteBlock, new AbortController().signal)
  const event =
    'cid' in game.release ? ((await readHapsJson(game.release.cid, read, signal)) as Event) : game.release
  const { data, source } = verifyReleaseMetadata(game, event)
  const files = await readHapsFiles(event, read, signal, onProgress, lazyRead, scopedRemoteBlock)
  const nhash = manifestHash(data.manifest)
  remember(nhash, game.payload)
  return { files, nhash, ...(source ? { source } : {}) }
}

// A Haps catalog can contain many games. Keep the last working transport
// in this tab, but always check every byte against the requested manifest.
const recent = 'iris-games.catalog'
function remember(nhash: string, payload: string) {
  try {
    sessionStorage.setItem(recent, JSON.stringify({ nhash, payload }))
  } catch {
    /* Optional cache. */
  }
}

export async function downloadNhash(
  nhash: string,
  signal: AbortSignal,
  onProgress?: (progress: LoadProgress) => void,
) {
  onProgress?.({ phase: 'discover' })
  observeInvitePeerFromLocation()
  const manifest = manifestCid(nhash)
  try {
    const last = JSON.parse(sessionStorage.getItem(recent) || 'null')
    if (last?.nhash === nhash) {
      return await readHapsManifest(
        manifest,
        hapsPayloadReader(last.payload, remoteBlock, signal),
        signal,
        onProgress,
        hapsPayloadReader(last.payload, remoteBlock, new AbortController().signal),
        remoteBlock,
      )
    }
  } catch {
    signal.throwIfAborted()
  }
  return await readHapsManifest(manifest, remoteBlock, signal, onProgress)
}
