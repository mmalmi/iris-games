import { readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, parse, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { HashTree, MemoryStore, nhashEncode } from '@hashtree/core'
import { parseItem, limits, type Format } from '../src/items/catalog.ts'
import { parseCollection } from '../src/items/collections.ts'
import { renderSize } from '../src/items/preview.ts'
import { convertGlb, convertRichGlb, GLB_LIMIT, MODEL_LIMIT } from '../src/items/glb.ts'
import { prepareRig } from '../src/items/rig.ts'

async function bounded(path: string, limit: number) {
  const info = await stat(path)
  if (!info.isFile() || !info.size || info.size > limit) throw Error('Invalid file size for ' + path)
  return readFile(path)
}

export async function convert(path: string, out: string, metres?: number, kind: 'plain' | 'rich' | 'rig' = 'plain') {
  const raw = await bounded(path, GLB_LIMIT)
  const { name } = parse(path)
  const bytes =
    kind === 'rig' ? prepareRig(raw, name).encode(metres) : (kind === 'rich' ? convertRichGlb : convertGlb)(raw, name, metres)
  await writeFile(out, bytes, { flag: 'wx' })
  console.log(
    bytes.length +
      ' bytes' +
      (kind === 'rich' ? ' (IMD3)' : bytes.length > MODEL_LIMIT ? ' · too large for the in-game picker' : ''),
  )
}

// Match htree add --chunk-size 2097152. Discard each temporary store
// immediately so a whole collection never has to fit in memory.
async function reference(bytes: Buffer) {
  const tree = new HashTree({ store: new MemoryStore(), chunkSize: 2097152 })
  const { cid } = await tree.putFile(bytes)
  return [
    'htree://' + nhashEncode(cid),
    String(bytes.length),
    createHash('sha256').update(bytes).digest('hex'),
  ]
}

// Offline preparation only. A draft never uploads files, signs or publishes.
export async function draft(path: string, out: string) {
  const data = JSON.parse((await bounded(path, limits.index)).toString())
  const tags = [
    ['d', data.slug],
    ['title', data.title],
    ['t', 'iris-asset'],
    ['price', '0', 'USD'],
    ['license', data.license],
    ['status', 'active'],
  ]
  for (const name of ['creator', 'source', 'mood', 'material', 'mass-kg', 'density-kg-m3']) {
    if (data[name] !== undefined) tags.push([name, String(data[name])])
  }
  for (const topic of data.topics ?? []) tags.push(['t', topic])
  const rows = []
  if (data.items !== undefined) {
    if (!Array.isArray(data.items) || !data.items.length || data.items.length > 256)
      throw Error('Expected 1 to 256 models.')
    data.files ??= []
    for (const row of data.items) {
      const { file, slug, title, mood, topics, original, material } = row
      if (extname(file).toLowerCase() !== '.glb') throw Error('Expected a GLB.')
      const src = resolve(dirname(path), file)
      const bytes = await bounded(src, GLB_LIMIT)
      if (convertGlb(bytes, title).length > MODEL_LIMIT)
        throw Error('Too large for the in-game picker: ' + file)
      rows.push({
        slug,
        title,
        mood,
        topics,
        glb: await reference(bytes),
        original,
        material,
        'mass-kg': row['mass-kg'],
        'density-kg-m3': row['density-kg-m3'],
      })
    }
  }
  if (!Array.isArray(data.files) || data.files.length > 4) throw Error('Expected up to four files.')
  for (const filename of data.files) {
    const format = extname(filename).slice(1).toLowerCase() as Format
    if (format === 'index' || !Object.hasOwn(limits, format)) throw Error('Unsupported file type.')
    const file = resolve(dirname(path), filename)
    const bytes = await bounded(file, limits[format])
    if (rows.length && format === 'webp') {
      if (bytes.length > 256 * 1024) throw Error('Preview sheet must fit 256 KiB.')
      const size = renderSize(bytes)
      if (bytes[0] !== 0x52 || size?.width !== 768 || size.height !== 96 * Math.ceil(rows.length / 8))
        throw Error('Expected a simple WebP sheet with eight 96px tiles per row.')
    }
    tags.push(['asset', format, ...(await reference(bytes))])
  }
  const content = data.description ?? ''
  if (rows.length) {
    const index = Buffer.from(JSON.stringify({ schema: 'iris-items-v1', items: rows }))
    // Check entries, credits and optional artwork before writing anything.
    tags.push(['asset', 'index', ...(await reference(index))])
    parseCollection(parseItem(tags, content), index)
    const file = out + '.items.json'
    await writeFile(file, index, { flag: 'wx' })
    console.log('Collection index', file)
  } else parseItem(tags, content)
  await writeFile(out, JSON.stringify({ kind: 30402, content, tags }, null, 2) + '\n', { flag: 'wx' })
}
