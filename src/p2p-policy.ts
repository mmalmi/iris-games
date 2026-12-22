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

/** Idle/store upload cap (384 KiB/s). */
export const IDLE_UPLOAD_BYTES_PER_SEC = 384 * 1024
/**
 * Tiny positive clamp while a game/stream/hidden tab is active.
 * Note: UploadRateLimiter treats 0/null as unlimited, so we use a small positive trickle
 * for any already-in-flight stream while new serveBlob calls return null immediately.
 */
export const PAUSED_UPLOAD_BYTES_PER_SEC = 16 * 1024

export const MAX_INBOUND_BLOB_CONCURRENCY = 2
export const DEFAULT_P2P_DIRECT_TIMEOUT_MS = 1200
export const DEFAULT_P2P_FALLBACK_TIMEOUT_MS = 3500
export const DEFAULT_P2P_FALLBACK_HTL = 2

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

export interface P2PActivityState {
  enabled: boolean
  foregroundGame: boolean
  multiplayerActive: boolean
  streamActive: boolean
  pageHidden: boolean
}

export interface P2PBudget {
  enabled: boolean
  canServeBlobs: boolean
  allowBackgroundWork: boolean
  pausedForGame: boolean
  uploadLimitBytesPerSecond: number
}

export function computeP2PBudget(state: P2PActivityState): P2PBudget {
  const pausedForGame = state.foregroundGame || state.multiplayerActive || state.streamActive
  const active = state.enabled && !pausedForGame && !state.pageHidden
  return {
    enabled: state.enabled,
    canServeBlobs: active,
    allowBackgroundWork: active,
    pausedForGame,
    uploadLimitBytesPerSecond: active ? IDLE_UPLOAD_BYTES_PER_SEC : PAUSED_UPLOAD_BYTES_PER_SEC,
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

export function createP2PActivityController(initial?: Partial<P2PActivityState>) {
  let state: P2PActivityState = {
    enabled: initial?.enabled ?? true,
    foregroundGame: initial?.foregroundGame ?? false,
    multiplayerActive: initial?.multiplayerActive ?? false,
    streamActive: initial?.streamActive ?? false,
    pageHidden: initial?.pageHidden ?? (typeof document !== 'undefined' ? document.hidden : false),
  }

  const store = writable<P2PActivityState & { budget: P2PBudget }>({
    ...state,
    budget: computeP2PBudget(state),
  })

  function update(patch: Partial<P2PActivityState>) {
    const next = { ...state, ...patch }
    if (
      next.enabled === state.enabled &&
      next.foregroundGame === state.foregroundGame &&
      next.multiplayerActive === state.multiplayerActive &&
      next.streamActive === state.streamActive &&
      next.pageHidden === state.pageHidden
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
    setEnabled: (enabled: boolean) => update({ enabled }),
    setForegroundGame: (foregroundGame: boolean) => update({ foregroundGame }),
    setMultiplayerActive: (multiplayerActive: boolean) => update({ multiplayerActive }),
    setStreamActive: (streamActive: boolean) => update({ streamActive }),
    setPageHidden: (pageHidden: boolean) => update({ pageHidden }),
  }
}

export const p2pActivity = createP2PActivityController({
  enabled: readInitialP2PEnabled(),
})

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    p2pActivity.setPageHidden(document.hidden)
  })
}
