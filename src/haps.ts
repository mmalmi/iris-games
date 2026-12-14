import { verifyEvent, type Event } from 'nostr-tools/pure'
import type { Filter } from 'nostr-tools/filter'
import {
  gameQuery,
  gameTarget,
  isVersion,
  compareVersions,
  manifestHash,
  manifestCid,
  type GameAddress,
} from './haps-address.ts'
import {
  hapsPayloadReader,
  readHapsFiles,
  readHapsJson,
  readHapsManifest,
  type LoadProgress,
} from './haps-files.ts'
export type { LoadProgress }
import { remoteBlock } from './pack.ts'
import {
  P2P_NOSTR_SOURCE_ID,
  queryPublicNostr,
  seedPublicEventToP2P,
  subscribePublicNostr,
} from './nostr-bus.ts'

// A 512 MiB game takes over seven minutes at 10 Mbit/s. Individual
// requests still have short deadlines and the player can cancel at any time.
export const GAME_DOWNLOAD_MS = 10 * 60 * 1000

type Pointer = { version: string; id: string; cid: string; target: string }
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

// A lookup is always initiated by the player. Ignore relay hints and URLs in
// third-party events, including any r tags meant for external clients.
async function lookup(signal: AbortSignal, filter: Filter) {
  signal.throwIfAborted()
  let budget = 240
  const { events } = await queryPublicNostr([filter], {
    signal,
    timeoutMs: 4500,
    maxEvents: 120,
    includeIndex: true,
    includeP2P: true,
    beforeVerify(event) {
      return (
        --budget >= 0 &&
        typeof event.content === 'string' &&
        event.content.length <= 16384 &&
        Array.isArray(event.tags) &&
        event.tags.length <= 100
      )
    },
  })
  signal.throwIfAborted()
  return events
}

export async function discoverGames(signal: AbortSignal, address?: GameAddress) {
  if (address?.nhash) throw Error('Resolve a hash directly.')
  const events = await lookup(signal, {
    kinds: [32267],
    ...(address
      ? { authors: [address.author], '#d': [address.name], limit: 1 }
      : { '#t': ['iris-game'], limit: 40 }),
  })
  const matches = selectGames(events, address)
  // Seed verified public listings into the P2P feed when idle so peers without relays can discover them.
  if (!address && matches.length) {
    const matchedKeys = new Set(matches.map((m) => m.author + '/' + m.name))
    for (const ev of events) {
      const name = ev.tags.find((t) => t[0] === 'd')?.[1]
      if (name && matchedKeys.has(ev.pubkey + '/' + name)) seedPublicEventToP2P(ev)
    }
  }
  if (matches.length || !address?.version) return matches

  // Package heads retain a bounded set of recent releases. An older version
  // can still be found by its exact release event, using the same catalog.
  const { author, name, version } = address
  const head = selectGames(events, { author, name })[0]
  if (!head) return []
  const tag = 'haps/release/' + name + '/' + version + '/' + gameTarget
  const releases = await lookup(signal, { kinds: [30078], authors: [author], '#d': [tag], limit: 1 })
  const release = releases
    .filter(
      (e) => e.kind === 30078 && e.pubkey === author && e.tags.some((t) => t[0] === 'd' && t[1] === tag),
    )
    .sort((a, b) => b.created_at - a.created_at)[0]
  return release ? [{ ...head, version, release }] : []
}

export async function discoverAuthorGames(signal: AbortSignal, author: string) {
  const events = await lookup(signal, {
    kinds: [32267],
    authors: [author],
    '#t': ['iris-game'],
    limit: 40,
  })
  return selectGames(events).filter((item) => item.author === author)
}

/**
 * Watch for newly discovered public game listings arriving over P2P nostr-pubsub
 * without opening duplicate relay subscriptions.
 */
export function subscribePeerGames(onListings: (listings: Listing[]) => void): { close: () => void } {
  const seen = new Map<string, Event>()
  let budget = 240
  return subscribePublicNostr(
    [{ kinds: [32267], '#t': ['iris-game'], limit: 40 }],
    {
      onEvent(event) {
        if (seen.has(event.id) || seen.size >= 120) return
        seen.set(event.id, event)
        const listings = selectGames([...seen.values()])
        if (listings.length) onListings(listings)
      },
    },
    {
      relays: [],
      includeIndex: false,
      includeP2P: true,
      beforeVerify(event) {
        return (
          --budget >= 0 &&
          event.kind === 32267 &&
          typeof event.content === 'string' &&
          event.content.length <= 16384 &&
          Array.isArray(event.tags) &&
          event.tags.length <= 100
        )
      },
    },
  )
}
export { P2P_NOSTR_SOURCE_ID }

export async function downloadGame(
  game: Listing,
  signal: AbortSignal,
  onProgress?: (progress: LoadProgress) => void,
) {
  onProgress?.({ phase: 'discover' })
  const read = hapsPayloadReader(game.payload, remoteBlock, signal)
  const event =
    'cid' in game.release ? ((await readHapsJson(game.release.cid, read, signal)) as Event) : game.release
  const data = JSON.parse(event.content)
  if (
    event.kind !== 30078 ||
    event.id !== game.release.id ||
    !verifyEvent(event) ||
    event.pubkey !== game.author ||
    data.package?.name !== game.name ||
    data.package?.version !== game.version ||
    data.package?.target !== gameTarget
  )
    throw Error('Game and listing differ.')
  const files = await readHapsFiles(event, read, signal, onProgress)
  const nhash = manifestHash(data.manifest)
  remember(nhash, game.payload)
  return { files, nhash }
}

// A Haps catalog can contain many games. Keep the last working transport
// in this tab, but always check every byte against the requested manifest.
const recent = 'iris-games.catalog'
function remember(nhash: string, payload: string) {
  try {
    sessionStorage.setItem(recent, JSON.stringify({ nhash, payload }))
  } catch {
    /* Optional cache. */
  }
}

export async function downloadNhash(
  nhash: string,
  signal: AbortSignal,
  onProgress?: (progress: LoadProgress) => void,
) {
  onProgress?.({ phase: 'discover' })
  const manifest = manifestCid(nhash)
  try {
    const last = JSON.parse(sessionStorage.getItem(recent) || 'null')
    if (last?.nhash === nhash) {
      return await readHapsManifest(
        manifest,
        hapsPayloadReader(last.payload, remoteBlock, signal),
        signal,
        onProgress,
      )
    }
  } catch {
    signal.throwIfAborted()
  }
  return await readHapsManifest(manifest, remoteBlock, signal, onProgress)
}

export async function downloadPin(
  address: GameAddress,
  signal: AbortSignal,
  onProgress?: (progress: LoadProgress) => void,
) {
  if (!address.nhash || address.version) throw Error('Missing game hash.')
  onProgress?.({ phase: 'discover' })
  const manifest = manifestCid(address.nhash)
  const fromCatalog = (payload: string, abort: AbortSignal) =>
    readHapsManifest(manifest, hapsPayloadReader(payload, remoteBlock, abort), abort, onProgress)
  try {
    const last = JSON.parse(sessionStorage.getItem(recent) || 'null')
    if (last?.nhash === address.nhash) return await fromCatalog(last.payload, signal)
  } catch {
    signal.throwIfAborted()
  }
  try {
    return await readHapsManifest(
      manifest,
      (hash, limit, request, progress) =>
        remoteBlock(hash, limit, AbortSignal.any([request, AbortSignal.timeout(6000)]), progress),
      signal,
      onProgress,
    )
  } catch {
    signal.throwIfAborted()
  }
  // Some publishers mirror only the outer directory. Resolve its location
  // once and read the SAME manifest, even if a newer game is now available.
  const [listing] = await discoverGames(signal, { author: address.author, name: address.name })
  if (!listing) throw Error('Missing game catalog.')
  const files = await fromCatalog(listing.payload, signal)
  remember(address.nhash, listing.payload)
  return files
}
