import type { Event } from 'nostr-tools/pure'
import {
  compareVersions,
  gameQuery,
  gameTarget,
  isVersion,
  type GameAddress,
} from './haps-address.ts'

export type Pointer = { version: string; id: string; cid: string; target: string }
export type Listing = GameAddress & {
  version: string
  title?: string
  description: string
  about?: string
  icon?: string
  images: string[]
  payload: string
  release: Pointer | Event
  updatedAt: number
}

// Match Haps content-addressed artwork rules: only SHA-256 blobs on known CDNs.
export function isListingImage(url: unknown): url is string {
  return (
    typeof url === 'string' &&
    /^https:\/\/(?:cdn\.zapstore\.dev|cdn\.iris\.to|upload\.iris\.to)\/[a-f0-9]{64}(?:\.(?:png|webp|jpg|jpeg))?$/.test(
      url,
    )
  )
}

export function formatGameTitle(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ')
}

function cleanText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
}

export function plainSummary(value: unknown, limit = 200): string {
  if (typeof value !== 'string') return ''
  const stripped = value
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/[*_`~>]+/g, '')
  return cleanText(stripped, limit)
}

function cleanMarkdown(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu, ' ')
    .trim()
    .slice(0, limit)
}

function singleTag(tags: string[][], key: string): string | undefined {
  const matches = tags.filter((t) => t[0] === key)
  return matches.length === 1 && typeof matches[0][1] === 'string' ? matches[0][1] : undefined
}

function listing(event: Event, version?: string): Listing | undefined {
  const head = JSON.parse(event.content)
  if (
    head?.schema !== 'haps.package-head.v1' ||
    !Array.isArray(head.releases) ||
    head.releases.length > 64 ||
    typeof head.payload !== 'string' ||
    !/^htree:\/\/nhash1[a-z0-9]{1,180}$/.test(head.payload) ||
    !event.tags.some((t) => t[0] === 'haps_head' && t[1] === '1')
  )
    return
  const name = event.tags.find((t) => t[0] === 'd')![1]
  const choices: Pointer[] = head.releases.filter(
    (r: Pointer) =>
      r?.target === gameTarget &&
      isVersion(r.version) &&
      (!version || r.version === version) &&
      typeof r.id === 'string' &&
      /^[a-f0-9]{64}$/.test(r.id) &&
      typeof r.cid === 'string' &&
      r.cid.length <= 132,
  )
  const release = choices.sort((a, b) => compareVersions(b.version, a.version))[0]
  if (!release) return
  const address = { author: event.pubkey, name, version: release.version }
  gameQuery(address)
  const rawTitle = singleTag(event.tags, 'name')
  const cleanedTitle = rawTitle && rawTitle !== name ? cleanText(rawTitle, 120) : ''
  const title = cleanedTitle || undefined
  const rawSummary = singleTag(event.tags, 'summary')
  const rawLongDescription = singleTag(event.tags, 'description')
  const rawHeadDescription = typeof head.description === 'string' ? head.description : ''
  const summary = plainSummary(rawSummary, 200)
  const description =
    summary || plainSummary(rawHeadDescription, 200) || plainSummary(rawLongDescription, 200)
  const about = cleanMarkdown(rawLongDescription ?? (rawHeadDescription || rawSummary), 4096) || undefined
  const rawIcon = singleTag(event.tags, 'icon')
  const icon = rawIcon && isListingImage(rawIcon) ? rawIcon : undefined
  const images = [
    ...new Set(event.tags.filter((t) => t[0] === 'image' && isListingImage(t[1])).map((t) => t[1])),
  ].slice(0, 8)
  return {
    ...address,
    title,
    description,
    about,
    icon,
    images,
    release,
    payload: head.payload,
    updatedAt: event.created_at,
  }
}

// Resolve replacements first so a removed game or a missing version cannot
// silently select an older listing on another relay.
export function selectGames(events: Event[], address?: GameAddress) {
  const latest = new Map<string, Event>()
  for (const event of events) {
    if (event.kind !== 32267 || event.content.length > 16384 || event.tags.length > 100) continue
    const names = event.tags.filter((tag) => tag[0] === 'd')
    const name = names[0]?.[1]
    if (
      names.length !== 1 ||
      !name ||
      (address && (event.pubkey !== address.author || name !== address.name))
    )
      continue
    const key = event.pubkey + '/' + name
    const old = latest.get(key)
    if (
      !old ||
      event.created_at > old.created_at ||
      (event.created_at === old.created_at && event.id < old.id)
    )
      latest.set(key, event)
  }
  const games: Listing[] = []
  for (const event of [...latest.values()].sort((a, b) => b.created_at - a.created_at)) {
    try {
      const row = listing(event, address?.version)
      if (row) games.push(row)
    } catch {
      /* An unrelated or malformed package cannot hide the rest. */
    }
    if (games.length >= 40) break
  }
  return games
}
