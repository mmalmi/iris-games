import { catalog, json, event, upload } from './haps-fixture.ts'
import { encodeTreeNode, HashTree, LinkType, MemoryStore, nhashEncode, toHex } from '@hashtree/core'
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { hapsPayloadReader, openHapsFolder, readHapsFiles, readHapsJson } from '../src/haps-files.ts'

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
