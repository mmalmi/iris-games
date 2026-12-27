import { encryptionMode, nhashDecode, nhashEncode } from '@hashtree/core'
import type { Event } from 'nostr-tools/pure'
import { parseSourceRepoUrl } from './game-source.ts'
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
  headId?: string
  title?: string
  description: string
  about?: string
  icon?: string
  images: string[]
  repository?: string
  payload: string
  release: Pointer | Event
  updatedAt: number
}

export function listingReleaseKey(listing: Pick<Listing, 'version' | 'payload' | 'release'>): string {
  return `${listing.version}:${listing.release.id}:${listing.payload}`
}

export function isNewerListing(candidate: Listing, current: Listing | undefined): boolean {
  if (!current) return true
  if (candidate.updatedAt !== current.updatedAt) return candidate.updatedAt > current.updatedAt
  const versionDiff = compareVersions(candidate.version, current.version)
  if (versionDiff !== 0) return versionDiff > 0
  if (candidate.headId && current.headId && candidate.headId !== current.headId) {
    return candidate.headId < current.headId
  }
  if (candidate.headId && !current.headId) {
    return (
      candidate.release.id !== current.release.id ||
      candidate.payload !== current.payload ||
      candidate.title !== current.title ||
      candidate.description !== current.description ||
      candidate.about !== current.about ||
      candidate.icon !== current.icon ||
      candidate.repository !== current.repository ||
      candidate.images.length !== current.images.length ||
      candidate.images.some((img, i) => img !== current.images[i])
    )
  }
  return false
}

export function isNewerPlayableRelease(candidate: Listing, current: Listing): boolean {
  if (!isNewerListing(candidate, current)) return false
  return (
    candidate.release.id !== current.release.id ||
    candidate.payload !== current.payload ||
    compareVersions(candidate.version, current.version) > 0
  )
}

export function mergeListings(
  existing: readonly Listing[],
  incoming: readonly Listing[],
  limit = 40,
): { listings: Listing[]; changed: boolean } {
  if (!incoming.length) return { listings: [...existing], changed: false }
  const byKey = new Map<string, Listing>()
  for (const item of existing) byKey.set(`${item.author}/${item.name}`, item)
  let changed = false
  for (const item of incoming) {
    const key = `${item.author}/${item.name}`
    const prev = byKey.get(key)
    if (isNewerListing(item, prev)) {
      byKey.set(key, item)
      changed = true
    }
  }
  if (!changed) return { listings: [...existing], changed: false }
  return {
    listings: [...byKey.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit),
    changed: true,
  }
}

// Keep signed references intact in the store and cache. No paths, named trees or endpoint hints.
export function isListingImage(url: unknown): url is string {
  if (typeof url !== 'string' || url.length > 140) return false
  if (url.startsWith('htree://nhash1')) {
    const hash = url.slice('htree://'.length)
    try {
      const cid = nhashDecode(hash)
      return !!cid.key && !encryptionMode(cid.key)?.startsWith('rnd-') && nhashEncode(cid) === hash
    } catch {
      return false
    }
  }
  return /^https:\/\/(?:cdn\.zapstore\.dev|cdn\.iris\.to|upload\.iris\.to)\/[a-f0-9]{64}(?:\.(?:png|webp|jpg|jpeg))?$/.test(url)
}

// For validated listing images, give imgproxy and social crawlers a fetchable Haps URL.
export function listingImageSource(url: string): string {
  return url.startsWith('htree://') ? 'https://appstore.iris.to/artwork/' + url.slice('htree://'.length) : url
}

export function formatGameTitle(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ')
}

const MINUTE_SECONDS = 60
const HOUR_SECONDS = 3600
const DAY_SECONDS = 86_400
const RELATIVE_MAX_DAYS = 14
const FUTURE_SKEW_SECONDS = 300

export function formatListingDate(unixSec: number, nowSec = Math.floor(Date.now() / 1000)): string {
  if (!Number.isFinite(unixSec) || unixSec <= 0) return ''
  const delta = nowSec - unixSec
  if (delta >= -FUTURE_SKEW_SECONDS && delta < MINUTE_SECONDS) return 'just now'
  if (delta >= MINUTE_SECONDS && delta < HOUR_SECONDS) return `${Math.floor(delta / MINUTE_SECONDS)}m ago`
  if (delta >= HOUR_SECONDS && delta < DAY_SECONDS) return `${Math.floor(delta / HOUR_SECONDS)}h ago`
  if (delta >= DAY_SECONDS && delta < DAY_SECONDS * RELATIVE_MAX_DAYS) {
    return `${Math.floor(delta / DAY_SECONDS)}d ago`
  }
  try {
    const date = new Date(unixSec * 1000)
    const nowDate = new Date(nowSec * 1000)
    return date.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      ...(date.getFullYear() === nowDate.getFullYear() ? {} : { year: 'numeric' }),
    })
  } catch {
    return ''
  }
}

export function formatListingUpdated(unixSec: number, nowSec = Math.floor(Date.now() / 1000)): string {
  const formatted = formatListingDate(unixSec, nowSec)
  return formatted ? `Updated ${formatted}` : ''
}

export function formatListingDateTime(unixSec: number): string {
  if (!Number.isFinite(unixSec) || unixSec <= 0) return ''
  try {
    return new Date(unixSec * 1000).toLocaleString(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    })
  } catch {
    return ''
  }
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

/** True when a kind-32267 replaceable event explicitly represents a null/deleted tombstone. */
export function isDeletedListingEvent(event: Event): boolean {
  if (event.kind !== 32267 || event.content.length > 16384 || event.tags.length > 100) return false
  const names = event.tags.filter((tag) => tag[0] === 'd')
  if (names.length !== 1 || !names[0][1]) return false
  if (event.tags.some((t) => t[0] === 'deleted' && t[1] !== '0' && t[1] !== 'false')) return true
  const trimmed = event.content.trim()
  if (!trimmed || trimmed === 'null' || trimmed === '{}') return true
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed === null) return true
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      if (rec.deleted === true) return true
      if (rec.schema === 'haps.package-head.v1' && Array.isArray(rec.releases) && rec.releases.length === 0) {
        return true
      }
    }
  } catch {
    return false
  }
  return false
}

function listing(event: Event, version?: string): Listing | undefined {
  if (isDeletedListingEvent(event)) return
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
  const repository = parseSourceRepoUrl(singleTag(event.tags, 'repository'))
  const images = [
    ...new Set(event.tags.filter((t) => t[0] === 'image' && isListingImage(t[1])).map((t) => t[1])),
  ].slice(0, 16)
  return {
    ...address,
    headId: event.id,
    title,
    description,
    about,
    icon,
    images,
    ...(repository ? { repository } : {}),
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
