import { decode, npubEncode } from 'nostr-tools/nip19'
import { IRIS_GIT_OWNER } from './site-links.ts'

export type HapsSourceInfo = {
  git: string
  rev: string
}

export type SourceLinks = {
  repo?: string
  commit?: string
}

const MAX_SOURCE_URL_BYTES = 2048
const NAME_PATTERN = /^[a-z0-9_-]{1,100}$/
const HEX_PUBKEY_PATTERN = /^[0-9a-f]{64}$/
const GIT_REV_PATTERN = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/
const CONTROL_OR_SPACE_PATTERN = /[\p{Cc}\p{Bidi_Control}\s]/u

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

function isStrictNpub(value: string): boolean {
  if (!/^npub1[a-z0-9]{58}$/.test(value)) return false
  try {
    const decoded = decode(value)
    return decoded.type === 'npub' && npubEncode(decoded.data) === value
  } catch {
    return false
  }
}

function validateHtreeRepoSegments(rawPath: string): string | undefined {
  const cleaned = rawPath.replace(/\/+$/, '')
  if (!cleaned) return undefined
  const segments = cleaned.split('/')
  if (segments.length < 2 || segments.length > 6) return undefined
  if (!isStrictNpub(segments[0]!)) return undefined
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]!
    if (!seg || seg === '.' || seg === '..' || !/^[A-Za-z0-9._-]+$/.test(seg)) return undefined
  }
  return segments.join('/')
}

/**
 * Validate a public Git repository URL declared in a listing tag (`repository`) or Haps release.
 * Accepts:
 * - `htree://<npub>/<repo>` (canonical Hashtree Git remote; rejects `htree://self/...`)
 * - `https://git.iris.to/#/<npub>/<repo>` (canonical Iris Git web URL)
 * - `https://<host>/<path>` (standard HTTPS Git repository without credentials, query, or fragment)
 */
export function parseSourceRepoUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || CONTROL_OR_SPACE_PATTERN.test(trimmed) || utf8ByteLength(trimmed) > MAX_SOURCE_URL_BYTES) {
    return undefined
  }
  if (trimmed.startsWith('htree://')) {
    if (trimmed.includes('?') || trimmed.includes('#')) return undefined
    const rest = validateHtreeRepoSegments(trimmed.slice('htree://'.length))
    return rest ? `htree://${rest}` : undefined
  }
  if (!trimmed.startsWith('https://')) return undefined
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search) {
    return undefined
  }
  if (url.hostname.toLowerCase() === 'git.iris.to' && url.hash) {
    if ((url.pathname !== '/' && url.pathname !== '') || !url.hash.startsWith('#/')) return undefined
    const hashBody = url.hash.slice(2)
    if (hashBody.includes('?') || hashBody.includes('#')) return undefined
    const rest = validateHtreeRepoSegments(hashBody)
    return rest ? `htree://${rest}` : undefined
  }
  if (url.hash) return undefined
  const hostRest = trimmed.slice('https://'.length)
  if (hostRest.startsWith('/')) return undefined
  if (url.pathname === '/' || url.pathname === '') return undefined
  return trimmed
}

/** Validate Haps release `package.source = { git, rev }` for web display/linking. */
export function parseHapsSource(value: unknown): HapsSourceInfo | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.git !== 'string' || typeof record.rev !== 'string') return undefined
  if (record.git.includes('#')) return undefined
  const rev = record.rev.trim().toLowerCase()
  if (!GIT_REV_PATTERN.test(rev)) return undefined
  const git = parseSourceRepoUrl(record.git)
  if (!git) return undefined
  return { git, rev }
}

/** Convert a validated source repo URL (and optional pinned commit) into clickable HTTPS URLs. */
export function sourceLinks(source: { git: string; rev?: string }): SourceLinks {
  const git = parseSourceRepoUrl(source.git)
  if (!git) return {}
  const rev = source.rev && GIT_REV_PATTERN.test(source.rev.trim()) ? source.rev.trim().toLowerCase() : undefined
  if (git.startsWith('htree://')) {
    const rest = git.slice('htree://'.length)
    const repo = `https://git.iris.to/#/${rest}`
    const commit = rev ? `${repo}?commit=${encodeURIComponent(rev)}` : undefined
    return { repo, commit }
  }
  let url: URL
  try {
    url = new URL(git)
  } catch {
    return {}
  }
  const cleanPath = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '')
  const segments = cleanPath.split('/').filter(Boolean)
  const host = url.hostname.toLowerCase()
  let commit: string | undefined
  if (rev && segments.length >= 2) {
    if (host === 'github.com' || host === 'codeberg.org') {
      commit = `https://${url.host}${cleanPath}/commit/${encodeURIComponent(rev)}`
    } else if (host === 'gitlab.com') {
      commit = `https://${url.host}${cleanPath}/-/commit/${encodeURIComponent(rev)}`
    } else if (host === 'bitbucket.org') {
      commit = `https://${url.host}${cleanPath}/commits/${encodeURIComponent(rev)}`
    }
  }
  return { repo: git, commit }
}

/** Public Iris App Store URL for a Haps package (shows releases, audits, and declared source). */
export function appstorePackageUrl(
  address: { author: string; name: string },
  currentUrl?: Pick<URL, 'protocol' | 'hostname' | 'port'>,
): string {
  if (!HEX_PUBKEY_PATTERN.test(address.author) || !NAME_PATTERN.test(address.name)) return ''
  const path = `/#/${npubEncode(address.author)}/${address.name}`
  if (currentUrl && currentUrl.hostname.endsWith('.iris.localhost')) {
    const port = currentUrl.port ? ':' + currentUrl.port : ''
    return `${currentUrl.protocol}//appstore.${IRIS_GIT_OWNER}.iris.localhost${port}${path}`
  }
  return `https://appstore.iris.to${path}`
}

function cleanPromptTitle(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replaceAll('"', "'")
    .trim()
    .slice(0, 100)
}

/** Build a ready-to-paste coding agent prompt for remixing a published Iris game. */
export function buildRemixPrompt(options: {
  title: string
  listingUrl: string
  createGuideUrl?: string
  packageUrl?: string
  source?: { git: string; rev?: string }
}): string {
  const title = cleanPromptTitle(options.title) || 'this game'
  const guide = options.createGuideUrl || 'https://games.iris.to/create.md'
  const listing = options.listingUrl.trim()
  const parsedGit = options.source?.git ? parseSourceRepoUrl(options.source.git) : undefined
  const rev =
    options.source?.rev && GIT_REV_PATTERN.test(options.source.rev.trim())
      ? options.source.rev.trim().toLowerCase()
      : undefined

  if (parsedGit) {
    const revSuffix = rev ? ` (commit ${rev.slice(0, 12)})` : ''
    return (
      `Use ${guide} to remix "${title}" (${listing}). ` +
      `Start from its source repository ${parsedGit}${revSuffix} and build a new wasm-v1 game for Iris Games. ` +
      `Test keyboard and touch controls locally, and publish or share source only if I ask. ` +
      `Changes I want: `
    )
  }

  const packageHint = options.packageUrl
    ? `Check the game link and Haps package (${options.packageUrl}) for any declared source repository first; otherwise recreate and build on the idea from scratch.`
    : `Check the game link for any declared source repository first; otherwise recreate and build on the idea from scratch.`

  return (
    `Use ${guide} to remix "${title}" (${listing}) into a new wasm-v1 game for Iris Games. ` +
    `${packageHint} ` +
    `Test keyboard and touch controls locally, and publish or share source only if I ask. ` +
    `Changes I want: `
  )
}
