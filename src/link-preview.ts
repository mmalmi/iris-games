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
  explicitPublisherName,
  isHexPubkey,
  parseProfileEvent,
  sanitizePictureUrl,
  type PublisherProfile,
} from './publisher-trust.ts'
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
export const NOSTR_API_ORIGIN = 'https://api.iris.to'

const IMGPROXY_URL = 'https://imgproxy.iris.to'
const IMGPROXY_KEY_HEX = 'f66233cb160ea07078ff28099bfa3e3e654bc10aa4a745e12176c433d79b8996'
const IMGPROXY_SALT_HEX = '5e608e60945dcd2a787e8465d76ba34149894765061d39287609fb9d776caa0c'

const MAX_EVENT_CONTENT_BYTES = 16_384
const MAX_EVENT_TAGS = 100
const DEFAULT_API_TIMEOUT_MS = 2500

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
  apiOrigin?: string
  timeoutMs?: number
  now?: () => number
  signImage?: (src: string, options: { width: number; height?: number; square?: boolean }) => Promise<string>
}

const textEncoder = new TextEncoder()
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

let cachedImgProxyKey: Promise<CryptoKey> | undefined
let cachedImgProxySalt: Uint8Array<ArrayBuffer> | undefined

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
  const path = `/${resize}/${urlSafeBase64(textEncoder.encode(safe))}.jpg`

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
  const canonical = options?.canonical ?? ''
  return {
    title: options?.title ?? STORE_TITLE,
    description: STORE_DESCRIPTION,
    canonical,
    ogUrl: options?.ogUrl ?? (canonical || STORE_URL),
    ogType: 'website',
    robots: options?.robots ?? '',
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
    return buildDefaultPreviewMeta({ cacheMaxAge: 120 })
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
    return buildDefaultPreviewMeta({ cacheMaxAge: 120 })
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
    title: displayName === 'Iris Games' ? 'Iris Games' : `${displayName} · Iris Games`,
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

function verifyCandidateEvent(raw: unknown, expectedKind: number, expectedPubkey: string, nowSec: number): Event | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const ev = raw as Record<string, unknown>
  if (ev.kind !== expectedKind) return null
  if (!isHexPubkey(ev.id) || ev.pubkey !== expectedPubkey) return null
  if (typeof ev.sig !== 'string' || !/^[0-9a-f]{128}$/.test(ev.sig)) return null
  if (typeof ev.content !== 'string' || ev.content.length > MAX_EVENT_CONTENT_BYTES) return null
  if (!Number.isSafeInteger(ev.created_at) || (ev.created_at as number) < 0 || (ev.created_at as number) > nowSec + 900) {
    return null
  }
  if (!Array.isArray(ev.tags) || ev.tags.length > MAX_EVENT_TAGS) return null
  for (const tag of ev.tags) {
    if (!Array.isArray(tag) || tag.length > 16) return null
    for (const item of tag) {
      if (typeof item !== 'string' || item.length > 2048) return null
    }
  }
  const event: Event = {
    id: ev.id as string,
    pubkey: ev.pubkey as string,
    created_at: ev.created_at as number,
    kind: ev.kind as number,
    tags: ev.tags as string[][],
    content: ev.content as string,
    sig: ev.sig as string,
  }
  try {
    return verifyEvent(event) ? event : null
  } catch {
    return null
  }
}

async function fetchNostrApiJson<T>(
  path: string,
  deps: PreviewDeps,
  signal?: AbortSignal,
): Promise<T | null> {
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const origin = (deps.apiOrigin ?? NOSTR_API_ORIGIN).replace(/\/+$/, '')
  const timeoutMs = deps.timeoutMs ?? DEFAULT_API_TIMEOUT_MS
  const reqSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

  try {
    const res = await fetchImpl(`${origin}${path}`, {
      headers: { Accept: 'application/json' },
      signal: reqSignal,
    })
    if (!res.ok) return null
    return (await res.json()) as T
  } catch {
    return null
  }
}

interface AddrApiResponse {
  allowed?: unknown
  event?: unknown
  profile?: unknown
}

interface AuthorEventsApiResponse {
  allowed?: unknown
  profile?: unknown
  events?: unknown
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

  const nowSec = Math.floor((deps.now ?? Date.now)() / 1000)

  if (route.kind === 'listing' || route.kind === 'play') {
    const data = await fetchNostrApiJson<AddrApiResponse>(
      `/v1/addr/32267/${route.author}/${encodeURIComponent(route.name)}`,
      deps,
      signal,
    )
    if (!data) {
      return buildDefaultPreviewMeta({ cacheMaxAge: 15 })
    }
    if (data.allowed !== true) {
      return buildDefaultPreviewMeta({ cacheMaxAge: 120 })
    }
    const gameEv = verifyCandidateEvent(data.event, 32267, route.author, nowSec)
    const profileEv = verifyCandidateEvent(data.profile, 0, route.author, nowSec)
    const matchedListing = gameEv
      ? selectGames([gameEv], {
          author: route.author,
          name: route.name,
          ...(route.kind === 'play' && route.version ? { version: route.version } : {}),
        })[0]
      : undefined
    const publisherProfile = profileEv ? parseProfileEvent(profileEv) : null

    return buildGamePreviewMeta({
      author: route.author,
      name: route.name,
      isPlay: route.kind === 'play',
      listing: matchedListing,
      publisherProfile,
      allowed: true,
      signImage: deps.signImage,
    })
  }

  // Profile route: /<npub>
  const data = await fetchNostrApiJson<AuthorEventsApiResponse>(
    `/v1/author/${route.author}/events?kind=32267&limit=24`,
    deps,
    signal,
  )
  if (!data) {
    return buildDefaultPreviewMeta({ cacheMaxAge: 15 })
  }
  if (data.allowed !== true) {
    return buildDefaultPreviewMeta({ cacheMaxAge: 120 })
  }

  const profileEv = verifyCandidateEvent(data.profile, 0, route.author, nowSec)
  const gameEvents: Event[] = []
  if (Array.isArray(data.events)) {
    for (const raw of data.events) {
      const verified = verifyCandidateEvent(raw, 32267, route.author, nowSec)
      if (verified) gameEvents.push(verified)
    }
  }
  const games = selectGames(gameEvents).filter((g) => g.author === route.author)
  const profile = profileEv ? parseProfileEvent(profileEv) : null

  return buildProfilePreviewMeta({
    author: route.author,
    profile,
    gamesCount: games.length,
    allowed: true,
    signImage: deps.signImage,
  })
}
