import { playHash, playPath } from './haps-address.ts'
import type { Listing } from './haps.ts'
import type { PublisherRelationship } from './publisher-trust.ts'
import { usesPathRoutes } from './site-links.ts'

export type StoreSort = 'for-you' | 'hot' | 'latest' | 'played'

export const STORE_SORT_OPTIONS: readonly { id: StoreSort; label: string }[] = [
  { id: 'for-you', label: 'For you' },
  { id: 'hot', label: 'Hot' },
  { id: 'latest', label: 'Latest' },
  { id: 'played', label: 'Most played' },
]

export function parseStoreSort(value: unknown): StoreSort {
  return value === 'for-you' || value === 'hot' || value === 'latest' || value === 'played' ? value : 'for-you'
}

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
  about?: string
  repository?: string
  version?: string
  updatedAt?: number
  listing?: Listing
}

export type PlaytimeHint = {
  playSeconds: number
  sessions: number
  lastPlayedAt: number
}

export interface SortStoreGamesOptions {
  sort: StoreSort
  shelfAuthor: string
  relationship: (author: string) => PublisherRelationship
  playtimeFor?: (key: string) => PlaytimeHint | undefined
  personalScoreFor?: (key: string) => number | undefined
  likesFor?: (key: string) => number
  query?: string
  now?: number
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
  const mode = /multiplayer|p2p|friends|co-?op/.test(hay) ? 'Multiplayer' : ''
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
        about: item.about ?? existing.about,
        repository: item.repository ?? existing.repository,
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
      url: usesPathRoutes()
        ? playPath({ author: item.author, name: item.name })
        : './' + playHash({ author: item.author, name: item.name }),
      author: item.author,
      publisher: item.author === shelfAuthor ? 'Iris Games' : '',
      cover: item.icon ?? item.images[0],
      hero: item.images[0],
      images: item.images,
      genre,
      mode,
      description: item.description,
      about: item.about,
      ...(item.repository ? { repository: item.repository } : {}),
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

const DAY = 86_400
export const PUBLISHER_DIVERSITY_DECAY = 0.72
export const DUPLICATE_TITLE_FACTOR = 0.5
export const LIKE_SCORE_WEIGHT = 4.5
export const LIKE_SCORE_CAP = 18.0

export function popularityLift(weightedLikes: number): number {
  if (!Number.isFinite(weightedLikes) || weightedLikes <= 0) return 0
  return Math.min(LIKE_SCORE_CAP, Math.log2(1 + weightedLikes) * LIKE_SCORE_WEIGHT)
}

export function normalizeGameTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

// Start with the unfiltered, publisher-diversified Hot order. Grow the carousel
// slowly with the catalog and let every remaining title take a turn at discovery.
export function selectFeaturedGames<T extends Pick<StoreGame, 'name' | 'hero'>>(
  hot: readonly T[],
  now = Math.floor(Date.now() / 1_000),
): T[] {
  const titles = new Set<string>()
  const candidates = hot.filter((game) => {
    if (!game.hero) return false
    const title = normalizeGameTitle(game.name) || game.name
    if (titles.has(title)) return false
    titles.add(title)
    return true
  })
  if (candidates.length <= 2) return candidates
  const count = Math.min(5, Math.ceil(Math.sqrt(candidates.length)))
  const picks = candidates.slice(0, count - 1)
  const day = Math.floor(now / DAY)
  picks.push(candidates[picks.length + (day % (candidates.length - picks.length))])
  return picks
}

export function trustScore(rel: PublisherRelationship, isOfficial: boolean): number {
  if (isDeprioritized(rel)) return -8
  let score = 0
  if (rel.self || rel.follows) score = 3.0
  else if (rel.friendsCount > 0) score = 1.1 + Math.min(1.8, Math.log2(1 + rel.friendsCount) * 0.5)
  else if (rel.distance === 3) score = 0.45
  if (isOfficial) score = Math.max(score, 2.2)
  return score
}

export function hotScore(
  rel: PublisherRelationship,
  isOfficial: boolean,
  updatedAt: number,
  hasCover: boolean,
  now: number,
  weightedLikes = 0,
): number {
  const trust = trustScore(rel, isOfficial)
  const ageDays = updatedAt > 0 ? Math.max(0, (now - updatedAt) / DAY) : 30
  const freshness = updatedAt > 0 ? 1.6 * Math.pow(0.5, ageDays / 14) : 0.3
  const polish = hasCover ? 0.35 : 0
  const popularity = isDeprioritized(rel) ? 0 : popularityLift(weightedLikes)
  return trust * 0.6 + freshness + polish + popularity
}

function lexicalMatch(game: StoreGame, terms: readonly string[]): number {
  if (!terms.length) return 0
  const title = (game.name + ' ' + game.packageName.replaceAll('-', ' ')).toLowerCase()
  const tags = (game.genre + ' ' + game.mode).toLowerCase()
  const desc = (game.description + ' ' + (game.about ?? '')).toLowerCase()
  let hits = 0
  for (const term of terms) {
    if (title.includes(term)) hits += 1.0
    else if (tags.includes(term)) hits += 0.65
    else if (desc.includes(term)) hits += 0.35
  }
  return hits / terms.length
}

interface ScoredRow {
  game: StoreGame
  index: number
  score: number
  endorsement: number
  updatedAt: number
}

export interface DiversifiableRow<T> {
  item: T
  author: string
  title: string
  score: number
  endorsement?: number
  updatedAt: number
}

/**
 * Greedy publisher- and title-diversified ordering (shared with `native/src/social.rs`).
 * Continuous uncapped exponential decay (`0.72^count`) decays each publisher's unendorsed
 * baseline (`trust + freshness + polish`) while preserving verified in-graph like lift,
 * preventing any single publisher from flooding the catalog while letting genuinely liked
 * games surface together. Duplicate titles sink across the full score.
 */
export function diversifyRankedItems<T>(
  items: readonly DiversifiableRow<T>[],
  decay = PUBLISHER_DIVERSITY_DECAY,
  duplicateTitleFactor = DUPLICATE_TITLE_FACTOR,
): T[] {
  if (items.length <= 1) return items.map((r) => r.item)
  const uniqueAuthors = new Set<string>()
  const titleCounts = new Map<string, number>()
  const remaining = items.map((row, index) => {
    const normTitle = normalizeGameTitle(row.title)
    uniqueAuthors.add(row.author)
    if (normTitle) titleCounts.set(normTitle, (titleCounts.get(normTitle) ?? 0) + 1)
    return { ...row, normTitle, index }
  })
  remaining.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt || a.index - b.index)
  const multiAuthor = uniqueAuthors.size > 1
  const hasDuplicateTitles = [...titleCounts.values()].some((c) => c > 1)
  if (!multiAuthor && !hasDuplicateTitles) {
    return remaining.map((r) => r.item)
  }
  const shownAuthors = new Map<string, number>()
  const shownTitles = new Map<string, number>()
  const output: T[] = []
  while (remaining.length) {
    let bestIdx = 0
    let bestValue = -Infinity
    for (let i = 0; i < remaining.length; i++) {
      const row = remaining[i]
      const authorFactor = multiAuthor ? Math.pow(decay, shownAuthors.get(row.author) ?? 0) : 1
      const titleCount = row.normTitle ? (shownTitles.get(row.normTitle) ?? 0) : 0
      const titleFactor = titleCount > 0 ? Math.pow(duplicateTitleFactor, titleCount) : 1
      let value: number
      if (row.score >= 0) {
        const endorsement =
          row.endorsement !== undefined && Number.isFinite(row.endorsement) && row.endorsement > 0
            ? Math.min(row.score, row.endorsement)
            : 0
        const base = row.score - endorsement
        value = (base * authorFactor + endorsement) * titleFactor
      } else {
        value = row.score / (authorFactor * titleFactor)
      }
      if (value > bestValue) {
        bestValue = value
        bestIdx = i
      }
    }
    const [picked] = remaining.splice(bestIdx, 1)
    output.push(picked.item)
    shownAuthors.set(picked.author, (shownAuthors.get(picked.author) ?? 0) + 1)
    if (picked.normTitle) {
      shownTitles.set(picked.normTitle, (shownTitles.get(picked.normTitle) ?? 0) + 1)
    }
  }
  return output
}

/**
 * Rank store games according to the active sort tab:
 * - `for-you`: Web-of-Trust publisher graph + freshness + local Bayesian Ridge taste model
 *   trained on the player's gaming history (active playtime, sessions, saves, invites, searches).
 * - `hot`: Pure network trust & endorsement heat × freshness decay (no personal linear bias).
 * - `latest`: Newest releases first (muted/overmuted publishers still demoted).
 * - `played`: Most active playtime hours first, then sessions and recency.
 */
export function sortStoreGames(games: readonly StoreGame[], options: SortStoreGamesOptions): StoreGame[] {
  if (games.length <= 1) return [...games]
  const now = options.now ?? Math.floor(Date.now() / 1_000)
  const relCache = new Map<string, PublisherRelationship>()
  const relFor = (author: string) => {
    let rel = relCache.get(author)
    if (!rel) {
      rel = options.relationship(author)
      relCache.set(author, rel)
    }
    return rel
  }

  if (options.sort === 'latest') {
    return games
      .map((game, index) => ({ game, index, dep: isDeprioritized(relFor(game.author)) ? 1 : 0 }))
      .sort(
        (a, b) =>
          a.dep - b.dep ||
          (b.game.updatedAt ?? 0) - (a.game.updatedAt ?? 0) ||
          a.index - b.index,
      )
      .map((row) => row.game)
  }

  if (options.sort === 'played') {
    return games
      .map((game, index) => {
        const pt = options.playtimeFor?.(game.key)
        return {
          game,
          index,
          playSeconds: pt?.playSeconds ?? 0,
          sessions: pt?.sessions ?? 0,
          lastPlayedAt: pt?.lastPlayedAt ?? 0,
          dep: isDeprioritized(relFor(game.author)) ? 1 : 0,
        }
      })
      .sort(
        (a, b) =>
          b.playSeconds - a.playSeconds ||
          b.sessions - a.sessions ||
          b.lastPlayedAt - a.lastPlayedAt ||
          a.dep - b.dep ||
          a.index - b.index,
      )
      .map((row) => row.game)
  }

  const terms = (options.query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 8)

  const rows: ScoredRow[] = games.map((game, index) => {
    const rel = relFor(game.author)
    const isOfficial = game.author === options.shelfAuthor
    const trust = trustScore(rel, isOfficial)
    const updatedAt = game.updatedAt ?? 0
    const ageDays = updatedAt > 0 ? Math.max(0, (now - updatedAt) / DAY) : 30
    const lexical = lexicalMatch(game, terms)
    const weightedLikes = options.likesFor?.(game.key) ?? 0

    if (options.sort === 'hot') {
      const endorsement = isDeprioritized(rel) ? 0 : popularityLift(weightedLikes)
      const score =
        hotScore(rel, isOfficial, updatedAt, Boolean(game.cover || game.images.length), now, weightedLikes) +
        lexical * 6
      return { game, index, score, endorsement, updatedAt }
    }

    // `for-you`: Web-of-Trust + freshness + in-graph popularity + local Bayesian Ridge gaming-history lift.
    const freshness = updatedAt > 0 ? 1.6 * Math.pow(0.5, ageDays / 21) : 0.3
    const popularity = isDeprioritized(rel) ? 0 : popularityLift(weightedLikes) * 0.85
    let personal = 0
    if (!isDeprioritized(rel) && options.personalScoreFor) {
      const raw = options.personalScoreFor(game.key)
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) personal = Math.min(1, raw)
    }
    const score = trust * 0.8 + freshness + popularity + personal * 7.5 + lexical * 8
    return { game, index, score, endorsement: popularity, updatedAt }
  })

  // Apply continuous publisher and duplicate-title diversity so no single publisher or
  // cloned title can dominate the catalog.
  return diversifyRankedItems(
    rows.map((r) => ({
      item: r.game,
      author: r.game.author,
      title: r.game.name,
      score: r.score,
      endorsement: r.endorsement,
      updatedAt: r.updatedAt,
    })),
  )
}
