import { catalog, json, event, upload } from './haps-fixture.ts'
import { encodeTreeNode, HashTree, LinkType, MemoryStore, nhashEncode, toHex } from '@hashtree/core'
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { prepare } from '../src/game-import.ts'
import { hapsPayloadReader, openHapsFolder, readHapsFiles, readHapsJson } from '../src/haps-files.ts'
import { parseSandbox } from '../src/sandbox/spec.ts'

const signal = new AbortController().signal
const minimalWasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
const minimalJson = json({ engine: 'wasm-v1', title: 'Test', objective: 'Test.' })

test('Haps pack canonical CHK files and a local catalog need no publisher trust setup', async () => {
  const { folder, cid, entries } = await catalog({
    'game.json': minimalJson,
    'game.wasm': minimalWasm,
  })
  const files = await folder()
  const expected = new Map([
    ['game.json', minimalJson],
    ['game.wasm', minimalWasm],
  ])
  assert.deepEqual(await openHapsFolder(files, signal), expected)
  assert.deepEqual(await openHapsFolder(files.reverse(), signal), expected)
  await assert.rejects(openHapsFolder([...files, files[0]], signal), /Invalid Haps catalog/)
  await assert.rejects(openHapsFolder(await folder([cid, cid]), signal), /one game release/)
  const hash = entries[0].cid.slice(4, 64)
  await assert.rejects(
    openHapsFolder(
      files.filter((file) => file.name !== hash),
      signal,
    ),
    /Missing/,
  )
})

test('rejects native commands, malformed names, incomplete sets and oversized files before payload reads', async () => {
  const { release, entries, read, put } = await catalog({
    'game.json': minimalJson,
    'game.wasm': minimalWasm,
  })
  const fail = async (): Promise<never> => assert.fail('unexpected file lookup')
  for (const item of [
    { target: 'windows' },
    { commands: { run: 'game.json' } },
    { app: 'game.app' },
    { dependencies: [{}] },
  ]) {
    await assert.rejects(
      readHapsFiles(event({ ...release, package: { ...release.package, ...item } }), fail, signal),
      /self-contained/,
    )
  }
  const [jsonEntry, wasmEntry] = entries
  const invalidJson = [
    { path: '../game.json' },
    { path: 'constructor' },
    { path: 'physics.wasm' },
    { executable: true },
    { size: 256 * 1024 + 1 },
    { size: 0 },
    { size: 0.5 },
    { cid: 'https://example.invalid/' },
    { cid: 'ab'.repeat(32) + ':05' + 'ab'.repeat(32) },
  ]
  for (const files of [
    [],
    [jsonEntry], // single-file pond-v1 manifest must be rejected
    [wasmEntry],
    [...entries, jsonEntry],
    Array(40).fill(jsonEntry),
    ...invalidJson.map((change) => [{ ...jsonEntry, ...change }, wasmEntry]),
    [jsonEntry, { ...wasmEntry, size: 64 * 1024 * 1024 + 1 }],
    [...entries, { ...wasmEntry, path: 'assets/big.png', size: 64 * 1024 * 1024 + 1 }],
    [...entries, { ...wasmEntry, path: 'assets/big.pak', size: 1024 * 1024 * 1024 + 1 }],
    [
      ...entries,
      { ...wasmEntry, path: 'assets/a.pak', size: 1024 * 1024 * 1024 },
      { ...wasmEntry, path: 'assets/b.pak', size: 1024 * 1024 * 1024 },
      { ...wasmEntry, path: 'assets/c.pak', size: 1024 * 1024 * 1024 },
      { ...wasmEntry, path: 'assets/d.pak', size: 1024 * 1024 * 1024 - minimalJson.length - minimalWasm.length + 1 },
    ],
  ]) {
    const manifest = await put(json({ schema: 'haps.files.v1', files }))
    let reads = 0
    await assert.rejects(
      readHapsFiles(
        event({ ...release, manifest }),
        async (hash) => {
          reads++
          return read(hash)
        },
        signal,
      ),
    )
    assert.equal(reads, 1)
  }
})

test('checks inner hashes, decryption, exact length and abort before fetching', async () => {
  const { release, entries, read, put } = await catalog({
    'game.json': minimalJson,
    'game.wasm': minimalWasm,
  })
  await assert.rejects(
    readHapsFiles(event(release), async () => json({}), signal),
    /Invalid Haps block/,
  )
  await assert.rejects(
    readHapsFiles(event(release), async () => assert.fail('unexpected read'), AbortSignal.abort()),
    /abort/i,
  )
  const [jsonEntry, wasmEntry] = entries
  for (const change of [
    { size: 1 },
    { size: jsonEntry.size + 1 },
    { cid: jsonEntry.cid.slice(0, 67) + '00'.repeat(32) },
  ]) {
    const manifest = await put(json({ schema: 'haps.files.v1', files: [{ ...jsonEntry, ...change }, wasmEntry] }))
    await assert.rejects(readHapsFiles(event({ ...release, manifest }), read, signal))
  }
})

test('bounded remote reads handle a multi-file wasm-v1 package split across outer blocks', async () => {
  const data = {
    'game.json': json({
      engine: 'wasm-v1',
      title: 'Split',
      objective: 'Test',
      assets: ['assets/blob.pak'],
    }),
    'game.wasm': new Uint8Array(256 * 1024),
    'assets/blob.pak': new Uint8Array(1536 * 1024),
  }
  const { blocks, cid } = await catalog(data)
  const { payload, store } = await upload(blocks)
  const requests = new Set<string>()
  const read = hapsPayloadReader(
    payload,
    async (hash, limit) => {
      assert.ok(!requests.has(toHex(hash)))
      requests.add(toHex(hash))
      const bytes = await store.get(hash)
      assert.ok(bytes && bytes.length <= limit)
      return bytes
    },
    signal,
  )
  const release = await readHapsJson(cid, read, signal)
  const result = await readHapsFiles(release, read, signal)
  assert.deepEqual(Object.fromEntries(result), data)
  assert.ok(requests.size <= 22)
  await assert.rejects(
    readHapsJson(
      cid,
      hapsPayloadReader(payload, async () => json({}), signal),
      signal,
    ),
    /Invalid Haps block/,
  )
  for (const invalid of ['https://example.invalid', payload + '/path', payload + '?extra=1'])
    assert.throws(() => hapsPayloadReader(invalid, read, signal))
})

test('repeated directory fanout runs out of work budget even on cache hits', async () => {
  const tree = new HashTree({ store: new MemoryStore() })
  const leaf = encodeTreeNode({ type: LinkType.Dir, links: [] })
  const child = { type: LinkType.Dir, hash: await tree.putBlob(leaf), size: 0 }
  const root = encodeTreeNode({ type: LinkType.Fanout, links: Array(80).fill(child) })
  const payload = 'htree://' + nhashEncode(await tree.putBlob(root))
  let requests = 0
  const read = hapsPayloadReader(payload, async () => (++requests === 1 ? root : leaf), signal)
  await assert.rejects(readHapsJson('ab'.repeat(32), read, signal), /Too many Haps blocks/)
  assert.equal(requests, 2)
})

test('streams large multi-chunk sandbox .pak assets with SHA-256 verification and progress', async () => {
  const store = new MemoryStore()
  const tree = new HashTree({ store })
  const pakSize = 65 * 1024 * 1024 + 4096
  const pak = new Uint8Array(pakSize)
  for (let i = 0; i < pakSize; i++) pak[i] = (i * 31 + 7) & 0xff
  const gameJson = json({ engine: 'wasm-v1', title: 'Big', objective: 'Test', assets: ['assets/pak0.pak'] })
  const gameWasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])

  const put = async (bytes: Uint8Array) => {
    const { cid } = await tree.putFile(bytes)
    return toHex(cid.hash) + (cid.key ? ':' + toHex(cid.key) : '')
  }
  const files = [
    { path: 'game.json', cid: await put(gameJson), size: gameJson.length, executable: false },
    { path: 'game.wasm', cid: await put(gameWasm), size: gameWasm.length, executable: false },
    { path: 'assets/pak0.pak', cid: await put(pak), size: pak.length, executable: false },
  ]
  const manifest = await put(json({ schema: 'haps.files.v1', files }))
  const release = event({ schema: 'haps.release.v1', manifest, package: { target: 'iris-game-v1' } })

  let progressCalls = 0
  const result = await readHapsFiles(
    release,
    async (hash) => {
      const bytes = await store.get(hash)
      assert.ok(bytes)
      return bytes
    },
    signal,
    () => {
      progressCalls++
    },
  )
  assert.equal(result.get('assets/pak0.pak')?.length, pakSize)
  assert.deepEqual(result.get('assets/pak0.pak'), pak)
  assert.ok(progressCalls >= 3)
})

test('reads unencrypted Haps 0.1.37+ multi-chunk files through hapsPayloadReader without expanding inner tree nodes', async () => {
  const store = new MemoryStore()
  const tree = new HashTree({ store })
  const pakSize = 4 * 1024 * 1024 + 1234
  const pak = new Uint8Array(pakSize)
  for (let i = 0; i < pakSize; i++) pak[i] = (i * 17 + 3) & 0xff
  const gameJson = json({ engine: 'wasm-v1', title: 'Public', objective: 'Test', assets: ['assets/pak0.pak'] })
  const gameWasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])

  const putUnencrypted = async (bytes: Uint8Array) => {
    const { cid } = await tree.putFile(bytes, { unencrypted: true })
    assert.equal(cid.key, undefined)
    return toHex(cid.hash)
  }
  const files = [
    { path: 'game.json', cid: await putUnencrypted(gameJson), size: gameJson.length, executable: false },
    { path: 'game.wasm', cid: await putUnencrypted(gameWasm), size: gameWasm.length, executable: false },
    { path: 'assets/pak0.pak', cid: await putUnencrypted(pak), size: pak.length, executable: false },
  ]
  const manifest = await putUnencrypted(json({ schema: 'haps.files.v1', files }))
  const release = event({ schema: 'haps.release.v1', manifest, package: { target: 'iris-game-v1' } })

  // Pack all unencrypted Haps blocks into an unencrypted outer catalog directory under blobs/xx/yy/...
  const dirs = new Map<string, { name: string; cid: { hash: Uint8Array }; size: number; type: LinkType }[]>()
  const addEntry = (path: string, entry: { cid: { hash: Uint8Array }; size: number; type: LinkType }) => {
    const parts = path.split('/')
    const name = parts.pop()!
    const parent = parts.join('/')
    if (!dirs.has(parent)) dirs.set(parent, [])
    dirs.get(parent)!.push({ ...entry, name })
  }
  for (const hash of store.keys()) {
    const bytes = (await store.get(hash))!
    const hex = toHex(hash)
    addEntry('blobs/' + hex.slice(0, 2) + '/' + hex.slice(2, 4) + '/' + hex.slice(4), {
      cid: { hash },
      size: bytes.length,
      type: LinkType.Blob,
    })
  }
  let rootCid: { hash: Uint8Array } | undefined
  for (const [path, links] of dirs) {
    const result = await tree.putDirectory(links, { unencrypted: true })
    if (!path) rootCid = result.cid
    else addEntry(path, { cid: result.cid, size: result.size, type: LinkType.Dir })
  }
  assert.ok(rootCid)
  const payload = 'htree://' + nhashEncode(rootCid)
  const read = hapsPayloadReader(
    payload,
    async (hash, limit) => {
      const bytes = await store.get(hash)
      assert.ok(bytes && bytes.length <= limit)
      return bytes
    },
    signal,
  )
  const result = await readHapsFiles(release, read, signal)
  assert.equal(result.get('assets/pak0.pak')?.length, pakSize)
  assert.deepEqual(result.get('assets/pak0.pak'), pak)
  assert.deepEqual(result.get('game.wasm'), gameWasm)
})

test('assetSources loads eager and lazy multi-chunk CHK assets directly outside the Haps catalog', async () => {
  const extStore = new MemoryStore()
  const extTree = new HashTree({ store: extStore, chunkSize: 2 * 1024 * 1024 })
  const eagerPak = new Uint8Array([10, 20, 30, 40, 50])
  const lazyPak = new Uint8Array(2 * 1024 * 1024 + 512)
  for (let i = 0; i < lazyPak.length; i++) lazyPak[i] = (i * 29 + 11) & 0xff

  const eagerPut = await extTree.putFile(eagerPak)
  const lazyPut = await extTree.putFile(lazyPak)
  const eagerUrl = 'htree://' + nhashEncode(eagerPut.cid)
  const lazyUrl = 'htree://' + nhashEncode(lazyPut.cid)

  const gameJson = json({
    engine: 'wasm-v1',
    title: 'External',
    objective: 'Stream from Hashtree',
    assets: ['assets/core.pak'],
    lazyAssets: ['assets/chapter.pak'],
    assetSources: {
      'assets/core.pak': { url: eagerUrl, size: eagerPak.length },
      'assets/chapter.pak': { url: lazyUrl, size: lazyPak.length },
    },
  })
  const { blocks, cid } = await catalog({
    'game.json': gameJson,
    'game.wasm': minimalWasm,
  })
  const { payload, store: catalogStore } = await upload(blocks)
  const catalogRead = hapsPayloadReader(
    payload,
    async (hash) => {
      const bytes = await catalogStore.get(hash)
      assert.ok(bytes, 'external asset must not query catalog payload')
      return bytes
    },
    signal,
  )
  let extReads = 0
  const externalRead = async (hash: Uint8Array) => {
    extReads++
    const bytes = await extStore.get(hash)
    assert.ok(bytes, 'missing external block')
    return bytes
  }
  const release = await readHapsJson(cid, catalogRead, signal)
  const loaded = await readHapsFiles(release, catalogRead, signal, undefined, catalogRead, externalRead)
  assert.deepEqual(loaded.get('assets/core.pak'), eagerPak)
  assert.equal(loaded.has('assets/chapter.pak'), false)
  assert.equal(extReads, 1)

  const { sandbox } = await prepare(loaded)
  const lazy = sandbox.lazyAssets!.get('assets/chapter.pak')!
  assert.equal(lazy.size, lazyPak.length)
  const slice = await lazy.read(2 * 1024 * 1024 - 4, 8)
  assert.deepEqual(slice, lazyPak.subarray(2 * 1024 * 1024 - 4, 2 * 1024 * 1024 + 4))
  assert.deepEqual(await lazy.read(), lazyPak)
})

test('assetSources rejects undeclared paths, non-CHK URLs, oversized entries, and catalog mismatches', async () => {
  const store = new MemoryStore()
  const tree = new HashTree({ store })
  const unencrypted = 'htree://' + nhashEncode((await tree.putFile(new Uint8Array([1, 2, 3]), { unencrypted: true })).cid)
  const chk = 'htree://' + nhashEncode((await tree.putFile(new Uint8Array([1, 2, 3]))).cid)
  const rndKey = new Uint8Array(33)
  rndKey[0] = 2
  const rnd = 'htree://' + nhashEncode({ hash: new Uint8Array(32).fill(7), key: rndKey })

  const base = {
    engine: 'wasm-v1',
    title: 'Check',
    objective: 'Validate',
    memoryMiB: 1,
    assets: ['assets/core.pak'],
    lazyAssets: ['assets/hd.pak'],
  }
  for (const bad of [
    { ...base, assetSources: [] },
    { ...base, assetSources: { 'assets/other.pak': { url: chk, size: 3 } } },
    { ...base, assetSources: { 'assets/core.pak': { url: unencrypted, size: 3 } } },
    { ...base, assetSources: { 'assets/core.pak': { url: rnd, size: 3 } } },
    { ...base, assetSources: { 'assets/core.pak': { url: chk + '/file.pak', size: 3 } } },
    { ...base, assetSources: { 'assets/core.pak': { url: 'https://cdn.iris.to/' + 'ab'.repeat(32) + '.pak', size: 3 } } },
    { ...base, assetSources: { 'assets/core.pak': { url: chk, size: 0 } } },
    { ...base, assetSources: { 'assets/core.pak': { url: chk, size: 2 * 1024 * 1024 } } },
    { ...base, assetSources: { 'assets/core.pak': { url: chk, size: 3, mirror: 'https://evil.invalid' } } },
  ]) {
    assert.throws(() => parseSandbox(JSON.stringify(bad)))
  }
  // Lazy .pak in assetSources can exceed memoryMiB.
  assert.doesNotThrow(() =>
    parseSandbox(JSON.stringify({ ...base, assetSources: { 'assets/hd.pak': { url: chk, size: 2 * 1024 * 1024 } } })),
  )

  // Packaged Haps file with different content than assetSources must be rejected.
  const mismatched = await catalog({
    'game.json': json({
      ...base,
      lazyAssets: [],
      assetSources: { 'assets/core.pak': { url: chk, size: 3 } },
    }),
    'game.wasm': minimalWasm,
    'assets/core.pak': new Uint8Array([9, 9, 9]),
  })
  await assert.rejects(
    readHapsFiles(event(mismatched.release), mismatched.read, signal),
    /Packaged asset differs from assetSources/,
  )
})

test('Open game folder resolves missing assetSources externally while allowing local file overrides', async () => {
  const extStore = new MemoryStore()
  const extTree = new HashTree({ store: extStore })
  const remoteCore = new Uint8Array([1, 2, 3, 4])
  const remoteLazy = new Uint8Array([5, 6, 7, 8, 9])
  const localOverride = new Uint8Array([99, 98, 97, 96])
  const coreUrl = 'htree://' + nhashEncode((await extTree.putFile(remoteCore)).cid)
  const lazyUrl = 'htree://' + nhashEncode((await extTree.putFile(remoteLazy)).cid)
  const gameJson = json({
    engine: 'wasm-v1',
    title: 'Folder',
    objective: 'Open without local binaries',
    assets: ['assets/core.pak'],
    lazyAssets: ['assets/extra.pak'],
    assetSources: {
      'assets/core.pak': { url: coreUrl, size: remoteCore.length },
      'assets/extra.pak': { url: lazyUrl, size: remoteLazy.length },
    },
  })
  const makeFile = (rel: string, bytes: Uint8Array) => {
    const file = new File([bytes as BlobPart], rel.split('/').pop()!)
    Object.defineProperty(file, 'webkitRelativePath', { value: 'stage/' + rel })
    return file
  }
  const externalRead = async (hash: Uint8Array) => {
    const bytes = await extStore.get(hash)
    assert.ok(bytes)
    return bytes
  }

  // Only game.json + game.wasm in folder: eager + lazy resolve from assetSources.
  const remoteOnly = await prepare(
    [makeFile('game.json', gameJson), makeFile('game.wasm', minimalWasm)],
    { externalRead },
  )
  assert.deepEqual(
    new Uint8Array(await (remoteOnly.sandbox.assets.get('assets/core.pak') as Blob).arrayBuffer()),
    remoteCore,
  )
  assert.deepEqual(await remoteOnly.sandbox.lazyAssets!.get('assets/extra.pak')!.read(), remoteLazy)

  // Local file present in folder overrides assetSources for dev iteration.
  const overridden = await prepare(
    [
      makeFile('game.json', gameJson),
      makeFile('game.wasm', minimalWasm),
      makeFile('assets/core.pak', localOverride),
    ],
    { externalRead },
  )
  assert.deepEqual(
    new Uint8Array(await (overridden.sandbox.assets.get('assets/core.pak') as Blob).arrayBuffer()),
    localOverride,
  )
  assert.deepEqual(await overridden.sandbox.lazyAssets!.get('assets/extra.pak')!.read(), remoteLazy)
})

test('hapsPayloadReader does not permanently cache transient fetchBlock failures', async () => {
  const store = new MemoryStore()
  const tree = new HashTree({ store })
  const blob = json({ hello: 'world' })
  const hash = await tree.putBlob(blob)
  const hex = toHex(hash)
  const d2 = await tree.putDirectory([{ name: hex.slice(4), cid: { hash }, size: blob.length, type: LinkType.Blob }])
  const d1 = await tree.putDirectory([{ name: hex.slice(2, 4), cid: d2.cid, size: blob.length, type: LinkType.Dir }])
  const d0 = await tree.putDirectory([{ name: hex.slice(0, 2), cid: d1.cid, size: blob.length, type: LinkType.Dir }])
  const blobsDir = await tree.putDirectory([{ name: 'blobs', cid: d0.cid, size: blob.length, type: LinkType.Dir }])
  const payload = 'htree://' + nhashEncode(blobsDir.cid)

  let attempts = 0
  const read = hapsPayloadReader(
    payload,
    async (h) => {
      attempts++
      if (attempts === 1) throw Error('transient network blip')
      const bytes = await store.get(h)
      assert.ok(bytes)
      return bytes
    },
    signal,
  )

  await assert.rejects(read(hash, 1024, signal), /transient network blip/)
  const recovered = await read(hash, 1024, signal)
  assert.deepEqual(recovered, blob)
})
