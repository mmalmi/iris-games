import { writable } from 'svelte/store'
import type { Event } from 'nostr-tools/pure'
import type { Filter } from 'nostr-tools/filter'

const SETTINGS_STORAGE_KEY = 'iris-games.settings.v1'

function readInitialP2PEnabled(): boolean {
  try {
    const raw = globalThis.localStorage?.getItem(SETTINGS_STORAGE_KEY)
    if (!raw || raw.length > 4096) return true
    const parsed = JSON.parse(raw) as { p2pSharing?: unknown }
    return typeof parsed?.p2pSharing === 'boolean' ? parsed.p2pSharing : true
  } catch {
    return true
  }
}

interface NetworkInformationLike {
  saveData?: boolean
  type?: string
  addEventListener?: (type: 'change', listener: () => void) => void
}

export function detectMeteredConnection(): boolean {
  try {
    const nav = globalThis.navigator as (Navigator & { connection?: NetworkInformationLike }) | undefined
    const conn = nav?.connection
    if (!conn) return false
    return Boolean(conn.saveData || conn.type === 'cellular')
  } catch {
    return false
  }
}

/**
 * Strictly public Nostr kinds admitted on the Iris Games P2P nostr-pubsub feed.
 * Private kinds (4, 13, 14, 1059, 1060) and ephemeral kinds (20000..29999) are never admitted.
 */
export const PUBLIC_P2P_NOSTR_KINDS = [
  0, // Profiles
  3, // Public follow lists
  5, // Public NIP-09 deletions (comment/reaction unlikes)
  7, // Public reactions (live stream reactions, comment likes)
  1111, // Public NIP-22 game comments
  1311, // Public live stream chat messages
  7368, // Public NostrIdentity device rosters and facet acceptances
  10000, // Public mute lists
  10063, // Public BUD-03 Blossom server lists
  30064, // Public Hashtree root announcements (nostr-event-index)
  30078, // Haps releases, open game sessions
  30311, // Public live game broadcasts
  30315, // Public NIP-38 game presence
  30402, // Public classifieds (item catalog)
  32267, // Haps game package heads
] as const

const PUBLIC_P2P_KIND_SET: ReadonlySet<number> = new Set(PUBLIC_P2P_NOSTR_KINDS)
const DURABLE_INDEX_KIND_SET: ReadonlySet<number> = new Set([0, 3, 10000, 10063, 32267])

/** Max serialized event size accepted on P2P pubsub (stays below FIPS_NOSTR_PUBSUB_MAX_FRAME_BYTES = 65525). */
export const MAX_P2P_NOSTR_FRAME_BYTES = 48 * 1024
export const MAX_P2P_SEEDED_EVENT_BYTES = 16 * 1024

/** Idle/store baseline upload cap for unknown WAN peers (384 KiB/s). */
export const IDLE_UPLOAD_BYTES_PER_SEC = 384 * 1024
/** Idle/store upload cap for reciprocating unknown WAN peers (2 MiB/s). */
export const IDLE_HELPFUL_UPLOAD_BYTES_PER_SEC = 2 * 1024 * 1024
/** Idle/store friend upload cap on metered/cellular connections (4 MiB/s). Desktop/Wi-Fi friends are unlimited. */
export const METERED_IDLE_FRIEND_BYTES_PER_SEC = 4 * 1024 * 1024
/** Soft LAN upload cap while a solo game is active (16 MiB/s). */
export const SOLO_LAN_UPLOAD_BYTES_PER_SEC = 16 * 1024 * 1024
/** Soft friend WAN upload cap while a solo game is active (1 MiB/s). */
export const SOLO_FRIEND_UPLOAD_BYTES_PER_SEC = 1024 * 1024
/** All strangers together while a solo game is active (192 KiB/s). */
export const SOLO_OTHER_UPLOAD_BYTES_PER_SEC = 192 * 1024
/** Soft LAN upload cap while multiplayer/voice/stream is active (4 MiB/s). */
export const MULTIPLAYER_LAN_UPLOAD_BYTES_PER_SEC = 4 * 1024 * 1024
/** All friends outside the session together while multiplayer is active (256 KiB/s). */
export const MULTIPLAYER_FRIEND_UPLOAD_BYTES_PER_SEC = 256 * 1024
/** All strangers together while multiplayer is active (128 KiB/s). */
export const MULTIPLAYER_OTHER_UPLOAD_BYTES_PER_SEC = 128 * 1024
/** All players of the same session together (1 MiB/s): they wait for these files to play on. */
export const SESSION_UPLOAD_BYTES_PER_SEC = 1024 * 1024
/** One player of the session who is only reached through a relay, or anyone on a metered line (256 KiB/s). */
export const SESSION_SLOW_UPLOAD_BYTES_PER_SEC = 256 * 1024
/**
 * Tiny positive clamp for already-in-flight streams when paused/denied.
 * Note: UploadRateLimiter treats 0/null as unlimited, so we use a small positive trickle
 * for any already-in-flight stream while new serveBlob calls return null immediately.
 */
export const PAUSED_UPLOAD_BYTES_PER_SEC = 16 * 1024

/** Rolling upload rate above which the UI surfaces an active high-bandwidth indicator (1 MiB/s). */
export const HIGH_BANDWIDTH_BYTES_PER_SEC = 1024 * 1024
export const HIGH_BANDWIDTH_HOLDOFF_MS = 1500

export const MAX_INBOUND_BLOB_CONCURRENCY = 2
export const MAX_TRUSTED_INBOUND_BLOB_CONCURRENCY = 12
export const DEFAULT_P2P_DIRECT_TIMEOUT_MS = 1200
let measureBackgroundShare: (() => number) | undefined

/** During a match: how much of their limits friends and strangers may use, 0–1, going by the players' delay. */
export function setBackgroundShare(measure: () => number): () => void {
  measureBackgroundShare = measure
  return () => {
    if (measureBackgroundShare === measure) measureBackgroundShare = undefined
  }
}

export function backgroundShare(): number {
  return measureBackgroundShare?.() ?? 1
}

/** The last resort after every server failed. A peer who is playing sends a 2 MiB block slowly. */
export const DEFAULT_P2P_FALLBACK_TIMEOUT_MS = 12_000
export const DEFAULT_P2P_FALLBACK_HTL = 2

export type PeerClass = 'lan' | 'session' | 'friend' | 'other'
export type P2PActivityMode = 'idle' | 'solo' | 'multiplayer' | 'paused'

export function peerClassLabel(peerClass: PeerClass): string {
  if (peerClass === 'lan') return 'LAN'
  if (peerClass === 'session') return 'Players'
  if (peerClass === 'friend') return 'Friends'
  return 'Peers'
}

export function formatUploadRate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 B/s'
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`
  if (bps >= 1024) return `${Math.round(bps / 1024)} KB/s`
  return `${Math.round(bps)} B/s`
}

export function normalizeP2PPeerKey(peerId: string): string {
  const trimmed = peerId.trim().toLowerCase()
  if (trimmed.length === 66 && (trimmed.startsWith('02') || trimmed.startsWith('03'))) {
    return trimmed.slice(2)
  }
  return trimmed
}

export function isPrivateAppDTag(dTag: string | undefined): boolean {
  if (!dTag) return false
  return dTag.startsWith('iris-games/save/v1/') || dTag.startsWith('iris-games/save/v2/') || dTag.startsWith('crdt:')
}

export function isShortLivedSessionFilter(filter: Filter): boolean {
  const tTags = (filter as Record<string, unknown>)['#t']
  if (!Array.isArray(tTags)) return false
  return tTags.some((t) => typeof t === 'string' && (t === 'iris-game-session' || t.startsWith('iris-game:')))
}

/**
 * Decide whether a Nostr query filter should consult the durable Hashtree Nostr event index.
 * Skips private kinds, search queries, and 2-12 minute ephemeral presence/session/live streams
 * so browsing never wastes bandwidth fetching index B-tree blocks for transient state.
 */
export function isIndexableNostrFilter(filter: Filter): boolean {
  if (!filter || typeof filter !== 'object') return false
  if (typeof (filter as { search?: unknown }).search === 'string') return false
  const kinds = filter.kinds
  if (!Array.isArray(kinds) || kinds.length === 0) return false
  if (kinds.some((k) => !Number.isSafeInteger(k) || k < 0 || k > 65535)) return false
  if (kinds.some((k) => k === 4 || k === 13 || k === 14 || k === 1059 || k === 1060 || (k >= 20000 && k < 30000))) {
    return false
  }
  const dTags = (filter as Record<string, unknown>)['#d']
  if (Array.isArray(dTags) && dTags.some((d) => typeof d === 'string' && isPrivateAppDTag(d))) {
    return false
  }
  if (kinds.length === 1 && kinds[0] === 30402) return filter['#t']?.includes('iris-asset') === true
  if (kinds.every((k) => DURABLE_INDEX_KIND_SET.has(k) || k === 7368)) return true
  if (kinds.length === 1 && kinds[0] === 30078) {
    if (isShortLivedSessionFilter(filter)) return false
    return (
      Array.isArray(dTags) &&
      dTags.some(
        (d) => typeof d === 'string' && (d.startsWith('haps/release/') || d.startsWith('iris-games/public/v1/')),
      )
    )
  }
  return false
}

/**
 * Strict admission check for publishing or seeding an event on the public P2P nostr-pubsub feed.
 * Never leaks private saves, secret world-room checkpoints, or gift-wrapped link chat.
 */
export function isPublicP2PEvent(event: Pick<Event, 'kind' | 'tags' | 'content'>): boolean {
  if (!PUBLIC_P2P_KIND_SET.has(event.kind)) return false
  if (typeof event.content !== 'string' || event.content.length > MAX_P2P_NOSTR_FRAME_BYTES - 2048) {
    return false
  }
  if (!Array.isArray(event.tags) || event.tags.length > 512) return false
  if (event.kind === 30078) {
    const dTag = event.tags.find((t) => t[0] === 'd')?.[1]
    if (isPrivateAppDTag(dTag)) return false
  }
  return true
}

// --- Lightweight Peer Class Registry (keeps friend-chat / social modules lazy-loaded) ---

type PeerMatcher = (peerId: string) => boolean
const OBSERVED_FRIEND_TTL_MS = 15 * 60_000
const MAX_OBSERVED_FRIENDS = 256

let friendPeerMatcher: PeerMatcher | null = null
let lanPeerMatcher: PeerMatcher | null = null
const observedFriendPeers = new Map<string, number>()

export function registerFriendPeerMatcher(matcher: PeerMatcher | null): void {
  friendPeerMatcher = matcher
}

export function registerLanPeerMatcher(matcher: PeerMatcher | null): void {
  lanPeerMatcher = matcher
}

export function observeVerifiedFriendPeers(peerIds: Iterable<string>, nowMs = Date.now()): void {
  const expiresAt = nowMs + OBSERVED_FRIEND_TTL_MS
  for (const raw of peerIds) {
    const key = normalizeP2PPeerKey(raw)
    if (!/^[0-9a-f]{64}$/.test(key)) continue
    if (observedFriendPeers.has(key)) observedFriendPeers.delete(key)
    else if (observedFriendPeers.size >= MAX_OBSERVED_FRIENDS) {
      const oldest = observedFriendPeers.keys().next().value
      if (oldest !== undefined) observedFriendPeers.delete(oldest)
    }
    observedFriendPeers.set(key, expiresAt)
  }
}

export function clearObservedFriendPeers(): void {
  observedFriendPeers.clear()
}

export function isVerifiedFriendPeer(peerId: string, nowMs = Date.now()): boolean {
  const key = normalizeP2PPeerKey(peerId)
  if (!key) return false
  try {
    if (friendPeerMatcher && (friendPeerMatcher(peerId) || (key !== peerId && friendPeerMatcher(key)))) {
      return true
    }
  } catch {
    /* Ignore matcher errors. */
  }
  const expiresAt = observedFriendPeers.get(key)
  if (expiresAt === undefined) return false
  if (expiresAt <= nowMs) {
    observedFriendPeers.delete(key)
    return false
  }
  return true
}

export function isLanPeer(peerId: string): boolean {
  const key = normalizeP2PPeerKey(peerId)
  if (!key) return false
  try {
    if (lanPeerMatcher && (lanPeerMatcher(peerId) || (key !== peerId && lanPeerMatcher(key)))) {
      return true
    }
  } catch {
    /* Ignore matcher errors. */
  }
  return false
}

export function classifyP2PPeer(peerId: string, nowMs = Date.now()): PeerClass {
  if (isLanPeer(peerId)) return 'lan'
  if (isVerifiedFriendPeer(peerId, nowMs)) return 'friend'
  return 'other'
}

// --- Activity State & Tiered Bandwidth Policy ---

export interface P2PActivityState {
  enabled: boolean
  foregroundGame: boolean
  multiplayerActive: boolean
  streamActive: boolean
  pageHidden: boolean
  manuallyPaused?: boolean
  meteredConnection?: boolean
}

export interface P2PBudget {
  enabled: boolean
  mode: P2PActivityMode
  /** True when full idle/store sharing (including unknown peers) is active. */
  canServeBlobs: boolean
  /** True when at least one peer tier (LAN, friend, or other) may be served. */
  canServeAnyBlobs: boolean
  allowBackgroundWork: boolean
  pausedForGame: boolean
  throttledForGame: boolean
  manuallyPaused: boolean
  /** Baseline stranger upload cap (384 KiB/s idle, 16 KiB/s paused clamp). */
  uploadLimitBytesPerSecond: number
  /** Limits in bytes/sec: null = unlimited, 0 = denied/paused, >0 = rate cap. In a game all but LAN share theirs. */
  limits: Record<PeerClass, number | null>
  canServePeer: (peerClass: PeerClass) => boolean
  uploadLimitForPeer: (peerClass: PeerClass) => number | null
}

export function computeP2PBudget(state: P2PActivityState): P2PBudget {
  const manuallyPaused = Boolean(state.manuallyPaused)
  const metered = Boolean(state.meteredConnection)
  const pausedForGame = state.foregroundGame || state.multiplayerActive || state.streamActive
  const fullyPaused = !state.enabled || manuallyPaused || state.pageHidden

  let mode: P2PActivityMode
  if (fullyPaused) {
    mode = 'paused'
  } else if (state.multiplayerActive || state.streamActive) {
    mode = 'multiplayer'
  } else if (state.foregroundGame) {
    mode = 'solo'
  } else {
    mode = 'idle'
  }

  // Players of one session keep sharing in a hidden tab: their game goes on there too.
  const session =
    !state.enabled || manuallyPaused ? 0 : metered ? SESSION_SLOW_UPLOAD_BYTES_PER_SEC : SESSION_UPLOAD_BYTES_PER_SEC

  let limits: Record<PeerClass, number | null>
  if (mode === 'paused') {
    limits = { session, lan: 0, friend: 0, other: 0 }
  } else if (mode === 'idle') {
    limits = {
      session,
      lan: null,
      friend: metered ? METERED_IDLE_FRIEND_BYTES_PER_SEC : null,
      other: IDLE_UPLOAD_BYTES_PER_SEC,
    }
  } else if (mode === 'solo') {
    limits = {
      session,
      lan: SOLO_LAN_UPLOAD_BYTES_PER_SEC,
      friend: SOLO_FRIEND_UPLOAD_BYTES_PER_SEC,
      other: metered ? 0 : SOLO_OTHER_UPLOAD_BYTES_PER_SEC,
    }
  } else {
    // A live broadcast needs the line itself.
    const spare = !state.streamActive && !metered
    limits = {
      session,
      lan: MULTIPLAYER_LAN_UPLOAD_BYTES_PER_SEC,
      friend: spare ? MULTIPLAYER_FRIEND_UPLOAD_BYTES_PER_SEC : 0,
      other: spare ? MULTIPLAYER_OTHER_UPLOAD_BYTES_PER_SEC : 0,
    }
  }

  const idle = mode === 'idle'
  const canServePeer = (peerClass: PeerClass) => limits[peerClass] !== 0
  const uploadLimitForPeer = (peerClass: PeerClass) => limits[peerClass]

  return {
    enabled: state.enabled,
    mode,
    canServeBlobs: idle,
    canServeAnyBlobs: Object.values(limits).some((limit) => limit !== 0),
    allowBackgroundWork: idle,
    pausedForGame,
    throttledForGame: mode === 'solo' || mode === 'multiplayer',
    manuallyPaused,
    uploadLimitBytesPerSecond: idle ? IDLE_UPLOAD_BYTES_PER_SEC : PAUSED_UPLOAD_BYTES_PER_SEC,
    limits,
    canServePeer,
    uploadLimitForPeer,
  }
}

export interface PeerRateLimiterOptions {
  perPeerBurst?: number
  perPeerRefillPerSec?: number
  globalBurst?: number
  globalRefillPerSec?: number
  maxTrackedPeers?: number
  maxConsecutiveMisses?: number
  missCooldownMs?: number
  now?: () => number
}

interface PeerBucket {
  tokens: number
  lastMs: number
  consecutiveMisses: number
  cooldownUntil: number
}

/**
 * Per-peer + global token bucket with miss-storm cooldown to defend against
 * random-hash probing and Sybil inbound blob request floods before touching IDB or SHA-256.
 */
export class PeerRequestRateLimiter {
  private readonly perPeerBurst: number
  private readonly perPeerRefillPerSec: number
  private readonly globalBurst: number
  private readonly globalRefillPerSec: number
  private readonly maxTrackedPeers: number
  private readonly maxConsecutiveMisses: number
  private readonly missCooldownMs: number
  private readonly now: () => number
  private readonly peers = new Map<string, PeerBucket>()
  private globalTokens: number
  private globalLastMs: number

  constructor(options: PeerRateLimiterOptions = {}) {
    this.perPeerBurst = options.perPeerBurst ?? 24
    this.perPeerRefillPerSec = options.perPeerRefillPerSec ?? 8
    this.globalBurst = options.globalBurst ?? 48
    this.globalRefillPerSec = options.globalRefillPerSec ?? 20
    this.maxTrackedPeers = options.maxTrackedPeers ?? 128
    this.maxConsecutiveMisses = options.maxConsecutiveMisses ?? 20
    this.missCooldownMs = options.missCooldownMs ?? 15_000
    this.now = options.now ?? (() => Date.now())
    this.globalTokens = this.globalBurst
    this.globalLastMs = this.now()
  }

  allow(peerId: string): boolean {
    const key = peerId.trim().toLowerCase()
    if (!key) return false
    const nowMs = this.now()

    const globalElapsed = Math.max(0, (nowMs - this.globalLastMs) / 1000)
    this.globalTokens = Math.min(this.globalBurst, this.globalTokens + globalElapsed * this.globalRefillPerSec)
    this.globalLastMs = nowMs
    if (this.globalTokens < 1) return false

    let bucket = this.peers.get(key)
    if (!bucket) {
      if (this.peers.size >= this.maxTrackedPeers) {
        const oldest = this.peers.keys().next().value
        if (oldest !== undefined) this.peers.delete(oldest)
      }
      bucket = {
        tokens: this.perPeerBurst,
        lastMs: nowMs,
        consecutiveMisses: 0,
        cooldownUntil: 0,
      }
      this.peers.set(key, bucket)
    } else {
      // Refresh insertion order for LRU eviction.
      this.peers.delete(key)
      this.peers.set(key, bucket)
      if (bucket.cooldownUntil > nowMs) return false
      const elapsed = Math.max(0, (nowMs - bucket.lastMs) / 1000)
      bucket.tokens = Math.min(this.perPeerBurst, bucket.tokens + elapsed * this.perPeerRefillPerSec)
      bucket.lastMs = nowMs
    }

    if (bucket.tokens < 1) return false
    bucket.tokens -= 1
    this.globalTokens -= 1
    return true
  }

  recordOutcome(peerId: string, hit: boolean): void {
    const key = peerId.trim().toLowerCase()
    const bucket = this.peers.get(key)
    if (!bucket) return
    if (hit) {
      bucket.consecutiveMisses = 0
      bucket.cooldownUntil = 0
      return
    }
    bucket.consecutiveMisses += 1
    if (bucket.consecutiveMisses >= this.maxConsecutiveMisses) {
      bucket.cooldownUntil = this.now() + this.missCooldownMs
      bucket.consecutiveMisses = 0
    }
  }

  clear(): void {
    this.peers.clear()
    this.globalTokens = this.globalBurst
    this.globalLastMs = this.now()
  }
}

export class ConcurrencyGate {
  private active = 0
  readonly maxConcurrent: number
  constructor(maxConcurrent = MAX_INBOUND_BLOB_CONCURRENCY) {
    this.maxConcurrent = maxConcurrent
  }

  tryAcquire(): boolean {
    if (this.active >= this.maxConcurrent) return false
    this.active += 1
    return true
  }

  release(): void {
    this.active = Math.max(0, this.active - 1)
  }

  get current(): number {
    return this.active
  }
}

// --- Zero-idle-timer Rolling Upload Bandwidth Meter ---

const METER_BUCKET_MS = 250
const METER_BUCKETS = 8 // 2.0 s rolling window

interface MeterBucket {
  slot: number
  session: number
  lan: number
  friend: number
  other: number
}

export interface P2PBandwidthSnapshot {
  totalBps: number
  sessionBps: number
  lanBps: number
  friendBps: number
  otherBps: number
  dominantClass: PeerClass
  highBandwidth: boolean
  paused: boolean
  mode: P2PActivityMode
}

export class UploadBandwidthMeter {
  private readonly now: () => number
  private readonly buckets: MeterBucket[] = Array.from({ length: METER_BUCKETS }, () => ({
    slot: -1,
    session: 0,
    lan: 0,
    friend: 0,
    other: 0,
  }))
  private highUntilMs = 0

  constructor(now: () => number = () => Date.now()) {
    this.now = now
  }

  private slotFor(nowMs: number): number {
    return Math.floor(nowMs / METER_BUCKET_MS)
  }

  record(peerClass: PeerClass, bytes: number, nowMs = this.now()): void {
    if (bytes <= 0) return
    const slot = this.slotFor(nowMs)
    const bucket = this.buckets[((slot % METER_BUCKETS) + METER_BUCKETS) % METER_BUCKETS]
    if (bucket.slot !== slot) {
      bucket.slot = slot
      bucket.session = 0
      bucket.lan = 0
      bucket.friend = 0
      bucket.other = 0
    }
    bucket[peerClass] += bytes
    const rates = this.computeRates(nowMs)
    if (rates.totalBps >= HIGH_BANDWIDTH_BYTES_PER_SEC) {
      this.highUntilMs = nowMs + HIGH_BANDWIDTH_HOLDOFF_MS
    }
  }

  refund(peerClass: PeerClass, unusedBytes: number, nowMs = this.now()): void {
    if (unusedBytes <= 0) return
    const slot = this.slotFor(nowMs)
    const bucket = this.buckets[((slot % METER_BUCKETS) + METER_BUCKETS) % METER_BUCKETS]
    if (bucket.slot === slot) {
      bucket[peerClass] = Math.max(0, bucket[peerClass] - unusedBytes)
    }
  }

  reset(): void {
    for (const bucket of this.buckets) {
      bucket.slot = -1
      bucket.session = 0
      bucket.lan = 0
      bucket.friend = 0
      bucket.other = 0
    }
    this.highUntilMs = 0
  }

  private computeRates(nowMs: number): Record<`${PeerClass | 'total'}Bps`, number> {
    const current = this.slotFor(nowMs)
    const minSlot = current - (METER_BUCKETS - 1)
    let session = 0
    let lan = 0
    let friend = 0
    let other = 0
    for (const bucket of this.buckets) {
      if (bucket.slot >= minSlot && bucket.slot <= current) {
        session += bucket.session
        lan += bucket.lan
        friend += bucket.friend
        other += bucket.other
      }
    }
    const windowSec = (METER_BUCKETS * METER_BUCKET_MS) / 1000
    const sessionBps = Math.round(session / windowSec)
    const lanBps = Math.round(lan / windowSec)
    const friendBps = Math.round(friend / windowSec)
    const otherBps = Math.round(other / windowSec)
    return { sessionBps, lanBps, friendBps, otherBps, totalBps: sessionBps + lanBps + friendBps + otherBps }
  }

  snapshot(paused: boolean, mode: P2PActivityMode, nowMs = this.now()): P2PBandwidthSnapshot {
    const { sessionBps, lanBps, friendBps, otherBps, totalBps } = this.computeRates(nowMs)
    let high = false
    if (!paused) {
      if (totalBps >= HIGH_BANDWIDTH_BYTES_PER_SEC) {
        this.highUntilMs = nowMs + HIGH_BANDWIDTH_HOLDOFF_MS
        high = true
      } else if (this.highUntilMs > nowMs && totalBps > 0) {
        high = true
      } else {
        this.highUntilMs = 0
      }
    } else {
      this.highUntilMs = 0
    }
    const dominantClass: PeerClass =
      sessionBps > 0 && sessionBps >= Math.max(lanBps, friendBps, otherBps)
        ? 'session'
        : lanBps >= friendBps && lanBps >= otherBps && lanBps > 0
          ? 'lan'
          : friendBps >= otherBps && friendBps > 0
            ? 'friend'
            : 'other'
    return {
      totalBps,
      sessionBps,
      lanBps,
      friendBps,
      otherBps,
      dominantClass,
      highBandwidth: high,
      paused,
      mode,
    }
  }
}

export function createP2PActivityController(initial?: Partial<P2PActivityState>) {
  let state: P2PActivityState = {
    enabled: initial?.enabled ?? true,
    foregroundGame: initial?.foregroundGame ?? false,
    multiplayerActive: initial?.multiplayerActive ?? false,
    streamActive: initial?.streamActive ?? false,
    pageHidden: initial?.pageHidden ?? (typeof document !== 'undefined' ? document.hidden : false),
    manuallyPaused: initial?.manuallyPaused ?? false,
    meteredConnection: initial?.meteredConnection ?? detectMeteredConnection(),
  }

  const store = writable<P2PActivityState & { budget: P2PBudget }>({
    ...state,
    budget: computeP2PBudget(state),
  })

  function update(patch: Partial<P2PActivityState>) {
    const next: P2PActivityState = { ...state, ...patch }
    if (
      next.enabled === state.enabled &&
      next.foregroundGame === state.foregroundGame &&
      next.multiplayerActive === state.multiplayerActive &&
      next.streamActive === state.streamActive &&
      next.pageHidden === state.pageHidden &&
      next.manuallyPaused === state.manuallyPaused &&
      next.meteredConnection === state.meteredConnection
    ) {
      return
    }
    state = next
    store.set({ ...state, budget: computeP2PBudget(state) })
  }

  return {
    subscribe: store.subscribe,
    getState: () => ({ ...state }),
    getBudget: () => computeP2PBudget(state),
    setEnabled: (enabled: boolean) => {
      if (enabled === state.enabled) return
      update({ enabled, ...(enabled ? { manuallyPaused: false } : {}) })
    },
    setForegroundGame: (foregroundGame: boolean) => update({ foregroundGame }),
    setMultiplayerActive: (multiplayerActive: boolean) => update({ multiplayerActive }),
    setStreamActive: (streamActive: boolean) => update({ streamActive }),
    setPageHidden: (pageHidden: boolean) => update({ pageHidden }),
    setManuallyPaused: (manuallyPaused: boolean) => update({ manuallyPaused }),
    toggleManuallyPaused: () => update({ manuallyPaused: !state.manuallyPaused }),
    setMeteredConnection: (meteredConnection: boolean) => update({ meteredConnection }),
  }
}

export const p2pActivity = createP2PActivityController({
  enabled: readInitialP2PEnabled(),
})

const sharedBandwidthMeter = new UploadBandwidthMeter()
const bandwidthStore = writable<P2PBandwidthSnapshot>(
  sharedBandwidthMeter.snapshot(false, p2pActivity.getBudget().mode),
)
export const p2pBandwidth = { subscribe: bandwidthStore.subscribe }

let bandwidthDecayTimer: ReturnType<typeof setTimeout> | undefined
let lastBandwidthEmitMs = 0

function emitBandwidthSnapshot(force = false): P2PBandwidthSnapshot {
  const nowMs = Date.now()
  const budget = p2pActivity.getBudget()
  const snap = sharedBandwidthMeter.snapshot(budget.manuallyPaused || !budget.enabled, budget.mode, nowMs)
  if (force || nowMs - lastBandwidthEmitMs >= 220 || snap.highBandwidth) {
    lastBandwidthEmitMs = nowMs
    bandwidthStore.set(snap)
  }
  if (snap.totalBps > 0 || snap.highBandwidth) {
    if (bandwidthDecayTimer === undefined) {
      bandwidthDecayTimer = setTimeout(() => {
        bandwidthDecayTimer = undefined
        emitBandwidthSnapshot(true)
      }, 350)
    }
  } else if (bandwidthDecayTimer !== undefined) {
    clearTimeout(bandwidthDecayTimer)
    bandwidthDecayTimer = undefined
  }
  return snap
}

export function recordP2PUploadBytes(peerClass: PeerClass, bytes: number): P2PBandwidthSnapshot {
  sharedBandwidthMeter.record(peerClass, bytes)
  return emitBandwidthSnapshot(false)
}

export function refundP2PUploadBytes(peerClass: PeerClass, unusedBytes: number): void {
  sharedBandwidthMeter.refund(peerClass, unusedBytes)
}

export function resetP2PBandwidthMeter(): void {
  if (bandwidthDecayTimer !== undefined) {
    clearTimeout(bandwidthDecayTimer)
    bandwidthDecayTimer = undefined
  }
  sharedBandwidthMeter.reset()
  emitBandwidthSnapshot(true)
}

export function getP2PBandwidthSnapshot(): P2PBandwidthSnapshot {
  const budget = p2pActivity.getBudget()
  return sharedBandwidthMeter.snapshot(budget.manuallyPaused || !budget.enabled, budget.mode)
}

p2pActivity.subscribe(() => {
  emitBandwidthSnapshot(true)
})

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    p2pActivity.setPageHidden(document.hidden)
  })
}

try {
  const nav = globalThis.navigator as (Navigator & { connection?: NetworkInformationLike }) | undefined
  nav?.connection?.addEventListener?.('change', () => {
    p2pActivity.setMeteredConnection(detectMeteredConnection())
  })
} catch {
  /* NetworkInformation API is optional. */
}
