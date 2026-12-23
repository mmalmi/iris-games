import assert from 'node:assert/strict'
import { createServer, type Server as HttpServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { HashTree, LinkType, MemoryStore, fromHex, sha256, toHex } from '@hashtree/core'
import { SocialGraph } from 'nostr-social-graph'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure'
import { npubEncode } from 'nostr-tools/nip19'
import { WebSocket, WebSocketServer } from 'ws'
import { createP2PActivityController } from '../src/p2p-policy.ts'
import { PUBLIC_SOCIAL_ROOT, emptyRelationship } from '../src/publisher-trust.ts'
import {
  advanceAuthorSweepCursor,
  explicitlyRejectsNegentropy,
  isBackgroundGraphSyncAllowed,
  knownGraphRelaySupport,
  refreshSignedSnapshot,
  resetGraphRelayCapabilities,
  runNegentropySyncPass,
  selectEligibleGraphRelays,
  selectSyncAuthorBatch,
  startBackgroundGraphSyncController,
  type AuthorSweepCursor,
} from '../src/social-graph-sync.ts'
import { mergeStoreGames } from '../src/store-catalog.ts'

// Load negentropy server helper directly from the pinned nostr-social-graph package for realistic loopback NIP-77 tests.
import { Negentropy, NegentropyStorageVector } from '../node_modules/nostr-social-graph/src/vendor/negentropy.js'

const nowSec = () => Math.floor(Date.now() / 1000)

async function startNegentropyRelay(
  events: Event[],
  options?: { rejectMode?: 'neg-err' | 'notice' },
): Promise<{
  url: string
  connections: () => number
  negOpenCount: () => number
  reqCount: () => number
  close: () => Promise<void>
}> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(wss, 'listening')
  const addr = wss.address()
  if (!addr || typeof addr === 'string') throw new Error('expected tcp address')
  let connections = 0
  let negOpens = 0
  let reqs = 0

  wss.on('connection', (ws) => {
    connections++
    const sessions = new Map<string, InstanceType<typeof Negentropy>>()
    ws.on('message', async (raw) => {
      const frame = JSON.parse(String(raw)) as unknown[]
      if (frame[0] === 'NEG-OPEN') {
        negOpens++
        const subId = String(frame[1])
        const filter = (frame[2] ?? {}) as { kinds?: number[]; authors?: string[] }
        const msgHex = String(frame[3] ?? '')
        if (options?.rejectMode === 'neg-err') {
          ws.send(JSON.stringify(['NEG-ERR', subId, 'unsupported']))
          return
        }
        if (options?.rejectMode === 'notice') {
          ws.send(JSON.stringify(['NOTICE', 'error: unknown command NEG-OPEN']))
          return
        }
        const storage = new NegentropyStorageVector()
        const kinds = new Set(filter.kinds ?? [])
        const authors = new Set(filter.authors ?? [])
        for (const ev of events) {
          if (kinds.size && !kinds.has(ev.kind)) continue
          if (authors.size && !authors.has(ev.pubkey)) continue
          storage.insert(ev.created_at, ev.id)
        }
        storage.seal()
        const ne = new Negentropy(storage, 16_384)
        sessions.set(subId, ne)
        const [reply] = await ne.reconcile(msgHex)
        if (reply !== null) {
          ws.send(JSON.stringify(['NEG-MSG', subId, reply]))
        }
      } else if (frame[0] === 'NEG-MSG') {
        const subId = String(frame[1])
        const ne = sessions.get(subId)
        if (!ne) return
        const [reply] = await ne.reconcile(String(frame[2] ?? ''))
        if (reply !== null) ws.send(JSON.stringify(['NEG-MSG', subId, reply]))
      } else if (frame[0] === 'NEG-CLOSE') {
        sessions.delete(String(frame[1]))
      } else if (frame[0] === 'REQ') {
        reqs++
        const subId = String(frame[1])
        const filter = (frame[2] ?? {}) as { ids?: string[] }
        const wanted = new Set(filter.ids ?? [])
        for (const ev of events) {
          if (wanted.has(ev.id)) {
            ws.send(JSON.stringify(['EVENT', subId, ev]))
          }
        }
        ws.send(JSON.stringify(['EOSE', subId]))
      }
    })
  })

  return {
    url: `ws://127.0.0.1:${addr.port}`,
    connections: () => connections,
    negOpenCount: () => negOpens,
    reqCount: () => reqs,
    close: () => new Promise<void>((resolve) => wss.close(() => resolve())),
  }
}

test('explicitlyRejectsNegentropy recognizes NEG-ERR and unsupported NOTICE frames', () => {
  assert.equal(explicitlyRejectsNegentropy(JSON.stringify(['NEG-ERR', 'g1', 'unsupported']), 'g1'), true)
  assert.equal(explicitlyRejectsNegentropy(JSON.stringify(['NEG-ERR', 'g2', 'unsupported']), 'g1'), false)
  assert.equal(
    explicitlyRejectsNegentropy(JSON.stringify(['NOTICE', 'error: unknown command NEG-OPEN']), 'g1'),
    true,
  )
  assert.equal(explicitlyRejectsNegentropy(JSON.stringify(['NOTICE', 'rate limited']), 'g1'), false)
})

test('selectSyncAuthorBatch prioritizes distance 0-1 and rotates cleanly through near and far authors', async () => {
  const rootSk = generateSecretKey()
  const root = getPublicKey(rootSk)
  const nearKeys = Array.from({ length: 6 }, () => generateSecretKey())
  const nearPks = nearKeys.map((sk) => getPublicKey(sk))
  const farPks = Array.from({ length: 10 }, () => getPublicKey(generateSecretKey()))
  const ts = nowSec()

  const graph = new SocialGraph(root)
  graph.setPprMinRankRatio(0)
  graph.handleEvent(
    [
      finalizeEvent({ kind: 3, created_at: ts, tags: nearPks.map((pk) => ['p', pk]), content: '' }, rootSk),
      finalizeEvent({ kind: 3, created_at: ts, tags: farPks.map((pk) => ['p', pk]), content: '' }, nearKeys[0]!),
    ],
    true,
  )

  const cursor: AuthorSweepCursor = { nearOffset: 0, farOffset: 0 }
  const first = selectSyncAuthorBatch(graph, cursor, 6)
  assert.equal(first.authors.length, 6)
  assert.equal(first.nearCount, 3)
  assert.equal(first.farCount, 3)
  assert.equal(first.authors[0], root)
  for (let i = 0; i < first.nearCount; i++) {
    assert.ok(graph.getFollowDistance(first.authors[i]!) <= 1)
  }
  for (let i = first.nearCount; i < first.authors.length; i++) {
    assert.equal(graph.getFollowDistance(first.authors[i]!), 2)
  }

  advanceAuthorSweepCursor(cursor, first.nearCount, first.farCount, first.authors.length)
  const second = selectSyncAuthorBatch(graph, cursor, 6)
  assert.equal(second.nearCount, 3)
  assert.equal(second.farCount, 3)
  assert.notDeepEqual(second.authors, first.authors)

  // Changing root resets the sweep cursor immediately.
  await graph.setRoot(nearPks[0]!)
  const afterRootChange = selectSyncAuthorBatch(graph, cursor, 6)
  assert.equal(afterRootChange.authors[0], nearPks[0]!)
  assert.equal(cursor.root, nearPks[0]!)
})

test('runNegentropySyncPass caches unsupported relays, falls back, stops on first healthy relay, and fetches zero events on repeat', async () => {
  resetGraphRelayCapabilities()
  const rootSk = generateSecretKey()
  const root = getPublicKey(rootSk)
  const friendSk = generateSecretKey()
  const friend = getPublicKey(friendSk)
  const newCreator = getPublicKey(generateSecretKey())
  const ts = nowSec()

  const rootFollowEvent = finalizeEvent(
    { kind: 3, created_at: ts - 10, tags: [['p', friend]], content: '' },
    rootSk,
  )
  const friendUpdatedFollow = finalizeEvent(
    { kind: 3, created_at: ts, tags: [['p', newCreator]], content: '' },
    friendSk,
  )

  const graph = new SocialGraph(root)
  graph.setPprMinRankRatio(0)
  graph.handleEvent(rootFollowEvent, true)
  assert.equal(graph.isFollowing(friend, newCreator), false)

  const badRelay = await startNegentropyRelay([], { rejectMode: 'notice' })
  const healthyRelay = await startNegentropyRelay([rootFollowEvent, friendUpdatedFollow])
  const backupRelay = await startNegentropyRelay([rootFollowEvent, friendUpdatedFollow])

  try {
    const cursor: AuthorSweepCursor = { nearOffset: 0, farOffset: 0 }
    const applied: Event[] = []
    const first = await runNegentropySyncPass({
      graph,
      cursor,
      relays: [badRelay.url, healthyRelay.url, backupRelay.url],
      webSocket: WebSocket as unknown as typeof globalThis.WebSocket,
      onEvent: (ev) => applied.push(ev),
    })

    assert.equal(first.succeededRelay, healthyRelay.url)
    assert.equal(first.attemptedRelays, 2)
    assert.equal(first.stats.appliedEvents, 1)
    assert.equal(applied.length, 1)
    assert.equal(applied[0]!.id, friendUpdatedFollow.id)
    assert.equal(graph.isFollowing(friend, newCreator), true)
    assert.equal(graph.getFollowDistance(newCreator), 2)

    // Backup relay was NEVER contacted because healthyRelay completed the batch.
    assert.equal(backupRelay.connections(), 0)
    // Bad relay was cached as unsupported, healthyRelay as supported.
    assert.equal(knownGraphRelaySupport(badRelay.url), 'unsupported')
    assert.equal(knownGraphRelaySupport(healthyRelay.url), 'supported')
    assert.deepEqual(selectEligibleGraphRelays([badRelay.url, healthyRelay.url, backupRelay.url]), [
      healthyRelay.url,
      backupRelay.url,
    ])

    // Second pass skips badRelay completely and transfers zero events!
    const badBefore = badRelay.connections()
    const reqsBefore = healthyRelay.reqCount()
    const second = await runNegentropySyncPass({
      graph,
      cursor: { nearOffset: 0, farOffset: 0 },
      relays: [badRelay.url, healthyRelay.url, backupRelay.url],
      webSocket: WebSocket as unknown as typeof globalThis.WebSocket,
    })

    assert.equal(badRelay.connections(), badBefore)
    assert.equal(second.succeededRelay, healthyRelay.url)
    assert.equal(second.attemptedRelays, 1)
    assert.equal(second.stats.appliedEvents, 0)
    assert.equal(second.stats.receivedEvents, 0)
    assert.equal(healthyRelay.reqCount(), reqsBefore)
    assert.ok(second.stats.sentBytes + second.stats.receivedBytes < 2_048)
  } finally {
    await Promise.all([badRelay.close(), healthyRelay.close(), backupRelay.close()])
    resetGraphRelayCapabilities()
  }
})

test('refreshSignedSnapshot skips downloading mobile.bin when manifest is up to date and fetches + merges when newer', async () => {
  const publisherSk = generateSecretKey()
  const publisherNpub = npubEncode(getPublicKey(publisherSk))
  const rootSk = generateSecretKey()
  const root = getPublicKey(rootSk)
  const freshCreator = getPublicKey(generateSecretKey())
  const completedAt = nowSec() - 60

  const sourceGraph = new SocialGraph(root)
  sourceGraph.setPprMinRankRatio(0)
  sourceGraph.handleEvent(
    finalizeEvent({ kind: 3, created_at: completedAt, tags: [['p', freshCreator]], content: '' }, rootSk),
    true,
  )
  const mobileBytes = await sourceGraph.toBinary()
  const mobileSha = toHex(await sha256(mobileBytes))

  const memStore = new MemoryStore()
  const tree = new HashTree({ store: memStore, encryptionMode: 'legacy-chk' })
  const mobilePut = await tree.putFile(mobileBytes)
  const manifest = {
    version: 1,
    root,
    graph_since: completedAt - 3600,
    graph_completed_at: completedAt,
    generated_at: completedAt,
    files: {
      'social-graph.bin': { size: 0, sha256: '0'.repeat(64) },
      'social-graph-v4.bin': { size: 0, sha256: '0'.repeat(64) },
      'mobile.bin': { size: mobileBytes.byteLength, sha256: mobileSha },
      'allowlist.txt': { size: 0, sha256: '0'.repeat(64) },
      'profile-data.json': { size: 0, sha256: '0'.repeat(64) },
      'profile-index.json': { size: 0, sha256: '0'.repeat(64) },
    },
  }
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest))
  const manifestPut = await tree.putFile(manifestBytes)
  const dirPut = await tree.putDirectory([
    { name: 'manifest.json', cid: manifestPut.cid, size: manifestPut.size, type: LinkType.File },
    { name: 'mobile.bin', cid: mobilePut.cid, size: mobilePut.size, type: LinkType.File },
  ])
  const dirEvent = finalizeEvent(
    {
      kind: 30064,
      created_at: completedAt,
      tags: [
        ['d', 'social-graph'],
        ['l', 'hashtree'],
        ['hash', toHex(dirPut.cid.hash)],
        ['key', toHex(dirPut.cid.key!)],
      ],
      content: '',
    },
    publisherSk,
  )

  const mobileBlockHex = toHex(mobilePut.cid.hash)
  let mobileBlockRequests = 0
  const httpServer: HttpServer = createServer(async (req, res) => {
    const match = req.url?.match(/^\/([0-9a-f]{64})\.bin$/)
    if (!match) {
      res.writeHead(404).end()
      return
    }
    if (match[1] === mobileBlockHex) mobileBlockRequests++
    const block = await memStore.get(fromHex(match[1]!))
    if (!block) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(Buffer.from(block))
  })
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const httpAddr = httpServer.address()
  if (!httpAddr || typeof httpAddr === 'string') throw new Error('expected http addr')

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(wss, 'listening')
  const wsAddr = wss.address()
  if (!wsAddr || typeof wsAddr === 'string') throw new Error('expected ws addr')
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const [type, subId] = JSON.parse(String(raw)) as [string, string]
      if (type === 'REQ') {
        ws.send(JSON.stringify(['EVENT', subId, dirEvent]))
        ws.send(JSON.stringify(['EOSE', subId]))
      }
    })
  })

  const snapshotOpts = {
    publisher: publisherNpub,
    treeName: 'social-graph',
    relays: [`ws://127.0.0.1:${wsAddr.port}`],
    blossomServers: [`http://127.0.0.1:${httpAddr.port}`],
  }

  try {
    // 1. Already up-to-date: skips downloading mobile.bin completely!
    const upToDate = await refreshSignedSnapshot({
      root,
      currentCompletedAt: completedAt,
      minUsers: 0,
      snapshot: snapshotOpts,
    })
    assert.equal(upToDate.status, 'up-to-date')
    assert.equal(mobileBlockRequests, 0)

    // 2. Older local generation: downloads verified mobile.bin and merges cleanly without losing local lists.
    const updated = await refreshSignedSnapshot({
      root,
      currentCompletedAt: completedAt - 3600,
      minUsers: 0,
      snapshot: snapshotOpts,
    })
    assert.equal(updated.status, 'updated')
    assert.equal(mobileBlockRequests, 1)
    assert.equal(updated.graph.isFollowing(root, freshCreator), true)

    // Merging preserves an even newer local follow added by a user!
    const localSk = generateSecretKey()
    const localPk = getPublicKey(localSk)
    const localGraph = new SocialGraph(root)
    localGraph.setPprMinRankRatio(0)
    localGraph.handleEvent(
      finalizeEvent({ kind: 3, created_at: completedAt + 30, tags: [['p', freshCreator]], content: '' }, localSk),
      true,
    )
    await localGraph.merge(updated.graph)
    assert.equal(localGraph.isFollowing(root, freshCreator), true)
    assert.equal(localGraph.isFollowing(localPk, freshCreator), true)
  } finally {
    await Promise.all([
      new Promise<void>((resolve) => wss.close(() => resolve())),
      new Promise<void>((resolve) => httpServer.close(() => resolve())),
    ])
  }
})

test('startBackgroundGraphSyncController pauses during games/streams/hidden tabs and runs only when idle', async () => {
  const activity = createP2PActivityController({
    enabled: false, // Even when P2P blob sharing is off, idle graph sync still runs!
    foregroundGame: true,
    multiplayerActive: false,
    streamActive: false,
    pageHidden: false,
  })
  assert.equal(isBackgroundGraphSyncAllowed(activity.getState(), true), false)
  activity.setForegroundGame(false)
  assert.equal(isBackgroundGraphSyncAllowed(activity.getState(), true), true)
  activity.setStreamActive(true)
  assert.equal(isBackgroundGraphSyncAllowed(activity.getState(), true), false)
  activity.setStreamActive(false)
  activity.setMultiplayerActive(true)
  assert.equal(isBackgroundGraphSyncAllowed(activity.getState(), true), false)
  activity.setMultiplayerActive(false)
  activity.setPageHidden(true)
  assert.equal(isBackgroundGraphSyncAllowed(activity.getState(), true), false)
  activity.setPageHidden(false)
  assert.equal(isBackgroundGraphSyncAllowed(activity.getState(), false), false)

  // Controller must not fire while a foreground game is active, then runs once game closes.
  resetGraphRelayCapabilities()
  const rootSk = generateSecretKey()
  const root = getPublicKey(rootSk)
  const friend = getPublicKey(generateSecretKey())
  const ts = nowSec()
  const rootEv = finalizeEvent({ kind: 3, created_at: ts, tags: [['p', friend]], content: '' }, rootSk)
  const graph = new SocialGraph(root)
  const relay = await startNegentropyRelay([rootEv])

  activity.setForegroundGame(true)
  let negCalls = 0
  let stop: (() => void) | undefined
  try {
    stop = startBackgroundGraphSyncController({
      getGraph: () => graph,
      getMeta: () => ({ lastSnapshotCheckAt: Date.now() }),
      getBundledCompletedAt: () => ts,
      onSnapshotMerged: async () => {},
      onSnapshotChecked: () => {},
      onNegentropyEvents: async () => {
        negCalls++
      },
      relays: [relay.url],
      startupDelayMs: 25,
      idleResumeDelayMs: 25,
      webSocket: WebSocket as unknown as typeof globalThis.WebSocket,
      activity,
      isOnline: () => true,
    })

    await new Promise((r) => setTimeout(r, 90))
    assert.equal(negCalls, 0)
    assert.equal(relay.connections(), 0)

    // Exit game -> idle catch-up runs and applies the missing follow list!
    activity.setForegroundGame(false)
    const deadline = Date.now() + 2_000
    while (negCalls === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(negCalls, 1)
    assert.equal(graph.isFollowing(root, friend), true)
  } finally {
    stop?.()
    await relay.close()
    resetGraphRelayCapabilities()
  }
})

test('mergeStoreGames keeps version metadata for detail pages while omitting version tags from listing card modes', () => {
  const author = getPublicKey(generateSecretKey())
  const rel = () => emptyRelationship(author, null, true)
  const games = mergeStoreGames(
    [],
    [
      {
        author,
        name: 'solo-quest',
        title: 'Solo Quest',
        description: 'Explore an island.',
        images: [],
        payload: 'htree://nhash1test',
        release: { id: 'a'.repeat(64), cid: 'b'.repeat(64), target: 'iris-game-v1', version: '1.2.3' },
        version: '1.2.3',
        updatedAt: nowSec(),
      },
      {
        author,
        name: 'party-arena',
        title: 'Party Arena',
        description: 'Multiplayer battle with friends.',
        images: [],
        payload: 'htree://nhash1test2',
        release: { id: 'c'.repeat(64), cid: 'd'.repeat(64), target: 'iris-game-v1', version: '2.0.0' },
        version: '2.0.0',
        updatedAt: nowSec(),
      },
    ],
    PUBLIC_SOCIAL_ROOT,
    rel,
  )

  const solo = games.find((g) => g.packageName === 'solo-quest')!
  const multi = games.find((g) => g.packageName === 'party-arena')!
  assert.equal(solo.mode, '')
  assert.equal(solo.version, '1.2.3')
  assert.equal(multi.mode, 'Multiplayer')
  assert.equal(multi.version, '2.0.0')
})
