// NIP-22 (kind 1111) comments matching Zapstore & Haps exact tag format,
// paired with NIP-25 (kind 7) likes and NIP-09 (kind 5) unlikes/deletions,
// strictly filtered and counted within the viewer's non-overmuted social graph.
import { verifyEvent, type Event, type EventTemplate } from 'nostr-tools/pure'
import { isHexPubkey, type PublisherRelationship } from './publisher-trust.ts'

export const GAME_LISTING_KIND = 32267
export const LEGACY_HAPS_KIND = 30078
export const COMMENT_KIND = 1111
export const REACTION_KIND = 7
export const DELETION_KIND = 5

export const MAX_COMMENT_LENGTH = 4000
export const MAX_RAW_COMMENTS = 400
export const MAX_RAW_REACTIONS = 2000
export const MAX_RAW_DELETIONS = 1000
const FUTURE_SLACK = 300

const GAME_LISTING_KIND_STR = String(GAME_LISTING_KIND)
const COMMENT_KIND_STR = String(COMMENT_KIND)
const REACTION_KIND_STR = String(REACTION_KIND)

const POSITIVE_LIKE_CONTENT = new Set(['', '+', '❤️', '❤', '♥', '👍', '🤙', '🔥'])

export type CommentSort = 'top' | 'new'

export interface CommentAnchor {
  coordinate: string
  pubkey: string
  appId: string
}

export interface CommentParent {
  id: string
  pubkey: string
}

export interface ParsedComment {
  id: string
  pubkey: string
  createdAt: number
  content: string
  parentId?: string
  version?: string
  event: Event
}

export interface ParsedCommentLike {
  id: string
  pubkey: string
  targetId: string
  createdAt: number
  event: Event
}

export interface ParsedDeletion {
  id: string
  pubkey: string
  targetIds: string[]
  createdAt: number
}

export interface CommentLikeSummary {
  count: number
  likers: string[]
  likedByViewer: boolean
  viewerReactions: Array<{ id: string; createdAt: number }>
}

export interface CommentThreadItem {
  comment: ParsedComment
  replies: ParsedComment[]
}

function isCanonicalHex64(value: unknown): value is string {
  return isHexPubkey(value)
}

function isCanonicalSig(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{128}$/.test(value)
}

function cleanAndVerify(
  event: Event,
  expectedKind: number,
  maxContentLen: number,
  maxTags: number,
  nowSec: number,
): Event | null {
  if (!event || event.kind !== expectedKind) return null
  if (!isCanonicalHex64(event.id) || !isCanonicalHex64(event.pubkey) || !isCanonicalSig(event.sig)) return null
  if (
    !Number.isSafeInteger(event.created_at) ||
    event.created_at < 0 ||
    event.created_at > nowSec + FUTURE_SLACK
  ) {
    return null
  }
  if (typeof event.content !== 'string' || event.content.length > maxContentLen) return null
  if (!Array.isArray(event.tags) || event.tags.length > maxTags) return null
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag.length > 16) return null
    for (const part of tag) {
      if (typeof part !== 'string' || part.length > 1024) return null
    }
  }
  // Rebuild plain wire object so nostr-tools verification symbol cache cannot mask mutations.
  const clean: Event = {
    id: event.id,
    pubkey: event.pubkey,
    created_at: event.created_at,
    kind: event.kind,
    tags: event.tags.map((t) => t.slice()),
    content: event.content,
    sig: event.sig,
  }
  return verifyEvent(clean) ? clean : null
}

function tagValue(event: Event, name: string): string | undefined {
  const match = event.tags.find((t) => t[0] === name && typeof t[1] === 'string')
  return match?.[1]
}

export function gameCommentAnchor(publisher: string, packageName: string): CommentAnchor {
  const normalizedPubkey = publisher.toLowerCase()
  const appId = packageName.trim()
  if (!isCanonicalHex64(normalizedPubkey) || !appId) {
    throw new Error('Invalid game comment anchor.')
  }
  return {
    coordinate: `${GAME_LISTING_KIND_STR}:${normalizedPubkey}:${appId}`,
    pubkey: normalizedPubkey,
    appId,
  }
}

export function legacyHapsCoordinate(publisher: string, packageName: string): string {
  return `${LEGACY_HAPS_KIND}:${publisher.toLowerCase()}:haps/package/${packageName.trim()}`
}

/**
 * Exact Zapstore / Haps NIP-22 comment tags on a kind 32267 listing:
 * top-level comments target `A`/`K`/`P` + `a`/`k`/`p` + `i` (+ optional `v`);
 * replies keep the app root in `A`/`K`/`P` and point `e`/`k`/`p` at the parent comment.
 */
export function commentTags(anchor: CommentAnchor, parent?: CommentParent, version = ''): string[][] {
  const tags: string[][] = [
    ['A', anchor.coordinate],
    ['K', GAME_LISTING_KIND_STR],
    ['P', anchor.pubkey],
    ...(parent
      ? [
          ['e', parent.id],
          ['k', COMMENT_KIND_STR],
          ['p', parent.pubkey],
        ]
      : [
          ['a', anchor.coordinate],
          ['k', GAME_LISTING_KIND_STR],
          ['p', anchor.pubkey],
        ]),
    ['i', anchor.appId],
  ]
  if (!parent && version.trim()) {
    tags.push(['v', version.trim().slice(0, 100)])
  }
  return tags
}

export function buildCommentDraft(
  anchor: CommentAnchor,
  content: string,
  parent?: CommentParent,
  version = '',
  nowSeconds = Math.floor(Date.now() / 1000),
): EventTemplate {
  const body = content.trim()
  if (!body || body.length > MAX_COMMENT_LENGTH) {
    throw new Error(`Comment must be 1–${MAX_COMMENT_LENGTH} characters.`)
  }
  return {
    kind: COMMENT_KIND,
    created_at: nowSeconds,
    tags: commentTags(anchor, parent, version),
    content: body,
  }
}

/**
 * NIP-25 like on a NIP-22 comment, matching nostreddit / iris-social conventions.
 */
export function buildCommentLikeDraft(
  comment: { id: string; pubkey: string },
  nowSeconds = Math.floor(Date.now() / 1000),
): EventTemplate {
  if (!isCanonicalHex64(comment.id) || !isCanonicalHex64(comment.pubkey)) {
    throw new Error('Invalid comment target.')
  }
  return {
    kind: REACTION_KIND,
    created_at: nowSeconds,
    tags: [
      ['e', comment.id, '', comment.pubkey],
      ['p', comment.pubkey],
      ['k', COMMENT_KIND_STR],
    ],
    content: '+',
  }
}

/**
 * NIP-09 deletion for unliking one or more of the viewer's own kind-7 reaction events.
 */
export function buildUnlikeDraft(
  reactions: ReadonlyArray<{ id: string; createdAt: number }>,
  nowSeconds = Math.floor(Date.now() / 1000),
): EventTemplate {
  const valid = reactions.filter((r) => isCanonicalHex64(r.id))
  if (!valid.length) {
    throw new Error('No like event to remove.')
  }
  const createdAt = Math.max(nowSeconds, ...valid.map((r) => r.createdAt))
  return {
    kind: DELETION_KIND,
    created_at: createdAt,
    tags: [...valid.map((r) => ['e', r.id]), ['k', REACTION_KIND_STR]],
    content: '',
  }
}

/** Verify signature and check that a kind 1111 comment belongs to this game's coordinate/release scope. */
export function parseComment(
  event: Event,
  coordinates: ReadonlySet<string>,
  releaseEventIds?: ReadonlySet<string>,
  nowSec = Math.floor(Date.now() / 1000),
): ParsedComment | null {
  const clean = cleanAndVerify(event, COMMENT_KIND, MAX_COMMENT_LENGTH, 64, nowSec)
  if (!clean) return null
  const content = clean.content.trim()
  if (!content || content.length > MAX_COMMENT_LENGTH) return null

  const rootCoord = tagValue(clean, 'A')
  const rootEvent = tagValue(clean, 'E')
  const matchesCoord = Boolean(rootCoord && coordinates.has(rootCoord))
  const matchesRelease = Boolean(rootEvent && releaseEventIds?.has(rootEvent))
  if (!matchesCoord && !matchesRelease) return null

  const parentKind = tagValue(clean, 'k')
  const parentEvent = tagValue(clean, 'e')
  const parentId =
    parentKind === COMMENT_KIND_STR && parentEvent && isCanonicalHex64(parentEvent) && parentEvent !== clean.id
      ? parentEvent
      : undefined
  const version = tagValue(clean, 'v')?.trim().slice(0, 100) || undefined

  return {
    id: clean.id,
    pubkey: clean.pubkey,
    createdAt: clean.created_at,
    content,
    parentId,
    version,
    event: clean,
  }
}

/** Verify signature and parse a positive NIP-25 like targeting a comment (last lowercase `e` tag). */
export function parseCommentLike(
  event: Event,
  knownCommentIds?: ReadonlySet<string>,
  nowSec = Math.floor(Date.now() / 1000),
): ParsedCommentLike | null {
  const clean = cleanAndVerify(event, REACTION_KIND, 64, 64, nowSec)
  if (!clean) return null
  if (!POSITIVE_LIKE_CONTENT.has(clean.content.trim())) return null

  const eTags = clean.tags.filter((t) => t[0] === 'e' && isCanonicalHex64(t[1]))
  const targetId = eTags.at(-1)?.[1]
  if (!targetId) return null
  if (knownCommentIds && !knownCommentIds.has(targetId)) return null

  return {
    id: clean.id,
    pubkey: clean.pubkey,
    targetId,
    createdAt: clean.created_at,
    event: clean,
  }
}

/** Verify signature and parse a NIP-09 deletion event referencing one or more event IDs. */
export function parseDeletion(
  event: Event,
  nowSec = Math.floor(Date.now() / 1000),
): ParsedDeletion | null {
  const clean = cleanAndVerify(event, DELETION_KIND, 1024, 128, nowSec)
  if (!clean) return null
  const targets = [...new Set(clean.tags.filter((t) => t[0] === 'e' && isCanonicalHex64(t[1])).map((t) => t[1]))]
  if (!targets.length) return null
  return {
    id: clean.id,
    pubkey: clean.pubkey,
    targetIds: targets,
    createdAt: clean.created_at,
  }
}

export function buildDeletionTombstones(deletions: Iterable<ParsedDeletion>): Map<string, number> {
  const tombstones = new Map<string, number>()
  for (const del of deletions) {
    for (const targetId of del.targetIds) {
      const key = `${del.pubkey}:${targetId}`
      const prev = tombstones.get(key)
      if (prev === undefined || del.createdAt > prev) {
        tombstones.set(key, del.createdAt)
      }
    }
  }
  return tombstones
}

export function isDeletedByAuthor(
  pubkey: string,
  eventId: string,
  createdAt: number,
  tombstones: ReadonlyMap<string, number>,
): boolean {
  const deletedAt = tombstones.get(`${pubkey}:${eventId}`)
  return deletedAt !== undefined && deletedAt >= createdAt
}

/**
 * Filter active (non-deleted) comments to only authors allowed by the social graph,
 * also excluding replies whose known in-memory ancestor was filtered out.
 */
export function filterVisibleComments(
  comments: Iterable<ParsedComment>,
  tombstones: ReadonlyMap<string, number>,
  isAuthorAllowed: (pubkey: string) => boolean,
): ParsedComment[] {
  const activeById = new Map<string, ParsedComment>()
  for (const comment of comments) {
    if (!isDeletedByAuthor(comment.pubkey, comment.id, comment.createdAt, tombstones)) {
      activeById.set(comment.id, comment)
    }
  }

  const allowedMemo = new Map<string, boolean>()
  const check = (comment: ParsedComment): boolean => {
    const cached = allowedMemo.get(comment.id)
    if (cached !== undefined) return cached
    if (!isAuthorAllowed(comment.pubkey)) {
      allowedMemo.set(comment.id, false)
      return false
    }
    const seen = new Set<string>([comment.id])
    let parentId = comment.parentId
    while (parentId) {
      if (seen.has(parentId)) break
      seen.add(parentId)
      const parent = activeById.get(parentId)
      if (!parent) break
      if (!isAuthorAllowed(parent.pubkey)) {
        allowedMemo.set(comment.id, false)
        return false
      }
      parentId = parent.parentId
    }
    allowedMemo.set(comment.id, true)
    return true
  }

  const out: ParsedComment[] = []
  for (const comment of activeById.values()) {
    if (check(comment)) out.push(comment)
  }
  return out
}

/**
 * Count unique active likes per comment strictly from non-overmuted in-graph likers.
 * Also tracks the viewer's own active like event IDs so unlike (kind 5) can remove them cleanly.
 */
export function summarizeCommentLikes(
  likes: Iterable<ParsedCommentLike>,
  tombstones: ReadonlyMap<string, number>,
  isLikerAllowed: (pubkey: string) => boolean,
  viewerPubkey: string | null = null,
): Map<string, CommentLikeSummary> {
  const byTarget = new Map<
    string,
    { likers: Set<string>; viewerReactions: Array<{ id: string; createdAt: number }> }
  >()

  for (const like of likes) {
    if (isDeletedByAuthor(like.pubkey, like.id, like.createdAt, tombstones)) continue
    if (!isLikerAllowed(like.pubkey)) continue
    let bucket = byTarget.get(like.targetId)
    if (!bucket) {
      bucket = { likers: new Set<string>(), viewerReactions: [] }
      byTarget.set(like.targetId, bucket)
    }
    bucket.likers.add(like.pubkey)
    if (viewerPubkey && like.pubkey === viewerPubkey) {
      bucket.viewerReactions.push({ id: like.id, createdAt: like.createdAt })
    }
  }

  const result = new Map<string, CommentLikeSummary>()
  for (const [targetId, bucket] of byTarget) {
    const likers = [...bucket.likers]
    result.set(targetId, {
      count: likers.length,
      likers,
      likedByViewer: bucket.viewerReactions.length > 0,
      viewerReactions: bucket.viewerReactions,
    })
  }
  return result
}

/** Lower score means closer in the social graph (tie-breaker for equal like counts in Top order). */
export function commentProximityRank(
  relationship: Pick<PublisherRelationship, 'self' | 'isRoot' | 'follows' | 'friendsCount' | 'distance'>,
  isPublisher = false,
): number {
  if (relationship.self || isPublisher) return 0
  if (relationship.isRoot || relationship.follows) return 1
  if (relationship.friendsCount > 0 || relationship.distance === 2) return 2
  if (relationship.distance !== null && relationship.distance > 0) return relationship.distance
  return 99
}

export interface BuildThreadOptions {
  order?: CommentSort
  likes?: ReadonlyMap<string, CommentLikeSummary>
  proximityFor?: (pubkey: string) => number
}

/**
 * Group visible comments into 2-level threads (top-level comments sorted by Top or Newest,
 * replies kept chronological oldest-first so conversations read naturally).
 */
export function buildCommentThreads(
  comments: Iterable<ParsedComment>,
  options: BuildThreadOptions = {},
): CommentThreadItem[] {
  const order = options.order ?? 'top'
  const likes = options.likes
  const proximityFor = options.proximityFor

  const byId = new Map<string, ParsedComment>()
  for (const c of comments) byId.set(c.id, c)

  const roots: ParsedComment[] = []
  const repliesByRoot = new Map<string, ParsedComment[]>()

  const findRootId = (comment: ParsedComment): string | null => {
    let cur: ParsedComment | undefined = comment
    const seen = new Set<string>([comment.id])
    while (cur?.parentId) {
      if (seen.has(cur.parentId)) return null
      seen.add(cur.parentId)
      const parent = byId.get(cur.parentId)
      if (!parent) return null
      if (!parent.parentId) return parent.id
      cur = parent
    }
    return null
  }

  for (const comment of byId.values()) {
    const rootId = comment.parentId ? findRootId(comment) : null
    if (rootId) {
      const list = repliesByRoot.get(rootId) ?? []
      list.push(comment)
      repliesByRoot.set(rootId, list)
    } else {
      roots.push(comment)
    }
  }

  roots.sort((a, b) => {
    if (order === 'top') {
      const likesDiff = (likes?.get(b.id)?.count ?? 0) - (likes?.get(a.id)?.count ?? 0)
      if (likesDiff !== 0) return likesDiff
      if (proximityFor) {
        const proxDiff = proximityFor(a.pubkey) - proximityFor(b.pubkey)
        if (proxDiff !== 0) return proxDiff
      }
    }
    return b.createdAt - a.createdAt || a.id.localeCompare(b.id)
  })

  return roots.map((comment) => {
    const replies = (repliesByRoot.get(comment.id) ?? []).sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    )
    return { comment, replies }
  })
}

export function formatRelativeTime(unixSec: number, nowSec = Math.floor(Date.now() / 1000)): string {
  const delta = Math.max(0, nowSec - unixSec)
  if (delta < 45) return 'just now'
  if (delta < 3600) return `${Math.max(1, Math.floor(delta / 60))}m ago`
  if (delta < 86_400) return `${Math.floor(delta / 3600)}h ago`
  if (delta < 86_400 * 14) return `${Math.floor(delta / 86_400)}d ago`
  try {
    return new Date(unixSec * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
  } catch {
    return ''
  }
}
