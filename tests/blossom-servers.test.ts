import assert from 'node:assert/strict'
import test from 'node:test'
import http from 'node:http'
import { BlossomBlobRoute, createBlobRequest, sha256, type Hash } from '@hashtree/core'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import {
  getDiscoverNostrBlossomServers,
  ingestBlossomServerListEvent,
  lookupBlossomServersSWR,
  mergeOwnBlossomServers,
  resetBlossomServerDiscoveryForTest,
  resolveAuthorBlossomReadServers,
  resolveOwnBlossomServers,
  setDiscoverNostrBlossomServers,
} from '../src/blossom-servers.ts'
import { BlockDownloadError, launchError } from '../src/launch-error.ts'
import { getHashtreeInstance, isRoutedReadStore } from '../src/hashtree.ts'
import {
  getRoutedBlockStore,
  registerP2PBlockFetcher,
  remoteBlock,
  setBlossomServersOverride,
} from '../src/pack.ts'
import { HashtreeSaveStorage } from '../src/sandbox/storage.ts'
import { uploadProfilePicture } from '../src/profile-editor.ts'

test('BUD-03 kind 10063 discovery merges own write servers, handles replaceable removal, opt-out, and trust filter', async () => {
  const sk = generateSecretKey()
  const pubkey = getPublicKey(sk)
  const otherSk = generateSecretKey()
  const otherPubkey = getPublicKey(otherSk)

  const v1 = finalizeEvent(
    {
      kind: 10063,
      created_at: 1000,
      tags: [
        ['server', 'https://blossom.primal.net/'],
        ['server', 'https://my-blossom.example.com/'],
        ['server', 'http://127.0.0.1:8080/'],
        ['server', 'https://192.168.1.5/'],
      ],
      content: '',
    },
    sk,
  )

  let activeEvents = [v1]
  let queryCalls = 0
  resetBlossomServerDiscoveryForTest({
    queryFn: async (target) => {
      queryCalls += 1
      return activeEvents.filter((e) => e.pubkey === target)
    },
  })

  try {
    assert.equal(getDiscoverNostrBlossomServers(), true)
    const defaults = [
      { url: 'https://cdn.iris.to', read: true, write: false },
      { url: 'https://blossom.primal.net', read: true, write: false },
      { url: 'https://upload.iris.to', read: false, write: true },
    ]
    const resolved = await resolveOwnBlossomServers(pubkey, defaults)
    assert.deepEqual(resolved, [
      { url: 'https://cdn.iris.to', read: true, write: false },
      { url: 'https://blossom.primal.net', read: true, write: true },
      { url: 'https://upload.iris.to', read: false, write: true },
      { url: 'https://my-blossom.example.com', read: true, write: true },
    ])
    assert.equal(queryCalls, 1)

    // Repeat call hits fresh SWR cache with zero relay query.
    const cached = await resolveOwnBlossomServers(pubkey, defaults)
    assert.deepEqual(cached, resolved)
    assert.equal(queryCalls, 1)

    // Newer replaceable event removing a server immediately drops it from the cache.
    const v2 = finalizeEvent(
      {
        kind: 10063,
        created_at: 2000,
        tags: [['server', 'https://kept.example.com/']],
        content: '',
      },
      sk,
    )
    ingestBlossomServerListEvent(v2)
    const afterRemoval = await lookupBlossomServersSWR(pubkey)
    assert.deepEqual(afterRemoval.initial, ['https://kept.example.com'])

    // Older replaceable event cannot regress the cached list.
    ingestBlossomServerListEvent(v1)
    assert.deepEqual((await lookupBlossomServersSWR(pubkey)).initial, ['https://kept.example.com'])

    // Empty newer replaceable event clears all discovered servers.
    const v3 = finalizeEvent({ kind: 10063, created_at: 3000, tags: [], content: '' }, sk)
    ingestBlossomServerListEvent(v3)
    assert.deepEqual((await lookupBlossomServersSWR(pubkey)).initial, [])

    // Trust-gated author read discovery blocks untrusted authors and allows trusted ones.
    const otherEvent = finalizeEvent(
      {
        kind: 10063,
        created_at: 1000,
        tags: [['server', 'https://trusted-author.example.com']],
        content: '',
      },
      otherSk,
    )
    activeEvents = [otherEvent]
    const untrusted = await resolveAuthorBlossomReadServers(otherPubkey, {
      isAuthorTrusted: () => false,
    })
    assert.deepEqual(untrusted.initial, [])
    const trusted = await resolveAuthorBlossomReadServers(otherPubkey, {
      isAuthorTrusted: (pk) => pk === otherPubkey,
    })
    assert.deepEqual(trusted.initial, ['https://trusted-author.example.com'])

    // Opt-out disables discovery cleanly.
    setDiscoverNostrBlossomServers(false)
    assert.equal(getDiscoverNostrBlossomServers(), false)
    const optedOut = await resolveOwnBlossomServers(otherPubkey, defaults)
    assert.deepEqual(optedOut, defaults)
  } finally {
    resetBlossomServerDiscoveryForTest()
  }
})

test('remoteBlock uses scoped author Blossom servers without leaking them globally', async () => {
  const payload = new TextEncoder().encode('block hosted only on author blossom mirror')
  const hash = await sha256(payload)
  const hashHex = Buffer.from(hash).toString('hex')

  const server = http.createServer((req, res) => {
    if (req.url === `/${hashHex}.bin` || req.url === `/${hashHex}`) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(payload)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const authorUrl = `http://127.0.0.1:${addr.port}`

  // Disable global default mirrors so only the scoped author server can answer.
  setBlossomServersOverride([])
  try {
    const controller = new AbortController()
    // Without scoped server, block is unavailable.
    await assert.rejects(() => remoteBlock(hash, 1024, controller.signal), /Game download failed/)

    // With scoped extraBlossomServers, block downloads and verifies.
    const fetched = await remoteBlock(hash, 1024, controller.signal, undefined, {
      extraBlossomServers: [authorUrl],
    })
    assert.deepEqual(Buffer.from(fetched), Buffer.from(payload))

    // When all tried Blossom servers fail (404), the error lists the tried server host.
    const missingHash = await sha256(new TextEncoder().encode('missing-block-for-diagnostics'))
    await assert.rejects(
      () =>
        remoteBlock(missingHash, 1024, controller.signal, undefined, {
          extraBlossomServers: [authorUrl],
        }),
      new RegExp(`Blossom servers tried: 127\\.0\\.0\\.1:${addr.port}`),
    )
  } finally {
    setBlossomServersOverride(undefined)
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('all who want a block at the same time share one download, and any of them may leave', async (t) => {
  const payload = new Uint8Array(5000).map((_, i) => i * 7)
  const hash = await sha256(payload)
  let answer = () => {}
  const waits = new Promise<void>((resolve) => (answer = resolve))
  let stopped = 0
  const asked = t.mock.method(globalThis, 'fetch', async (_: unknown, init?: RequestInit) => {
    init?.signal?.addEventListener('abort', () => stopped++)
    await waits
    return new Response(payload)
  })
  setBlossomServersOverride(['https://cdn.iris.to'])
  try {
    const leaves = new AbortController()
    let heard = 0
    const one = remoteBlock(hash, 8192, new AbortController().signal)
    const two = remoteBlock(hash, 8192, leaves.signal)
    const three = remoteBlock(hash, 8192, new AbortController().signal, (n) => (heard += n))
    await new Promise((resolve) => setTimeout(resolve, 20))
    leaves.abort()
    await assert.rejects(two, { name: 'AbortError' })
    answer()
    const [a, c] = await Promise.all([one, three])
    assert.deepEqual([asked.mock.callCount(), stopped, heard], [1, 0, payload.length])
    assert.deepEqual(a, payload)
    // Each has bytes of its own.
    a.fill(0)
    assert.deepEqual(c, payload)

    // When nobody waits any more, the download ends.
    asked.mock.restore()
    const other = await sha256(new Uint8Array([1, 2, 3]))
    t.mock.method(globalThis, 'fetch', (_: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => (stopped++, reject(init.signal!.reason)))))
    const alone = new AbortController()
    const read = remoteBlock(other, 8192, alone.signal)
    await new Promise((resolve) => setTimeout(resolve, 20))
    alone.abort()
    await assert.rejects(read, { name: 'AbortError' })
    assert.equal(stopped, 1)
  } finally {
    setBlossomServersOverride(undefined)
  }
})

test('launch diagnostics show actual CDN misses without leaking unrelated errors or stale status', async (t) => {
  const hash = await sha256(new TextEncoder().encode('missing iris block'))
  const hex = Buffer.from(hash).toString('hex')
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }))
  const warn = t.mock.method(console, 'warn', () => {})
  const load = () => remoteBlock(hash, 1024, new AbortController().signal)
  try {
    setBlossomServersOverride(['https://cdn.iris.to'])
    await assert.rejects(load, (err) => {
      assert.ok(err instanceof BlockDownloadError)
      const message = launchError(err)
      assert.match(message, /cdn\.iris\.to returned HTTP 404/)
      assert.ok(message.includes(hex.slice(0, 12)))
      assert.ok(warn.mock.calls[0].arguments[0].includes(hex))
      return true
    })
    setBlossomServersOverride([])
    await assert.rejects(load, (err) => {
      assert.doesNotMatch(launchError(err), /404|cdn\.iris/)
      return true
    })
    assert.match(launchError(new Error('Wasm policy: invalid module')), /sandbox validation/)
    assert.doesNotMatch(launchError(new Error('secret URL')), /secret/)
  } finally {
    setBlossomServersOverride(undefined)
  }
})

test('uploadProfilePicture fans out non-blockingly across multiple Blossom servers and reports accepted server', async () => {
  const sk = generateSecretKey()
  const pubkey = getPublicKey(sk)
  const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
  const file = Object.assign(new Blob([payload], { type: 'image/png' }), { name: 'avatar.png' })

  const seenUrls: string[] = []
  let seenCipherHash = ''
  let signCalls = 0
  let resolveSlow: ((res: Response) => void) | undefined

  const started = Date.now()
  const result = await uploadProfilePicture(file, {
    pubkey,
    signer: {
      pubkey,
      signEvent: (draft) => {
        signCalls += 1
        return finalizeEvent(draft, sk)
      },
    },
    serverUrls: ['https://hung.example.com', 'https://upload.iris.to'],
    fetchImpl: (input, init) => {
      const url = String(input)
      seenUrls.push(url)
      const headers = new Headers(init?.headers)
      seenCipherHash = headers.get('x-sha-256') ?? seenCipherHash
      if (url === 'https://hung.example.com/upload') {
        return new Promise<Response>((resolve) => {
          resolveSlow = resolve
        })
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            url: `https://upload.iris.to/${seenCipherHash}`,
            sha256: seenCipherHash,
            type: 'application/octet-stream',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        ),
      )
    },
  })

  assert.ok(Date.now() - started < 1000, 'must not block on hung secondary Blossom server')
  assert.equal(signCalls, 1)
  assert.deepEqual(seenUrls.sort(), [
    'https://hung.example.com/upload',
    'https://upload.iris.to/upload',
  ])
  assert.ok(result.nhash && result.nhash.startsWith('nhash1'))
  assert.equal(result.url, `htree://${result.nhash}/avatar.png`)
  assert.equal(result.hashHex, seenCipherHash)
  assert.deepEqual(result.servers, ['https://upload.iris.to'])

  // Cleanly settle the slow promise so Node exits promptly.
  resolveSlow?.(new Response(JSON.stringify({ sha256: seenCipherHash }), { status: 201 }))
  assert.deepEqual(mergeOwnBlossomServers([], ['https://a.example']), [
    { url: 'https://a.example', read: true, write: true },
  ])
})

test('remoteBlock recovers from transient 503 via Hashtree BlossomBlobRoute and reads slow streams past stallTimeoutMs', async (t) => {
  const payload = new Uint8Array(6000).map((_, i) => (i * 13) & 0xff)
  const hash = (await sha256(payload)) as Hash
  let attempts = 0
  t.mock.method(globalThis, 'fetch', async () => {
    attempts += 1
    if (attempts === 1) {
      return new Response(null, { status: 503, headers: { 'retry-after': '0' } })
    }
    return new Response(payload, { status: 200 })
  })
  setBlossomServersOverride(['https://cdn.iris.to'])
  try {
    const got = await remoteBlock(hash, 8192, new AbortController().signal)
    assert.deepEqual(got, payload)
    assert.equal(attempts, 2)
    assert.equal(await getRoutedBlockStore().has(hash), true)
  } finally {
    setBlossomServersOverride(undefined)
  }

  // Verify Hashtree's built-in BlossomBlobRoute stallTimeoutMs handles slow streams and aborts silent ones.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const settle = () => new Promise((done) => setImmediate(done))
  const chunks = Array.from({ length: 8 }, (_, i) => new Uint8Array(1000).fill(i + 1))
  const full = new Uint8Array(8000)
  chunks.forEach((chunk, i) => full.set(chunk, i * 1000))
  const fullHash = (await sha256(full)) as Hash

  let body!: ReadableStreamDefaultController<Uint8Array>
  const makeServer = (mode: 'slow' | 'stops' | 'mute'): typeof fetch =>
    (_input, init) =>
      new Promise((answer, fail) => {
        const { signal } = init!
        signal!.addEventListener('abort', () => fail(signal!.reason), { once: true })
        if (mode === 'mute') return
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            body = controller
          },
        })
        answer(new Response(stream, { status: 200 }))
      })

  const slowRoute = new BlossomBlobRoute('https://slow.example.test', {
    fetch: makeServer('slow'),
    stallTimeoutMs: 150,
    maxAttempts: 1,
  })
  const slow = slowRoute.read(createBlobRequest(fullHash))
  for (const chunk of chunks) {
    await settle()
    t.mock.timers.tick(100)
    body.enqueue(chunk)
    await settle()
  }
  body.close()
  const slowReply = await slow
  assert.equal(slowReply.type, 'data')
  assert.equal(slowReply.data.byteLength, 8000)

  const stopsRoute = new BlossomBlobRoute('https://stops.example.test', {
    fetch: makeServer('stops'),
    stallTimeoutMs: 150,
    maxAttempts: 1,
  })
  const stops = assert.rejects(stopsRoute.read(createBlobRequest(fullHash)), /stalled/i)
  await settle()
  t.mock.timers.tick(100)
  body.enqueue(chunks[0]!)
  await settle()
  t.mock.timers.tick(150)
  await stops

  const muteRoute = new BlossomBlobRoute('https://mute.example.test', {
    fetch: makeServer('mute'),
    stallTimeoutMs: 150,
    maxAttempts: 1,
  })
  const mute = assert.rejects(muteRoute.read(createBlobRequest(fullHash)), /stalled/i)
  await settle()
  t.mock.timers.tick(150)
  await mute
})

test('HashtreeInstance routed read stores route in-game reads through RoutedStore + BlobRouter (Blossom retries, P2P fallback, and user BUD-03 servers)', async (t) => {
  const routedRead = getHashtreeInstance().createRoutedReadStore()
  assert.equal(isRoutedReadStore(routedRead), true)

  // 1. Read-only contract: put/delete never mutate shared storage, while reads retry transient 503 via BlobRouter.
  const payload = new TextEncoder().encode('routed-read-store-block-payload')
  const hash = (await sha256(payload)) as Hash
  assert.equal(await routedRead.put(hash, payload), false)
  assert.equal(await routedRead.delete(hash), false)

  let attempts = 0
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    attempts += 1
    if (attempts === 1) return new Response(null, { status: 503, headers: { 'retry-after': '0' } })
    return new Response(payload, { status: 200 })
  })
  setBlossomServersOverride(['https://cdn.iris.to'])
  try {
    const got = await routedRead.get(hash)
    assert.deepEqual(got, payload)
    assert.equal(attempts, 2)
    assert.equal(await getRoutedBlockStore().has(hash), true)
  } finally {
    fetchMock.mock.restore()
    setBlossomServersOverride(undefined)
  }

  // 2. Dynamic P2P registration after store creation serves encrypted saves through RoutedStore in Blossom-free mode.
  const { MemoryStore, toHex } = await import('@hashtree/core')
  const writerStore = new MemoryStore()
  const writer = new HashtreeSaveStorage(writerStore)
  const saveBytes = new TextEncoder().encode('in-game-world-save-via-routed-store')
  const saved = await writer.save('pkg:test-routed', saveBytes)
  const blocks = new Map<string, Uint8Array>()
  for (const h of writerStore.keys()) {
    const raw = await writerStore.get(h)
    if (raw) blocks.set(toHex(h), raw)
  }

  const seenHtls: number[] = []
  setBlossomServersOverride([])
  registerP2PBlockFetcher(async (reqHash, _limit, _signal, opts) => {
    seenHtls.push(opts?.htl ?? 0)
    // Only answer on bounded htl>0 fallback to prove BlobRouter tier-1 fallback ran (not htl=0 only).
    if ((opts?.htl ?? 0) === 0) return null
    return blocks.get(toHex(reqHash)) ?? null
  })
  try {
    const reader = new HashtreeSaveStorage(new MemoryStore())
    const loaded = await reader.readRootByHash(saved.nhash, routedRead)
    assert.ok(loaded, 'encrypted save must resolve via RoutedStore + BlobRouter P2P fallback')
    assert.deepEqual(loaded.bytes, saveBytes)
    assert.ok(seenHtls.some((htl) => htl > 0), `expected BlobRouter htl>0 fallback, saw ${JSON.stringify(seenHtls)}`)
  } finally {
    registerP2PBlockFetcher(null)
    setBlossomServersOverride(undefined)
  }

  // 3. createReadStore merges user BUD-03 read servers into a scoped BlobRouter without binding a one-shot abort signal.
  const userSk = generateSecretKey()
  const userPubkey = getPublicKey(userSk)
  const bud03Payload = new TextEncoder().encode('bud03-user-routed-save-block')
  const bud03Hash = (await sha256(bud03Payload)) as Hash
  const bud03Hex = Buffer.from(bud03Hash).toString('hex')
  const userServer = http.createServer((req, res) => {
    if (req.url === `/${bud03Hex}.bin` || req.url === `/${bud03Hex}`) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(bud03Payload)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => userServer.listen(0, '127.0.0.1', () => resolve()))
  const addr = userServer.address()
  assert.ok(addr && typeof addr === 'object')
  const userUrl = `http://127.0.0.1:${addr.port}`

  const discoveryCtrl = new AbortController()
  const scopedRead = getHashtreeInstance().createRoutedReadStore({ extraBlossomServers: [userUrl] })
  resetBlossomServerDiscoveryForTest({
    queryFn: async () => [],
  })
  setBlossomServersOverride([])
  try {
    // Scoped router resolves block from extraBlossomServers even when default mirrors are disabled.
    const fromScoped = await scopedRead.get(bud03Hash)
    assert.ok(fromScoped)
    assert.deepEqual(Buffer.from(fromScoped), Buffer.from(bud03Payload))

    // createReadStore uses discovery signal only for server lookup, never aborting future lazy reads.
    setBlossomServersOverride([userUrl])
    const userReadStore = await getHashtreeInstance().createReadStore({
      pubkey: userPubkey,
      signal: discoveryCtrl.signal,
    })
    discoveryCtrl.abort()
    assert.equal(isRoutedReadStore(userReadStore), true)
    const fromUser = await userReadStore.get(bud03Hash)
    assert.ok(fromUser)
    assert.deepEqual(Buffer.from(fromUser), Buffer.from(bud03Payload))
  } finally {
    resetBlossomServerDiscoveryForTest()
    setBlossomServersOverride(undefined)
    await new Promise<void>((resolve) => userServer.close(() => resolve()))
  }
})
