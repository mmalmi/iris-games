import { writable } from 'svelte/store'
import { bytesToHex } from '@noble/hashes/utils.js'
import { hashEquals, sha256, toHex, type Hash } from '@hashtree/core'
import { generateSecretKey } from 'nostr-tools/pure'
import type { BrowserHashtreeNostrProvider } from '@hashtree/fips-transport/browser'
import type { PeerEvent } from '@fips/core'
import { directoryRelays, fipsSeeds } from './relays.ts'
import { getSharedBlockCache, MAX_CACHE_BLOCK_BYTES, type BoundedBlockStore } from './block-cache.ts'
import {
  ConcurrencyGate,
  DEFAULT_P2P_DIRECT_TIMEOUT_MS,
  DEFAULT_P2P_FALLBACK_HTL,
  DEFAULT_P2P_FALLBACK_TIMEOUT_MS,
  MAX_INBOUND_BLOB_CONCURRENCY,
  MAX_P2P_NOSTR_FRAME_BYTES,
  PUBLIC_P2P_NOSTR_KINDS,
  PeerRequestRateLimiter,
  p2pActivity,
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
  pausedForGame: boolean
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
  pausedForGame: false,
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
let unsubPeerEvents: (() => void) | null = null
let refreshTimer: ReturnType<typeof setTimeout> | undefined
type LiveStreamBlockProvider = (hash: Hash) => Promise<Uint8Array | null>
let liveStreamBlockProvider: LiveStreamBlockProvider | null = null

export function registerLiveStreamBlockProvider(provider: LiveStreamBlockProvider | null): void {
  liveStreamBlockProvider = provider
}

const inboundLimiter = new PeerRequestRateLimiter()
const inboundGate = new ConcurrencyGate(MAX_INBOUND_BLOB_CONCURRENCY)

function emitStatus(patch?: Partial<P2PMeshStatus>) {
  const budget = p2pActivity.getBudget()
  statusState = {
    ...statusState,
    ...patch,
    pausedForGame: budget.pausedForGame,
  }
  statusStore.set({ ...statusState })
}

function readOrCreateDeviceSecret(): string {
  try {
    const saved = localStorage.getItem(DEVICE_SECRET_KEY)
    if (saved && /^[0-9a-f]{64}$/.test(saved)) return saved
    const fresh = bytesToHex(generateSecretKey())
    localStorage.setItem(DEVICE_SECRET_KEY, fresh)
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
}

/**
 * Create a local-only, gameplay-aware, rate-limited P2P blob fetcher bound to an active provider.
 * Uses direct 1-hop (htl=0) by default, and only uses bounded htl=2 when explicitly requested
 * as a last-resort fallback after Blossom/CDN mirrors fail.
 */
function createProviderFetcher(
  provider: BrowserHashtreeNostrProvider,
  blockStore: BoundedBlockStore,
): P2PBlockFetcher {
  return async (hash, limit, signal, options) => {
    if (signal.aborted || activeProvider !== provider) return null
    if (!p2pActivity.getBudget().enabled) return null
    if (limit <= 0) return null
    const connected = provider.listConnectedPeerIds()
    if (connected.length === 0) return null

    const htl = options?.htl ?? 0
    const timeoutMs =
      options?.timeoutMs ??
      (htl > 0 ? DEFAULT_P2P_FALLBACK_TIMEOUT_MS : DEFAULT_P2P_DIRECT_TIMEOUT_MS)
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

function schedulePeerCountRefresh(provider: BrowserHashtreeNostrProvider) {
  if (refreshTimer !== undefined) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined
    if (activeProvider !== provider) return
    const connectedPeers = provider.listConnectedPeerIds().length
    void Promise.resolve(provider.listPeerIds())
      .then((blobPeers) => {
        if (activeProvider !== provider) return
        emitStatus({ connectedPeers, blobPeers: blobPeers.length })
      })
      .catch(() => {
        if (activeProvider !== provider) return
        emitStatus({ connectedPeers })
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
    emitStatus({ state: 'disabled', connectedPeers: 0, blobPeers: 0 })
    return Promise.resolve(null)
  }
  if (activeProvider) return Promise.resolve(activeProvider)
  if (startingPromise) return startingPromise

  const gen = ++startGeneration
  emitStatus({ state: 'starting' })

  const blockStore = options.blockStore ?? getSharedBlockCache()

  startingPromise = (async () => {
    const [{ createBrowserHashtreeNostrProvider, supportsBrowserHashtreeFips }, { DEFAULT_FIPS_DISCOVERY_APP }] =
      await Promise.all([
        import('@hashtree/fips-transport/browser'),
        import('@hashtree/fips-transport'),
      ])
    if (gen !== startGeneration || !p2pActivity.getBudget().enabled) return null
    if (!supportsBrowserHashtreeFips()) {
      emitStatus({ state: 'unsupported', connectedPeers: 0, blobPeers: 0 })
      return null
    }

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
      getUploadLimitBytesPerSecond: () =>
        liveStreamBlockProvider ? 4 * 1024 * 1024 : p2pActivity.getBudget().uploadLimitBytesPerSecond,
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
        // Strictly local-only serving: never forward misses upstream, never serve during active gameplay/streams/hidden tabs.
        if (!p2pActivity.getBudget().canServeBlobs) {
          return null
        }
        if (!inboundLimiter.allow(peerId)) {
          emitStatus({ throttledRequests: statusState.throttledRequests + 1 })
          return null
        }
        if (!inboundGate.tryAcquire()) {
          emitStatus({ throttledRequests: statusState.throttledRequests + 1 })
          return null
        }
        try {
          const data = await blockStore.get(hash)
          inboundLimiter.recordOutcome(peerId, data !== null)
          if (data) {
            emitStatus({
              servedBlocks: statusState.servedBlocks + 1,
              servedBytes: statusState.servedBytes + data.byteLength,
            })
          }
          return data
        } finally {
          inboundGate.release()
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
        schedulePeerCountRefresh(provider)
      }
    })

    unsubActivity?.()
    unsubActivity = p2pActivity.subscribe(({ budget }) => {
      if (!budget.enabled) {
        void stopP2PMesh()
        return
      }
      emitStatus({ pausedForGame: budget.pausedForGame })
    })

    emitStatus({
      state: 'active',
      localPeerId: provider.localPeerId,
      connectedPeers: provider.listConnectedPeerIds().length,
    })
    schedulePeerCountRefresh(provider)
    return provider
  })()
    .catch(() => {
      if (gen === startGeneration) {
        emitStatus({ state: 'error', connectedPeers: 0, blobPeers: 0 })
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

  registerP2PBlockFetcher(null)
  detachP2PNostrSource()
  inboundLimiter.clear()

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
  })
}

export function getActiveP2PMesh(): BrowserHashtreeNostrProvider | null {
  return activeProvider
}
