import { writable } from 'svelte/store'
import { bytesToHex } from '@noble/hashes/utils.js'
import { hashEquals, sha256, toHex, type Hash } from '@hashtree/core'
import { generateSecretKey } from 'nostr-tools/pure'
import type { BrowserHashtreeNostrProvider } from '@hashtree/fips-transport/browser'
import type {
  InboundPeerPermit,
  PeerResourceBudget,
  PeerResourceBudgetSnapshot,
  PeerResourceTier,
  PeerUploadReservation,
} from '@hashtree/fips-transport'
import type { PeerEvent } from '@fips/core'
import { directoryRelays, fipsSeeds } from './relays.ts'
import { getSharedBlockCache, MAX_CACHE_BLOCK_BYTES, type BoundedBlockStore } from './block-cache.ts'
import {
  ConcurrencyGate,
  DEFAULT_P2P_DIRECT_TIMEOUT_MS,
  DEFAULT_P2P_FALLBACK_HTL,
  DEFAULT_P2P_FALLBACK_TIMEOUT_MS,
  IDLE_HELPFUL_UPLOAD_BYTES_PER_SEC,
  IDLE_UPLOAD_BYTES_PER_SEC,
  MAX_INBOUND_BLOB_CONCURRENCY,
  MAX_P2P_NOSTR_FRAME_BYTES,
  MAX_TRUSTED_INBOUND_BLOB_CONCURRENCY,
  PAUSED_UPLOAD_BYTES_PER_SEC,
  PUBLIC_P2P_NOSTR_KINDS,
  PeerRequestRateLimiter,
  backgroundShare,
  classifyP2PPeer,
  getP2PBandwidthSnapshot,
  normalizeP2PPeerKey,
  p2pActivity,
  p2pBandwidth,
  recordP2PUploadBytes,
  refundP2PUploadBytes,
  resetP2PBandwidthMeter,
  type P2PActivityMode,
  type P2PBudget,
  type PeerClass,
} from './p2p-policy.ts'
import { registerP2PBlockFetcher, type P2PBlockFetcher } from './pack.ts'
import { attachP2PNostrSource, detachP2PNostrSource } from './nostr-bus.ts'

const DEVICE_SECRET_KEY = 'iris-games:fips-device-secret'
const DEFAULT_STUN_SERVERS = ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478']

export interface P2PMeshStatus {
  state: 'idle' | 'starting' | 'active' | 'disabled' | 'unsupported' | 'error'
  localPeerId: string | null
  connectedPeers: number
  blobPeers: number
  friendPeers: number
  lanPeers: number
  activityMode: P2PActivityMode
  pausedForGame: boolean
  throttledForGame: boolean
  manuallyPaused: boolean
  uploadBps: number
  lanUploadBps: number
  friendUploadBps: number
  otherUploadBps: number
  highBandwidth: boolean
  dominantPeerClass: PeerClass
  servedBlocks: number
  servedBytes: number
  fetchedBlocks: number
  fetchedBytes: number
  throttledRequests: number
}

const initialStatus: P2PMeshStatus = {
  state: 'idle',
  localPeerId: null,
  connectedPeers: 0,
  blobPeers: 0,
  friendPeers: 0,
  lanPeers: 0,
  activityMode: 'idle',
  pausedForGame: false,
  throttledForGame: false,
  manuallyPaused: false,
  uploadBps: 0,
  lanUploadBps: 0,
  friendUploadBps: 0,
  otherUploadBps: 0,
  highBandwidth: false,
  dominantPeerClass: 'other',
  servedBlocks: 0,
  servedBytes: 0,
  fetchedBlocks: 0,
  fetchedBytes: 0,
  throttledRequests: 0,
}

const statusStore = writable<P2PMeshStatus>({ ...initialStatus })
export const p2pMeshStatus = { subscribe: statusStore.subscribe }

let statusState: P2PMeshStatus = { ...initialStatus }
let activeProvider: BrowserHashtreeNostrProvider | null = null
let startingPromise: Promise<BrowserHashtreeNostrProvider | null> | null = null
let startGeneration = 0
let unsubActivity: (() => void) | null = null
let unsubBandwidth: (() => void) | null = null
let unsubPeerEvents: (() => void) | null = null
let refreshTimer: ReturnType<typeof setTimeout> | undefined
type LiveStreamBlockProvider = (hash: Hash) => Promise<Uint8Array | null>
let liveStreamBlockProvider: LiveStreamBlockProvider | null = null

export function registerLiveStreamBlockProvider(provider: LiveStreamBlockProvider | null): void {
  liveStreamBlockProvider = provider
}

const inboundLimiter = new PeerRequestRateLimiter()
const trustedInboundLimiter = new PeerRequestRateLimiter({
  perPeerBurst: 256,
  perPeerRefillPerSec: 128,
  globalBurst: 512,
  globalRefillPerSec: 256,
  maxConsecutiveMisses: 120,
  missCooldownMs: 3_000,
})
const inboundGate = new ConcurrencyGate(MAX_INBOUND_BLOB_CONCURRENCY)
const trustedInboundGate = new ConcurrencyGate(MAX_TRUSTED_INBOUND_BLOB_CONCURRENCY)

function emitStatus(patch?: Partial<P2PMeshStatus>) {
  const budget = p2pActivity.getBudget()
  const bw = getP2PBandwidthSnapshot()
  statusState = {
    ...statusState,
    ...patch,
    activityMode: budget.mode,
    pausedForGame: budget.pausedForGame,
    throttledForGame: budget.throttledForGame,
    manuallyPaused: budget.manuallyPaused,
    uploadBps: bw.totalBps,
    lanUploadBps: bw.lanBps,
    friendUploadBps: bw.friendBps,
    otherUploadBps: bw.otherBps,
    highBandwidth: bw.highBandwidth,
    dominantPeerClass: bw.dominantClass,
  }
  statusStore.set({ ...statusState })
}

// --- Dynamic Activity- & Peer-Class-Aware Resource Budget ---

interface BucketState {
  tokens: number
  lastMs: number
}

function refillBucket(bucket: BucketState, rateBps: number, burstBytes: number, nowMs: number) {
  const cap = Math.max(1024, burstBytes)
  const elapsedMs = Math.max(0, nowMs - bucket.lastMs)
  bucket.lastMs = nowMs
  if (elapsedMs > 0) {
    bucket.tokens = Math.min(cap, bucket.tokens + (elapsedMs * rateBps) / 1000)
  }
}

function bucketDelay(bucket: BucketState, rateBps: number, burstBytes: number, size: number, nowMs: number): number {
  if (rateBps <= 0 || size <= 0) return 0
  refillBucket(bucket, rateBps, burstBytes, nowMs)
  if (bucket.tokens >= size) return 0
  return Math.max(4, Math.ceil(((size - bucket.tokens) / rateBps) * 1000))
}

/** Players get files in steps of about 30 ms, since a burst on the match connection would hold up the game. */
function burstFor(rateBps: number, peerClass: PeerClass): number {
  if (peerClass === 'session') return Math.max(4 * 1024, Math.min(32 * 1024, Math.round(rateBps / 32)))
  return Math.max(rateBps * 2, 128 * 1024)
}

export interface TieredBudgetOptions {
  getBudget: () => P2PBudget
  classifyPeer?: (peerId: string) => PeerClass
  isLiveStream?: () => boolean
  /** Part of every limit that may be used now, 0–1. */
  share?: () => number
  /** One peer's own cap within what its class may have. */
  capPeer?: (peerId: string, limit: number) => number
  /** Whether a peer's request may be passed on to others. */
  allowForwarding?: () => boolean
  onUploadReserved?: (peerClass: PeerClass, bytes: number) => void
  onUploadRefunded?: (peerClass: PeerClass, unusedBytes: number) => void
  now?: () => number
}

interface TrackedPeer {
  key: string
  receivedBytes: number
  servedBytes: number
  inFlight: number
  waiters: Array<() => void>
  lastSeenMs: number
  bucket: BucketState
}

const MAX_BUDGET_PEERS = 256
const HELPFUL_MIN_RECEIVED = 64 * 1024
const HELPFUL_GRACE_BYTES = 2 * 1024 * 1024
const HELPFUL_RECIPROCITY = 4

/**
 * Per-peer upload & concurrency budget implementing the `@hashtree/fips-transport`
 * `PeerResourceBudget` contract while dynamically honoring LAN, Friend, Helpful,
 * and Stranger tiers across idle, solo game, multiplayer, and paused states.
 * Players of one session have a class and a limit of their own.
 */
export class TieredPeerResourceBudget {
  readonly enabled = true
  private readonly getBudget: () => P2PBudget
  private readonly classifyPeerFn: (peerId: string) => PeerClass
  private readonly isLiveStream: () => boolean
  private readonly share: () => number
  private readonly capPeer: (peerId: string, limit: number) => number
  private readonly allowForwarding: () => boolean
  private readonly onUploadReserved?: (peerClass: PeerClass, bytes: number) => void
  private readonly onUploadRefunded?: (peerClass: PeerClass, unusedBytes: number) => void
  private readonly now: () => number
  private readonly peers = new Map<string, TrackedPeer>()
  private readonly classBuckets = new Map<PeerClass, BucketState>()
  private payingChecker?: (peerId: string) => boolean
  private totalVerifiedReceivedBytes = 0
  private totalServedBytes = 0
  private baselineThrottled = 0
  private concurrencyRejected = 0
  private forwardingClamped = 0

  constructor(options: TieredBudgetOptions) {
    this.getBudget = options.getBudget
    this.classifyPeerFn = options.classifyPeer ?? classifyP2PPeer
    this.isLiveStream = options.isLiveStream ?? (() => false)
    this.share = options.share ?? (() => 1)
    this.capPeer = options.capPeer ?? ((_peerId, limit) => limit)
    this.allowForwarding = options.allowForwarding ?? (() => false)
    this.onUploadReserved = options.onUploadReserved
    this.onUploadRefunded = options.onUploadRefunded
    this.now = options.now ?? (() => performance.now())
  }

  setPayingPeerChecker(checker: ((peerId: string) => boolean) | undefined): void {
    this.payingChecker = checker
  }

  private resolvePeerClass(peerId: string): PeerClass {
    return this.classifyPeerFn(peerId)
  }

  private isPaying(peerId: string, key: string): boolean {
    if (!this.payingChecker) return false
    try {
      return this.payingChecker(peerId) || (key !== peerId && this.payingChecker(key))
    } catch {
      return false
    }
  }

  private isHelpfulEntry(entry: TrackedPeer | undefined): boolean {
    if (!entry || entry.receivedBytes < HELPFUL_MIN_RECEIVED) return false
    const allowance = entry.receivedBytes * HELPFUL_RECIPROCITY + HELPFUL_GRACE_BYTES
    return entry.servedBytes <= allowance
  }

  private effectiveRateFor(peerId: string, key: string, entry?: TrackedPeer): {
    peerClass: PeerClass
    tier: PeerResourceTier
    rateBps: number | null
    burstBytes: number
    /** Bytes/sec that all peers of this class have together. */
    sharedBps: number | null
  } {
    const peerClass = this.resolvePeerClass(peerId)
    const paying = peerClass !== 'other' || this.isPaying(peerId, key)
    const helpful = !paying && this.isHelpfulEntry(entry)
    const tier: PeerResourceTier = paying ? 'paying' : helpful ? 'helpful' : 'baseline'

    // Active public live video broadcast uses the top-level 4 MiB/s transport limiter.
    if (this.isLiveStream()) {
      return { peerClass, tier, rateBps: null, burstBytes: 0, sharedBps: null }
    }

    const budget = this.getBudget()
    const classLimit = budget.uploadLimitForPeer(peerClass)
    if (classLimit === null) {
      return { peerClass, tier, rateBps: null, burstBytes: 0, sharedBps: null }
    }
    if (classLimit === 0) {
      // Already-in-flight chunk drain clamp; new serveBlob requests return null immediately.
      return {
        peerClass,
        tier,
        rateBps: PAUSED_UPLOAD_BYTES_PER_SEC,
        burstBytes: PAUSED_UPLOAD_BYTES_PER_SEC * 2,
        sharedBps: null,
      }
    }
    if (peerClass === 'other' && helpful && budget.mode === 'idle') {
      return {
        peerClass,
        tier,
        rateBps: IDLE_HELPFUL_UPLOAD_BYTES_PER_SEC,
        burstBytes: IDLE_HELPFUL_UPLOAD_BYTES_PER_SEC * 2,
        sharedBps: null,
      }
    }
    const limitNow = classLimit * this.share()
    const rateBps = Math.max(1024, Math.round(Math.min(limitNow, this.capPeer(peerId, limitNow))))
    // While playing, several downloads together may not take more of the line than one.
    const shared = peerClass === 'session' || (peerClass !== 'lan' && budget.throttledForGame) || tier === 'baseline'
    return {
      peerClass,
      tier,
      rateBps,
      burstBytes: burstFor(rateBps, peerClass),
      sharedBps: shared ? Math.max(1024, Math.round(limitNow)) : null,
    }
  }

  private maxConcurrentFor(peerClass: PeerClass, tier: PeerResourceTier): number {
    if (peerClass === 'lan') return MAX_TRUSTED_INBOUND_BLOB_CONCURRENCY
    if (peerClass !== 'other' || tier === 'paying') return 8
    if (tier === 'helpful') return 4
    return MAX_INBOUND_BLOB_CONCURRENCY
  }

  recordVerifiedDownload(peerId: string, bytes: number): void {
    if (!peerId || bytes <= 0) return
    const nowMs = this.now()
    this.totalVerifiedReceivedBytes += bytes
    const entry = this.getOrCreate(peerId, nowMs)
    entry.receivedBytes += bytes
    entry.lastSeenMs = nowMs
    this.drainWaiters(peerId, entry)
  }

  classifyPeer(peerId: string): PeerResourceTier {
    if (!peerId) return 'baseline'
    const key = normalizeP2PPeerKey(peerId)
    if (this.resolvePeerClass(peerId) !== 'other' || this.isPaying(peerId, key)) return 'paying'
    return this.isHelpfulEntry(this.peers.get(key)) ? 'helpful' : 'baseline'
  }

  priorityForPeer(peerId: string): number {
    const tier = this.classifyPeer(peerId)
    return tier === 'paying' ? 2 : tier === 'helpful' ? 1 : 0
  }

  allowForwardingForPeer(_peerId: string): boolean {
    return this.allowForwarding()
  }

  private classBucket(peerClass: PeerClass, sharedBps: number, nowMs: number): BucketState {
    let bucket = this.classBuckets.get(peerClass)
    if (!bucket) {
      bucket = { tokens: burstFor(sharedBps, peerClass), lastMs: nowMs }
      this.classBuckets.set(peerClass, bucket)
    }
    return bucket
  }

  tryAcquireInbound(peerId: string): InboundPeerPermit | null {
    const nowMs = this.now()
    const key = normalizeP2PPeerKey(peerId)
    const entry = this.getOrCreate(peerId, nowMs)
    entry.lastSeenMs = nowMs
    const { peerClass, tier } = this.effectiveRateFor(peerId, key, entry)
    const maxConcurrent = this.maxConcurrentFor(peerClass, tier)
    if (entry.inFlight >= maxConcurrent) {
      this.concurrencyRejected += 1
      return null
    }
    return this.issuePermit(peerId, entry, tier)
  }

  acquireInbound(peerId: string, signal?: AbortSignal): Promise<InboundPeerPermit | null> {
    if (signal?.aborted) return Promise.resolve(null)
    const nowMs = this.now()
    const key = normalizeP2PPeerKey(peerId)
    const entry = this.getOrCreate(peerId, nowMs)
    entry.lastSeenMs = nowMs
    const { peerClass, tier } = this.effectiveRateFor(peerId, key, entry)
    const maxConcurrent = this.maxConcurrentFor(peerClass, tier)
    if (entry.inFlight < maxConcurrent) {
      return Promise.resolve(this.issuePermit(peerId, entry, tier))
    }
    const maxQueued = Math.max(16, maxConcurrent * 8)
    if (entry.waiters.length >= maxQueued) {
      this.concurrencyRejected += 1
      return Promise.resolve(null)
    }
    return new Promise((resolve) => {
      let settled = false
      const cleanup = () => signal?.removeEventListener('abort', onAbort)
      const onAbort = () => {
        if (settled) return
        settled = true
        const idx = entry.waiters.indexOf(wake)
        if (idx >= 0) entry.waiters.splice(idx, 1)
        cleanup()
        resolve(null)
      }
      const wake = () => {
        if (settled) return
        settled = true
        cleanup()
        if (signal?.aborted) {
          this.drainWaiters(peerId, entry)
          resolve(null)
          return
        }
        const current = this.effectiveRateFor(peerId, key, entry)
        entry.lastSeenMs = this.now()
        resolve(this.issuePermit(peerId, entry, current.tier))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      entry.waiters.push(wake)
    })
  }

  noteForwardingClamped(): void {
    this.forwardingClamped += 1
  }

  maxChunkBytesFor(peerId: string): number | null {
    const key = normalizeP2PPeerKey(peerId)
    const { rateBps, burstBytes } = this.effectiveRateFor(peerId, key, this.peers.get(key))
    if (rateBps === null) return null
    return Math.max(1024, Math.min(rateBps, burstBytes || rateBps))
  }

  reserveUpload(peerId: string, byteLength: number): PeerUploadReservation {
    const key = normalizeP2PPeerKey(peerId)
    if (byteLength <= 0) {
      return { allowed: true, delayMs: 0, tier: this.classifyPeer(peerId) }
    }
    const nowMs = this.now()
    const entry = this.getOrCreate(peerId, nowMs)
    entry.lastSeenMs = nowMs
    const { peerClass, tier, rateBps, burstBytes, sharedBps } = this.effectiveRateFor(peerId, key, entry)

    if (rateBps !== null) {
      const peerDelay = bucketDelay(entry.bucket, rateBps, burstBytes, byteLength, nowMs)
      const shared = sharedBps === null ? undefined : this.classBucket(peerClass, sharedBps, nowMs)
      const sharedDelay = shared ? bucketDelay(shared, sharedBps!, burstFor(sharedBps!, peerClass), byteLength, nowMs) : 0
      const delayMs = Math.max(peerDelay, sharedDelay)
      if (delayMs > 0) {
        if (tier === 'baseline') this.baselineThrottled += 1
        return { allowed: false, delayMs, tier }
      }
      entry.bucket.tokens = Math.max(0, entry.bucket.tokens - byteLength)
      if (shared) shared.tokens = Math.max(0, shared.tokens - byteLength)
    }

    entry.servedBytes += byteLength
    this.totalServedBytes += byteLength
    this.onUploadReserved?.(peerClass, byteLength)
    return {
      allowed: true,
      delayMs: 0,
      tier,
      refund: (unusedBytes: number) => this.refundUpload(peerId, tier, unusedBytes),
    }
  }

  refundUpload(peerId: string, _tier: PeerResourceTier, unusedBytes: number): void {
    if (unusedBytes <= 0) return
    const nowMs = this.now()
    const key = normalizeP2PPeerKey(peerId)
    const entry = this.peers.get(key)
    const peerClass = this.resolvePeerClass(peerId)
    if (entry) {
      const { rateBps, burstBytes, sharedBps } = this.effectiveRateFor(peerId, key, entry)
      if (rateBps !== null) {
        refillBucket(entry.bucket, rateBps, burstBytes, nowMs)
        const cap = Math.max(1024, burstBytes)
        entry.bucket.tokens = Math.min(cap, entry.bucket.tokens + unusedBytes)
      }
      if (sharedBps !== null) {
        const shared = this.classBucket(peerClass, sharedBps, nowMs)
        const burst = burstFor(sharedBps, peerClass)
        refillBucket(shared, sharedBps, burst, nowMs)
        shared.tokens = Math.min(burst, shared.tokens + unusedBytes)
      }
      entry.servedBytes = Math.max(0, entry.servedBytes - unusedBytes)
    }
    this.totalServedBytes = Math.max(0, this.totalServedBytes - unusedBytes)
    this.onUploadRefunded?.(peerClass, unusedBytes)
  }

  snapshot(): PeerResourceBudgetSnapshot {
    let helpfulPeers = 0
    let payingPeers = 0
    for (const [key, entry] of this.peers) {
      const tier = this.classifyPeer(key)
      if (tier === 'paying') payingPeers += 1
      else if (this.isHelpfulEntry(entry)) helpfulPeers += 1
    }
    return {
      enabled: true,
      trackedPeers: this.peers.size,
      helpfulPeers,
      payingPeers,
      totalVerifiedReceivedBytes: this.totalVerifiedReceivedBytes,
      totalServedBytes: this.totalServedBytes,
      baselineThrottled: this.baselineThrottled,
      concurrencyRejected: this.concurrencyRejected,
      forwardingClamped: this.forwardingClamped,
    }
  }

  private issuePermit(peerId: string, entry: TrackedPeer, tier: PeerResourceTier): InboundPeerPermit {
    entry.inFlight += 1
    let released = false
    return {
      tier,
      allowForwarding: this.allowForwarding(),
      release: () => {
        if (released) return
        released = true
        entry.inFlight = Math.max(0, entry.inFlight - 1)
        this.drainWaiters(peerId, entry)
      },
    }
  }

  private drainWaiters(peerId: string, entry: TrackedPeer): void {
    const { peerClass, tier } = this.effectiveRateFor(peerId, entry.key, entry)
    const maxConcurrent = this.maxConcurrentFor(peerClass, tier)
    while (entry.inFlight < maxConcurrent && entry.waiters.length > 0) {
      entry.waiters.shift()?.()
    }
  }

  private getOrCreate(peerId: string, nowMs: number): TrackedPeer {
    const key = normalizeP2PPeerKey(peerId)
    const existing = this.peers.get(key)
    if (existing) return existing
    if (this.peers.size >= MAX_BUDGET_PEERS) {
      let victimKey: string | undefined
      let oldestSeen = Number.POSITIVE_INFINITY
      for (const [candidateKey, candidate] of this.peers) {
        if (candidate.inFlight === 0 && candidate.waiters.length === 0 && candidate.lastSeenMs < oldestSeen) {
          oldestSeen = candidate.lastSeenMs
          victimKey = candidateKey
        }
      }
      if (victimKey !== undefined) this.peers.delete(victimKey)
    }
    const entry: TrackedPeer = {
      key,
      receivedBytes: 0,
      servedBytes: 0,
      inFlight: 0,
      waiters: [],
      lastSeenMs: nowMs,
      bucket: { tokens: IDLE_UPLOAD_BYTES_PER_SEC * 2, lastMs: nowMs },
    }
    this.peers.set(key, entry)
    return entry
  }
}

function readOrCreateDeviceSecret(): string {
  try {
    const saved = sessionStorage.getItem(DEVICE_SECRET_KEY)
    if (saved && /^[0-9a-f]{64}$/.test(saved)) return saved
    const fresh = bytesToHex(generateSecretKey())
    sessionStorage.setItem(DEVICE_SECRET_KEY, fresh)
    return fresh
  } catch {
    return bytesToHex(generateSecretKey())
  }
}

function defaultStunServers(): string[] {
  if (typeof location !== 'undefined' && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)) {
    return []
  }
  return [...DEFAULT_STUN_SERVERS]
}

export interface StartP2PMeshOptions {
  relays?: readonly string[]
  websocketSeedUrls?: readonly string[]
  discoveryApp?: string
  stunServers?: readonly string[]
  deviceSecretKey?: string | Uint8Array
  blockStore?: BoundedBlockStore
  maxConnections?: number
  classifyPeer?: (peerId: string) => PeerClass
}

/**
 * Create a local-only, gameplay-aware, rate-limited P2P blob fetcher bound to an active provider.
 * Uses direct 1-hop (htl=0) by default, and only uses bounded htl=2 when explicitly requested
 * as a last-resort fallback after Blossom/CDN mirrors fail.
 */
function waitForFirstPeer(
  provider: BrowserHashtreeNostrProvider,
  signal: AbortSignal,
  maxWaitMs: number,
): Promise<boolean> {
  if (provider.listConnectedPeerIds().length > 0) return Promise.resolve(true)
  if (signal.aborted || maxWaitMs <= 0) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    let settled = false
    let unsub: (() => void) | undefined
    const finish = (ready: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      unsub?.()
      resolve(ready)
    }
    const onAbort = () => finish(false)
    const timer = setTimeout(() => finish(provider.listConnectedPeerIds().length > 0), maxWaitMs)
    signal.addEventListener('abort', onAbort, { once: true })
    unsub = provider.node.on('peer', () => {
      if (provider.listConnectedPeerIds().length > 0) finish(true)
    })
    if (provider.listConnectedPeerIds().length > 0) finish(true)
  })
}

function createProviderFetcher(
  provider: BrowserHashtreeNostrProvider,
  blockStore: BoundedBlockStore,
): P2PBlockFetcher {
  return async (hash, limit, signal, options) => {
    if (signal.aborted || activeProvider !== provider) return null
    if (!p2pActivity.getBudget().enabled) return null
    if (limit <= 0) return null

    const htl = options?.htl ?? 0
    const timeoutMs =
      options?.timeoutMs ??
      (htl > 0 ? DEFAULT_P2P_FALLBACK_TIMEOUT_MS : DEFAULT_P2P_DIRECT_TIMEOUT_MS)
    const connected = provider.listConnectedPeerIds()
    if (connected.length === 0) {
      // Tier-0 direct checks return immediately when cold so Blossom is never delayed.
      // Tier-1 fallback only runs after Blossom failed: wait briefly for the first FIPS peer.
      if (htl <= 0) return null
      const ready = await waitForFirstPeer(provider, signal, Math.min(2_500, timeoutMs))
      if (!ready || signal.aborted || activeProvider !== provider) return null
    }

    const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    try {
      const data = await provider.router.fetch(toHex(hash), undefined, htl, boundedSignal)
      if (!data || data.byteLength <= 0 || data.byteLength > limit) return null
      if (!hashEquals(await sha256(data), hash)) return null
      if (data.byteLength <= MAX_CACHE_BLOCK_BYTES) {
        void blockStore.putVerified(hash, data).catch(() => {})
      }
      emitStatus({
        fetchedBlocks: statusState.fetchedBlocks + 1,
        fetchedBytes: statusState.fetchedBytes + data.byteLength,
      })
      return data
    } catch {
      return null
    }
  }
}

function countPeerClasses(
  peerIds: readonly string[],
  classify: (peerId: string) => PeerClass,
): { friendPeers: number; lanPeers: number } {
  let friendPeers = 0
  let lanPeers = 0
  for (const peerId of peerIds) {
    const cls = classify(peerId)
    if (cls === 'lan') lanPeers += 1
    else if (cls === 'friend') friendPeers += 1
  }
  return { friendPeers, lanPeers }
}

function schedulePeerCountRefresh(
  provider: BrowserHashtreeNostrProvider,
  classify: (peerId: string) => PeerClass,
) {
  if (refreshTimer !== undefined) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined
    if (activeProvider !== provider) return
    const connectedIds = provider.listConnectedPeerIds()
    const { friendPeers, lanPeers } = countPeerClasses(connectedIds, classify)
    void Promise.resolve(provider.listPeerIds())
      .then((blobPeers) => {
        if (activeProvider !== provider) return
        emitStatus({
          connectedPeers: connectedIds.length,
          blobPeers: blobPeers.length,
          friendPeers,
          lanPeers,
        })
      })
      .catch(() => {
        if (activeProvider !== provider) return
        emitStatus({ connectedPeers: connectedIds.length, friendPeers, lanPeers })
      })
  }, 150)
}

/**
 * Lazily start the bounded browser P2P mesh (one authenticated FipsNode carrying
 * kind-filtered nostr-pubsub + local-only Hashtree blob sharing).
 * Never runs on offline routes unless explicitly invoked by store/network flows.
 */
export function ensureP2PMesh(options: StartP2PMeshOptions = {}): Promise<BrowserHashtreeNostrProvider | null> {
  if (!p2pActivity.getBudget().enabled) {
    emitStatus({ state: 'disabled', connectedPeers: 0, blobPeers: 0, friendPeers: 0, lanPeers: 0 })
    return Promise.resolve(null)
  }
  if (activeProvider) return Promise.resolve(activeProvider)
  if (startingPromise) return startingPromise

  const gen = ++startGeneration
  emitStatus({ state: 'starting' })

  const blockStore = options.blockStore ?? getSharedBlockCache()
  const classify = options.classifyPeer ?? classifyP2PPeer

  startingPromise = (async () => {
    const [{ createBrowserHashtreeNostrProvider, supportsBrowserHashtreeFips }, { DEFAULT_FIPS_DISCOVERY_APP }] =
      await Promise.all([
        import('@hashtree/fips-transport/browser'),
        import('@hashtree/fips-transport'),
      ])
    if (gen !== startGeneration || !p2pActivity.getBudget().enabled) return null
    if (!supportsBrowserHashtreeFips()) {
      emitStatus({ state: 'unsupported', connectedPeers: 0, blobPeers: 0, friendPeers: 0, lanPeers: 0 })
      return null
    }

    const peerResourceBudget = new TieredPeerResourceBudget({
      getBudget: () => p2pActivity.getBudget(),
      classifyPeer: classify,
      isLiveStream: () => liveStreamBlockProvider !== null,
      share: backgroundShare,
      onUploadReserved: (peerClass, bytes) => {
        recordP2PUploadBytes(peerClass, bytes)
      },
      onUploadRefunded: (peerClass, unusedBytes) => {
        refundP2PUploadBytes(peerClass, unusedBytes)
      },
    }) as unknown as PeerResourceBudget

    const provider = await createBrowserHashtreeNostrProvider({
      deviceSecretKey: options.deviceSecretKey ?? readOrCreateDeviceSecret(),
      relays: options.relays ?? directoryRelays,
      websocketSeedUrls: options.websocketSeedUrls ?? fipsSeeds,
      discoveryApp: options.discoveryApp ?? DEFAULT_FIPS_DISCOVERY_APP,
      stunServers: options.stunServers ?? defaultStunServers(),
      // Browser game clients never act as FIPS L3 transit routers.
      forwarding: false,
      maxConnections: options.maxConnections ?? 4,
      connectTimeoutMs: 15_000,
      relayConnectTimeoutMs: 6_000,
      iceGatherTimeoutMs: 2_000,
      requestTimeoutMs: 4_500,
      // Keep local-only serving (zero inbound multihop forwarding), while permitting
      // optional bounded outbound htl=2 fallback strictly after Blossom/CDN mirrors fail.
      discoveredHtl: DEFAULT_P2P_FALLBACK_HTL,
      localStore: blockStore,
      skipLocalLookup: true,
      skipLocalCacheWrite: true,
      peerResourceBudget,
      // Per-peer & activity limits live in `peerResourceBudget`; keep global cap only for live streams.
      getUploadLimitBytesPerSecond: () => (liveStreamBlockProvider ? 4 * 1024 * 1024 : null),
      serveBlob: async (hash: Hash, peerId: string, signal: AbortSignal, _incomingHtl: number) => {
        if (signal.aborted) return null
        // Active public Hashtree broadcasts serve their own live video chunks over P2P even while playing.
        const liveProvider = liveStreamBlockProvider
        if (liveProvider) {
          const liveData = await liveProvider(hash).catch(() => null)
          if (liveData) {
            emitStatus({
              servedBlocks: statusState.servedBlocks + 1,
              servedBytes: statusState.servedBytes + liveData.byteLength,
            })
            return liveData
          }
        }
        const peerClass = classify(peerId)
        if (!p2pActivity.getBudget().canServePeer(peerClass)) {
          return null
        }
        const trusted = peerClass !== 'other'
        const limiter = trusted ? trustedInboundLimiter : inboundLimiter
        const gate = trusted ? trustedInboundGate : inboundGate
        if (!limiter.allow(peerId)) {
          emitStatus({ throttledRequests: statusState.throttledRequests + 1 })
          return null
        }
        if (!gate.tryAcquire()) {
          emitStatus({ throttledRequests: statusState.throttledRequests + 1 })
          return null
        }
        try {
          const data = await blockStore.get(hash)
          limiter.recordOutcome(peerId, data !== null)
          // The other side would give up on a block that cannot get there in time. Let it ask elsewhere at once.
          const limit = p2pActivity.getBudget().uploadLimitForPeer(peerClass)
          const inTime =
            limit === null ? Infinity : (limit * backgroundShare() * DEFAULT_P2P_FALLBACK_TIMEOUT_MS) / 1000
          if (data && data.byteLength > inTime) return null
          if (data) {
            emitStatus({
              servedBlocks: statusState.servedBlocks + 1,
              servedBytes: statusState.servedBytes + data.byteLength,
            })
          }
          return data
        } finally {
          gate.release()
        }
      },
      allowedKinds: [...PUBLIC_P2P_NOSTR_KINDS],
      limits: {
        maxPeers: 8,
        maxActiveSubscriptions: 16,
        maxSubscriptionsPerPeer: 8,
        maxFiltersPerSubscription: 8,
        maxReplayEvents: 16,
        maxCachedEvents: 256,
        maxFrameBytes: MAX_P2P_NOSTR_FRAME_BYTES,
        maxHops: 3,
        receiveBatchSize: 16,
      },
      onNostrError: () => {
        /* Peer transport errors are non-fatal; relays and Hashtree index remain active. */
      },
    })

    if (gen !== startGeneration || !p2pActivity.getBudget().enabled) {
      await provider.stop().catch(() => {})
      return null
    }

    activeProvider = provider
    registerP2PBlockFetcher(createProviderFetcher(provider, blockStore))
    attachP2PNostrSource(provider.nostrSource, {
      observePeerHint: (peerId) => provider.observePeerHint(peerId),
    })

    unsubPeerEvents = provider.node.on('peer', (_event) => {
      const event = _event as PeerEvent
      if (activeProvider !== provider) return
      if (event.state === 'connected' || event.state === 'disconnected') {
        provider.refreshNostrPeers()
        schedulePeerCountRefresh(provider, classify)
      }
    })

    unsubActivity?.()
    unsubActivity = p2pActivity.subscribe(({ budget }) => {
      if (!budget.enabled) {
        void stopP2PMesh()
        return
      }
      emitStatus()
    })

    unsubBandwidth?.()
    unsubBandwidth = p2pBandwidth.subscribe(() => {
      emitStatus()
    })

    const connectedIds = provider.listConnectedPeerIds()
    const { friendPeers, lanPeers } = countPeerClasses(connectedIds, classify)
    emitStatus({
      state: 'active',
      localPeerId: provider.localPeerId,
      connectedPeers: connectedIds.length,
      friendPeers,
      lanPeers,
    })
    schedulePeerCountRefresh(provider, classify)
    return provider
  })()
    .catch(() => {
      if (gen === startGeneration) {
        emitStatus({ state: 'error', connectedPeers: 0, blobPeers: 0, friendPeers: 0, lanPeers: 0 })
      }
      return null
    })
    .finally(() => {
      if (gen === startGeneration) startingPromise = null
    })

  return startingPromise
}

export async function stopP2PMesh(): Promise<void> {
  startGeneration++
  startingPromise = null
  if (refreshTimer !== undefined) {
    clearTimeout(refreshTimer)
    refreshTimer = undefined
  }
  unsubPeerEvents?.()
  unsubPeerEvents = null
  unsubActivity?.()
  unsubActivity = null
  unsubBandwidth?.()
  unsubBandwidth = null

  registerP2PBlockFetcher(null)
  detachP2PNostrSource()
  inboundLimiter.clear()
  trustedInboundLimiter.clear()
  resetP2PBandwidthMeter()

  const prev = activeProvider
  activeProvider = null
  if (prev) {
    await prev.stop().catch(() => {})
  }
  emitStatus({
    state: p2pActivity.getBudget().enabled ? 'idle' : 'disabled',
    localPeerId: null,
    connectedPeers: 0,
    blobPeers: 0,
    friendPeers: 0,
    lanPeers: 0,
  })
}

export function getActiveP2PMesh(): BrowserHashtreeNostrProvider | null {
  return activeProvider
}
