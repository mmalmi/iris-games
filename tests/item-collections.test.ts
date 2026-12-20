import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { HashTree, MemoryStore } from '@hashtree/core'
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure'
import { draft } from '../scripts/items.ts'
import { getSharedBlockCache } from '../src/block-cache.ts'
import { latestItems, parseItem, type Item } from '../src/items/catalog.ts'
import { expandCollections, indexItems, parseCollection } from '../src/items/collections.ts'

const model = (name: string) => resolve('src/items/' + name + '.glb')
const set = {
  slug: 'coast',
  title: 'Village coast',
  license: 'CC0-1.0',
  creator: 'Élan',
  source: 'https://example.org',
  topics: ['low-poly'],
  mood: 'quiet',
  items: [
    {
      slug: 'grove',
      title: 'Snowy wood',
      material: 'pine',
      'mass-kg': 35,
      file: model('grove'),
      topics: ['pine', 'forest'],
      mood: 'wild',
    },
    { slug: 'beacon', title: 'Harbor beacon', file: model('beacon'), topics: ['stone', 'tower'] },
  ],
}

test('one signed index inherits attribution, allows a row mood and reads no model on discovery', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'iris-items-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const input = join(dir, 'set.json'),
    out = join(dir, 'draft.json')
  await writeFile(input, JSON.stringify(set))
  await draft(input, out)
  const data = JSON.parse(await readFile(out, 'utf8'))
  const event = finalizeEvent({ ...data, created_at: 1 }, generateSecretKey())
  const [parent] = latestItems([event])
  const index = await readFile(out + '.items.json')
  const store = new MemoryStore()
  const { cid } = await new HashTree({ store }).putFile(index)
  await getSharedBlockCache().put(cid.hash, (await store.get(cid.hash))!)
  const controller = new AbortController()
  const { items, skipped } = await expandCollections([parent], controller.signal)
  assert.equal(skipped, 0)
  assert.equal(items.length, 2)
  assert.equal(items[0].author, event.pubkey)
  assert.equal(items[0].mass, 35)
  assert.equal(items[0].material, 'pine')
  assert.equal(items[1].mass, undefined)
  assert.equal(items[0].source, set.source)
  assert.equal(items[0].license, set.license)
  assert.equal(items[1].slug, 'coast-beacon')
  const search = indexItems(items)
  assert.deepEqual(search.moods, ['quiet', 'wild'])
  assert.deepEqual(search.find('elAN low poly snow', 'wild', 'Tag/forest'), [items[0]])
  assert.deepEqual(search.find('', 'quiet', 'Tag/stone'), [items[1]])
  assert.deepEqual(search.find('', 'quiet', 'Tag/pine'), [])
  assert.deepEqual(search.find('glb', '', 'Collection/Village coast'), items)

  const [row, other] = JSON.parse(index.toString()).items
  const encode = (items: unknown[]) => Buffer.from(JSON.stringify({ schema: 'iris-items-v1', items }))
  for (const rows of [
    [],
    [row, { ...row, slug: 'alias' }],
    [row, { ...other, slug: row.slug }],
    Array(257).fill(row),
    [{ ...row, glb: ['https://example.org', ...row.glb.slice(1)] }],
    [{ ...row, glb: undefined, index: row.glb }],
    [{ ...row, topics: [null] }],
    [{ ...row, mood: 'Bad mood' }],
    [{ ...row, original: '../bad' }],
  ])
    assert.throws(() => parseCollection(parent, encode(rows)))
  assert.throws(() => parseItem([...data.tags, ['asset', 'glb', ...row.glb]], ''))
  const sheet = { ...parent.files[0], format: 'webp' as const }
  const bad = { ...parent, files: [{ ...parent.files[0], digest: '0'.repeat(64) }] }
  const group = { ...parent, files: [...parent.files, sheet] }
  const partial = await expandCollections([bad, group, items[0]], controller.signal)
  assert.equal(partial.skipped, 1)
  assert.equal(partial.sheets.size, 0)
  assert.deepEqual(partial.items, [...items, items[0]])
  controller.abort()
  await assert.rejects(expandCollections([parent], controller.signal), { name: 'AbortError' })
})

test('10,000 searchable entries keep dropdowns bounded and preserve uncommon tags', () => {
  const items: Item[] = Array.from({ length: 10000 }, (_, i) => ({
    slug: String(i),
    title: 'Object ' + i,
    topics: ['stone', 'rare-' + i],
    description: '',
    license: 'CC0-1.0',
    files: [],
    mood: i % 2 ? 'eerie' : 'cozy',
  }))
  const search = indexItems(items)
  const tags = search.filters.find((f) => f.label === 'Tag')!.options
  assert.equal(tags.length, 128)
  const reversed = indexItems([...items].reverse())
  assert.deepEqual(reversed.filters.find((f) => f.label === 'Tag')!.options, tags)
  assert.equal(search.find('', 'cozy', 'Tag/stone').length, 5000)
  assert.deepEqual(search.find('rare 9999', 'eerie'), [items[9999]])
  assert.deepEqual(search.find('', 'eerie', 'Tag/rare-9999'), [items[9999]])
})
