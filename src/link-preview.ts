import { toHex } from '@hashtree/core'
import { npubEncode } from 'nostr-tools/nip19'
import { verifyEvent, type Event } from 'nostr-tools/pure'
import { parseHapsSource, PUBLISH_SOURCE_GUIDANCE, PUBLISHED_GAME_CHECK, REMIX_OFFER, sourceLinks, type HapsSourceInfo } from './game-source.ts'
import {
  gameTarget,
  listingPath,
  parsePathRoute,
  playPath,
  profilePath,
  type ParsedPathRoute,
} from './haps-address.ts'
import { hapsPayloadReader, readHapsJson } from './haps-files.ts'
import { formatGameTitle, isListingImage, listingImageSource, plainSummary, selectGames, type Listing } from './haps-listing.ts'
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
import { IRIS_GAMES_HTREE_REPO, IRIS_GAMES_REPO_URL } from './site-links.ts'

export const DEFAULT_OG_IMAGE = `${GAMES_ORIGIN}/og-image.png`
export const DEFAULT_OG_IMAGE_ALT = 'Iris Games — Play, hang out, and stream games with friends in your browser'
export const NOSTR_API_ORIGIN = 'https://api.iris.to'
export const RELEASE_CDN_ORIGIN = 'https://cdn.iris.to'

const IMGPROXY_URL = 'https://imgproxy.iris.to'
const IMGPROXY_KEY_HEX = 'f66233cb160ea07078ff28099bfa3e3e654bc10aa4a745e12176c433d79b8996'
const IMGPROXY_SALT_HEX = '5e608e60945dcd2a787e8465d76ba34149894765061d39287609fb9d776caa0c'

const MAX_EVENT_CONTENT_BYTES = 16_384
const MAX_EVENT_TAGS = 100
const DEFAULT_API_TIMEOUT_MS = 2500

const BOT_UA_RE =
  /bot|crawl|spider|slurp|facebookexternalhit|facebot|twitterbot|discordbot|telegrambot|slackbot|whatsapp|signal|linkedinbot|embedly|vkshare|pinterest|applebot|googlebot|bingbot|duckduckbot|yandex|baiduspider|mastodon|misskey|pleroma|nostr|curl|wget|httpie|undici|node-fetch|python-requests|go-http-client|cfnetwork|preview|unfurl|meta-externalagent|oai-searchbot|claudebot|gptbot/i

export type PreviewRoute =
  | ParsedPathRoute
  | { kind: 'listing-markdown'; author: string; name: string }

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
  alternateMarkdown?: string
  noscriptHtml?: string
  markdownBody?: string
}

export interface PreviewCache {
  match(request: Request | string): Promise<Response | undefined>
  put(request: Request | string, response: Response): Promise<void>
}

export interface PreviewDeps {
  fetch?: typeof globalThis.fetch
  apiOrigin?: string
  cdnOrigin?: string
  timeoutMs?: number
  includeReleaseSource?: boolean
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
  if (url.pathname.startsWith('/npub1') && url.pathname.endsWith('.md')) {
    if (url.search) return { kind: 'invalid' }
    const inner = parsePathRoute(url.pathname.slice(0, -3), '')
    if (inner?.kind === 'listing') {
      return { kind: 'listing-markdown', author: inner.author, name: inner.name }
    }
    return { kind: 'invalid' }
  }
  return parsePathRoute(url.pathname, url.search)
}

export function isInteractiveBrowserNavigation(headers: Headers): boolean {
  const mode = headers.get('sec-fetch-mode')?.toLowerCase()
  if (mode !== 'navigate') return false
  const ua = headers.get('user-agent') ?? ''
  if (!ua || BOT_UA_RE.test(ua)) return false
  return true
}

function acceptQuality(accept: string, targetTypes: readonly string[]): number {
  let best = 0
  for (const part of accept.split(',')) {
    const pieces = part.split(';').map((s) => s.trim())
    const type = pieces[0]?.toLowerCase()
    if (!type || !targetTypes.includes(type)) continue
    let q = 1
    for (let i = 1; i < pieces.length; i++) {
      const m = /^q\s*=\s*([0-9.]+)$/i.exec(pieces[i]!)
      if (!m) continue
      const parsed = Number(m[1])
      q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0
    }
    if (q > best) best = q
  }
  return best
}

/** True when a non-browser client explicitly requests `text/markdown` via `Accept`. */
export function wantsMarkdownResponse(headers: Headers): boolean {
  if (isInteractiveBrowserNavigation(headers)) return false
  const accept = headers.get('accept') ?? ''
  if (!accept.toLowerCase().includes('text/markdown')) return false
  const mdQ = acceptQuality(accept, ['text/markdown'])
  if (mdQ <= 0) return false
  const htmlQ = acceptQuality(accept, ['text/html', 'application/xhtml+xml'])
  return mdQ >= htmlQ
}

export function previewCacheKey(
  url: URL,
  route: PreviewRoute,
  format: 'html' | 'markdown' = 'html',
): string {
  if (route.kind === 'profile') {
    return `${url.origin}${profilePath({ author: route.author })}`
  }
  if (route.kind === 'listing-markdown' || (format === 'markdown' && (route.kind === 'listing' || route.kind === 'play'))) {
    return `${url.origin}${listingPath({ author: route.author, name: route.name })}.md`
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

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** Safe Markdown fallback containing only route-validated links (no unverified content). */
export function buildMinimalGameMarkdown(author: string, name: string): string {
  const npub = npubEncode(author)
  const listingUrl = GAMES_ORIGIN + listingPath({ author, name })
  const playUrl = GAMES_ORIGIN + playPath({ author, name })
  return [
    `# ${formatGameTitle(name)}`,
    '',
    '## Links',
    '',
    `- Listing: ${listingUrl}`,
    `- Play: ${playUrl}`,
    '',
    '## Package metadata',
    '',
    `- Address: \`${npub}/${name}\``,
    '- Target: `iris-game-v1`',
    '',
    '## Make your own version with an AI coding agent',
    '',
    `- Build guide and \`wasm-v1\` reference: ${GAMES_ORIGIN}/create.md`,
    `- Iris Games repository: ${IRIS_GAMES_REPO_URL} (\`${IRIS_GAMES_HTREE_REPO}\`)`,
    '- Ask which changes the user wants if they have not said.',
    '- Test keyboard and touch controls locally. Publish only when asked.',
    `- ${PUBLISH_SOURCE_GUIDANCE}`,
    `- ${PUBLISHED_GAME_CHECK}`,
    '',
  ].join('\n')
}

function buildGameMarkdownBrief(input: {
  author: string
  name: string
  gameTitle: string
  publisher: string
  description: string
  listing: Listing
  listingUrl: string
  playUrl: string
  source?: { git: string; rev?: string }
}): string {
  const npub = npubEncode(input.author)
  const bylineParts = [
    input.publisher ? `By ${input.publisher} (\`${npub}\`)` : `Publisher: \`${npub}\``,
    `Version \`${input.listing.version}\``,
  ]
  const resolvedLinks = input.source ? sourceLinks(input.source) : {}
  const about = input.listing.about?.trim() ?? ''
  const showAbout = Boolean(about && plainSummary(about, 200) !== plainSummary(input.description, 200))
  const lines = [
    `# ${input.gameTitle}`,
    '',
    bylineParts.join(' · '),
    '',
    input.description,
    '',
    '## Links',
    '',
    `- Listing: ${input.listingUrl}`,
    `- Play: ${input.playUrl}`,
    ...(resolvedLinks.repo && input.source
      ? [
          resolvedLinks.repo !== input.source.git
            ? `- Source repository: ${resolvedLinks.repo} (\`${input.source.git}\`)`
            : `- Source repository: ${resolvedLinks.repo}`,
        ]
      : []),
    ...(input.source?.rev
      ? [
          resolvedLinks.commit
            ? `- Source commit: \`${input.source.rev}\` (${resolvedLinks.commit})`
            : `- Source commit: \`${input.source.rev}\``,
        ]
      : []),
    '',
  ]
  if (showAbout) {
    lines.push('## About', '', about, '')
  }
  lines.push(
    '## Package metadata',
    '',
    `- Address: \`${npub}/${input.name}\``,
    '- Target: `iris-game-v1`',
    `- Version: \`${input.listing.version}\``,
    `- Payload: \`${input.listing.payload}\``,
    `- Release event: \`${input.listing.release.id}\``,
    '',
    '## Make your own version with an AI coding agent',
    '',
    `- Build guide and \`wasm-v1\` reference: ${GAMES_ORIGIN}/create.md`,
    `- Iris Games repository: ${IRIS_GAMES_REPO_URL} (\`${IRIS_GAMES_HTREE_REPO}\`)`,
    resolvedLinks.repo
      ? '- Fork or inspect the declared source repository above before building your version.'
      : '- No public source repository is declared on this release; recreate and extend the concept using `create.md`.',
    '- Ask which changes the user wants if they have not said.',
    '- Test keyboard and touch controls locally. Publish only when asked.',
    `- ${PUBLISH_SOURCE_GUIDANCE}`,
    `- ${PUBLISHED_GAME_CHECK}`,
    '',
  )
  if (resolvedLinks.repo) {
    lines.push(`- ${REMIX_OFFER}`)
    const upstream = input.source?.git
    if (upstream?.startsWith('htree://')) {
      lines.push(
        '- If approved, check the diff and history for private data, verify the signer and push the tested branch to the user’s fork. ' +
          `Check for an existing request with \`htree pr list ${upstream}\`. To open a new pull request, use \`htree pr create ${upstream} --clone-url "<fork-url>" --branch "<branch>" --target-branch "<upstream-branch>" --title "<summary>"\`. Share the request link.`,
      )
    } else {
      lines.push('- If approved, follow the original source repository’s contribution instructions.')
    }
    lines.push('')
  }
  return lines.join('\n')
}

function buildGameNoscriptHtml(input: {
  gameTitle: string
  publisher: string
  description: string
  version: string
  playUrl: string
  mdPath: string
  sourceUrl?: string
}): string {
  const metaParts = [
    input.publisher ? `By ${input.publisher}` : '',
    input.version ? `v${input.version}` : '',
  ].filter(Boolean)
  const items = [
    `<li><a href="${escapeHtml(input.playUrl)}" style="color: #d5ff78">Play ${escapeHtml(input.gameTitle)}</a></li>`,
    ...(input.sourceUrl
      ? [`<li><a href="${escapeHtml(input.sourceUrl)}" style="color: #d5ff78">Source repository</a></li>`]
      : []),
    `<li><a href="${escapeHtml(input.mdPath)}" style="color: #d5ff78">Plain-text brief (Markdown)</a></li>`,
  ]
  return [
    '<main style="max-width: 46rem; margin: 4rem auto; padding: 1.5rem; font-family: system-ui, sans-serif; line-height: 1.6">',
    `<h1>${escapeHtml(input.gameTitle)}</h1>`,
    ...(metaParts.length ? [`<p>${escapeHtml(metaParts.join(' · '))}</p>`] : []),
    `<p>${escapeHtml(input.description)}</p>`,
    `<ul>${items.join('')}</ul>`,
    `<p>Make your own version: point your AI agent at this page and tell it what to change. Agents can start with the Markdown brief above and the <a href="${GAMES_ORIGIN}/create.md" style="color: #d5ff78">Iris Games create guide</a>.</p>`,
    '</main>',
  ].join('')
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
  releaseSource?: HapsSourceInfo | null
  allowed: boolean
  signImage?: PreviewDeps['signImage']
}): Promise<PreviewMeta> {
  if (!input.allowed || !input.listing) {
    return buildDefaultPreviewMeta({ cacheMaxAge: 120 })
  }
  const listingRelPath = listingPath({ author: input.author, name: input.name })
  const listingCanonical = GAMES_ORIGIN + listingRelPath
  const playUrl = GAMES_ORIGIN + playPath({ author: input.author, name: input.name })
  const ogUrl = input.isPlay ? playUrl : listingCanonical
  const resolvedSource =
    input.releaseSource ?? (input.listing.repository ? { git: input.listing.repository } : undefined)
  const sourceUrl = resolvedSource ? sourceLinks(resolvedSource).repo : undefined
  const mdPath = `${listingRelPath}.md`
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
    const source = listingImageSource(hero)
    const proxied = await signer(source, { width: 1200 }).catch(() => '')
    image = proxied || source
    twitterCard = 'summary_large_image'
    isDefaultImage = false
  } else if (icon) {
    const source = listingImageSource(icon)
    const proxied = await signer(source, { width: 512, height: 512, square: true }).catch(() => '')
    image = proxied || source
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
    alternateMarkdown: mdPath,
    noscriptHtml: buildGameNoscriptHtml({
      gameTitle,
      publisher,
      description,
      version: input.listing.version,
      playUrl,
      mdPath,
      sourceUrl,
    }),
    markdownBody: buildGameMarkdownBrief({
      author: input.author,
      name: input.name,
      gameTitle,
      publisher,
      description,
      listing: input.listing,
      listingUrl: listingCanonical,
      playUrl,
      source: resolvedSource,
    }),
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

async function resolveReleaseSourceFromCdn(
  listing: Listing,
  deps: PreviewDeps,
  signal?: AbortSignal,
): Promise<HapsSourceInfo | null> {
  if (!('cid' in listing.release)) return null
  const fetchImpl = deps.fetch ?? globalThis.fetch
  const cdnOrigin = (deps.cdnOrigin ?? RELEASE_CDN_ORIGIN).replace(/\/+$/, '')
  const timeoutMs = Math.min(deps.timeoutMs ?? DEFAULT_API_TIMEOUT_MS, 2000)
  const reqSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

  const readBlock = async (hash: Uint8Array, limit: number, blockSignal: AbortSignal): Promise<Uint8Array> => {
    const res = await fetchImpl(`${cdnOrigin}/${toHex(hash)}.bin`, { signal: blockSignal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (!bytes.length || bytes.length > limit) throw new Error('Invalid block size')
    return bytes
  }

  try {
    const reader = hapsPayloadReader(listing.payload, readBlock, reqSignal)
    const rawEvent = (await readHapsJson(listing.release.cid, reader, reqSignal)) as Event
    if (
      !rawEvent ||
      rawEvent.kind !== 30078 ||
      rawEvent.id !== listing.release.id ||
      rawEvent.pubkey !== listing.author ||
      !verifyEvent(rawEvent)
    ) {
      return null
    }
    const body = JSON.parse(rawEvent.content) as {
      package?: { name?: unknown; version?: unknown; target?: unknown; source?: unknown }
    }
    if (
      body.package?.name !== listing.name ||
      body.package?.version !== listing.version ||
      body.package?.target !== gameTarget
    ) {
      return null
    }
    return parseHapsSource(body.package?.source) ?? null
  } catch {
    return null
  }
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

  if (route.kind === 'listing' || route.kind === 'play' || route.kind === 'listing-markdown') {
    const isMarkdownRoute = route.kind === 'listing-markdown'
    const listingCanonical = GAMES_ORIGIN + listingPath({ author: route.author, name: route.name })
    const data = await fetchNostrApiJson<AddrApiResponse>(
      `/v1/addr/32267/${route.author}/${encodeURIComponent(route.name)}`,
      deps,
      signal,
    )
    if (!data) {
      return isMarkdownRoute
        ? {
            ...buildDefaultPreviewMeta({ canonical: listingCanonical, robots: NOINDEX_ROBOTS, cacheMaxAge: 15 }),
            markdownBody: buildMinimalGameMarkdown(route.author, route.name),
          }
        : buildDefaultPreviewMeta({ cacheMaxAge: 15 })
    }
    if (data.allowed !== true) {
      return isMarkdownRoute
        ? {
            ...buildDefaultPreviewMeta({ canonical: listingCanonical, robots: NOINDEX_ROBOTS, cacheMaxAge: 120 }),
            markdownBody: buildMinimalGameMarkdown(route.author, route.name),
          }
        : buildDefaultPreviewMeta({ cacheMaxAge: 120 })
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

    if (isMarkdownRoute && !matchedListing) {
      return {
        ...buildDefaultPreviewMeta({ canonical: listingCanonical, robots: NOINDEX_ROBOTS, cacheMaxAge: 120 }),
        markdownBody: buildMinimalGameMarkdown(route.author, route.name),
      }
    }

    const releaseSource =
      matchedListing && (isMarkdownRoute || deps.includeReleaseSource)
        ? await resolveReleaseSourceFromCdn(matchedListing, deps, signal)
        : null

    return buildGamePreviewMeta({
      author: route.author,
      name: route.name,
      isPlay: route.kind === 'play',
      listing: matchedListing,
      publisherProfile,
      releaseSource,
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
