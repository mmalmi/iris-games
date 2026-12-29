import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { HashTree, MemoryStore, nhashEncode, sha256, toHex } from '@hashtree/core'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { convertGlb, MODEL_LIMIT, prepareGlb } from '../src/items/glb.ts'
import { fetchItemFile, latestItems, parseItem } from '../src/items/catalog.ts'
import { getSharedBlockCache } from '../src/block-cache.ts'
import { renderSize } from '../src/items/preview.ts'

const model = readFileSync('src/items/grove.glb')

// Edit just the glTF JSON, retaining Blender's original binary section.
function fixture(patch: object) {
  const end = 20 + model.readUInt32LE(12)
  const json = Buffer.from(JSON.stringify({ ...JSON.parse(model.toString('utf8', 20, end)), ...patch }))
  const length = (json.length + 3) & ~3
  const glb = Buffer.concat([
    model.subarray(0, 20),
    json,
    Buffer.alloc(length - json.length, 32),
    model.subarray(end),
  ])
  glb.writeUInt32LE(glb.length, 8)
  glb.writeUInt32LE(length, 12)
  return glb
}

test('Blender starters yield bounded, colored, stable IMDL files', () => {
  for (const slug of ['beacon', 'grove', 'toadstools']) {
    const bytes = readFileSync('src/items/' + slug + '.glb')
    const data = Buffer.from(convertGlb(bytes, '❄ Snowy pine tree'))
    assert.deepEqual(data, Buffer.from(convertGlb(bytes, '❄ Snowy pine tree')))
    assert.equal(data.toString('ascii', 0, 4), 'IMDL')
    assert.ok(data.readUInt32LE(4) >= 256 && data.length <= MODEL_LIMIT)
    const n = data.readUInt16LE(8),
      count = data.readUInt32LE(10),
      start = 15 + data[14]
    assert.ok(data[14] <= 16 && n > 3 && count % 3 === 0)
    assert.equal(start + n * 18 + count * 2, data.length)
    const colors = new Set<number>()
    for (let i = start; i < start + n * 18; i += 18) {
      assert.ok(data.readFloatLE(i + 4) >= 0)
      colors.add(data.readUIntLE(i + 15, 3))
    }
    assert.ok(colors.size >= 3)
    for (let i = start + n * 18; i < data.length; i += 2) assert.ok(data.readUInt16LE(i) < n)
  }
})

test('apply node transforms and preserve Snap_ empties. Reject external, oversized and cyclic data', () => {
  const nodes = [
    { mesh: 0, translation: [1, 2, 3], scale: [-1, 1, 1], children: [1] },
    { name: 'Snap_Top', translation: [0, 5, 0] },
  ]
  const data = Buffer.from(convertGlb(fixture({ nodes }), 'Pine'))
  assert.equal(data.toString('ascii', 0, 4), 'IMD2')
  assert.equal(data.at(-13), 1)
  assert.equal(data.readFloatLE(data.length - 8), 5)
  for (const patch of [
    { images: [{ uri: 'https://example.org/blocked' }] },
    { buffers: [{ uri: 'data:', byteLength: 1 }] },
    { animations: [{}] },
    { nodes: [{ children: [0] }] },
    { nodes: [{ mesh: 0, scale: [100, 100, 100] }] },
    { nodes: [{ mesh: 0, skin: 0 }] },
    { bufferViews: [] },
    { accessors: [] },
    { extensionsRequired: ['KHR_draco_mesh_compression'] },
  ])
    assert.throws(() => convertGlb(fixture(patch), 'Test'))
  assert.throws(() => convertGlb(model.subarray(0, -1), 'Truncated'))
})

test('target height scales the whole model and snap points, without changing the source', () => {
  const src = fixture({ nodes: [{ mesh: 0, children: [1] }, { name: 'Snap_Tip', translation: [0, 5, 0] }] })
  const model = prepareGlb(src, 'Pine')
  const original = Buffer.from(model.encode())
  const large = Buffer.from(model.encode(20))
  assert.equal(model.axis, 1)
  assert.deepEqual(large, Buffer.from(convertGlb(src, 'Pine', 20)))
  assert.deepEqual(original, Buffer.from(model.encode(model.source)))
  assert.notEqual(large.readUInt32LE(4), original.readUInt32LE(4))
  assert.equal(large.readFloatLE(large.length - 8), Math.fround((5 * 20) / model.source))
  let top = 0
  for (let i = 15 + large[14], v = 0; v < large.readUInt16LE(8); i += 18, v++) {
    top = Math.max(top, large.readFloatLE(i + 4))
    assert(Math.abs(large.readFloatLE(i) - (original.readFloatLE(i) * 20) / model.source) < 1e-5)
    assert.deepEqual(large.subarray(i + 12, i + 18), original.subarray(i + 12, i + 18))
  }
  assert.equal(top, 20)
  for (const n of [0, -1, Infinity, NaN, 0.00001, 65, model.max + 0.001]) {
    assert(!model.accepts(n))
    assert.throws(() => model.encode(n))
  }
  for (const factor of [0.001, 1000]) {
    const unusual = fixture({ nodes: [{ mesh: 0, scale: [factor, factor, factor] }] })
    assert.throws(() => convertGlb(unusual, 'Pine'))
    const fitted = prepareGlb(unusual, 'Pine')
    assert.notEqual(fitted.source, fitted.initial)
    assert(fitted.encode(fitted.initial).length > 0)
    assert(fitted.encode(20).length > 0)
  }
})

test('signed catalog updates, immutable CHK retrieval, provenance and optional SI metadata', async () => {
  const store = new MemoryStore()
  const { cid } = await new HashTree({ store }).putFile(model)
  await getSharedBlockCache().put(cid.hash, (await store.get(cid.hash))!)
  const url = 'htree://' + nhashEncode(cid)
  const asset = ['asset', 'glb', url, String(model.length), toHex(await sha256(model))]
  const tags = [
    ['d', 'pine'],
    ['title', 'Pine'],
    ['license', 'CC0-1.0'],
    ['price', '0', 'USD'],
    ['t', 'iris-asset'],
    asset,
  ]
  const key = generateSecretKey()
  const sign = (time: number, extra: string[][]) =>
    finalizeEvent({ kind: 30402, created_at: time, tags: [...tags, ...extra], content: '' }, key)
  const first = sign(1, [])
  const second = sign(2, [
    ['mass-kg', '0.3'],
    ['density-kg-m3', '510'],
    ['material', 'Pine'],
    ['creator', 'Forest studio'],
  ])
  const forged = JSON.parse(JSON.stringify({ ...second, content: 'forged', created_at: 4 }))
  const items = latestItems([second, first, forged])
  assert.equal(items.length, 1)
  const [item] = items
  assert.deepEqual(
    [item.mass, item.material, item.density, item.creator],
    [0.3, 'Pine', 510, 'Forest studio'],
  )
  const signal = new AbortController().signal
  assert.deepEqual(Buffer.from(await fetchItemFile(item.files[0], signal)), model)
  await assert.rejects(fetchItemFile({ ...item.files[0], digest: '0'.repeat(64) }, signal))
  assert.equal(latestItems([first])[0].mass, undefined)
  assert.deepEqual(latestItems([first, second, sign(3, [['status', 'sold']])]), [])
  for (const f of ['blend', 'png', 'webp']) {
    assert.equal(parseItem([...tags.slice(0, -1), ['asset', f, ...asset.slice(2)]], '').files[0].format, f)
  }
  for (const tag of [
    asset,
    ['mass-kg', '0'],
    ['density-kg-m3', 'Infinity'],
    ['source', 'javascript:alert()'],
    ['d', 'duplicate'],
  ])
    assert.throws(() => parseItem([...tags, tag], ''))
  for (const ref of [url + '/a', url + '?relay=one', 'https://invalid.example/a'])
    assert.throws(() => parseItem([...tags.slice(0, -1), ['asset', 'glb', ref, ...asset.slice(3)]], ''))
})

test('render previews limit decoded dimensions', () => {
  const png = readFileSync('public/icon-192.png')
  assert.deepEqual(renderSize(png), { width: 192, height: 192 })
  png.writeUInt32BE(50000, 16)
  assert.equal(renderSize(png), undefined)
  assert.equal(renderSize(model), undefined)
})

test('publish an original GLB as a verified free catalog listing only after remote upload', async () => {
  const { publishItem } = await import('../src/items/publish.ts')
  const { uploadFileToHashtree, createEphemeralBlossomSigner } = await import('../src/sandbox/file-upload.ts')
  const signer = createEphemeralBlossomSigner()
  const controller = new AbortController()
  const remote = new MemoryStore()
  let uploads = 0
  let published = 0
  const send = (title: string, options = {}) => publishItem(model, title, 'CC0-1.0', signer, {
    async upload(bytes) {
      uploads++
      assert.equal(bytes, model)
      return uploadFileToHashtree(bytes, { name: 'item.glb' }, { remote, cache: null })
    },
    async publish(event) {
      published++
      const [item] = latestItems([event])
      assert.equal(item.author, signer.pubkey)
      assert.equal(item.title, title)
      assert.equal(item.license, 'CC0-1.0')
      assert.equal(item.files[0].digest, toHex(await sha256(model)))
      assert.equal(item.files[0].size, model.length)
      assert.equal(item.slug, item.files[0].digest)
      return { relayAccepted: true }
    },
    ...options,
  }, controller.signal)
  await assert.rejects(send(' '), /title/)
  assert.equal(uploads, 0)
  await assert.rejects(send('Pine', { upload: async () => ({ uploadedRemote: false }) }), /Upload failed/)
  const offline = { get: async () => null, has: async () => false, delete: async () => false, put: async () => { throw Error('offline') } }
  await assert.rejects(send('Pine', {
    upload: (bytes: Uint8Array) => uploadFileToHashtree(bytes, { name: 'item.glb' }, { remote: offline, cache: null }),
  }), /Upload failed/)
  assert.equal(published, 0)
  await send('Pine')
  await assert.rejects(send('Pine', { publish: async () => ({ relayAccepted: false }) }), /No relay/)
  controller.abort()
  await assert.rejects(send('Pine'), /abort/i)
  assert.equal(uploads, 2)
  assert.equal(published, 1)
})
