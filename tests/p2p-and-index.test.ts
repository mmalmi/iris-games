import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { MemoryStore, sha256, toHex, type Hash } from '@hashtree/core'
import { HASHTREE_ROOT_KIND, NostrEventStore } from '@hashtree/nostr'
import type { FipsDatagramEndpoint, FipsServiceContext } from '@fips/tcp'
import { generateIdentity, toHex as fipsToHex } from '@fips/core'
import {
  FipsNostrPubsubClient,
  FipsNostrPubsubEventSource,
  openPublicPeerFeedSource,
  type NostrEvent,
} from 'nostr-pubsub'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { BoundedBlockStore, resetSharedBlockCacheForTests } from '../src/block-cache.ts'
import {
  ConcurrencyGate,
  HIGH_BANDWIDTH_BYTES_PER_SEC,
  IDLE_HELPFUL_UPLOAD_BYTES_PER_SEC,
  IDLE_UPLOAD_BYTES_PER_SEC,
  METERED_IDLE_FRIEND_BYTES_PER_SEC,
  MULTIPLAYER_LAN_UPLOAD_BYTES_PER_SEC,
  PAUSED_UPLOAD_BYTES_PER_SEC,
  PUBLIC_P2P_NOSTR_KINDS,
  PeerRequestRateLimiter,
  MULTIPLAYER_FRIEND_UPLOAD_BYTES_PER_SEC,
  MULTIPLAYER_OTHER_UPLOAD_BYTES_PER_SEC,
  SESSION_UPLOAD_BYTES_PER_SEC,
  SOLO_FRIEND_UPLOAD_BYTES_PER_SEC,
  SOLO_OTHER_UPLOAD_BYTES_PER_SEC,
  SOLO_LAN_UPLOAD_BYTES_PER_SEC,
  UploadBandwidthMeter,
  classifyP2PPeer,
  clearObservedFriendPeers,
  computeP2PBudget,
  createP2PActivityController,
  isIndexableNostrFilter,
  isPublicP2PEvent,
  observeVerifiedFriendPeers,
  registerFriendPeerMatcher,
  registerLanPeerMatcher,
} from '../src/p2p-policy.ts'
import { TieredPeerResourceBudget } from '../src/p2p-mesh.ts'
import {
  DEFAULT_BLOSSOM_SERVERS,
  clearObservedSessionPeersForTests,
  getBlossomServers,
  getObservedSessionPeers,
  observeSessionPeer,
  registerP2PBlockFetcher,
  remoteBlock,
  resolveBlossomServers,
  setBlossomServersOverride,
  setSessionPeerHintListener,
} from '../src/pack.ts'
import {
  HASHTREE_INDEX_NAME,
  attachP2PNostrSource,
  configureNostrBusForTests,
  getNostrRuntime,
  publishPublicNostr,
  queryPublicNostr,
  resetNostrBusForTests,
  useNostrWebSocketImplementation,
} from '../src/nostr-bus.ts'
import { ITEM_FILTER } from '../src/items/catalog.ts'
import { discoverGames } from '../src/haps.ts'
import { gameQuery } from '../src/haps-address.ts'
import {
  buildSessionEvent,
  subscribeOpenSessions,
  type OpenSession,
} from '../src/sandbox/lobby.ts'
import { catalog, json, upload } from './haps-fixture.ts'

afterEach(async () => {
  registerP2PBlockFetcher(null)
  setSessionPeerHintListener(null)
  clearObservedSessionPeersForTests()
  setBlossomServersOverride(undefined)
  resetSharedBlockCacheForTests(undefined)
  await resetNostrBusForTests()
  useNostrWebSocketImplementation(undefined)
})

test('BoundedBlockStore verifies SHA-256, bounds block size, and evicts oldest RAM LRU blocks', async () => {
  const store = new BoundedBlockStore({
    useIndexedDb: false,
    maxBlockBytes: 64,
    maxRamBytes: 100,
    maxIdbBytes: 0,
  })
  const a = new Uint8Array(40).fill(1)
  const b = new Uint8Array(40).fill(2)
  const c = new Uint8Array(40).fill(3)
  const ha = await sha256(a)
  const hb = await sha256(b)
  const hc = await sha256(c)

  // Rejects hash mismatch and oversized blocks.
  assert.equal(await store.put(ha, b), false)
  const tooBig = new Uint8Array(65).fill(9)
  assert.equal(await store.put(await sha256(tooBig), tooBig), false)

  // Stores verified blocks and refreshes LRU order on get().
  assert.equal(await store.put(ha, a), true)
  assert.equal(await store.put(hb, b), true)
  assert.deepEqual(await store.get(ha), a) // ha is now most recent, hb is oldest

  // Inserting hc evicts hb (oldest), keeping ha + hc within 100-byte RAM limit.
  assert.equal(await store.put(hc, c), true)
  assert.equal(await store.has(hb), false)
  assert.equal(await store.has(ha), true)
  assert.equal(await store.has(hc), true)

  // Returned buffers are isolated copies.
  const copy = await store.get(ha)
  assert.ok(copy)
  copy[0] = 99
  assert.equal((await store.get(ha))?.[0], 1)

  const stats = await store.stats()
  assert.equal(stats.ramBytes, 80)
  assert.equal(stats.ramCount, 2)
  await store.clear()
  assert.equal((await store.stats()).ramBytes, 0)
})

test('gameplay throttling, anti-spam rate limiter, concurrency gate, and privacy filters hold', () => {
  // Idle store browsing enables serving with bounded 384 KiB/s upload cap.
  const idle = computeP2PBudget({
    enabled: true,
    foregroundGame: false,
    multiplayerActive: false,
    streamActive: false,
    pageHidden: false,
  })
  assert.equal(idle.canServeBlobs, true)
  assert.equal(idle.pausedForGame, false)
  assert.equal(idle.uploadLimitBytesPerSecond, IDLE_UPLOAD_BYTES_PER_SEC)

  // Foreground game, multiplayer, live stream, and hidden tab each end full-speed sharing and use a positive clamp (never 0/unlimited).
  for (const patch of [
    { foregroundGame: true },
    { multiplayerActive: true },
    { streamActive: true },
    { pageHidden: true },
  ]) {
    const b = computeP2PBudget({
      enabled: true,
      foregroundGame: false,
      multiplayerActive: false,
      streamActive: false,
      pageHidden: false,
      ...patch,
    })
    assert.equal(b.canServeBlobs, false)
    assert.equal(b.uploadLimitBytesPerSecond, PAUSED_UPLOAD_BYTES_PER_SEC)
    assert.ok(b.uploadLimitBytesPerSecond > 0)
  }

  // Controller emits reactive budget transitions cleanly.
  const ctrl = createP2PActivityController({ enabled: true, pageHidden: false })
  assert.equal(ctrl.getBudget().canServeBlobs, true)
  ctrl.setForegroundGame(true)
  assert.equal(ctrl.getBudget().canServeBlobs, false)
  assert.equal(ctrl.getBudget().pausedForGame, true)
  ctrl.setForegroundGame(false)
  assert.equal(ctrl.getBudget().canServeBlobs, true)

  // Per-peer + global token bucket + miss-storm cooldown.
  let now = 1_000_000
  const limiter = new PeerRequestRateLimiter({
    perPeerBurst: 3,
    perPeerRefillPerSec: 1,
    globalBurst: 4,
    globalRefillPerSec: 1,
    maxConsecutiveMisses: 2,
    missCooldownMs: 10_000,
    now: () => now,
  })
  assert.equal(limiter.allow('peer-a'), true)
  limiter.recordOutcome('peer-a', false)
  assert.equal(limiter.allow('peer-a'), true)
  limiter.recordOutcome('peer-a', false)
  // 2 consecutive misses put peer-a on cooldown even with token remaining.
  assert.equal(limiter.allow('peer-a'), false)
  now += 10_001
  assert.equal(limiter.allow('peer-a'), true)
  limiter.recordOutcome('peer-a', true)

  // Concurrency gate caps concurrent inbound reads.
  const gate = new ConcurrencyGate(2)
  assert.equal(gate.tryAcquire(), true)
  assert.equal(gate.tryAcquire(), true)
  assert.equal(gate.tryAcquire(), false)
  gate.release()
  assert.equal(gate.tryAcquire(), true)

  // Public vs private event and durable index filter gating.
  assert.equal(isPublicP2PEvent({ kind: 32267, tags: [['d', 'game']], content: '{}' }), true)
  assert.equal(isPublicP2PEvent({ kind: 30064, tags: [['d', 'nostr-event-index']], content: '' }), true)
  assert.equal(isPublicP2PEvent({ kind: 30315, tags: [['d', 'p']], content: 'enc' }), false)
  assert.equal(isPublicP2PEvent({ kind: 1059, tags: [], content: 'wrap' }), false)
  assert.equal(isPublicP2PEvent({ kind: 21184, tags: [], content: '{}' }), false)
  assert.equal(isPublicP2PEvent({ kind: 30078, tags: [['d', 'iris-games/save/v1/slot1']], content: 'enc' }), false)
  assert.equal(isPublicP2PEvent({ kind: 30078, tags: [['d', 'crdt:abc']], content: 'enc' }), false)

  assert.equal(isIndexableNostrFilter({ kinds: [32267], '#t': ['iris-game'] }), true)
  assert.equal(isIndexableNostrFilter({ kinds: [0], authors: ['a'.repeat(64)] }), true)
  assert.equal(isIndexableNostrFilter({ kinds: [30078], '#d': ['haps/release/g/1.0.0/iris-game-v1'] }), true)
  assert.equal(isIndexableNostrFilter({ kinds: [30078], '#t': ['iris-game-session'] }), false)
  assert.equal(isIndexableNostrFilter({ kinds: [30315], '#d': ['iris-games'] }), false)
  assert.equal(isIndexableNostrFilter({ kinds: [1059], '#p': ['a'.repeat(64)] }), false)
})

test('tiered P2P policy grants unlimited LAN/friend idle bandwidth, soft-throttles active games, and meters high bandwidth', () => {
  // Idle desktop: LAN & friend unlimited, stranger capped at 384 KiB/s.
  const idle = computeP2PBudget({
    enabled: true,
    foregroundGame: false,
    multiplayerActive: false,
    streamActive: false,
    pageHidden: false,
  })
  assert.equal(idle.mode, 'idle')
  assert.equal(idle.uploadLimitForPeer('lan'), null)
  assert.equal(idle.uploadLimitForPeer('friend'), null)
  assert.equal(idle.uploadLimitForPeer('other'), IDLE_UPLOAD_BYTES_PER_SEC)
  assert.equal(idle.canServePeer('lan'), true)
  assert.equal(idle.canServePeer('friend'), true)
  assert.equal(idle.canServePeer('other'), true)

  // Metered idle caps friends cleanly while keeping LAN unlimited.
  const metered = computeP2PBudget({
    enabled: true,
    foregroundGame: false,
    multiplayerActive: false,
    streamActive: false,
    pageHidden: false,
    meteredConnection: true,
  })
  assert.equal(metered.uploadLimitForPeer('lan'), null)
  assert.equal(metered.uploadLimitForPeer('friend'), METERED_IDLE_FRIEND_BYTES_PER_SEC)

  // Active solo game: throttles everyone, stops nobody.
  const solo = computeP2PBudget({
    enabled: true,
    foregroundGame: true,
    multiplayerActive: false,
    streamActive: false,
    pageHidden: false,
  })
  assert.equal(solo.mode, 'solo')
  assert.equal(solo.throttledForGame, true)
  assert.equal(solo.uploadLimitForPeer('lan'), SOLO_LAN_UPLOAD_BYTES_PER_SEC)
  assert.equal(solo.uploadLimitForPeer('friend'), SOLO_FRIEND_UPLOAD_BYTES_PER_SEC)
  assert.equal(solo.uploadLimitForPeer('other'), SOLO_OTHER_UPLOAD_BYTES_PER_SEC)
  assert.equal(solo.canServePeer('lan'), true)
  assert.equal(solo.canServePeer('friend'), true)
  assert.equal(solo.canServePeer('other'), true)

  // Active multiplayer: players of the match come first, others get a trickle.
  const mp = computeP2PBudget({
    enabled: true,
    foregroundGame: true,
    multiplayerActive: true,
    streamActive: false,
    pageHidden: false,
  })
  assert.equal(mp.mode, 'multiplayer')
  assert.equal(mp.uploadLimitForPeer('lan'), MULTIPLAYER_LAN_UPLOAD_BYTES_PER_SEC)
  assert.equal(mp.uploadLimitForPeer('session'), SESSION_UPLOAD_BYTES_PER_SEC)
  assert.equal(mp.uploadLimitForPeer('friend'), MULTIPLAYER_FRIEND_UPLOAD_BYTES_PER_SEC)
  assert.equal(mp.uploadLimitForPeer('other'), MULTIPLAYER_OTHER_UPLOAD_BYTES_PER_SEC)
  assert.ok(SESSION_UPLOAD_BYTES_PER_SEC > MULTIPLAYER_FRIEND_UPLOAD_BYTES_PER_SEC)
  assert.ok(MULTIPLAYER_FRIEND_UPLOAD_BYTES_PER_SEC > MULTIPLAYER_OTHER_UPLOAD_BYTES_PER_SEC)

  // A metered line and a live broadcast have nothing to spare for people outside the match.
  for (const patch of [{ meteredConnection: true }, { streamActive: true }]) {
    const tight = computeP2PBudget({
      enabled: true,
      foregroundGame: true,
      multiplayerActive: true,
      streamActive: false,
      pageHidden: false,
      ...patch,
    })
    assert.equal(tight.canServePeer('friend'), false)
    assert.equal(tight.canServePeer('other'), false)
    assert.equal(tight.canServePeer('session'), true)
  }

  // The match goes on in a hidden tab, and so does sharing with its players. The setting still decides.
  const hiddenMatch = {
    enabled: true,
    foregroundGame: true,
    multiplayerActive: true,
    streamActive: false,
    pageHidden: true,
  }
  assert.equal(computeP2PBudget(hiddenMatch).canServePeer('session'), true)
  assert.equal(computeP2PBudget(hiddenMatch).canServePeer('friend'), false)
  assert.equal(computeP2PBudget({ ...hiddenMatch, enabled: false }).canServePeer('session'), false)
  assert.equal(computeP2PBudget({ ...hiddenMatch, manuallyPaused: true }).canServePeer('session'), false)

  // Manual pause blocks every peer class immediately.
  const paused = computeP2PBudget({
    enabled: true,
    foregroundGame: false,
    multiplayerActive: false,
    streamActive: false,
    pageHidden: false,
    manuallyPaused: true,
  })
  assert.equal(paused.mode, 'paused')
  assert.equal(paused.canServePeer('lan'), false)
  assert.equal(paused.canServePeer('friend'), false)
  assert.equal(paused.canServePeer('other'), false)

  // Peer classification registry normalizes 66-hex compressed and 64-hex x-only keys with precedence LAN > Friend > Other.
  const lanKey = '1'.repeat(64)
  const friendKey = '2'.repeat(64)
  const otherKey = '3'.repeat(64)
  registerLanPeerMatcher((id) => id.endsWith(lanKey))
  registerFriendPeerMatcher(null)
  observeVerifiedFriendPeers([`02${friendKey}`], 10_000)
  try {
    assert.equal(classifyP2PPeer(`02${lanKey}`, 10_000), 'lan')
    assert.equal(classifyP2PPeer(`03${friendKey}`, 10_000), 'friend')
    assert.equal(classifyP2PPeer(otherKey, 10_000), 'other')
  } finally {
    registerLanPeerMatcher(null)
    registerFriendPeerMatcher(null)
    clearObservedFriendPeers()
  }

  // TieredPeerResourceBudget + UploadBandwidthMeter enforce per-peer caps and track rolling bandwidth accurately.
  let nowMs = 10_000
  const ctrl = createP2PActivityController({ enabled: true, pageHidden: false, meteredConnection: false })
  const meter = new UploadBandwidthMeter(() => nowMs)
  const budget = new TieredPeerResourceBudget({
    getBudget: () => ctrl.getBudget(),
    classifyPeer: (id) => (id === 'lan-peer' ? 'lan' : id === 'friend-peer' ? 'friend' : 'other'),
    onUploadReserved: (cls, bytes) => meter.record(cls, bytes, nowMs),
    onUploadRefunded: (cls, bytes) => meter.refund(cls, bytes, nowMs),
    now: () => nowMs,
  })

  // Idle LAN & friend peers are unlimited (zero delay even for multi-MB bursts).
  assert.equal(budget.maxChunkBytesFor('lan-peer'), null)
  assert.equal(budget.maxChunkBytesFor('friend-peer'), null)
  const lanRes = budget.reserveUpload('lan-peer', 4 * 1024 * 1024)
  assert.equal(lanRes.allowed, true)
  assert.equal(lanRes.delayMs, 0)
  assert.equal(typeof lanRes.refund, 'function')
  // Refunding 1 MiB via the reservation callback leaves 3 MiB net over the 2 s window = 1.5 MiB/s -> triggers highBandwidth!
  lanRes.refund!(1024 * 1024)
  const snap = meter.snapshot(false, 'idle', nowMs)
  assert.equal(snap.lanBps, 1536 * 1024)
  assert.equal(snap.dominantClass, 'lan')
  assert.equal(snap.highBandwidth, true)
  assert.ok(snap.totalBps >= HIGH_BANDWIDTH_BYTES_PER_SEC)

  // Unknown stranger is capped at baseline 384 KiB/s, and escalates to helpful 2 MiB/s after reciprocating.
  assert.equal(budget.maxChunkBytesFor('stranger-peer'), IDLE_UPLOAD_BYTES_PER_SEC)
  assert.equal(budget.reserveUpload('stranger-peer', IDLE_UPLOAD_BYTES_PER_SEC * 2).allowed, true)
  assert.equal(budget.reserveUpload('stranger-peer', 64 * 1024).allowed, false)
  budget.recordVerifiedDownload('stranger-peer', 512 * 1024)
  assert.equal(budget.maxChunkBytesFor('stranger-peer'), IDLE_HELPFUL_UPLOAD_BYTES_PER_SEC)

  // Entering solo game immediately soft-throttles LAN & friend chunk caps.
  ctrl.setForegroundGame(true)
  assert.equal(budget.maxChunkBytesFor('lan-peer'), SOLO_LAN_UPLOAD_BYTES_PER_SEC)
  assert.equal(budget.maxChunkBytesFor('friend-peer'), SOLO_FRIEND_UPLOAD_BYTES_PER_SEC)
  assert.equal(budget.maxChunkBytesFor('stranger-peer'), SOLO_OTHER_UPLOAD_BYTES_PER_SEC)

  // Several friends together get no more than one alone while a game runs.
  const many = new TieredPeerResourceBudget({
    getBudget: () => ctrl.getBudget(),
    classifyPeer: () => 'friend',
    now: () => nowMs,
  })
  const some = 768 * 1024
  assert.equal(many.reserveUpload('friend-a', some).allowed, true)
  assert.equal(many.reserveUpload('friend-b', some).allowed, true)
  assert.equal(many.reserveUpload('friend-c', some).allowed, false)

  // When the match gets slow, people outside it give way.
  let share = 1
  const giving = new TieredPeerResourceBudget({
    getBudget: () => ctrl.getBudget(),
    classifyPeer: () => 'friend',
    share: () => share,
    now: () => nowMs,
  })
  assert.equal(giving.maxChunkBytesFor('friend'), SOLO_FRIEND_UPLOAD_BYTES_PER_SEC)
  share = 1 / 4
  assert.equal(giving.maxChunkBytesFor('friend'), SOLO_FRIEND_UPLOAD_BYTES_PER_SEC / 4)

  // After rolling window expires, highBandwidth clears cleanly.
  nowMs += 4000
  const cooled = meter.snapshot(false, 'solo', nowMs)
  assert.equal(cooled.totalBps, 0)
  assert.equal(cooled.highBandwidth, false)
})

test('remoteBlock routes through local cache and default-tier P2P + Blossom via BlobRouter', async () => {
  const cache = new BoundedBlockStore({ useIndexedDb: false, maxRamBytes: 1024 * 1024, maxIdbBytes: 0 })
  resetSharedBlockCacheForTests(cache)

  const blockA = new TextEncoder().encode('block-from-peer')
  const hashA = await sha256(blockA)
  const blockB = new TextEncoder().encode('block-from-blossom')
  const hashB = await sha256(blockB)
  const blockC = new TextEncoder().encode('block-from-peer-when-blossom-404')
  const hashC = await sha256(blockC)

  const p2pCalls: Array<{ hex: string; htl: number | undefined }> = []
  const httpCalls: string[] = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input)
    httpCalls.push(url)
    if (url.includes(toHex(hashB))) {
      return new Response(blockB, { status: 200 })
    }
    return new Response(null, { status: 404 })
  }) as typeof fetch

  try {
    registerP2PBlockFetcher(async (hash, _limit, _signal, opts) => {
      const hex = toHex(hash)
      p2pCalls.push({ hex, htl: opts?.htl })
      if (hex === toHex(hashA)) return blockA
      if (hex === toHex(hashC)) return blockC
      return null
    })

    // 1. Default-tier P2P hit skips Blossom completely and caches verified bytes.
    const gotA = await remoteBlock(hashA, 1024, new AbortController().signal)
    assert.deepEqual(gotA, blockA)
    assert.deepEqual(p2pCalls, [{ hex: toHex(hashA), htl: 2 }])
    assert.equal(httpCalls.length, 0)
    assert.equal(await cache.has(hashA), true)

    // 2. P2P miss falls over to Blossom on the same tier and caches verified bytes.
    p2pCalls.length = 0
    const gotB = await remoteBlock(hashB, 1024, new AbortController().signal)
    assert.deepEqual(gotB, blockB)
    assert.deepEqual(p2pCalls, [{ hex: toHex(hashB), htl: 2 }])
    assert.ok(httpCalls.some((u) => u.includes(toHex(hashB))))
    assert.equal(await cache.has(hashB), true)

    // 3. Cached hit serves straight from local cache with zero P2P or HTTP calls.
    p2pCalls.length = 0
    httpCalls.length = 0
    const gotBCached = await remoteBlock(hashB, 1024, new AbortController().signal)
    assert.deepEqual(gotBCached, blockB)
    assert.equal(p2pCalls.length, 0)
    assert.equal(httpCalls.length, 0)

    // 4. When Blossom returns 404, the single default-tier P2P route serves the block cleanly.
    const gotC = await remoteBlock(hashC, 1024, new AbortController().signal)
    assert.deepEqual(gotC, blockC)
    assert.deepEqual(p2pCalls, [{ hex: toHex(hashC), htl: 2 }])
  } finally {
    globalThis.fetch = origFetch
  }
})

test('nostr-bus queries the signed Hashtree Nostr event index (@hashtree/nostr-pubsub) when relays lack events', async () => {
  const indexAuthorSk = generateSecretKey()
  const indexAuthor = getPublicKey(indexAuthorSk)
  const gameAuthorSk = generateSecretKey()
  const gameAuthor = getPublicKey(gameAuthorSk)
  const nowSec = Math.floor(Date.now() / 1000)

  const { blocks, release, put } = await catalog({
    'game.json': json({
      engine: 'wasm-v1',
      title: 'Archive Quest',
      objective: 'Explore.',
    }),
    'game.wasm': new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
  })
  const releaseEvent = finalizeEvent(
    {
      kind: 30078,
      created_at: nowSec,
      tags: [['d', `haps/release/${release.package.name}/1.0.0/iris-game-v1`]],
      content: JSON.stringify(release),
    },
    gameAuthorSk,
  )
  const cid = await put(json(releaseEvent))
  const { payload } = await upload(blocks)
  const headEvent = finalizeEvent(
    {
      kind: 32267,
      created_at: nowSec,
      tags: [
        ['d', release.package.name],
        ['name', 'Archive Quest'],
        ['t', 'haps'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload,
        description: 'Discovered from signed Hashtree event index.',
        card: cid,
        releases: [{ id: releaseEvent.id, cid, target: release.package.target, version: release.package.version }],
      }),
    },
    gameAuthorSk,
  )
  const profileEvent = finalizeEvent(
    {
      kind: 0,
      created_at: nowSec,
      tags: [],
      content: JSON.stringify({ name: 'Archive Studio' }),
    },
    gameAuthorSk,
  )

  const indexBlocks = new MemoryStore()
  const eventStore = new NostrEventStore(indexBlocks)
  const item = finalizeEvent({
    kind: 30402, created_at: nowSec, tags: [['d','beacon'], ['t','iris-asset']], content: '',
  }, gameAuthorSk)
  const rootCid = await eventStore.build(null, [headEvent, profileEvent, item])
  assert.ok(rootCid)
  const rootEvent = finalizeEvent(
    {
      kind: HASHTREE_ROOT_KIND,
      created_at: nowSec,
      tags: [
        ['d', HASHTREE_INDEX_NAME],
        ['l', 'hashtree'],
        ['hash', toHex(rootCid.hash)],
        ...(rootCid.key ? [['key', toHex(rootCid.key)]] : []),
      ],
      content: '',
    },
    indexAuthorSk,
  )

  // Mock relay serves ONLY the 30064 nostr-event-index root (zero kind-32267 or kind-0 events!).
  useNostrWebSocketImplementation(
    class {
      static readonly OPEN = 1
      readyState = 1
      onopen?: () => void
      onmessage?: (ev: { data: string }) => void
      onerror?: () => void
      onclose?: () => void
      constructor(_url: string) {
        queueMicrotask(() => this.onopen?.())
      }
      send(raw: string) {
        const [verb, id, filter] = JSON.parse(raw)
        if (verb !== 'REQ') return
        queueMicrotask(() => {
          if (filter?.kinds?.[0] === HASHTREE_ROOT_KIND && filter?.authors?.[0] === indexAuthor) {
            this.onmessage?.({ data: JSON.stringify(['EVENT', id, rootEvent]) })
          }
          this.onmessage?.({ data: JSON.stringify(['EOSE', id]) })
        })
      }
      close() {
        this.readyState = 3
      }
    } as unknown as typeof WebSocket,
  )

  let indexBlockReads = 0
  configureNostrBusForTests({
    indexAuthor,
    indexEnabled: true,
    indexBlockReader: async (hash: Hash) => {
      indexBlockReads++
      const data = await indexBlocks.get(hash)
      if (!data) throw Error('missing index block')
      return data
    },
  })

  const games = await discoverGames(new AbortController().signal)
  assert.equal(games.length, 1)
  assert.equal(games[0].title, 'Archive Quest')
  assert.equal(games[0].author, gameAuthor)
  assert.ok(indexBlockReads > 0)
  assert.equal(isIndexableNostrFilter(ITEM_FILTER), true)
  assert.equal(isIndexableNostrFilter({ kinds: [30402] }), false)
  const assets = await queryPublicNostr([ITEM_FILTER])
  assert.deepEqual(assets.events.map(e => e.id), [item.id])

  const profiles = await queryPublicNostr([{ kinds: [0], authors: [gameAuthor], limit: 1 }])
  assert.equal(profiles.events.length, 1)
  assert.equal(JSON.parse(profiles.events[0].content).name, 'Archive Studio')
})

test('discoverGames targeted lookup does not let a fast stale hashtree-index hit cut off a slower live relay update', async (t) => {
  t.after(async () => {
    await resetNostrBusForTests()
    useNostrWebSocketImplementation(undefined)
  })

  const indexAuthorSk = generateSecretKey()
  const indexAuthor = getPublicKey(indexAuthorSk)
  const gameAuthorSk = generateSecretKey()
  const gameAuthor = getPublicKey(gameAuthorSk)
  const nowSec = Math.floor(Date.now() / 1000)

  const staleEvent = finalizeEvent(
    {
      kind: 32267,
      created_at: nowSec - 120,
      tags: [
        ['d', 'stale-race'],
        ['name', 'Stale Race v1'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload: 'htree://nhash1oldpayload',
        description: 'Old archived build.',
        releases: [
          {
            id: '11'.repeat(32),
            cid: '22'.repeat(32),
            target: 'iris-game-v1',
            version: '1.0.0',
          },
        ],
      }),
    },
    gameAuthorSk,
  )

  const freshEvent = finalizeEvent(
    {
      kind: 32267,
      created_at: nowSec,
      tags: [
        ['d', 'stale-race'],
        ['name', 'Stale Race v2'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload: 'htree://nhash1newpayload',
        description: 'Fresh live build.',
        releases: [
          {
            id: '33'.repeat(32),
            cid: '44'.repeat(32),
            target: 'iris-game-v1',
            version: '2.0.0',
          },
        ],
      }),
    },
    gameAuthorSk,
  )

  const indexBlocks = new MemoryStore()
  const eventStore = new NostrEventStore(indexBlocks)
  const rootCid = await eventStore.build(null, [staleEvent])
  assert.ok(rootCid)
  const rootEvent = finalizeEvent(
    {
      kind: HASHTREE_ROOT_KIND,
      created_at: nowSec,
      tags: [
        ['d', HASHTREE_INDEX_NAME],
        ['l', 'hashtree'],
        ['hash', toHex(rootCid.hash)],
        ...(rootCid.key ? [['key', toHex(rootCid.key)]] : []),
      ],
      content: '',
    },
    indexAuthorSk,
  )

  // Relays deliver the archive root immediately so hashtree-index resolves v1.0.0 quickly,
  // while one live relay delivers v2.0.0 after 450ms (past the old 300ms fast-settle cutoff).
  let relayIndex = 0
  useNostrWebSocketImplementation(
    class {
      static readonly OPEN = 1
      readyState = 1
      onopen?: () => void
      onmessage?: (ev: { data: string }) => void
      onerror?: () => void
      onclose?: () => void
      private readonly id = relayIndex++
      private readonly timers = new Set<ReturnType<typeof setTimeout>>()
      constructor(_url: string) {
        queueMicrotask(() => this.onopen?.())
      }
      send(raw: string) {
        const [verb, subId, filter] = JSON.parse(raw)
        if (verb !== 'REQ') return
        if (filter?.kinds?.[0] === HASHTREE_ROOT_KIND && filter?.authors?.[0] === indexAuthor) {
          queueMicrotask(() => {
            this.onmessage?.({ data: JSON.stringify(['EVENT', subId, rootEvent]) })
            this.onmessage?.({ data: JSON.stringify(['EOSE', subId]) })
          })
          return
        }
        const delayMs = this.id === 0 ? 450 : 600
        const timer = setTimeout(() => {
          this.timers.delete(timer)
          if (this.readyState !== 1) return
          if (this.id === 0) {
            this.onmessage?.({ data: JSON.stringify(['EVENT', subId, freshEvent]) })
          }
          this.onmessage?.({ data: JSON.stringify(['EOSE', subId]) })
        }, delayMs)
        this.timers.add(timer)
      }
      close() {
        this.readyState = 3
        for (const timer of this.timers) clearTimeout(timer)
        this.timers.clear()
      }
    } as unknown as typeof WebSocket,
  )

  configureNostrBusForTests({
    indexAuthor,
    indexEnabled: true,
    indexBlockReader: async (hash: Hash) => {
      const data = await indexBlocks.get(hash)
      if (!data) throw Error('missing index block')
      return data
    },
  })

  const games = await discoverGames(new AbortController().signal, { author: gameAuthor, name: 'stale-race' })
  assert.equal(games.length, 1)
  assert.equal(games[0].version, '2.0.0')
  assert.equal(games[0].title, 'Stale Race v2')
})

function createMemoryFipsPair() {
  const handlers = new Map<string, Map<number, (ctx: FipsServiceContext) => void>>()
  const makeEndpoint = (localPubkey: string): FipsDatagramEndpoint => {
    const localXOnly = localPubkey.slice(2).toLowerCase()
    const services = new Map<number, (ctx: FipsServiceContext) => void>()
    handlers.set(localPubkey.toLowerCase(), services)
    return {
      registerService(port, handler) {
        services.set(port, handler)
        return () => {
          if (services.get(port) === handler) services.delete(port)
        }
      },
      async sendDatagram({ dst, srcPort, dstPort, payload }) {
        const target = handlers.get(dst.toLowerCase())?.get(dstPort)
        if (!target) return
        const copy = new Uint8Array(payload)
        queueMicrotask(() => {
          target({
            peerId: localXOnly,
            src: localPubkey,
            srcPort: srcPort ?? dstPort,
            dstPort,
            payload: copy,
          })
        })
      },
    }
  }
  return { makeEndpoint }
}

test('real P2P nostr-pubsub client supports query, live subscribe, and publish with zero working relays', async () => {
  const idA = await generateIdentity()
  const idB = await generateIdentity()
  const peerA = fipsToHex(idA.publicKey)
  const peerB = fipsToHex(idB.publicKey)
  const { makeEndpoint } = createMemoryFipsPair()

  const clientA = new FipsNostrPubsubClient({
    node: makeEndpoint(peerA),
    localPeerId: peerA,
    peers: () => [peerB],
    allowedKinds: [...PUBLIC_P2P_NOSTR_KINDS],
    limits: { maxHops: 3, maxReplayEvents: 16, maxCachedEvents: 64 },
  }).start()
  const clientB = new FipsNostrPubsubClient({
    node: makeEndpoint(peerB),
    localPeerId: peerB,
    peers: () => [peerA],
    allowedKinds: [...PUBLIC_P2P_NOSTR_KINDS],
    limits: { maxHops: 3, maxReplayEvents: 16, maxCachedEvents: 64 },
  }).start()

  const feedA = await openPublicPeerFeedSource(new FipsNostrPubsubEventSource(clientA), {
    type: 'latest',
    kinds: [...PUBLIC_P2P_NOSTR_KINDS],
  })
  const feedB = await openPublicPeerFeedSource(new FipsNostrPubsubEventSource(clientB), {
    type: 'latest',
    kinds: [...PUBLIC_P2P_NOSTR_KINDS],
  })

  try {
    // All Nostr relays fail/close immediately: traffic MUST flow over P2P nostr-pubsub.
    useNostrWebSocketImplementation(
      class {
        static readonly OPEN = 1
        readyState = 3
        onopen?: () => void
        onmessage?: (ev: { data: string }) => void
        onerror?: () => void
        onclose?: () => void
        constructor(_url: string) {
          queueMicrotask(() => this.onclose?.())
        }
        send() {}
        close() {}
      } as unknown as typeof WebSocket,
    )
    configureNostrBusForTests({ indexEnabled: false })
    attachP2PNostrSource(feedB)

    // 1. Live P2P subscribe: Peer B subscribes to open sessions, Peer A publishes one -> Peer B receives it live.
    const hostSk = generateSecretKey()
    const hostPk = getPublicKey(hostSk)
    const nowSec = Math.floor(Date.now() / 1000)
    const liveUpdates: OpenSession[][] = []
    const sessionSub = subscribeOpenSessions((sessions) => {
      liveUpdates.push(sessions)
    })

    // 2. Peer A publishes a game listing (kind 32267) and an open session (kind 30078).
    const { blocks, release, put } = await catalog({
      'game.json': json({ engine: 'wasm-v1', title: 'Mesh Hopper', objective: 'Hop across.' }),
      'game.wasm': new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
    })
    const releaseEvent = finalizeEvent(
      {
        kind: 30078,
        created_at: nowSec,
        tags: [['d', `haps/release/${release.package.name}/1.0.0/iris-game-v1`]],
        content: JSON.stringify(release),
      },
      hostSk,
    )
    const cid = await put(json(releaseEvent))
    const { payload } = await upload(blocks)
    const listingEvent = finalizeEvent(
      {
        kind: 32267,
        created_at: nowSec,
        tags: [
          ['d', release.package.name],
          ['name', 'Mesh Hopper'],
          ['t', 'haps'],
          ['t', 'iris-game'],
          ['haps_head', '1'],
        ],
        content: JSON.stringify({
          schema: 'haps.package-head.v1',
          payload,
          description: 'Shared over P2P nostr-pubsub.',
          card: cid,
          releases: [{ id: releaseEvent.id, cid, target: release.package.target, version: release.package.version }],
        }),
      },
      hostSk,
    )
    const sessionEvent = finalizeEvent(
      buildSessionEvent({
        gameKey: `${hostPk}/${release.package.name}`,
        gameQuery: gameQuery({ author: hostPk, name: release.package.name }),
        title: 'P2P Mesh Lobby',
        access: 'open',
        players: 1,
        peer: peerA,
        secret: 'a'.repeat(48),
        startedAt: nowSec,
        nowSec,
      }),
      hostSk,
    )

    await feedA.publish!(listingEvent as NostrEvent, { id: 'peer-a', kind: 'local-index' })
    await feedA.publish!(sessionEvent as NostrEvent, { id: 'peer-a', kind: 'local-index' })

    // Wait for FIPS-TCP INV/WANT/EVENT delivery to Peer B.
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && !liveUpdates.some((list) => list.some((s) => s.title === 'P2P Mesh Lobby'))) {
      await new Promise((r) => setTimeout(r, 30))
    }
    sessionSub.close()
    assert.ok(
      liveUpdates.some((list) => list.some((s) => s.title === 'P2P Mesh Lobby')),
      'Expected live open session over P2P nostr-pubsub with zero relays',
    )

    // 3. Peer B queries discoverGames() purely from P2P nostr-pubsub feed.
    const games = await discoverGames(new AbortController().signal)
    assert.equal(games.length, 1)
    assert.equal(games[0].title, 'Mesh Hopper')

    // 4. Reverse publish: Peer B publishes a public kind-30311 live broadcast -> Peer A receives it over P2P.
    const receivedByA: Event[] = []
    const subA = await feedA.subscribe!([{ kinds: [30311] }], ({ event }) => {
      receivedByA.push(event as Event)
    })
    const liveEvent = finalizeEvent(
      {
        kind: 30311,
        created_at: nowSec,
        tags: [
          ['d', 'stream-1'],
          ['t', 'iris-games'],
          ['status', 'live'],
        ],
        content: '',
      },
      hostSk,
    )
    const pub = await publishPublicNostr(liveEvent)
    assert.equal(pub.p2pAccepted, true)
    assert.equal(pub.accepted, true)

    const pubDeadline = Date.now() + 2000
    while (Date.now() < pubDeadline && !receivedByA.some((e) => e.id === liveEvent.id)) {
      await new Promise((r) => setTimeout(r, 25))
    }
    subA.close()
    assert.ok(receivedByA.some((e) => e.id === liveEvent.id))

    // 5. Private events (kind 1059 & private save kind 30078) are NEVER sent to P2P pubsub.
    const privateSave = finalizeEvent(
      {
        kind: 30078,
        created_at: nowSec,
        tags: [['d', 'iris-games/save/v1/slot1']],
        content: 'ciphertext',
      },
      hostSk,
    )
    const privPub = await publishPublicNostr(privateSave)
    assert.equal(privPub.p2pAccepted, false)
  } finally {
    feedA.close()
    feedB.close()
    await clientA.stop()
    await clientB.stop()
  }
})

test('pack.ts keeps public Blossom defaults intact and allows explicit Blossom-free mode', async () => {
  assert.deepEqual(resolveBlossomServers(undefined), [...DEFAULT_BLOSSOM_SERVERS])
  assert.deepEqual(resolveBlossomServers(null), [...DEFAULT_BLOSSOM_SERVERS])
  assert.deepEqual(resolveBlossomServers(''), [])
  assert.deepEqual(resolveBlossomServers('   '), [])
  assert.deepEqual(resolveBlossomServers('https://mirror.example/'), ['https://mirror.example'])
  assert.deepEqual(getBlossomServers(), [...DEFAULT_BLOSSOM_SERVERS])

  const cache = new BoundedBlockStore({ useIndexedDb: false, maxRamBytes: 1024 * 1024, maxIdbBytes: 0 })
  resetSharedBlockCacheForTests(cache)
  setBlossomServersOverride([])
  assert.deepEqual(getBlossomServers(), [])

  const block = new TextEncoder().encode('pure-p2p-htl2-block')
  const hash = await sha256(block)
  const httpCalls: string[] = []
  const p2pHtls: Array<number | undefined> = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    httpCalls.push(String(input))
    return new Response(null, { status: 500 })
  }) as typeof fetch

  try {
    registerP2PBlockFetcher(async (_hash, _limit, _signal, opts) => {
      p2pHtls.push(opts?.htl)
      return opts?.htl === 2 ? block : null
    })
    const got = await remoteBlock(hash, 1024, new AbortController().signal)
    assert.deepEqual(got, block)
    assert.deepEqual(httpCalls, [])
    assert.deepEqual(p2pHtls, [2])

    // Observed session FIPS peers (open sessions, invites) are normalized, deduplicated, bounded, and forwarded as hints.
    const hinted: string[] = []
    setSessionPeerHintListener((peer) => hinted.push(peer))
    const peerA = '02' + 'a'.repeat(64)
    const peerB = '03' + 'b'.repeat(64)
    observeSessionPeer('invalid-peer')
    observeSessionPeer(peerA.toUpperCase())
    observeSessionPeer(peerB, { hint: true })
    assert.deepEqual(getObservedSessionPeers(), [peerB, peerA])
    assert.deepEqual(hinted, [peerB])
  } finally {
    globalThis.fetch = origFetch
  }
})

test('nostr-bus invokes observePeerHint when IndexRootResolver receives kind 30064/30078 roots over P2P', async () => {
  const idA = await generateIdentity()
  const idB = await generateIdentity()
  const peerA = fipsToHex(idA.publicKey)
  const peerB = fipsToHex(idB.publicKey)
  const { makeEndpoint } = createMemoryFipsPair()

  const clientA = new FipsNostrPubsubClient({
    node: makeEndpoint(peerA),
    localPeerId: peerA,
    peers: () => [peerB],
    allowedKinds: [...PUBLIC_P2P_NOSTR_KINDS],
    limits: { maxHops: 3, maxReplayEvents: 16, maxCachedEvents: 64 },
  }).start()
  const clientB = new FipsNostrPubsubClient({
    node: makeEndpoint(peerB),
    localPeerId: peerB,
    peers: () => [peerA],
    allowedKinds: [...PUBLIC_P2P_NOSTR_KINDS],
    limits: { maxHops: 3, maxReplayEvents: 16, maxCachedEvents: 64 },
  }).start()

  const feedA = await openPublicPeerFeedSource(new FipsNostrPubsubEventSource(clientA), {
    type: 'latest',
    kinds: [...PUBLIC_P2P_NOSTR_KINDS],
  })
  const feedB = await openPublicPeerFeedSource(new FipsNostrPubsubEventSource(clientB), {
    type: 'latest',
    kinds: [...PUBLIC_P2P_NOSTR_KINDS],
  })

  try {
    const indexAuthorSk = generateSecretKey()
    const indexAuthor = getPublicKey(indexAuthorSk)
    const authorSk = generateSecretKey()
    const authorPk = getPublicKey(authorSk)
    const nowSec = Math.floor(Date.now() / 1000)

    const profileEvent = finalizeEvent(
      {
        kind: 0,
        created_at: nowSec,
        tags: [],
        content: JSON.stringify({ name: 'Peer Root Studio' }),
      },
      authorSk,
    )
    const indexBlocks = new MemoryStore()
    const eventStore = new NostrEventStore(indexBlocks)
    const rootCid = await eventStore.build(null, [profileEvent])
    assert.ok(rootCid)

    // Test both kind 30078 (legacy) and newer kind 30064 root announcements over P2P.
    const root30078 = finalizeEvent(
      {
        kind: 30078,
        created_at: nowSec - 10,
        tags: [
          ['d', HASHTREE_INDEX_NAME],
          ['l', 'hashtree'],
          ['hash', toHex(rootCid.hash)],
          ...(rootCid.key ? [['key', toHex(rootCid.key)]] : []),
        ],
        content: '',
      },
      indexAuthorSk,
    )
    const root30064 = finalizeEvent(
      {
        kind: HASHTREE_ROOT_KIND,
        created_at: nowSec,
        tags: [
          ['d', HASHTREE_INDEX_NAME],
          ['l', 'hashtree'],
          ['hash', toHex(rootCid.hash)],
          ...(rootCid.key ? [['key', toHex(rootCid.key)]] : []),
        ],
        content: '',
      },
      indexAuthorSk,
    )

    useNostrWebSocketImplementation(
      class {
        static readonly OPEN = 1
        readyState = 3
        onclose?: () => void
        constructor(_url: string) {
          queueMicrotask(() => this.onclose?.())
        }
        send() {}
        close() {}
      } as unknown as typeof WebSocket,
    )
    const hints: Array<string | undefined> = []
    configureNostrBusForTests({
      indexAuthor,
      indexEnabled: true,
      indexBlockReader: async (hash: Hash) => {
        const data = await indexBlocks.get(hash)
        if (!data) throw Error('missing index block')
        return data
      },
    })
    attachP2PNostrSource(feedB, {
      observePeerHint: (peerId) => {
        hints.push(peerId)
      },
    })
    // Initialize runtime so rootResolver is created and listening.
    await queryPublicNostr([{ kinds: [0], authors: [authorPk], limit: 1 }], { timeoutMs: 150 })

    await feedA.publish!(root30078 as NostrEvent, { id: 'peer-a', kind: 'local-index' })
    await feedA.publish!(root30064 as NostrEvent, { id: 'peer-a', kind: 'local-index' })

    const deadline = Date.now() + 3000
    while (Date.now() < deadline && hints.length < 2) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.ok(hints.length >= 2, `Expected peer hints for both 30078 and 30064 roots, got ${hints.length}`)
    assert.ok(hints.every((h) => h === peerA), `Expected hints to match peerA (${peerA}), got ${JSON.stringify(hints)}`)

    const profiles = await queryPublicNostr([{ kinds: [0], authors: [authorPk], limit: 1 }])
    assert.equal(profiles.events.length, 1)
    assert.equal(JSON.parse(profiles.events[0].content).name, 'Peer Root Studio')
  } finally {
    feedA.close()
    feedB.close()
    await clientA.stop()
    await clientB.stop()
  }
})

test('remoteBlock hedges Blossom in parallel when 1-hop P2P stalls instead of blocking for full timeout', async () => {
  const cache = new BoundedBlockStore({ useIndexedDb: false, maxRamBytes: 1024 * 1024, maxIdbBytes: 0 })
  resetSharedBlockCacheForTests(cache)

  const block = new TextEncoder().encode('fast-blossom-winner')
  const hash = await sha256(block)
  let p2pAborted = false
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(block, { status: 200 })) as typeof fetch

  try {
    registerP2PBlockFetcher((_h, _limit, signal) => {
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 5000)
        signal.addEventListener(
          'abort',
          () => {
            p2pAborted = true
            clearTimeout(timer)
            resolve(null)
          },
          { once: true },
        )
      })
    })

    const t0 = Date.now()
    const got = await remoteBlock(hash, 1024, new AbortController().signal)
    const elapsed = Date.now() - t0
    assert.deepEqual(got, block)
    assert.equal(p2pAborted, true, 'expected slow P2P request to be aborted once Blossom won')
    assert.ok(elapsed < 700, `expected hedged Blossom win well below 1200ms P2P timeout, took ${elapsed}ms`)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('discoverGames pre-rejects disallowed authors before JSON.parse / signature checks while allowing direct links', async (t) => {
  t.after(async () => {
    await resetNostrBusForTests()
    useNostrWebSocketImplementation(undefined)
  })
  configureNostrBusForTests({ indexEnabled: false })

  const trustedSk = generateSecretKey()
  const trustedAuthor = getPublicKey(trustedSk)
  const strangerSk = generateSecretKey()
  const strangerAuthor = getPublicKey(strangerSk)
  const nowSec = Math.floor(Date.now() / 1000)

  const trustedEvent = finalizeEvent(
    {
      kind: 32267,
      created_at: nowSec,
      tags: [
        ['d', 'trusted-game'],
        ['name', 'Trusted Game'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload: 'htree://nhash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
        description: 'In-graph game.',
        releases: [{ version: '1.0.0', id: 'a'.repeat(64), cid: 'b'.repeat(64), target: 'iris-game-v1' }],
      }),
    },
    trustedSk,
  )
  const strangerEvent = finalizeEvent(
    {
      kind: 32267,
      created_at: nowSec + 1,
      tags: [
        ['d', 'stranger-game'],
        ['name', 'Stranger Game'],
        ['t', 'iris-game'],
        ['haps_head', '1'],
      ],
      content: JSON.stringify({
        schema: 'haps.package-head.v1',
        payload: 'htree://nhash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
        description: 'Out-of-graph game.',
        releases: [{ version: '1.0.0', id: 'c'.repeat(64), cid: 'd'.repeat(64), target: 'iris-game-v1' }],
      }),
    },
    strangerSk,
  )
  // Tampered-sig event from a stranger: if pre-parse drops it, verificationFailures stays 0.
  const bogusStrangerFrame = JSON.stringify([
    'EVENT',
    'SUB_ID',
    {
      ...strangerEvent,
      id: 'f'.repeat(64),
      sig: '0'.repeat(128),
    },
  ])

  useNostrWebSocketImplementation(
    class {
      static readonly OPEN = 1
      readyState = 1
      onopen?: () => void
      onmessage?: (ev: { data: string }) => void
      onerror?: () => void
      onclose?: () => void
      constructor(_url: string) {
        queueMicrotask(() => this.onopen?.())
      }
      send(raw: string) {
        const [verb, id, filter] = JSON.parse(raw)
        if (verb !== 'REQ') return
        queueMicrotask(() => {
          if (filter?.authors?.includes(strangerAuthor)) {
            this.onmessage?.({ data: JSON.stringify(['EVENT', id, strangerEvent]) })
          } else {
            this.onmessage?.({ data: bogusStrangerFrame.replace('SUB_ID', id) })
            this.onmessage?.({ data: JSON.stringify(['EVENT', id, strangerEvent]) })
            this.onmessage?.({ data: JSON.stringify(['EVENT', id, trustedEvent]) })
          }
          this.onmessage?.({ data: JSON.stringify(['EOSE', id]) })
        })
      }
      close() {
        this.readyState = 3
      }
    } as unknown as typeof WebSocket,
  )

  const seenByFilter: string[] = []
  const allowedSet = new Set([trustedAuthor])
  const storeGames = await discoverGames(new AbortController().signal, undefined, {
    allowAuthor: (pk) => {
      seenByFilter.push(pk)
      return allowedSet.has(pk)
    },
  })
  assert.equal(storeGames.length, 1)
  assert.equal(storeGames[0].author, trustedAuthor)
  assert.equal(storeGames[0].name, 'trusted-game')
  assert.ok(seenByFilter.includes(strangerAuthor))
  // The invalid-sig stranger event must have been dropped BEFORE signature verification.
  const metrics = getNostrRuntime().metrics()
  assert.equal(metrics.verificationFailures, 0)
  assert.ok(metrics.filteredEvents >= 2, `expected pre-filtered stranger frames, got ${metrics.filteredEvents}`)

  // Direct link (targeted address) bypasses store allowAuthor and still resolves stranger-game.
  const directGames = await discoverGames(
    new AbortController().signal,
    { author: strangerAuthor, name: 'stranger-game' },
    { allowAuthor: (pk) => allowedSet.has(pk) },
  )
  assert.equal(directGames.length, 1)
  assert.equal(directGames[0].author, strangerAuthor)
  assert.equal(directGames[0].name, 'stranger-game')
})
