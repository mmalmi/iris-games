import { encryptionMode, nhashDecode, nhashEncode, sha256, toHex } from '@hashtree/core'
import { verifyEvent, type Event } from 'nostr-tools/pure'
import { shelf } from '../shelf.ts'
import { GLB_LIMIT } from './glb.ts'

export const ITEM_FILTER = { kinds: [30402], '#t': ['iris-asset'], limit: 128 }
export const limits = {
  index: 192 * 1024,
  glb: GLB_LIMIT,
  blend: 64 * 1024 * 1024,
  png: 16 * 1024 * 1024,
  webp: 16 * 1024 * 1024,
}
export type Format = keyof typeof limits
export type FileRef = { format: Format; url: string; size: number; digest: string }
export type Item = {
  slug: string
  title: string
  license: string
  description: string
  topics: string[]
  files: FileRef[]
  author?: string
  creator?: string
  source?: string
  mood?: string
  collection?: string
  tile?: { digest: string; slot: number; rows: number }
  material?: string
  mass?: number
  density?: number
}

// Free NIP-99 listings with one immutable Hashtree file per representation.
// The signed sizes and digests cover the decoded files, including multi-block trees.
export function parseItem(tags: string[][], description: string): Item {
  if (
    tags.length > 32 ||
    tags.some((t) => t.length > 5 || t.some((s) => typeof s !== 'string' || s.length > 180)) ||
    typeof description !== 'string' ||
    description.length > 640
  )
    throw Error('Listing too long.')
  const one = (key: string) => {
    const matches = tags.filter((t) => t[0] === key)
    if (matches.length > 1) throw Error('Duplicate ' + key)
    return matches[0]
  }
  const slug = one('d')?.[1],
    title = one('title')?.[1],
    license = one('license')?.[1]
  const topics = tags.filter((t) => t[0] === 't').map((t) => t[1])
  const price = one('price')
  if (
    !topics.includes('iris-asset') ||
    !slug ||
    !/^[a-z0-9_-]{1,64}$/.test(slug) ||
    !title?.trim() ||
    title.length > 80 ||
    !license?.trim() ||
    license.length > 64 ||
    price?.[1] !== '0' ||
    !price[2] ||
    (one('status')?.[1] ?? 'active') !== 'active' ||
    topics.some((t) => !t || t.length > 40) ||
    /[\p{Cc}\p{Cf}]/u.test(title + license + topics.join(''))
  )
    throw Error('Expected a free iris-asset listing with a slug, title and license.')
  const files: FileRef[] = []
  for (const tag of tags.filter((t) => t[0] === 'asset')) {
    const [, type, url, bytes, digest] = tag
    const format = type as Format,
      size = Number(bytes)
    if (
      !Object.hasOwn(limits, format) ||
      files.some((f) => f.format === format) ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > limits[format] ||
      !/^[a-f0-9]{64}$/.test(digest) ||
      !url?.startsWith('htree://nhash1')
    )
      throw Error('Invalid asset file.')
    const cid = nhashDecode(url.slice(8))
    if (!cid.key || encryptionMode(cid.key)?.startsWith('rnd-') || 'htree://' + nhashEncode(cid) !== url)
      throw Error('Use a pinned CHK file.')
    files.push({ format, size, url, digest })
  }
  if (!files.length) throw Error('No supported files.')
  if (
    files.some((f) => f.format === 'index') &&
    files.some((f) => f.format !== 'index' && f.format !== 'webp')
  )
    throw Error('A collection may include one WebP preview sheet.')
  const mood = one('mood')?.[1]
  if (mood !== undefined && !/^[a-z][a-z0-9-]{0,29}$/.test(mood)) throw Error('Invalid mood.')
  const creator = one('creator')?.[1],
    source = one('source')?.[1]
  if (creator && (creator.length > 80 || /[\p{Cc}\p{Cf}]/u.test(creator))) throw Error('Invalid creator.')
  if (source) {
    const url = new URL(source)
    if (url.protocol !== 'https:' || url.username || url.password) throw Error('Use an HTTPS source credit.')
  }
  const material = one('material')?.[1]
  if (material && (material.length > 48 || /[\p{Cc}\p{Cf}]/u.test(material))) throw Error('Invalid material.')
  function quantity(name: string) {
    const t = one(name)
    if (!t) return
    const n = Number(t[1])
    if (!Number.isFinite(n) || n <= 0 || !/^\d+(?:\.\d+)?$/.test(t[1])) throw Error('Invalid ' + name)
    return n
  }
  return {
    slug,
    title,
    license,
    description,
    topics: topics.filter((t) => t !== 'iris-asset'),
    files,
    creator,
    source,
    material,
    mood,
    mass: quantity('mass-kg'),
    density: quantity('density-kg-m3'),
  }
}

// All earlier Iris Games listings were withdrawn together when the first
// homestead edition shipped. Offline caches and partial relay responses can
// still return those active revisions without their signed replacements.
const HOMESTEAD_START = 1797795223

export function latestItems(events: Event[], now = Date.now() / 1000): Item[] {
  const heads = new Map<string, Event>()
  for (const event of events) {
    if (
      event.kind !== 30402 ||
      (event.pubkey === shelf.author && event.created_at < HOMESTEAD_START) ||
      event.created_at > now + 300 ||
      event.tags.length > 64 ||
      event.content.length > 4096 ||
      !verifyEvent(event)
    )
      continue
    const key = event.pubkey + ':' + event.tags.find((t) => t[0] === 'd')?.[1]
    const prev = heads.get(key)
    if (
      !prev ||
      prev.created_at < event.created_at ||
      (prev.created_at === event.created_at && event.id < prev.id)
    )
      heads.set(key, event)
  }
  return [...heads.values()]
    .sort((a, b) => b.created_at - a.created_at)
    .flatMap((event) => {
      try {
        return [{ ...parseItem(event.tags, event.content), author: event.pubkey }]
      } catch {
        return []
      }
    })
}

export async function fetchItemFile(file: FileRef, signal: AbortSignal) {
  const [{ readHapsFileObject }, { remoteBlock }] = await Promise.all([
    import('../haps-files.ts'),
    import('../pack.ts'),
  ])
  const { hash, key } = nhashDecode(file.url.slice(8))
  const bytes = await readHapsFileObject({ hash, key }, file.size, remoteBlock, signal)
  if (bytes.length !== file.size || toHex(await sha256(bytes)) !== file.digest)
    throw Error('Asset verification failed.')
  return bytes
}
