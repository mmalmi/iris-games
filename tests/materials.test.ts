import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { HashTree, MemoryStore, nhashDecode, toHex, fromHex } from '@hashtree/core'
import { materialPack } from '../scripts/pack.ts'
import { openMaterials } from '../src/pack.ts'
import sources from '../src/materials/sources.json' with { type: 'json' }

test('all bundled textures match their recorded inputs and fit the landing budget', () => {
  const dir = new URL('../src/materials/', import.meta.url)
  const textures = readdirSync(dir).filter((file) => file.endsWith('.webp'))
  assert.deepEqual(sources.files.map((item) => item.file).sort(), textures.sort())
  let bytes = 0
  for (const item of sources.files) {
    const data = readFileSync(new URL(item.file, dir))
    bytes += data.length
    assert.match(item.sourceSha256, /^[a-f0-9]{64}$/)
    assert.equal(createHash('sha256').update(data).digest('hex'), item.sha256, item.file)
    if (item.file.endsWith('_diff.webp'))
      assert.ok(textures.includes(item.file.replace('_diff.', '_nor_gl.')))
  }
  assert.ok(bytes < 1.35 * 1024 * 1024, `Landing assets grew to ${bytes} bytes`)
})

test('a standard Hashtree reader recovers the entire pack from published blocks', async () => {
  const { nhash, outputs } = await materialPack()
  assert.equal((await materialPack()).nhash, nhash)
  const root = nhashDecode(nhash)
  const store = new MemoryStore()
  for (const [path, bytes] of outputs) {
    if (!path.startsWith('blocks/')) continue
    const hash = path.slice('blocks/'.length)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash)
    await store.put(fromHex(hash), bytes)
  }
  const tree = new HashTree({ store })
  const files = await tree.listDirectory(root)
  assert.equal(files.length, sources.files.length + 1)
  for (const file of files) {
    const bytes = await tree.readFile(file.cid)
    assert.ok(bytes && Buffer.from(bytes).equals(readFileSync('src/materials/' + file.name)), file.name)
  }
})

test('a corrupt directory or a changed image is rejected before decoding', async (t) => {
  const { nhash, outputs } = await materialPack()
  const dir = 'blocks/' + toHex(nhashDecode(nhash).hash)
  let corrupt = dir
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const key = url.slice(2)
    const bytes = new Uint8Array(outputs.get(key)!)
    if (key === corrupt) bytes[bytes.length - 1] ^= 1
    return new Response(bytes)
  })
  const signal = new AbortController().signal
  await assert.rejects(openMaterials(nhash, signal), /failed verification/)
  const file = sources.files[0]
  corrupt = 'blocks/' + file.sha256
  const load = await openMaterials(nhash, signal)
  await assert.rejects(load(file.file.slice(0, -5)), /failed verification/)
  await assert.rejects(load('https://invalid.example/hidden'), /Invalid texture/)
})
