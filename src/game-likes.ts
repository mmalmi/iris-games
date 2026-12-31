// NIP-25 (kind 7) public game likes on addressable Haps game listings (`32267:<author>:<name>`),
// paired with NIP-09 (kind 5) unlikes, strictly filtered and counted within the viewer's
// non-overmuted social graph (matching comments and nostreddit).
import { writable } from 'svelte/store'
import { verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import type { Filter } from 'nostr-tools/filter'
import {
  COMMENT_KIND,
  DELETION_KIND,
  GAME_LISTING_KIND,
  REACTION_KIND,
  buildDeletionTombstones,
  buildUnlikeDraft,
  isDeletedByAuthor,
  parseDeletion,
  type ParsedDeletion,
} from './comments.ts'
import { isHexPubkey } from './publisher-trust.ts'
import { isGameName, type GameAddress } from './haps-address.ts'
import {
  canDiscoverByLike,
  isDiscoveryLiker,
  isSocialGraphAuthorAllowed,
  likeWeightForAuthor,
  publisherDirectory,
} from './publisher-directory.ts'
import { directoryRelays } from './relays.ts'

const FUTURE_SLACK = 300
const GAME_LISTING_KIND_STR = String(GAME_LISTING_KIND)
const COMMENT_KIND_STR = String(COMMENT_KIND)
const POSITIVE_LIKE_CONTENT = new Set(['', '+', '❤️', '❤', '♥', '👍', '🤙', '🔥'])
const MAX_RAW_GAME_LIKES = 4000
const MAX_RAW_GAME_DELETIONS = 2000
const MAX_WATCHED_COORDS = 120

export interface GameLikeTarget {
  author: string
  packageName: string
  eventId?: string
}

export interface ParsedGameLike {
  id: string
  pubkey: string
  coordinate: string
  target: GameAddress
  gameKey: string
  createdAt: number
  event: Event
}

export interface GameLikeSummary {
  count: number
  weightedCount: number
  likers: string[]
  likedByViewer: boolean
  viewerReactions: Array<{ id: string; createdAt: number }>
}

export interface GameLikesState {
  byKey: ReadonlyMap<string, GameLikeSummary>
  byCoordinate: ReadonlyMap<string, GameLikeSummary>
  busyKeys: ReadonlySet<string>
  version: number
}

function isCanonicalSig(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{128}$/.test(value)
}

export function gameLikeCoordinate(author: string, packageName: string): string {
  const normalized = author.toLowerCase()
  const name = packageName.trim()
  if (!isHexPubkey(normalized) || !name) {
    throw new Error('Invalid game like target.')
  }
  return `${GAME_LISTING_KIND_STR}:${normalized}:${name}`
}

export function parseGameLikeCoordinate(coordinate: string): { author: string; packageName: string; gameKey: string } | null {
  if (typeof coordinate !== 'string') return null
  const first = coordinate.indexOf(':')
  if (first === -1) return null
  const second = coordinate.indexOf(':', first + 1)
  if (second === -1) return null
  const kind = coordinate.slice(0, first)
  const author = coordinate.slice(first + 1, second)
  const packageName = coordinate.slice(second + 1)
  if (kind !== GAME_LISTING_KIND_STR || !isHexPubkey(author) || !isGameName(packageName)) {
    return null
  }
  return { author, packageName, gameKey: `${author}/${packageName}` }
}

/** Build a NIP-25 like event targeting an addressable kind-32267 game listing. */
export function buildGameLikeDraft(
  target: GameLikeTarget,
  nowSeconds = Math.floor(Date.now() / 1000),
): EventTemplate {
  const coordinate = gameLikeCoordinate(target.author, target.packageName)
  const author = target.author.toLowerCase()
  const tags: string[][] = [['a', coordinate]]
  if (target.eventId && isHexPubkey(target.eventId)) {
    tags.push(['e', target.eventId, '', author])
  }
  tags.push(['p', author], ['k', GAME_LISTING_KIND_STR])
  return {
    kind: REACTION_KIND,
    created_at: nowSeconds,
    tags,
    content: '+',
  }
}

export const buildGameUnlikeDraft = buildUnlikeDraft

/**
 * Verify signature and parse a positive NIP-25 like targeting a kind-32267 game listing.
 * Uses the last valid `32267:<author>:<name>` `a` tag and explicitly ignores comment reactions (`k=1111`).
 */
export function parseGameLike(
  event: Event,
  knownCoordinates?: ReadonlySet<string>,
  nowSec = Math.floor(Date.now() / 1000),
): ParsedGameLike | null {
  if (!event || event.kind !== REACTION_KIND) return null
  if (!isHexPubkey(event.id) || !isHexPubkey(event.pubkey) || !isCanonicalSig(event.sig)) return null
  if (
    !Number.isSafeInteger(event.created_at) ||
    event.created_at < 0 ||
    event.created_at > nowSec + FUTURE_SLACK
  ) {
    return null
  }
  if (typeof event.content !== 'string' || event.content.length > 64) return null
  if (!POSITIVE_LIKE_CONTENT.has(event.content.trim())) return null
  if (!Array.isArray(event.tags) || event.tags.length > 64) return null
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag.length > 16) return null
    for (const part of tag) {
      if (typeof part !== 'string' || part.length > 1024) return null
    }
  }
  if (event.tags.some((t) => t[0] === 'k' && t[1] === COMMENT_KIND_STR)) return null

  const aTags = event.tags
    .filter((t) => t[0] === 'a' && typeof t[1] === 'string')
    .map((t) => ({ raw: t[1], parsed: parseGameLikeCoordinate(t[1]) }))
    .filter((entry): entry is { raw: string; parsed: NonNullable<ReturnType<typeof parseGameLikeCoordinate>> } =>
      Boolean(entry.parsed),
    )
  const target = aTags.at(-1)
  if (!target) return null
  if (knownCoordinates && !knownCoordinates.has(target.raw)) return null

  const clean: Event = {
    id: event.id,
    pubkey: event.pubkey,
    created_at: event.created_at,
    kind: event.kind,
    tags: event.tags.map((t) => t.slice()),
    content: event.content,
    sig: event.sig,
  }
  if (!verifyEvent(clean)) return null

  return {
    id: clean.id,
    pubkey: clean.pubkey,
    coordinate: target.raw,
    target: { author: target.parsed.author, name: target.parsed.packageName },
    gameKey: target.parsed.gameKey,
    createdAt: clean.created_at,
    event: clean,
  }
}

/**
 * Count unique active likes per game strictly from non-muted, non-overmuted in-graph accounts (or self).
 */
export function summarizeGameLikes(
  likes: Iterable<ParsedGameLike>,
  tombstones: ReadonlyMap<string, number>,
  isLikerAllowed: (pubkey: string) => boolean,
  viewerPubkey: string | null = null,
  weightForLiker: (pubkey: string) => number = () => 1,
): { byKey: Map<string, GameLikeSummary>; byCoordinate: Map<string, GameLikeSummary> } {
  const byCoordinateRaw = new Map<
    string,
    { gameKey: string; likers: Set<string>; viewerReactions: Array<{ id: string; createdAt: number }> }
  >()

  for (const like of likes) {
    if (isDeletedByAuthor(like.pubkey, like.id, like.createdAt, tombstones)) continue
    if (!isLikerAllowed(like.pubkey)) continue
    let bucket = byCoordinateRaw.get(like.coordinate)
    if (!bucket) {
      bucket = { gameKey: like.gameKey, likers: new Set<string>(), viewerReactions: [] }
      byCoordinateRaw.set(like.coordinate, bucket)
    }
    bucket.likers.add(like.pubkey)
    if (viewerPubkey && like.pubkey === viewerPubkey) {
      bucket.viewerReactions.push({ id: like.id, createdAt: like.createdAt })
    }
  }

  const byKey = new Map<string, GameLikeSummary>()
  const byCoordinate = new Map<string, GameLikeSummary>()
  for (const [coordinate, bucket] of byCoordinateRaw) {
    const likers = [...bucket.likers]
    let weightedCount = 0
    for (const pk of likers) {
      const w = weightForLiker(pk)
      if (Number.isFinite(w) && w > 0) weightedCount += w
    }
    const summary: GameLikeSummary = {
      count: likers.length,
      weightedCount,
      likers,
      likedByViewer: bucket.viewerReactions.length > 0,
      viewerReactions: bucket.viewerReactions,
    }
    byCoordinate.set(coordinate, summary)
    byKey.set(bucket.gameKey, summary)
  }
  return { byKey, byCoordinate }
}

// Shared live store across Store, GameListing, and ProfilePage so likes stay in sync everywhere.
const rawLikes = new Map<string, ParsedGameLike>()
const rawDeletions = new Map<string, ParsedDeletion>()
const ownReactionTime = new Map<string, number>()
const watchedRefCounts = new Map<string, number>()
const busyKeys = new Set<string>()

let currentViewer: string | null = null
let stateVersion = 0
let likesSub: { close: () => void } | null = null
let deletionsSub: { close: () => void } | null = null
let likesCoordKey = ''
let deletionsIdKey = ''
let likesTimer: ReturnType<typeof setTimeout> | undefined
let deletionsTimer: ReturnType<typeof setTimeout> | undefined
let dirSubscribed = false

const emptyState = (): GameLikesState => ({
  byKey: new Map(),
  byCoordinate: new Map(),
  busyKeys: new Set(),
  version: 0,
})

export const gameLikes = writable<GameLikesState>(emptyState())

function recomputeAndEmit() {
  const tombstones = buildDeletionTombstones(rawDeletions.values())
  const { byKey, byCoordinate } = summarizeGameLikes(
    rawLikes.values(),
    tombstones,
    (pk) => isSocialGraphAuthorAllowed(pk),
    currentViewer,
    likeWeightForAuthor,
  )
  stateVersion++
  gameLikes.set({
    byKey,
    byCoordinate,
    busyKeys: new Set(busyKeys),
    version: stateVersion,
  })
  scheduleDeletionWatch()
}

function ensureDirectorySubscription() {
  if (dirSubscribed) return
  dirSubscribed = true
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && watchedRefCounts.size > 0) {
        if (!likesSub) scheduleLikeWatch()
        if (!deletionsSub) scheduleDeletionWatch()
      }
    })
  }
  let lastGraphVersion = -1
  let lastViewer: string | null | undefined = undefined
  publisherDirectory.subscribe((dir) => {
    currentViewer = dir.viewer
    if (dir.graphVersion !== lastGraphVersion || dir.viewer !== lastViewer) {
      lastGraphVersion = dir.graphVersion
      lastViewer = dir.viewer
      if (rawLikes.size > 0 || watchedRefCounts.size > 0) {
        recomputeAndEmit()
      }
    }
  })
}

function ingestLikeEvent(event: Event, known?: ReadonlySet<string>): boolean {
  if (rawLikes.has(event.id) || rawLikes.size >= MAX_RAW_GAME_LIKES) return false
  const parsed = parseGameLike(event, known)
  if (!parsed) return false
  rememberLike(parsed)
  return true
}

function rememberLike(parsed: ParsedGameLike) {
  rawLikes.set(parsed.id, parsed)
  if (currentViewer && parsed.pubkey === currentViewer) {
    const k = `${parsed.pubkey}:${parsed.coordinate}`
    ownReactionTime.set(k, Math.max(ownReactionTime.get(k) ?? 0, parsed.createdAt))
  }
}

function ingestDeletionEvent(event: Event): boolean {
  if (rawDeletions.has(event.id) || rawDeletions.size >= MAX_RAW_GAME_DELETIONS) return false
  const parsed = parseDeletion(event)
  if (!parsed) return false
  rawDeletions.set(parsed.id, parsed)
  return true
}

// The normal #a watch only sees games we already know. Look up recent public
// game reactions without sending a list of the viewer's connections to relays.
export async function discoverLikedTargets(signal: AbortSignal): Promise<GameAddress[]> {
  ensureDirectorySubscription()
  const { queryPublicNostr } = await import('./nostr-bus.ts')
  const options = { signal, relays: directoryRelays, includeIndex: false, maxEvents: 80 }
  const { events } = await queryPublicNostr(
    [{ kinds: [REACTION_KIND], '#k': [GAME_LISTING_KIND_STR], limit: 80 }],
    {
      ...options,
      beforeParse: ({ pubkey }) => isDiscoveryLiker(pubkey),
      beforeVerify: (ev) => isDiscoveryLiker(ev.pubkey) && ev.content.length <= 64 && ev.tags.length <= 64,
    },
  )
  const candidates: ParsedGameLike[] = []
  for (const event of events) {
    if (!isDiscoveryLiker(event.pubkey)) continue
    const like = rawLikes.get(event.id) ?? parseGameLike(event)
    if (!like || !canDiscoverByLike(like.target.author)) continue
    candidates.push(like)
  }
  if (!candidates.length) return []

  // Resolve existing unlikes before requesting any publisher's listing.
  const deletions = await queryPublicNostr(
    [{
      kinds: [DELETION_KIND],
      authors: [...new Set(candidates.map(like => like.pubkey))],
      '#e': candidates.map(like => like.id),
      limit: 80,
    }],
    options,
  )
  signal.throwIfAborted()
  for (const event of deletions.events) ingestDeletionEvent(event)
  const tombstones = buildDeletionTombstones(rawDeletions.values())
  const targets = new Map<string, GameAddress>()
  for (const like of candidates) {
    if (isDeletedByAuthor(like.pubkey, like.id, like.createdAt, tombstones)) continue
    if (!rawLikes.has(like.id) && rawLikes.size >= MAX_RAW_GAME_LIKES) continue
    rememberLike(like)
    targets.set(like.gameKey, like.target)
  }
  recomputeAndEmit()
  return [...targets.values()]
}

function scheduleLikeWatch() {
  clearTimeout(likesTimer)
  const coords = [...watchedRefCounts.keys()].sort().slice(0, MAX_WATCHED_COORDS)
  const key = coords.join(',')
  if (!key) {
    likesCoordKey = ''
    likesSub?.close()
    likesSub = null
    return
  }
  if (key === likesCoordKey && likesSub) return
  likesTimer = setTimeout(() => {
    void startLikeWatch(coords, key)
  }, 80)
}

async function startLikeWatch(coords: string[], key: string) {
  if (typeof document !== 'undefined' && document.hidden) return
  if (key === likesCoordKey && likesSub) return
  likesSub?.close()
  likesSub = null
  likesCoordKey = key
  const known = new Set(coords)
  const { subscribePublicNostr } = await import('./nostr-bus.ts')
  if (likesCoordKey !== key) return
  const filters: Filter[] = [{ kinds: [REACTION_KIND], '#a': coords, limit: 500 }]
  likesSub = subscribePublicNostr(
    filters,
    {
      onEvent(event) {
        if (ingestLikeEvent(event, known)) recomputeAndEmit()
      },
    },
    {
      relays: directoryRelays,
      includeIndex: false,
      includeP2P: true,
      cache: 'cache-first',
    },
  )
}

function scheduleDeletionWatch() {
  clearTimeout(deletionsTimer)
  const ids: string[] = []
  const discoveryIds: string[] = []
  for (const like of rawLikes.values()) {
    if (!watchedRefCounts.has(like.coordinate)) continue
    if (!isSocialGraphAuthorAllowed(like.pubkey)) continue
    if (isDiscoveryLiker(like.pubkey) && canDiscoverByLike(like.target.author)) {
      discoveryIds.push(like.id)
    } else {
      ids.push(like.id)
    }
  }
  const sliced = discoveryIds.sort().concat(ids.sort()).slice(0, 120)
  const key = sliced.join(',')
  if (!key) {
    deletionsIdKey = ''
    deletionsSub?.close()
    deletionsSub = null
    return
  }
  if (key === deletionsIdKey && deletionsSub) return
  deletionsTimer = setTimeout(() => {
    void startDeletionWatch(sliced, key)
  }, 160)
}

async function startDeletionWatch(ids: string[], key: string) {
  if (typeof document !== 'undefined' && document.hidden) return
  if (key === deletionsIdKey && deletionsSub) return
  deletionsSub?.close()
  deletionsSub = null
  deletionsIdKey = key
  const { subscribePublicNostr } = await import('./nostr-bus.ts')
  if (deletionsIdKey !== key) return
  deletionsSub = subscribePublicNostr(
    [{ kinds: [DELETION_KIND], '#e': ids, limit: 200 }],
    {
      onEvent(event) {
        if (ingestDeletionEvent(event)) recomputeAndEmit()
      },
    },
    {
      relays: directoryRelays,
      includeIndex: false,
      includeP2P: true,
      cache: 'cache-first',
    },
  )
}

/**
 * Subscribe to NIP-25 likes (and NIP-09 unlikes) for a set of games.
 * Deduplicated and ref-counted across components; call the returned function on cleanup.
 */
export function watchGameLikes(targets: ReadonlyArray<{ author: string; packageName: string }>): () => void {
  ensureDirectorySubscription()
  const added: string[] = []
  const unique = new Set<string>()
  for (const target of targets) {
    if (!isHexPubkey(target.author) || !target.packageName.trim()) continue
    try {
      const coord = gameLikeCoordinate(target.author, target.packageName)
      if (unique.has(coord)) continue
      unique.add(coord)
      watchedRefCounts.set(coord, (watchedRefCounts.get(coord) ?? 0) + 1)
      added.push(coord)
    } catch {
      /* Ignore non-addressable local games. */
    }
  }
  if (added.length) {
    scheduleLikeWatch()
    scheduleDeletionWatch()
  }

  let released = false
  return () => {
    if (released) return
    released = true
    for (const coord of added) {
      const next = (watchedRefCounts.get(coord) ?? 0) - 1
      if (next <= 0) watchedRefCounts.delete(coord)
      else watchedRefCounts.set(coord, next)
    }
    scheduleLikeWatch()
    scheduleDeletionWatch()
  }
}

/** Publish a NIP-25 like or NIP-09 unlike for a game listing. */
export async function toggleGameLike(target: GameLikeTarget, viewer: string): Promise<'liked' | 'unliked'> {
  ensureDirectorySubscription()
  if (!isHexPubkey(viewer)) throw new Error('Sign in to like games.')
  const coordinate = gameLikeCoordinate(target.author, target.packageName)
  const gameKey = `${target.author.toLowerCase()}/${target.packageName.trim()}`
  if (busyKeys.has(gameKey)) {
    throw new Error('Like update already in progress.')
  }

  busyKeys.add(gameKey)
  recomputeAndEmit()

  try {
    const [{ resolveBrowserSigner }, { publishPublicNostr }] = await Promise.all([
      import('./presence.ts'),
      import('./nostr-bus.ts'),
    ])
    const signer = await resolveBrowserSigner(viewer)
    if (!signer) throw new Error('Sign in to like games.')

    const tombstones = buildDeletionTombstones(rawDeletions.values())
    const { byCoordinate } = summarizeGameLikes(
      rawLikes.values(),
      tombstones,
      (pk) => isSocialGraphAuthorAllowed(pk),
      viewer,
    )
    const existing = byCoordinate.get(coordinate)
    const reactKey = `${viewer}:${coordinate}`

    if (existing?.likedByViewer && existing.viewerReactions.length > 0) {
      const nowSec = Math.max(Math.floor(Date.now() / 1000), ownReactionTime.get(reactKey) ?? 0)
      const draft = buildGameUnlikeDraft(existing.viewerReactions, nowSec)
      const signed = await signer.signEvent(draft)
      if (!signed || signed.kind !== DELETION_KIND || signed.pubkey !== viewer || !verifyEvent(signed)) {
        throw new Error('Could not verify unlike event.')
      }
      const res = await publishPublicNostr(signed, { relays: directoryRelays, includeP2P: true })
      if (!res.accepted) throw new Error('No relay accepted the update. Try again in a moment.')
      ownReactionTime.set(reactKey, signed.created_at)
      ingestDeletionEvent(signed)
      return 'unliked'
    } else {
      const nowSec = Math.max(Math.floor(Date.now() / 1000), (ownReactionTime.get(reactKey) ?? 0) + 1)
      const draft = buildGameLikeDraft(target, nowSec)
      const signed = await signer.signEvent(draft)
      if (!signed || signed.kind !== REACTION_KIND || signed.pubkey !== viewer || !verifyEvent(signed)) {
        throw new Error('Could not verify like event.')
      }
      const res = await publishPublicNostr(signed, { relays: directoryRelays, includeP2P: true })
      if (!res.accepted) throw new Error('No relay accepted the like. Try again in a moment.')
      ownReactionTime.set(reactKey, signed.created_at)
      ingestLikeEvent(signed)
      return 'liked'
    }
  } finally {
    busyKeys.delete(gameKey)
    recomputeAndEmit()
  }
}

export function resetGameLikesForTests(): void {
  clearTimeout(likesTimer)
  clearTimeout(deletionsTimer)
  likesSub?.close()
  likesSub = null
  deletionsSub?.close()
  deletionsSub = null
  likesCoordKey = ''
  deletionsIdKey = ''
  rawLikes.clear()
  rawDeletions.clear()
  ownReactionTime.clear()
  watchedRefCounts.clear()
  busyKeys.clear()
  recomputeAndEmit()
}
