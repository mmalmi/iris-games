import { gameQuery } from './haps-address.ts'
import type { Listing } from './haps.ts'
import type { PublisherRelationship } from './publisher-trust.ts'

export type StoreGame = {
  key: string
  packageName: string
  name: string
  url: string
  author: string
  publisher: string
  cover?: string
  hero?: string
  images: string[]
  genre: string
  mode: string
  description: string
  version?: string
  updatedAt?: number
  listing?: Listing
}

export function formatGameTitle(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ')
}

export function isInNetwork(rel: PublisherRelationship): boolean {
  if (rel.self || rel.isRoot) return true
  if (rel.muted || rel.overmuted) return false
  return rel.follows || rel.friendsCount > 0
}

export function isDeprioritized(rel: PublisherRelationship): boolean {
  return !rel.self && !rel.isRoot && (rel.muted || rel.overmuted)
}

export function coverStyle(seed: string): { from: string; to: string; accent: string; initials: string } {
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  const hue = (h >>> 0) % 360
  const hue2 = (hue + 38) % 360
  const accentHue = (hue + 140) % 360
  const parts = seed.split('/').pop()?.split(/[-_]+/).filter(Boolean) ?? []
  const initials =
    parts.length >= 2
      ? (parts[0][0] + parts[1][0]).toUpperCase()
      : (parts[0]?.slice(0, 2) ?? 'IG').toUpperCase()
  return {
    from: `hsl(${hue} 46% 24%)`,
    to: `hsl(${hue2} 54% 14%)`,
    accent: `hsl(${accentHue} 78% 72%)`,
    initials,
  }
}

function inferTags(listing: Listing): { genre: string; mode: string } {
  const hay = (listing.name + ' ' + (listing.title ?? '') + ' ' + listing.description).toLowerCase()
  const genre = /voxel|block|craft|classic|world|sandbox/.test(hay)
    ? 'Sandbox'
    : /hop|run|arcade|jump|race/.test(hay)
      ? 'Arcade'
      : 'Game'
  const mode = /multiplayer|p2p|friends|co-?op/.test(hay) ? 'Multiplayer' : 'v' + listing.version
  return { genre, mode }
}

// Merge bundled offline entries with live-discovered Haps listings into one unified store catalog,
// deduplicating by (author, packageName) and ranking trusted/in-network publishers first.
export function mergeStoreGames(
  bundled: StoreGame[],
  discovered: Listing[],
  shelfAuthor: string,
  relationship: (author: string) => PublisherRelationship,
): StoreGame[] {
  const byKey = new Map<string, StoreGame>()
  for (const game of bundled) {
    byKey.set(`${game.author}/${game.packageName}`, { ...game })
  }
  const extra: StoreGame[] = []
  for (const item of discovered) {
    const key = `${item.author}/${item.name}`
    const existing = byKey.get(key)
    if (existing) {
      // Keep bundled local art as offline-ready fallback while enriching with live Haps screenshots.
      byKey.set(key, {
        ...existing,
        images: item.images.length ? item.images : existing.images,
        version: existing.version ?? item.version,
        updatedAt: item.updatedAt,
      })
      continue
    }
    const { genre, mode } = inferTags(item)
    extra.push({
      key,
      packageName: item.name,
      name: item.title || formatGameTitle(item.name),
      url: './' + gameQuery({ author: item.author, name: item.name }),
      author: item.author,
      publisher: item.author === shelfAuthor ? 'Iris Games' : '',
      cover: item.icon ?? item.images[0],
      hero: item.images[0],
      images: item.images,
      genre,
      mode,
      description: item.description,
      version: item.version,
      updatedAt: item.updatedAt,
      listing: item,
    })
  }
  extra.sort((a, b) => {
    const ra = relationship(a.author)
    const rb = relationship(b.author)
    const rank = (r: PublisherRelationship, author: string) =>
      isDeprioritized(r) ? 3 : author === shelfAuthor || isInNetwork(r) ? 0 : 1
    return (
      rank(ra, a.author) - rank(rb, b.author) ||
      (b.updatedAt ?? 0) - (a.updatedAt ?? 0) ||
      a.name.localeCompare(b.name)
    )
  })
  return [...byKey.values(), ...extra]
}
