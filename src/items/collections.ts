import { npubEncode } from 'nostr-tools/nip19'
import { fetchItemFile, limits, parseItem, type FileRef, type Item } from './catalog.ts'
import { renderSize } from './preview.ts'

// Only the parent can specify the publisher, attribution and license. A
// collection contains GLB references only, never nested manifests or URLs.
export function parseCollection(parent: Item, bytes: Uint8Array): Item[] {
  if (bytes.length > limits.index) throw Error('Item index too large.')
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (
    data?.schema !== 'iris-items-v1' ||
    !Array.isArray(data.items) ||
    !data.items.length ||
    data.items.length > 256
  )
    throw Error('Invalid item index.')
  const slugs = new Set<string>()
  const digests = new Set<string>()
  return data.items.map((row: Record<string, unknown>) => {
    const { slug, title, topics, mood, glb, original } = row
    if (
      typeof slug !== 'string' ||
      typeof title !== 'string' ||
      slugs.has(slug) ||
      !Array.isArray(glb) ||
      glb.length !== 3 ||
      !Array.isArray(topics) ||
      topics.length > 12 ||
      (mood !== undefined && typeof mood !== 'string') ||
      (original !== undefined && (typeof original !== 'string' || !/^[\w .-]{1,100}$/.test(original)))
    )
      throw Error('Invalid collection entry.')
    const item = parseItem(
      [
        ['d', slug],
        ['title', title],
        ['price', '0', 'USD'],
        ['license', parent.license],
        ['t', 'iris-asset'],
        ...topics.map((t) => ['t', t]),
        ['asset', 'glb', ...glb],
        ...(mood !== undefined ? [['mood', mood]] : []),
        ...['material', 'mass-kg', 'density-kg-m3']
          .filter((name) => row[name] !== undefined)
          .map((name) => {
            const value = row[name]
            if (typeof value !== 'string' && (name === 'material' || typeof value !== 'number'))
              throw Error('Invalid physical property.')
            return [name, String(value)]
          }),
      ],
      parent.description,
    )
    const digest = item.files[0].digest
    if (digests.has(digest)) throw Error('Duplicate collection file.')
    slugs.add(slug)
    digests.add(digest)
    return {
      ...item,
      slug: parent.slug + '-' + slug,
      author: parent.author,
      creator: parent.creator,
      source: parent.source,
      collection: parent.title,
      mood: item.mood || parent.mood,
      topics: [...new Set([...item.topics, ...parent.topics])],
      description: original ? item.description + ' Original file ' + original : item.description,
    }
  })
}

// These are catalog metadata budgets, independent of the per-click model
// limit. Keep the Nostr query small even for libraries of thousands of items.
export async function expandCollections(listings: Item[], signal: AbortSignal, read = fetchItemFile) {
  const groups: Item[][] = []
  const sheets = new Map<string, Uint8Array>()
  const jobs: { parent: Item; index: FileRef; sheet?: FileRef; group: Item[] }[] = []
  let indexBudget = 5 * 1024 * 1024
  let sheetBudget = 2 * 1024 * 1024
  let skipped = 0
  for (const parent of listings) {
    const index = parent.files.find((f) => f.format === 'index')
    if (!index) {
      groups.push([parent])
      continue
    }
    if (index.size > indexBudget || jobs.length >= 40) {
      skipped++
      continue
    }
    indexBudget -= index.size
    const sheet = parent.files.find((f) => f.format === 'webp' && f.size <= Math.min(256 * 1024, sheetBudget))
    if (sheet) sheetBudget -= sheet.size
    const group: Item[] = []
    jobs.push({ parent, index, sheet, group })
    groups.push(group)
  }
  // Unavailable indexes must not keep ready items waiting indefinitely.
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)])
  async function load() {
    while (jobs.length) {
      signal.throwIfAborted()
      if (deadline.aborted) {
        skipped += jobs.splice(0).length
        return
      }
      const { parent, index, sheet, group } = jobs.shift()!
      try {
        group.push(...parseCollection(parent, await read(index, deadline)))
      } catch {
        signal.throwIfAborted()
        skipped++
        continue
      }
      if (!sheet || deadline.aborted) continue
      try {
        const bytes = await read(sheet, deadline)
        const size = renderSize(bytes)
        const rows = Math.ceil(group.length / 8)
        if (bytes[0] !== 0x52 || !size || size.width !== 768 || size.height !== 96 * rows) continue
        sheets.set(sheet.digest, bytes)
        group.forEach((item, slot) => (item.tile = { digest: sheet.digest, slot, rows }))
      } catch {
        // A missing thumbnail must not hide an otherwise valid catalog.
        signal.throwIfAborted()
      }
    }
  }
  await Promise.all([load(), load(), load()])
  signal.throwIfAborted()
  return { items: groups.flat(), sheets, skipped }
}

const normalize = (s: string) =>
  s.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[-_]/g, ' ')

export function indexItems(items: Item[]) {
  const authors = new Map<string, string>()
  // Keep the native dropdowns bounded even if every item has different tags.
  // Less frequent terms are still searchable and clickable in the preview.
  const facets = new Map<string, Map<string, number>>()
  function count(label: string, value: string) {
    if (!facets.has(label)) facets.set(label, new Map())
    const values = facets.get(label)!
    values.set(value, (values.get(value) ?? 0) + 1)
  }
  function options(label: string, max: number) {
    const values = facets.get(label)
    return values
      ? [...values.keys()]
          .sort((a, b) => values.get(b)! - values.get(a)!)
          .slice(0, max)
          .sort()
      : []
  }
  const records = items.map((item) => {
    const { author, title, mood, collection, creator, license, material, topics, files } = item
    if (author && !authors.has(author)) authors.set(author, npubEncode(author))
    const formats = files.length ? files.map((f) => f.format.toUpperCase()) : ['GLB']
    if (mood) count('Mood', mood)
    const keys: string[] = []
    function add(label: string, value?: string) {
      if (!value) return
      count(label, value)
      keys.push(label + '/' + value)
    }
    add('Collection', collection)
    add('Creator', creator)
    add('License', license)
    formats.forEach((f) => add('Format', f))
    topics.forEach((t) => add('Tag', t.toLowerCase()))
    const fields = [
      title,
      creator,
      mood,
      material,
      collection,
      license,
      ...topics,
      ...formats,
      author && authors.get(author),
      !collection && item.description,
    ]
    return { item, keys, text: normalize(fields.filter(Boolean).join(' ')) }
  })
  return {
    moods: options('Mood', 64),
    filters: ['Collection', 'Tag', 'Creator', 'License', 'Format']
      .filter((label) => facets.has(label))
      .map((label) => ({ label, options: options(label, label === 'Tag' ? 64 : 128) })),
    find(query: string, mood = '', filter = '') {
      const words = normalize(query.trim()).split(/\s+/).filter(Boolean)
      return records
        .filter(
          (r) =>
            (!mood || r.item.mood === mood) &&
            (!filter || r.keys.includes(filter)) &&
            words.every((w) => r.text.includes(w)),
        )
        .map((r) => r.item)
    },
  }
}
