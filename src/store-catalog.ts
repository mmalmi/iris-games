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
  genre: string
  mode: string
  description: string
  version?: string
  updatedAt?: number
  featured: boolean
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
  const hay = (listing.name + ' ' + listing.description).toLowerCase()
  const genre = /voxel|block|craft|classic|world|sandbox/.test(hay)
    ? 'Sandbox'
    : /hop|run|arcade|jump|race/.test(hay)
      ? 'Arcade'
      : 'Haps'
  const mode = /multiplayer|p2p|friends|co-?op/.test(hay) ? 'Multiplayer' : 'v' + listing.version
  return { genre, mode }
}

// Merge featured shelf items with live-discovered Haps packages, deduplicating by
// (author, packageName) and ranking in-network publishers first (like Haps catalog-web).
export function mergeStoreGames(
  featured: StoreGame[],
  discovered: Listing[],
  shelfAuthor: string,
  relationship: (author: string) => PublisherRelationship,
): StoreGame[] {
  const featuredKeys = new Set(featured.map((g) => `${g.author}/${g.packageName}`))
  const community: StoreGame[] = []
  for (const item of discovered) {
    const key = `${item.author}/${item.name}`
    if (featuredKeys.has(key)) continue
    const { genre, mode } = inferTags(item)
    community.push({
      key,
      packageName: item.name,
      name: formatGameTitle(item.name),
      url: './' + gameQuery({ author: item.author, name: item.name }),
      author: item.author,
      publisher: item.author === shelfAuthor ? 'Iris Games' : '',
      genre,
      mode,
      description: item.description,
      version: item.version,
      updatedAt: item.updatedAt,
      featured: false,
      listing: item,
    })
  }
  community.sort((a, b) => {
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
  return [...featured, ...community]
}
