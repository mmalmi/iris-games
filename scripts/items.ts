import { execFileSync } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, parse, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { fromHex, nhashEncode, objectKeyFromHex } from '@hashtree/core'
import { parseItem, limits, type Format } from '../src/items/catalog.ts'
import { convertGlb, GLB_LIMIT, MODEL_LIMIT } from '../src/items/glb.ts'

async function bounded(path: string, limit: number) {
  const info = await stat(path)
  if (!info.isFile() || !info.size || info.size > limit) throw Error('Invalid file size for ' + path)
  return readFile(path)
}

export async function convert(path: string, out: string, metres?: number) {
  const bytes = convertGlb(await bounded(path, GLB_LIMIT), parse(path).name, metres)
  await writeFile(out, bytes, { flag: 'wx' })
  console.log(
    bytes.length + ' bytes' + (bytes.length > MODEL_LIMIT ? ' · too large for the in-game picker' : ''),
  )
}

// Offline preparation only. A draft never uploads files, signs or publishes.
export async function draft(path: string, out: string) {
  const data = JSON.parse((await bounded(path, 8192)).toString())
  const tags = [
    ['d', data.slug],
    ['title', data.title],
    ['t', 'iris-asset'],
    ['price', '0', 'USD'],
    ['license', data.license],
    ['status', 'active'],
  ]
  for (const name of ['creator', 'source', 'material', 'mass-kg', 'density-kg-m3']) {
    if (data[name] !== undefined) tags.push([name, String(data[name])])
  }
  for (const topic of data.topics ?? []) tags.push(['t', topic])
  if (!Array.isArray(data.files) || data.files.length > 4) throw Error('Expected up to four files.')
  for (const filename of data.files) {
    const format = extname(filename).slice(1).toLowerCase() as Format
    if (!Object.hasOwn(limits, format)) throw Error('Unsupported file type.')
    const file = resolve(dirname(path), filename)
    const bytes = await bounded(file, limits[format])
    const result = execFileSync('htree', ['add', '--only-hash', '--chunk-size', '2097152', file], {
      encoding: 'utf8',
    })
    const hash = /^\s*hash:\s*([a-f0-9]{64})\s*$/m.exec(result)?.[1]
    const key = /^\s*key:\s*([a-f0-9]{64,66})\s*$/m.exec(result)?.[1]
    if (!hash || !key) throw Error('Expected CHK output from htree add.')
    const url = 'htree://' + nhashEncode({ hash: fromHex(hash), key: objectKeyFromHex(key) })
    tags.push(['asset', format, url, String(bytes.length), createHash('sha256').update(bytes).digest('hex')])
  }
  const content = data.description ?? ''
  parseItem(tags, content)
  await writeFile(out, JSON.stringify({ kind: 30402, content, tags }, null, 2) + '\n', { flag: 'wx' })
}
