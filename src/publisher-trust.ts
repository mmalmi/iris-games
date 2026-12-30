import type { SocialGraph } from 'nostr-social-graph'
import type { Event } from 'nostr-tools/pure'
import { sanitizeHtreePictureUrl } from './htree-picture.ts'

/** Default Iris public social graph root (matches Haps, Iris Social and Iris Git). */
export const PUBLIC_SOCIAL_ROOT = '4523be58d395b1b196a9b8c82b038b6895cb02b683d0c253a955068dba1facd0'
export const OVERMUTE_THRESHOLD = 3
export const MAX_VISIBLE_FOLLOW_DISTANCE = 5
export const MAX_DISCOVERY_LIKE_DISTANCE = 2
export const UNKNOWN_FOLLOW_DISTANCE = 1000
export const LIKE_WEIGHT_DIRECT = 1.0
export const LIKE_WEIGHT_FOF = 0.5
export const LIKE_WEIGHT_HOP3 = 0.25
export const LIKE_WEIGHT_DISTANT = 0.1

const HEX_PUBKEY = /^[0-9a-f]{64}$/

export interface PublisherProfile {
  name?: string
  display_name?: string
  picture?: string
  about?: string
  lud16?: string
  lud06?: string
  created_at?: number
}

export interface PublisherRelationship {
  /** Subject is the signed-in viewer. */
  self: boolean
  /** Subject is the active discovery root. */
  isRoot: boolean
  /** Effective root directly follows the subject. */
  follows: boolean
  /** Viewer (or effective root when anonymous) publicly mutes the subject. */
  muted: boolean
  /** Shortest follow distance from effective root (0..N), or null if unreachable. */
  distance: number | null
  /** Count of usable direct follows of effective root who follow this subject. */
  friendsCount: number
  /** Overmuted verdict at threshold 3, matching Haps and Iris feeds. */
  overmuted: boolean
  /** True when projecting from the public social graph rather than a personal follow graph. */
  publicGraph: boolean
}

export function isHexPubkey(value: unknown): value is string {
  return typeof value === 'string' && HEX_PUBKEY.test(value)
}

export function emptyRelationship(
  subject: string,
  viewer: string | null,
  publicGraph: boolean,
): PublisherRelationship {
  return {
    self: viewer !== null && subject === viewer,
    isRoot: subject === (viewer ?? PUBLIC_SOCIAL_ROOT),
    follows: false,
    muted: false,
    distance: null,
    friendsCount: 0,
    overmuted: false,
    publicGraph,
  }
}

/**
 * Use the signed-in viewer as graph root once they have at least one follow
 * (or are the public root themselves); otherwise fall back to the public root.
 */
export function discoveryRoot(graph: SocialGraph, viewer: string | null): string {
  if (!viewer || !HEX_PUBKEY.test(viewer)) return PUBLIC_SOCIAL_ROOT
  if (viewer === PUBLIC_SOCIAL_ROOT) return viewer
  const { ids } = graph.getInternalData()
  return ids.has(viewer) && graph.getFollowedByUser(viewer).size > 0 ? viewer : PUBLIC_SOCIAL_ROOT
}

/**
 * Compute a read-only publisher relationship projection without allocating IDs
 * for unknown pubkeys in the social graph.
 */
export function computeRelationship(
  graph: SocialGraph,
  subject: string,
  viewer: string | null,
  effectiveRoot = graph.getRoot(),
): PublisherRelationship {
  const publicGraph = !viewer || effectiveRoot !== viewer
  if (!HEX_PUBKEY.test(subject)) return emptyRelationship(subject, viewer, publicGraph)

  const { ids } = graph.getInternalData()
  const known = ids.has(subject)
  const viewerKnown = viewer !== null && ids.has(viewer)
  const rootKnown = ids.has(effectiveRoot)
  const muteOwner = viewer ?? effectiveRoot
  const muteOwnerKnown = viewer !== null ? viewerKnown : rootKnown
  const mutedSet = muteOwnerKnown ? graph.getMutedByUser(muteOwner) : new Set<string>()
  const rootFollows = rootKnown ? graph.getFollowedByUser(effectiveRoot) : new Set<string>()

  const self = viewer !== null && subject === viewer
  const isRoot = subject === effectiveRoot
  const muted = known && mutedSet.has(subject)
  const follows = !isRoot && known && rootKnown && graph.isFollowing(effectiveRoot, subject)
  const overmuted = !self && !isRoot && known && graph.isOvermuted(subject, OVERMUTE_THRESHOLD)
  const rawDistance = isRoot ? 0 : known ? graph.getFollowDistance(subject) : UNKNOWN_FOLLOW_DISTANCE
  const distance = rawDistance < UNKNOWN_FOLLOW_DISTANCE ? rawDistance : null

  let friendsCount = 0
  if (known && rootFollows.size > 0) {
    for (const follower of graph.getFollowersByUser(subject)) {
      if (
        follower === effectiveRoot ||
        follower === viewer ||
        follower === subject ||
        !HEX_PUBKEY.test(follower) ||
        mutedSet.has(follower) ||
        !rootFollows.has(follower)
      )
        continue
      if (graph.isOvermuted(follower, OVERMUTE_THRESHOLD)) continue
      friendsCount++
    }
  }

  return {
    self,
    isRoot,
    follows,
    muted,
    distance,
    friendsCount,
    overmuted,
    publicGraph,
  }
}

/** Distance passed to @iris/svelte-ui SocialDistanceBadge (never marks anonymous public root as "You"). */
export function badgeDistance(relationship: PublisherRelationship): number | null {
  if (relationship.self) return 0
  if (relationship.isRoot && relationship.publicGraph) return null
  if (relationship.follows) return 1
  if (relationship.friendsCount > 0) return 2
  return relationship.distance !== null && relationship.distance > 0 ? relationship.distance : null
}

/** Whether SocialDistanceBadge renders a visible badge for this relationship. */
export function hasSocialBadge(relationship: PublisherRelationship): boolean {
  if (relationship.muted || relationship.self || relationship.follows || relationship.overmuted) return true
  const dist = badgeDistance(relationship)
  return dist !== null && dist <= 2
}

/** Concise hover and screen-reader label for the follow-distance badge. */
export function socialBadgeTitle(relationship: PublisherRelationship): string {
  if (relationship.muted) return relationship.publicGraph ? 'Muted in the public graph' : 'Muted'
  if (relationship.self) return 'You'
  if (relationship.follows) {
    return relationship.publicGraph ? 'Direct connection in the public graph' : 'Following'
  }
  if (relationship.overmuted) {
    return relationship.publicGraph
      ? 'More mutes than follows in the public graph'
      : 'More mutes than follows in your network'
  }
  const n = relationship.friendsCount
  if (n > 0) {
    return relationship.publicGraph
      ? `Followed by ${n} ${n === 1 ? 'account' : 'accounts'} in the public graph`
      : `Followed by ${n} ${n === 1 ? 'person' : 'people'} you follow`
  }
  return ''
}

export function cleanName(value: unknown): string {
  if (typeof value !== 'string') return ''
  const clean = value.replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, '').trim()
  if (/npub1|nhash1|^[0-9a-f]{64}$/i.test(clean)) return ''
  return Array.from(clean).slice(0, 40).join('')
}

export function cleanAbout(value: unknown): string {
  if (typeof value !== 'string') return ''
  return Array.from(
    value
      .replace(/\r\n?/g, '\n')
      .replace(/[^\S\n]+/g, ' ')
      .replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, (ch) => (ch === '\n' ? '\n' : ''))
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  )
    .slice(0, 280)
    .join('')
}

export interface FollowedBySummary {
  pubkeys: string[]
  total: number
}

/**
 * Sample direct follows of `effectiveRoot` who follow `subject` (up to `limit` pubkeys plus total count),
 * plus whether `subject` directly follows `viewer`. Read-only; never allocates new IDs in `graph`.
 */
export function computeSocialContext(
  graph: SocialGraph,
  subject: string,
  viewer: string | null,
  effectiveRoot = graph.getRoot(),
  limit = 3,
): { followedBy: FollowedBySummary; followsViewer: boolean } {
  if (!HEX_PUBKEY.test(subject)) {
    return { followedBy: { pubkeys: [], total: 0 }, followsViewer: false }
  }
  const { ids } = graph.getInternalData()
  if (!ids.has(subject)) {
    return { followedBy: { pubkeys: [], total: 0 }, followsViewer: false }
  }
  const viewerKnown = viewer !== null && ids.has(viewer)
  const rootKnown = ids.has(effectiveRoot)
  const muteOwner = viewer ?? effectiveRoot
  const muteOwnerKnown = viewer !== null ? viewerKnown : rootKnown
  const mutedSet = muteOwnerKnown ? graph.getMutedByUser(muteOwner) : new Set<string>()
  const rootFollows = rootKnown ? graph.getFollowedByUser(effectiveRoot) : new Set<string>()
  const pubkeys: string[] = []
  let total = 0
  if (rootFollows.size > 0) {
    for (const follower of graph.getFollowersByUser(subject)) {
      if (
        follower === effectiveRoot ||
        follower === viewer ||
        follower === subject ||
        !HEX_PUBKEY.test(follower) ||
        mutedSet.has(follower) ||
        !rootFollows.has(follower)
      )
        continue
      if (graph.isOvermuted(follower, OVERMUTE_THRESHOLD)) continue
      total++
      if (pubkeys.length < limit) pubkeys.push(follower)
    }
  }
  const followsViewer = Boolean(viewer && viewer !== subject && viewerKnown && graph.isFollowing(subject, viewer))
  return { followedBy: { pubkeys, total }, followsViewer }
}

export function sanitizePictureUrl(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 2048) return ''
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return ''
    if (url.username || url.password) return ''
    return url.href
  } catch {
    return ''
  }
}

/** Accept either a public HTTP(S) picture URL or a verified `htree://` / `nhash://` raster picture. */
export function sanitizeProfilePictureUrl(value: unknown): string {
  return sanitizePictureUrl(value) || sanitizeHtreePictureUrl(value)
}

export function parseProfileEvent(event: Pick<Event, 'kind' | 'content' | 'created_at'>): PublisherProfile | null {
  if (event.kind !== 0 || typeof event.content !== 'string' || event.content.length > 65536) return null
  try {
    const raw = JSON.parse(event.content)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const data = raw as Record<string, unknown>
    const display_name = cleanName(data.display_name ?? data.displayName)
    const name = cleanName(data.name ?? data.username)
    const picture = sanitizeProfilePictureUrl(data.picture ?? data.image)
    const about = cleanAbout(data.about)
    const lud16 = typeof data.lud16 === 'string' && data.lud16.trim().length > 0 && data.lud16.trim().length <= 512
      ? data.lud16.trim()
      : undefined
    const lud06 = typeof data.lud06 === 'string' && data.lud06.trim().length > 0 && data.lud06.trim().length <= 1024
      ? data.lud06.trim()
      : undefined
    if (!display_name && !name && !picture && !about && !lud16 && !lud06) return null
    return {
      ...(display_name ? { display_name } : {}),
      ...(name ? { name } : {}),
      ...(picture ? { picture } : {}),
      ...(about ? { about } : {}),
      ...(lud16 ? { lud16 } : {}),
      ...(lud06 ? { lud06 } : {}),
      created_at: event.created_at,
    }
  } catch {
    return null
  }
}

export type SessionAccess = 'link' | 'open' | 'follows' | 'fof'

export interface SessionAdmission {
  allowed: boolean
  reason?: string
  relationship?: PublisherRelationship
}

/**
 * Evaluate whether a Nostr-authenticated guest is allowed to join a host's
 * multiplayer session under the host's personal social graph.
 */
export function evaluateSessionAccess(
  graph: SocialGraph | undefined,
  hostPubkey: string,
  guestPubkey: string,
  access: SessionAccess,
): SessionAdmission {
  if (access === 'link' || access === 'open') return { allowed: true }
  if (!isHexPubkey(hostPubkey) || !isHexPubkey(guestPubkey)) {
    return { allowed: false, reason: 'Sign in required.' }
  }
  if (guestPubkey === hostPubkey) return { allowed: true }
  if (!graph) {
    return { allowed: false, reason: 'Host social graph is still loading.' }
  }
  const rel = computeRelationship(graph, guestPubkey, hostPubkey, hostPubkey)
  if (rel.muted) {
    return { allowed: false, reason: 'Access denied by host.', relationship: rel }
  }
  if (rel.overmuted) {
    return { allowed: false, reason: 'Account is muted in the host network.', relationship: rel }
  }
  if (access === 'follows') {
    return rel.follows
      ? { allowed: true, relationship: rel }
      : { allowed: false, reason: 'This session is limited to people the host follows.', relationship: rel }
  }
  // Friends of friends (distance <= 2 from host)
  const inFof = rel.follows || rel.friendsCount > 0 || (rel.distance !== null && rel.distance <= 2)
  return inFof
    ? { allowed: true, relationship: rel }
    : { allowed: false, reason: 'This session is limited to friends of friends.', relationship: rel }
}

export function explicitPublisherName(
  profile?: PublisherProfile | null,
  fallback = '',
): string {
  const explicit = cleanName(profile?.display_name) || cleanName(profile?.name)
  if (explicit) return explicit
  return cleanName(fallback)
}

/**
 * Whether an author is visible in public store discovery (matches iris-social / iris-graph):
 * - Always allows the signed-in viewer (`self`).
 * - Always hides directly muted authors.
 * - Allows the official store publisher (`isOfficial`) unless directly muted.
 * - Allows the active discovery root and direct follows (unless directly muted).
 * - Hides overmuted authors and authors beyond `MAX_VISIBLE_FOLLOW_DISTANCE` (or unreachable).
 */
export function isAuthorVisible(
  relationship: PublisherRelationship,
  isOfficial = false,
  maxDistance = MAX_VISIBLE_FOLLOW_DISTANCE,
): boolean {
  if (relationship.self) return true
  if (relationship.muted) return false
  if (isOfficial) return true
  if (relationship.isRoot || relationship.follows) return true
  if (relationship.overmuted) return false
  return relationship.distance !== null && relationship.distance <= maxDistance
}

/**
 * Fast read-only O(1) social-graph check for pre-parse / pre-verify ingress filtering.
 * Never allocates IDs in `graph` for unknown pubkeys.
 */
export function isPubkeyAllowedInGraph(
  graph: SocialGraph | undefined,
  pubkey: string,
  viewer: string | null,
  effectiveRoot: string,
  officialAuthor?: string,
  maxDistance = MAX_VISIBLE_FOLLOW_DISTANCE,
): boolean {
  if (!HEX_PUBKEY.test(pubkey)) return false
  if (viewer !== null && pubkey === viewer) return true
  if (!graph) {
    return pubkey === officialAuthor || pubkey === effectiveRoot
  }
  const { ids } = graph.getInternalData()
  const known = ids.has(pubkey)
  const muteOwner = viewer ?? effectiveRoot
  if (known && ids.has(muteOwner) && graph.isMuting(muteOwner, pubkey)) {
    return false
  }
  if (officialAuthor && pubkey === officialAuthor) return true
  if (pubkey === effectiveRoot) return true
  if (!known) return false
  if (ids.has(effectiveRoot) && graph.isFollowing(effectiveRoot, pubkey)) return true
  if (viewer !== null && ids.has(viewer) && graph.isFollowing(viewer, pubkey)) return true
  if (graph.isOvermuted(pubkey, OVERMUTE_THRESHOLD)) return false
  const distance = graph.getFollowDistance(pubkey)
  return distance >= 0 && distance <= maxDistance
}

/**
 * Social-distance weight for a verified in-graph liker relationship
 * (matches `StoreSocialFilter::like_weight_hex` in `native/src/social.rs`).
 */
export function likeWeightForRelationship(relationship: PublisherRelationship): number {
  if (relationship.self) return LIKE_WEIGHT_DIRECT
  if (relationship.muted) return 0
  if (relationship.isRoot || relationship.follows) return LIKE_WEIGHT_DIRECT
  if (relationship.overmuted) return 0
  if (relationship.distance === 0 || relationship.distance === 1) return LIKE_WEIGHT_DIRECT
  if (relationship.distance === 2 || relationship.friendsCount > 0) return LIKE_WEIGHT_FOF
  if (relationship.distance === 3) return LIKE_WEIGHT_HOP3
  if (
    relationship.distance !== null &&
    relationship.distance > 3 &&
    relationship.distance <= MAX_VISIBLE_FOLLOW_DISTANCE
  ) {
    return LIKE_WEIGHT_DISTANT
  }
  return 0
}

/**
 * Fast read-only O(1) social-distance like weight directly from `graph` without
 * allocating IDs or requiring `pubkey` to be in the watched publisher set.
 */
export function likeWeightInGraph(
  graph: SocialGraph | undefined,
  pubkey: string,
  viewer: string | null,
  effectiveRoot: string,
): number {
  if (!HEX_PUBKEY.test(pubkey)) return 0
  if (viewer !== null && pubkey === viewer) return LIKE_WEIGHT_DIRECT
  if (!graph) {
    return pubkey === effectiveRoot ? LIKE_WEIGHT_DIRECT : 0
  }
  const { ids } = graph.getInternalData()
  const known = ids.has(pubkey)
  const muteOwner = viewer ?? effectiveRoot
  if (known && ids.has(muteOwner) && graph.isMuting(muteOwner, pubkey)) {
    return 0
  }
  if (pubkey === effectiveRoot) return LIKE_WEIGHT_DIRECT
  if (!known) return 0
  if (ids.has(effectiveRoot) && graph.isFollowing(effectiveRoot, pubkey)) return LIKE_WEIGHT_DIRECT
  if (viewer !== null && ids.has(viewer) && graph.isFollowing(viewer, pubkey)) return LIKE_WEIGHT_DIRECT
  if (graph.isOvermuted(pubkey, OVERMUTE_THRESHOLD)) return 0
  const distance = graph.getFollowDistance(pubkey)
  if (distance === 0 || distance === 1) return LIKE_WEIGHT_DIRECT
  if (distance === 2) return LIKE_WEIGHT_FOF
  if (distance === 3) return LIKE_WEIGHT_HOP3
  if (distance > 3 && distance <= MAX_VISIBLE_FOLLOW_DISTANCE) return LIKE_WEIGHT_DISTANT
  return 0
}
