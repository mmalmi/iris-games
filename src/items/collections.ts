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
export async function expandCollections(
  listings: Item[],
  signal: AbortSignal,
  read = fetchItemFile,
  onBatch?: (partial: { items: Item[]; sheets: ReadonlyMap<string, Uint8Array>; skipped: number }) => void,
) {
  const groups: Item[][] = []
  const sheets = new Map<string, Uint8Array>()
  const jobs: { parent: Item; index: FileRef; sheet?: FileRef; group: Item[] }[] = []
  let indexBudget = 5 * 1024 * 1024
  let sheetBudget = 2 * 1024 * 1024
  let skipped = 0
  let hasDirect = false
  for (const parent of listings) {
    const index = parent.files.find((f) => f.format === 'index')
    if (!index) {
      groups.push([parent])
      hasDirect = true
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
  const emit = () => {
    if (!onBatch || signal.aborted) return
    onBatch({ items: groups.flat(), sheets, skipped })
  }
  if (hasDirect && jobs.length) emit()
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
      if (sheet && !deadline.aborted) {
        try {
          const bytes = await read(sheet, deadline)
          const size = renderSize(bytes)
          const rows = Math.ceil(group.length / 8)
          if (bytes[0] === 0x52 && size && size.width === 768 && size.height === 96 * rows) {
            sheets.set(sheet.digest, bytes)
            group.forEach((item, slot) => (item.tile = { digest: sheet.digest, slot, rows }))
          }
        } catch {
          // A missing thumbnail must not hide an otherwise valid catalog.
          signal.throwIfAborted()
        }
      }
      emit()
    }
  }
  await Promise.all([load(), load(), load()])
  signal.throwIfAborted()
  return { items: groups.flat(), sheets, skipped }
}

function normalize(s: string): string {
  let nonAscii = false
  let needsMap = false
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 128) {
      nonAscii = true
      break
    }
    if ((c >= 65 && c <= 90) || c === 45 || c === 95) needsMap = true
  }
  if (nonAscii) return s.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[-_]/g, ' ')
  if (!needsMap) return s
  return s.toLowerCase().replace(/[-_]/g, ' ')
}

export function indexItems(items: Item[]) {
  const authors = new Map<string, string>()
  // Keep the native dropdowns bounded even if every item has different tags.
  // Less frequent terms are still searchable and clickable in the preview.
  const facets = new Map<string, Map<string, number>>()
  const byMood = new Map<string, number[]>()
  const byFacet = new Map<string, number[]>()
  function count(label: string, value: string) {
    let values = facets.get(label)
    if (!values) {
      values = new Map()
      facets.set(label, values)
    }
    values.set(value, (values.get(value) ?? 0) + 1)
  }
  function options(label: string, max: number) {
    const values = facets.get(label)
    return values
      ? [...values.keys()]
          .sort((a, b) => values.get(b)! - values.get(a)! || a.localeCompare(b))
          .slice(0, max)
          .sort()
      : []
  }
  const texts: string[] = new Array(items.length)
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx]!
    const { author, title, mood, collection, creator, license, material, topics, files } = item
    let npub: string | undefined
    if (author) {
      npub = authors.get(author)
      if (!npub) {
        npub = npubEncode(author)
        authors.set(author, npub)
      }
    }
    const formats = files.length ? files.map((f) => f.format.toUpperCase()) : ['GLB']
    if (mood) {
      count('Mood', mood)
      let bucket = byMood.get(mood)
      if (!bucket) {
        bucket = []
        byMood.set(mood, bucket)
      }
      bucket.push(idx)
    }
    function add(label: string, value?: string) {
      if (!value) return
      count(label, value)
      const k = label + '/' + value
      let bucket = byFacet.get(k)
      if (!bucket) {
        bucket = [idx]
        byFacet.set(k, bucket)
      } else if (bucket[bucket.length - 1] !== idx) {
        bucket.push(idx)
      }
    }
    add('Collection', collection)
    add('Creator', creator)
    add('License', license)
    for (let i = 0; i < formats.length; i++) add('Format', formats[i])
    for (let i = 0; i < topics.length; i++) add('Tag', topics[i]!.toLowerCase())
    let raw = title
    if (creator) raw += ' ' + creator
    if (mood) raw += ' ' + mood
    if (material) raw += ' ' + material
    if (collection) raw += ' ' + collection
    if (license) raw += ' ' + license
    for (let i = 0; i < topics.length; i++) raw += ' ' + topics[i]
    for (let i = 0; i < formats.length; i++) raw += ' ' + formats[i]
    if (npub) raw += ' ' + npub
    if (!collection && item.description) raw += ' ' + item.description
    texts[idx] = normalize(raw)
  }
  return {
    moods: options('Mood', 64),
    filters: ['Collection', 'Tag', 'Creator', 'License', 'Format']
      .filter((label) => facets.has(label))
      .map((label) => ({ label, options: options(label, 128) })),
    find(query: string, mood = '', filter = '') {
      const trimmed = query.trim()
      const words = trimmed ? normalize(trimmed).split(/\s+/).filter(Boolean) : []
      if (!mood && !filter && !words.length) return items.slice()
      let candidates: number[] | null = null
      let checkMood = Boolean(mood)
      if (filter) {
        const fList = byFacet.get(filter)
        if (!fList) return []
        candidates = fList
      } else if (mood) {
        const mList = byMood.get(mood)
        if (!mList) return []
        candidates = mList
        checkMood = false
      }
      const out: Item[] = []
      const wLen = words.length
      if (candidates) {
        for (let i = 0; i < candidates.length; i++) {
          const idx = candidates[i]!
          const item = items[idx]!
          if (checkMood && item.mood !== mood) continue
          if (wLen) {
            const t = texts[idx]!
            let ok = true
            for (let w = 0; w < wLen; w++) {
              if (!t.includes(words[w]!)) {
                ok = false
                break
              }
            }
            if (!ok) continue
          }
          out.push(item)
        }
      } else {
        for (let idx = 0; idx < items.length; idx++) {
          const t = texts[idx]!
          let ok = true
          for (let w = 0; w < wLen; w++) {
            if (!t.includes(words[w]!)) {
              ok = false
              break
            }
          }
          if (ok) out.push(items[idx]!)
        }
      }
      return out
    },
  }
}
