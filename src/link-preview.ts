import { fromHex, hashEquals, sha256, toHex, type CID, type Hash, type Store } from '@hashtree/core'
import { HashtreeNostrEventReader } from '@hashtree/nostr-pubsub'
import type { Filter } from 'nostr-tools/filter'
import { npubEncode } from 'nostr-tools/nip19'
import { verifyEvent, type Event } from 'nostr-tools/pure'
import {
  listingPath,
  parsePathRoute,
  playPath,
  profilePath,
  type ParsedPathRoute,
} from './haps-address.ts'
import { formatGameTitle, isListingImage, selectGames, type Listing } from './haps-listing.ts'
import {
  PUBLIC_SOCIAL_ROOT,
  explicitPublisherName,
  isHexPubkey,
  parseProfileEvent,
  sanitizePictureUrl,
  type PublisherProfile,
} from './publisher-trust.ts'
import { directoryRelays } from './relays.ts'
import {
  GAMES_ORIGIN,
  INDEX_ROBOTS,
  NOINDEX_ROBOTS,
  STORE_DESCRIPTION,
  STORE_TITLE,
  STORE_URL,
} from './seo.ts'
import { shelf } from './shelf.ts'

export const DEFAULT_OG_IMAGE = `${GAMES_ORIGIN}/og-image.png`
export const DEFAULT_OG_IMAGE_ALT = 'Iris Games — Play, hang out, and stream games with friends in your browser'
export const HASHTREE_INDEX_ARCHIVE_AUTHOR =
  '2431b9cfad1ed9d0e5fb6204931784fab5eb7e77110e29c07a243e772cd34041'
export const HASHTREE_INDEX_NAME = 'nostr-event-index'
export const HASHTREE_CDN_ORIGIN = 'https://cdn.iris.to'
export const SOCIAL_GRAPH_ALLOWLIST_URL = 'https://graph-api.iris.to/allowlist?maxDistance=2'

const IMGPROXY_URL = 'https://imgproxy.iris.to'
const IMGPROXY_KEY_HEX = 'f66233cb160ea07078ff28099bfa3e3e654bc10aa4a745e12176c433d79b8996'
const IMGPROXY_SALT_HEX = '5e608e60945dcd2a787e8465d76ba34149894765061d39287609fb9d776caa0c'

const INDEX_ROOT_TTL_MS = 60_000
const ALLOWLIST_TTL_MS = 10 * 60_000
const MAX_ALLOWLIST_BYTES = 6 * 1024 * 1024
const MAX_INDEX_BLOCKS = 32
const MAX_INDEX_BYTES = 2 * 1024 * 1024
const MAX_BLOCK_BYTES = 512 * 1024
const MAX_EVENT_CONTENT_BYTES = 16_384
const MAX_EVENT_TAGS = 100
const DEFAULT_INDEX_TIMEOUT_MS = 1500
const DEFAULT_RELAY_TIMEOUT_MS = 1600
const RELAY_GRACE_MS = 200
const ALLOWLIST_TIMEOUT_MS = 1200

const CACHE_ORIGIN = 'https://games.iris.to/__preview-cache'

const BOT_UA_RE =
  /bot|crawl|spider|slurp|facebookexternalhit|facebot|twitterbot|discordbot|telegrambot|slackbot|whatsapp|signal|linkedinbot|embedly|vkshare|pinterest|applebot|googlebot|bingbot|duckduckbot|yandex|baiduspider|mastodon|misskey|pleroma|nostr|curl|wget|httpie|undici|node-fetch|python-requests|go-http-client|cfnetwork|preview|unfurl|meta-externalagent|oai-searchbot|claudebot|gptbot/i

export type PreviewRoute = ParsedPathRoute

export interface PreviewMeta {
  title: string
  description: string
  canonical: string
  ogUrl: string
  ogType: 'website' | 'profile'
  robots: string
  image: string
  imageAlt: string
  twitterCard: 'summary_large_image' | 'summary'
  isDefaultImage: boolean
  status: number
  cacheMaxAge: number
}

export interface PreviewCache {
  match(request: Request | string): Promise<Response | undefined>
  put(request: Request | string, response: Response): Promise<void>
}

export interface PreviewDeps {
  fetch?: typeof globalThis.fetch
  cache?: PreviewCache
  waitUntil?: (promise: Promise<unknown>) => void
  now?: () => number
  relays?: readonly string[]
  cdnOrigin?: string
  allowlistUrl?: string
  indexTimeoutMs?: number
  relayTimeoutMs?: number
  queryIndex?: (filters: readonly Filter[], signal: AbortSignal) => Promise<Event[]>
  queryRelays?: (filters: readonly Filter[], signal: AbortSignal) => Promise<Event[]>
  isAllowedAuthor?: (pubkey: string, signal: AbortSignal) => Promise<boolean>
  signImage?: (src: string, options: { width: number; height?: number; square?: boolean }) => Promise<string>
}

const textEncoder = new TextEncoder()
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

let cachedImgProxyKey: Promise<CryptoKey> | undefined
let cachedImgProxySalt: Uint8Array<ArrayBuffer> | undefined

let cachedIndexRoot: { cid: CID; expiresAt: number } | null = null
let cachedAllowlist: { text: string; expiresAt: number } | null = null
let inflightAllowlist: Promise<string | null> | null = null

export function resetPreviewCachesForTests(): void {
  cachedIndexRoot = null
  cachedAllowlist = null
  inflightAllowlist = null
}

function cleanSingleLine(value: string, limit: number): string {
  return Array.from(
    value
      .replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
    .slice(0, limit)
    .join('')
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(hex.length >> 1))
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

function urlSafeBase64(bytes: Uint8Array): string {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!
    out +=
      BASE64URL_ALPHABET[(n >> 18) & 63]! +
      BASE64URL_ALPHABET[(n >> 12) & 63]! +
      BASE64URL_ALPHABET[(n >> 6) & 63]! +
      BASE64URL_ALPHABET[n & 63]!
  }
  if (i < bytes.length) {
    const b0 = bytes[i]!
    if (i + 1 < bytes.length) {
      const b1 = bytes[i + 1]!
      out +=
        BASE64URL_ALPHABET[b0 >> 2]! +
        BASE64URL_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)]! +
        BASE64URL_ALPHABET[(b1 & 15) << 2]!
    } else {
      out += BASE64URL_ALPHABET[b0 >> 2]! + BASE64URL_ALPHABET[(b0 & 3) << 4]!
    }
  }
  return out
}

export async function signImgProxyUrl(
  rawUrl: string,
  options: { width: number; height?: number; square?: boolean },
): Promise<string> {
  const safe = sanitizePictureUrl(rawUrl)
  if (!safe) return ''
  let parsed: URL
  try {
    parsed = new URL(safe)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'https:') return ''
  if (parsed.origin === IMGPROXY_URL) return safe

  const width = Math.max(1, Math.min(1600, Math.round(options.width)))
  const height = options.height ? Math.max(1, Math.min(1600, Math.round(options.height))) : 0
  const resize = options.square && height > 0 ? `rs:fill:${width}:${height}` : `rs:fit:${width}:${height}`
  const path = `/${resize}/${urlSafeBase64(textEncoder.encode(safe))}`

  try {
    if (!cachedImgProxySalt) cachedImgProxySalt = hexToBytes(IMGPROXY_SALT_HEX)
    if (!cachedImgProxyKey) {
      cachedImgProxyKey = crypto.subtle
        .importKey('raw', hexToBytes(IMGPROXY_KEY_HEX), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
        .catch((err) => {
          cachedImgProxyKey = undefined
          throw err
        })
    }
    const pathBytes = textEncoder.encode(path)
    const payload = new Uint8Array(new ArrayBuffer(cachedImgProxySalt.length + pathBytes.length))
    payload.set(cachedImgProxySalt, 0)
    payload.set(pathBytes, cachedImgProxySalt.length)
    const key = await cachedImgProxyKey
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, payload))
    return `${IMGPROXY_URL}/${urlSafeBase64(sig)}${path}`
  } catch {
    return ''
  }
}

export function parsePreviewRequest(url: URL): PreviewRoute | null {
  return parsePathRoute(url.pathname, url.search)
}

export function isInteractiveBrowserNavigation(headers: Headers): boolean {
  const mode = headers.get('sec-fetch-mode')?.toLowerCase()
  if (mode !== 'navigate') return false
  const ua = headers.get('user-agent') ?? ''
  if (!ua || BOT_UA_RE.test(ua)) return false
  return true
}

export function previewCacheKey(url: URL, route: PreviewRoute): string {
  if (route.kind === 'profile') {
    return `${url.origin}${profilePath({ author: route.author })}`
  }
  if (route.kind === 'listing') {
    return `${url.origin}${listingPath({ author: route.author, name: route.name })}`
  }
  if (route.kind === 'play') {
    const version = route.version ? `?version=${encodeURIComponent(route.version)}` : ''
    return `${url.origin}${playPath({ author: route.author, name: route.name })}${version}`
  }
  return `${url.origin}/__invalid`
}

export function buildDefaultPreviewMeta(options?: {
  status?: number
  robots?: string
  canonical?: string
  ogUrl?: string
  title?: string
  cacheMaxAge?: number
}): PreviewMeta {
  return {
    title: options?.title ?? STORE_TITLE,
    description: STORE_DESCRIPTION,
    canonical: options?.canonical ?? STORE_URL,
    ogUrl: options?.ogUrl ?? STORE_URL,
    ogType: 'website',
    robots: options?.robots ?? NOINDEX_ROBOTS,
    image: DEFAULT_OG_IMAGE,
    imageAlt: DEFAULT_OG_IMAGE_ALT,
    twitterCard: 'summary_large_image',
    isDefaultImage: true,
    status: options?.status ?? 200,
    cacheMaxAge: options?.cacheMaxAge ?? 120,
  }
}

export async function buildGamePreviewMeta(input: {
  author: string
  name: string
  isPlay: boolean
  listing: Listing | undefined
  publisherProfile?: PublisherProfile | null
  allowed: boolean
  signImage?: PreviewDeps['signImage']
}): Promise<PreviewMeta> {
  if (!input.allowed || !input.listing) {
    return buildDefaultPreviewMeta({ robots: NOINDEX_ROBOTS, cacheMaxAge: 120 })
  }
  const listingCanonical = GAMES_ORIGIN + listingPath({ author: input.author, name: input.name })
  const ogUrl = input.isPlay
    ? GAMES_ORIGIN + playPath({ author: input.author, name: input.name })
    : listingCanonical
  const gameTitle = cleanSingleLine(input.listing.title || formatGameTitle(input.name), 96) || formatGameTitle(input.name)
  const publisher = explicitPublisherName(
    input.publisherProfile,
    input.author === shelf.author ? 'Iris Games' : '',
  )
  const fallbackDesc = publisher
    ? `Play ${gameTitle} by ${publisher} right in your browser on Iris Games.`
    : `Play ${gameTitle} right in your browser on Iris Games.`
  const description = cleanSingleLine(input.listing.description || fallbackDesc, 200) || fallbackDesc

  const signer = input.signImage ?? signImgProxyUrl
  const hero = input.listing.images.find((url) => isListingImage(url))
  const icon = input.listing.icon && isListingImage(input.listing.icon) ? input.listing.icon : undefined

  let image = DEFAULT_OG_IMAGE
  let twitterCard: 'summary_large_image' | 'summary' = 'summary_large_image'
  let isDefaultImage = true

  if (hero) {
    const proxied = await signer(hero, { width: 1200 }).catch(() => '')
    image = proxied || hero
    twitterCard = 'summary_large_image'
    isDefaultImage = false
  } else if (icon) {
    const proxied = await signer(icon, { width: 512, height: 512, square: true }).catch(() => '')
    image = proxied || icon
    twitterCard = 'summary'
    isDefaultImage = false
  }

  return {
    title: `${gameTitle} · Iris Games`,
    description,
    canonical: listingCanonical,
    ogUrl,
    ogType: 'website',
    robots: input.isPlay ? NOINDEX_ROBOTS : INDEX_ROBOTS,
    image,
    imageAlt: isDefaultImage ? DEFAULT_OG_IMAGE_ALT : `${gameTitle} on Iris Games`,
    twitterCard,
    isDefaultImage,
    status: 200,
    cacheMaxAge: 300,
  }
}

export async function buildProfilePreviewMeta(input: {
  author: string
  profile: PublisherProfile | null | undefined
  gamesCount: number
  allowed: boolean
  signImage?: PreviewDeps['signImage']
}): Promise<PreviewMeta> {
  if (!input.allowed || (!input.profile && input.gamesCount <= 0)) {
    return buildDefaultPreviewMeta({ robots: NOINDEX_ROBOTS, cacheMaxAge: 120 })
  }
  const canonical = GAMES_ORIGIN + profilePath({ author: input.author })
  const displayName =
    explicitPublisherName(input.profile, input.author === shelf.author ? 'Iris Games' : '') ||
    `${npubEncode(input.author).slice(0, 12)}…`
  const fallbackDesc =
    input.gamesCount > 0
      ? `Play ${input.gamesCount} ${input.gamesCount === 1 ? 'game' : 'games'} by ${displayName} on Iris Games.`
      : `${displayName} on Iris Games.`
  const description = cleanSingleLine(input.profile?.about || fallbackDesc, 200) || fallbackDesc

  const signer = input.signImage ?? signImgProxyUrl
  const picture = input.profile?.picture ? sanitizePictureUrl(input.profile.picture) : ''
  let image = DEFAULT_OG_IMAGE
  let twitterCard: 'summary_large_image' | 'summary' = 'summary_large_image'
  let isDefaultImage = true

  if (picture) {
    const proxied = await signer(picture, { width: 512, height: 512, square: true }).catch(() => '')
    if (proxied) {
      image = proxied
      twitterCard = 'summary'
      isDefaultImage = false
    } else if (isListingImage(picture)) {
      image = picture
      twitterCard = 'summary'
      isDefaultImage = false
    }
  }

  return {
    title: `${displayName} · Iris Games`,
    description,
    canonical,
    ogUrl: canonical,
    ogType: 'profile',
    robots: INDEX_ROBOTS,
    image,
    imageAlt: isDefaultImage ? DEFAULT_OG_IMAGE_ALT : `${displayName} on Iris Games`,
    twitterCard,
    isDefaultImage,
    status: 200,
    cacheMaxAge: 300,
  }
}

function isSafeCandidateEvent(raw: unknown, nowSec: number): raw is Event {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const ev = raw as Record<string, unknown>
  if (ev.kind !== 0 && ev.kind !== 32267) return false
  if (!isHexPubkey(ev.id) || !isHexPubkey(ev.pubkey)) return false
  if (typeof ev.sig !== 'string' || !/^[0-9a-f]{128}$/.test(ev.sig)) return false
  if (typeof ev.content !== 'string' || ev.content.length > MAX_EVENT_CONTENT_BYTES) return false
  if (!Number.isSafeInteger(ev.created_at) || (ev.created_at as number) < 0 || (ev.created_at as number) > nowSec + 300) {
    return false
  }
  if (!Array.isArray(ev.tags) || ev.tags.length > MAX_EVENT_TAGS) return false
  for (const tag of ev.tags) {
    if (!Array.isArray(tag) || tag.length > 16) return false
    for (const item of tag) {
      if (typeof item !== 'string' || item.length > 2048) return false
    }
  }
  return true
}

function parseCidString(raw: unknown): CID | null {
  if (typeof raw !== 'string') return null
  if (!/^[0-9a-f]{64}(?::[0-9a-f]{64})?$/.test(raw)) return null
  const [hashHex, keyHex] = raw.split(':')
  return {
    hash: fromHex(hashHex!),
    ...(keyHex ? { key: fromHex(keyHex) } : {}),
  }
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  if (!response.ok) return null
  const contentLen = Number(response.headers.get('content-length') || '0')
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    await response.body?.cancel().catch(() => {})
    return null
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer())
    return buf.byteLength <= maxBytes ? buf : null
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

async function resolveIndexRootCid(deps: PreviewDeps, signal: AbortSignal): Promise<CID | null> {
  const now = (deps.now ?? Date.now)()
  if (cachedIndexRoot && cachedIndexRoot.expiresAt > now) {
    return cachedIndexRoot.cid
  }
  const cacheUrl = `${CACHE_ORIGIN}/index-root`
  if (deps.cache) {
    try {
      const hit = await deps.cache.match(cacheUrl)
      if (hit?.ok) {
        const json = (await hit.json()) as { cid?: unknown }
        const cid = parseCidString(json?.cid)
        if (cid) {
          cachedIndexRoot = { cid, expiresAt: now + INDEX_ROOT_TTL_MS }
          return cid
        }
      }
    } catch {
      /* Cache read is best-effort. */
    }
  }

  const fetchImpl = deps.fetch ?? globalThis.fetch
  const cdn = (deps.cdnOrigin ?? HASHTREE_CDN_ORIGIN).replace(/\/+$/, '')
  const resolveUrl = `${cdn}/api/nostr/resolve/${HASHTREE_INDEX_ARCHIVE_AUTHOR}/${HASHTREE_INDEX_NAME}`
  try {
    const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(900)])
    const res = await fetchImpl(resolveUrl, { signal: reqSignal })
    if (!res.ok) return null
    const json = (await res.json()) as { cid?: unknown }
    const cid = parseCidString(json?.cid)
    if (!cid) return null
    cachedIndexRoot = { cid, expiresAt: now + INDEX_ROOT_TTL_MS }
    if (deps.cache) {
      const cacheRes = new Response(JSON.stringify({ cid: `${toHex(cid.hash)}${cid.key ? ':' + toHex(cid.key) : ''}` }), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=60',
        },
      })
      const putPromise = deps.cache.put(cacheUrl, cacheRes).catch(() => {})
      deps.waitUntil?.(putPromise)
    }
    return cid
  } catch {
    return null
  }
}

function createHttpBlockStore(deps: PreviewDeps, signal: AbortSignal): Store {
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const cdn = (deps.cdnOrigin ?? HASHTREE_CDN_ORIGIN).replace(/\/+$/, '')
  let blocksLeft = MAX_INDEX_BLOCKS
  let bytesLeft = MAX_INDEX_BYTES
  const inflight = new Map<string, Promise<Uint8Array | null>>()

  return {
    async get(hash: Hash): Promise<Uint8Array | null> {
      if (signal.aborted) return null
      const hex = toHex(hash)
      let pending = inflight.get(hex)
      if (pending) return pending
      if (--blocksLeft < 0 || bytesLeft <= 0) return null

      pending = (async () => {
        const cacheUrl = `${CACHE_ORIGIN}/block/${hex}`
        if (deps.cache) {
          try {
            const hit = await deps.cache.match(cacheUrl)
            if (hit?.ok) {
              const bytes = await readBoundedBytes(hit, Math.min(MAX_BLOCK_BYTES, bytesLeft))
              if (bytes && hashEquals(await sha256(bytes), hash)) {
                bytesLeft = Math.max(0, bytesLeft - bytes.byteLength)
                return bytes
              }
            }
          } catch {
            /* Cache read is best-effort. */
          }
        }
        try {
          const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(900)])
          const res = await fetchImpl(`${cdn}/${hex}`, { signal: reqSignal })
          const bytes = await readBoundedBytes(res, Math.min(MAX_BLOCK_BYTES, bytesLeft))
          if (!bytes || bytes.byteLength === 0) return null
          if (!hashEquals(await sha256(bytes), hash)) return null
          bytesLeft = Math.max(0, bytesLeft - bytes.byteLength)
          if (deps.cache) {
            const copy = new Uint8Array(bytes.byteLength)
            copy.set(bytes)
            const cacheRes = new Response(copy, {
              headers: {
                'Content-Type': 'application/octet-stream',
                'Cache-Control': 'public, max-age=31536000, immutable',
              },
            })
            const putPromise = deps.cache.put(cacheUrl, cacheRes).catch(() => {})
            deps.waitUntil?.(putPromise)
          }
          return bytes
        } catch {
          return null
        }
      })()

      inflight.set(hex, pending)
      return pending
    },
    async has(): Promise<boolean> {
      return false
    },
    async put(): Promise<boolean> {
      return false
    },
    async delete(): Promise<boolean> {
      return false
    },
  }
}

export async function queryHashtreeNostrIndex(
  filters: readonly Filter[],
  deps: PreviewDeps,
  signal: AbortSignal,
): Promise<Event[]> {
  if (!filters.length || signal.aborted) return []
  const root = await resolveIndexRootCid(deps, signal)
  if (!root || signal.aborted) return []
  const store = createHttpBlockStore(deps, signal)
  const reader = new HashtreeNostrEventReader({
    sourceId: 'preview-hashtree-index',
    roots: [{ partitionId: `${HASHTREE_INDEX_ARCHIVE_AUTHOR}/${HASHTREE_INDEX_NAME}`, root }],
    store,
    maxConcurrentPartitions: 1,
  })
  try {
    const report = await reader.query([...filters], { signal, limit: 24 })
    const nowSec = Math.floor((deps.now ?? Date.now)() / 1000)
    const events: Event[] = []
    for (const item of report.events) {
      const candidate = (item && typeof item === 'object' && 'event' in item ? item.event : item) as unknown
      if (isSafeCandidateEvent(candidate, nowSec)) {
        events.push(candidate)
      }
    }
    return events
  } catch {
    return []
  }
}

async function loadAllowlistText(deps: PreviewDeps, signal: AbortSignal): Promise<string | null> {
  const now = (deps.now ?? Date.now)()
  if (cachedAllowlist && cachedAllowlist.expiresAt > now) {
    return cachedAllowlist.text
  }
  if (inflightAllowlist) return inflightAllowlist

  const fetchImpl = deps.fetch ?? globalThis.fetch
  const cacheUrl = `${CACHE_ORIGIN}/social-allowlist-d2`
  const allowlistUrl = deps.allowlistUrl ?? SOCIAL_GRAPH_ALLOWLIST_URL

  const task = (async () => {
    if (deps.cache) {
      try {
        const hit = await deps.cache.match(cacheUrl)
        if (hit?.ok) {
          const bytes = await readBoundedBytes(hit, MAX_ALLOWLIST_BYTES)
          if (bytes) {
            const text = `\n${new TextDecoder().decode(bytes).toLowerCase()}\n`
            cachedAllowlist = { text, expiresAt: now + ALLOWLIST_TTL_MS }
            return text
          }
        }
      } catch {
        /* Best-effort cache read. */
      }
    }
    try {
      const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(ALLOWLIST_TIMEOUT_MS)])
      const res = await fetchImpl(allowlistUrl, { signal: reqSignal })
      const bytes = await readBoundedBytes(res, MAX_ALLOWLIST_BYTES)
      if (!bytes || bytes.byteLength === 0) return null
      const raw = new TextDecoder().decode(bytes)
      const text = `\n${raw.toLowerCase()}\n`
      cachedAllowlist = { text, expiresAt: now + ALLOWLIST_TTL_MS }
      if (deps.cache) {
        const cacheRes = new Response(raw, {
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'public, max-age=600',
          },
        })
        const putPromise = deps.cache.put(cacheUrl, cacheRes).catch(() => {})
        deps.waitUntil?.(putPromise)
      }
      return text
    } catch {
      return null
    }
  })().finally(() => {
    inflightAllowlist = null
  })

  inflightAllowlist = task
  return task
}

export async function isInSocialGraphAllowlist(
  pubkey: string,
  deps: PreviewDeps,
  signal: AbortSignal,
): Promise<boolean> {
  if (!isHexPubkey(pubkey)) return false
  if (pubkey === shelf.author || pubkey === PUBLIC_SOCIAL_ROOT) return true
  const text = await loadAllowlistText(deps, signal)
  if (!text) return false
  return text.includes(`\n${pubkey}\n`)
}

interface RelaySocketLike {
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (ev: unknown) => void): void
}

async function openRelaySocket(
  relayUrl: string,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal,
): Promise<{ socket: RelaySocketLike; alreadyOpen: boolean } | null> {
  if (signal.aborted) return null
  const isWorkersRuntime = typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== 'undefined'
  if (isWorkersRuntime) {
    try {
      const httpUrl = relayUrl.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://')
      const res = await fetchImpl(httpUrl, {
        headers: { Upgrade: 'websocket' },
        signal,
      })
      const ws = (res as unknown as { webSocket?: RelaySocketLike & { accept?: () => void } }).webSocket
      if (!ws) return null
      ws.accept?.()
      return { socket: ws, alreadyOpen: true }
    } catch {
      return null
    }
  }
  try {
    const ws = new WebSocket(relayUrl) as unknown as RelaySocketLike
    return { socket: ws, alreadyOpen: false }
  } catch {
    return null
  }
}

function eventMatchesAnyFilter(event: Event, filters: readonly Filter[]): boolean {
  for (const filter of filters) {
    if (filter.kinds && !filter.kinds.includes(event.kind)) continue
    if (filter.authors && !filter.authors.includes(event.pubkey)) continue
    let tagsMatch = true
    for (const [key, allowed] of Object.entries(filter)) {
      if (!key.startsWith('#') || !Array.isArray(allowed)) continue
      const tagName = key.slice(1)
      const values = allowed as readonly string[]
      if (!event.tags.some((t) => t[0] === tagName && typeof t[1] === 'string' && values.includes(t[1]))) {
        tagsMatch = false
        break
      }
    }
    if (tagsMatch) return true
  }
  return false
}

export async function queryRelaysDirect(
  filters: readonly Filter[],
  deps: PreviewDeps,
  signal: AbortSignal,
): Promise<Event[]> {
  const relays = deps.relays ?? directoryRelays
  if (!filters.length || !relays.length || signal.aborted) return []

  const fetchImpl = deps.fetch ?? globalThis.fetch
  const nowSec = Math.floor((deps.now ?? Date.now)() / 1000)
  const timeoutMs = deps.relayTimeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS
  const collected = new Map<string, Event>()
  const sockets = new Set<RelaySocketLike>()
  let remainingBudget = 64

  return new Promise<Event[]>((resolve) => {
    let settled = false
    let pendingRelays = relays.length
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const deadlineTimer = setTimeout(() => finish(), timeoutMs)

    const onAbort = () => finish()
    signal.addEventListener('abort', onAbort, { once: true })

    function finish() {
      if (settled) return
      settled = true
      clearTimeout(deadlineTimer)
      if (graceTimer !== undefined) clearTimeout(graceTimer)
      signal.removeEventListener('abort', onAbort)
      for (const ws of sockets) {
        try {
          ws.close(1000, 'done')
        } catch {
          /* Ignore close errors. */
        }
      }
      sockets.clear()
      resolve([...collected.values()])
    }

    function scheduleGrace() {
      if (settled || graceTimer !== undefined) return
      graceTimer = setTimeout(() => finish(), RELAY_GRACE_MS)
    }

    const reqMessage = JSON.stringify(['REQ', 'preview', ...filters])

    for (const relayUrl of relays) {
      let relayDone = false
      const doneRelay = (ws?: RelaySocketLike) => {
        if (relayDone) return
        relayDone = true
        if (ws) {
          sockets.delete(ws)
          try {
            ws.close(1000, 'eose')
          } catch {
            /* Ignore close errors. */
          }
        }
        if (--pendingRelays <= 0) finish()
      }

      void openRelaySocket(relayUrl, fetchImpl, signal).then((opened) => {
        if (!opened || settled) {
          if (opened) {
            try {
              opened.socket.close(1000, 'late')
            } catch {
              /* Ignore. */
            }
          }
          doneRelay()
          return
        }
        const { socket, alreadyOpen } = opened
        sockets.add(socket)

        const sendReq = () => {
          if (settled || relayDone) return
          try {
            socket.send(reqMessage)
          } catch {
            doneRelay(socket)
          }
        }

        socket.addEventListener('message', (msgEvent) => {
          if (settled || relayDone) return
          try {
            const raw = (msgEvent as { data?: unknown }).data
            if (typeof raw !== 'string' || raw.length > 32_768) return
            const frame = JSON.parse(raw) as unknown
            if (!Array.isArray(frame) || frame.length < 2) return
            if (frame[0] === 'EOSE' && frame[1] === 'preview') {
              if (collected.size > 0) scheduleGrace()
              doneRelay(socket)
              return
            }
            if (frame[0] === 'EVENT' && frame[1] === 'preview' && frame.length >= 3) {
              if (--remainingBudget < 0) {
                doneRelay(socket)
                return
              }
              const candidate = frame[2]
              if (
                isSafeCandidateEvent(candidate, nowSec) &&
                eventMatchesAnyFilter(candidate, filters) &&
                !collected.has(candidate.id) &&
                verifyEvent(candidate)
              ) {
                collected.set(candidate.id, candidate)
                if (filters.length === 1 && (filters[0]?.limit ?? 2) === 1) {
                  scheduleGrace()
                }
              }
            }
          } catch {
            /* Ignore malformed relay frames. */
          }
        })

        socket.addEventListener('error', () => doneRelay(socket))
        socket.addEventListener('close', () => doneRelay(socket))

        if (alreadyOpen) {
          sendReq()
        } else {
          socket.addEventListener('open', sendReq)
        }
      })
    }
  })
}

function newestProfileEvent(events: readonly Event[], author: string): Event | undefined {
  let newest: Event | undefined
  for (const event of events) {
    if (event.kind !== 0 || event.pubkey !== author) continue
    if (
      !newest ||
      event.created_at > newest.created_at ||
      (event.created_at === newest.created_at && event.id < newest.id)
    ) {
      newest = event
    }
  }
  return newest
}

export async function resolveLinkPreview(
  route: PreviewRoute,
  deps: PreviewDeps = {},
  signal?: AbortSignal,
): Promise<PreviewMeta> {
  if (route.kind === 'invalid') {
    return buildDefaultPreviewMeta({
      status: 404,
      robots: NOINDEX_ROBOTS,
      title: 'Page not found · Iris Games',
      cacheMaxAge: 60,
    })
  }

  const indexTimeoutMs = deps.indexTimeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS
  const relayTimeoutMs = deps.relayTimeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS
  const runIndex =
    deps.queryIndex ?? ((filters, s) => queryHashtreeNostrIndex(filters, deps, s))
  const runRelays =
    deps.queryRelays ?? ((filters, s) => queryRelaysDirect(filters, deps, s))
  const checkAllowlist =
    deps.isAllowedAuthor ?? ((pubkey, s) => isInSocialGraphAllowlist(pubkey, deps, s))

  const indexSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(indexTimeoutMs)])
    : AbortSignal.timeout(indexTimeoutMs)

  if (route.kind === 'listing' || route.kind === 'play') {
    const gameFilter: Filter = { kinds: [32267], authors: [route.author], '#d': [route.name], limit: 1 }
    const profileFilter: Filter = { kinds: [0], authors: [route.author], limit: 1 }

    const indexEvents = await runIndex([gameFilter, profileFilter], indexSignal).catch(() => [] as Event[])
    const inIndex = indexEvents.some((ev) => ev.pubkey === route.author)

    let mergedEvents = [...indexEvents]
    let matchedListing = selectGames(mergedEvents, {
      author: route.author,
      name: route.name,
      ...(route.kind === 'play' && route.version ? { version: route.version } : {}),
    })[0]
    let profileEv = newestProfileEvent(mergedEvents, route.author)

    const needsRelay = !matchedListing || !profileEv
    let allowed = inIndex

    if (needsRelay) {
      if (!allowed) {
        const allowSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(ALLOWLIST_TIMEOUT_MS)])
          : AbortSignal.timeout(ALLOWLIST_TIMEOUT_MS)
        allowed = await checkAllowlist(route.author, allowSignal).catch(() => false)
      }
      if (allowed) {
        const relayFilters: Filter[] = []
        if (!matchedListing) relayFilters.push(gameFilter)
        if (!profileEv) relayFilters.push(profileFilter)
        const relaySignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(relayTimeoutMs)])
          : AbortSignal.timeout(relayTimeoutMs)
        const relayEvents = await runRelays(relayFilters, relaySignal).catch(() => [] as Event[])
        if (relayEvents.length) {
          const byId = new Map<string, Event>()
          for (const ev of mergedEvents) byId.set(ev.id, ev)
          for (const ev of relayEvents) byId.set(ev.id, ev)
          mergedEvents = [...byId.values()]
          matchedListing = selectGames(mergedEvents, {
            author: route.author,
            name: route.name,
            ...(route.kind === 'play' && route.version ? { version: route.version } : {}),
          })[0]
          profileEv = newestProfileEvent(mergedEvents, route.author)
        }
      }
    }

    const publisherProfile = profileEv ? parseProfileEvent(profileEv) : null
    return buildGamePreviewMeta({
      author: route.author,
      name: route.name,
      isPlay: route.kind === 'play',
      listing: matchedListing,
      publisherProfile,
      allowed,
      signImage: deps.signImage,
    })
  }

  // Profile route: /<npub>
  const profileFilter: Filter = { kinds: [0], authors: [route.author], limit: 1 }
  const authorGamesFilter: Filter = { kinds: [32267], authors: [route.author], '#t': ['iris-game'], limit: 12 }

  const indexEvents = await runIndex([profileFilter, authorGamesFilter], indexSignal).catch(() => [] as Event[])
  const inIndex = indexEvents.some((ev) => ev.pubkey === route.author)

  let mergedEvents = [...indexEvents]
  let profileEv = newestProfileEvent(mergedEvents, route.author)
  let games = selectGames(mergedEvents).filter((g) => g.author === route.author)
  let allowed = inIndex

  if (!profileEv || games.length === 0) {
    if (!allowed) {
      const allowSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(ALLOWLIST_TIMEOUT_MS)])
        : AbortSignal.timeout(ALLOWLIST_TIMEOUT_MS)
      allowed = await checkAllowlist(route.author, allowSignal).catch(() => false)
    }
    if (allowed) {
      const relayFilters: Filter[] = []
      if (!profileEv) relayFilters.push(profileFilter)
      if (games.length === 0) relayFilters.push(authorGamesFilter)
      const relaySignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(relayTimeoutMs)])
        : AbortSignal.timeout(relayTimeoutMs)
      const relayEvents = await runRelays(relayFilters, relaySignal).catch(() => [] as Event[])
      if (relayEvents.length) {
        const byId = new Map<string, Event>()
        for (const ev of mergedEvents) byId.set(ev.id, ev)
        for (const ev of relayEvents) byId.set(ev.id, ev)
        mergedEvents = [...byId.values()]
        profileEv = newestProfileEvent(mergedEvents, route.author)
        games = selectGames(mergedEvents).filter((g) => g.author === route.author)
      }
    }
  }

  const profile = profileEv ? parseProfileEvent(profileEv) : null
  return buildProfilePreviewMeta({
    author: route.author,
    profile,
    gamesCount: games.length,
    allowed,
    signImage: deps.signImage,
  })
}
