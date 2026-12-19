import { fromHex, nhashDecode, nhashEncode, objectKeyFromHex, toHex } from '@hashtree/core'
import { decode, npubEncode } from 'nostr-tools/nip19'

export const gameTarget = 'iris-game-v1'
// version is accepted only when opening an old link.
export type GameAddress = { author: string; name: string; version?: string }
const namePattern = /^[a-z0-9_-]{1,100}$/
const fipsPeerHexPattern = /^0[23][0-9a-f]{64}$/
const joinSecretHexPattern = /^[0-9a-f]{32,64}$/
const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w-]+(?:\.[\w-]+)*))?(?:\+[\w-]+(?:\.[\w-]+)*)?$/

function encodeBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeBase64Url(token: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(token) || token.length % 4 === 1) return undefined
  const padded = token.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (token.length % 4)) % 4)
  try {
    const bin = atob(padded)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return encodeBase64Url(out) === token ? out : undefined
  } catch {
    return undefined
  }
}

/** Pack compressed 33-byte FIPS peer key + 16..32-byte room secret into unpadded base64url. */
export function encodeJoinToken(peerHex: string, secretHex: string): string {
  if (!fipsPeerHexPattern.test(peerHex) || !joinSecretHexPattern.test(secretHex) || secretHex.length % 2 !== 0) {
    throw Error('Invalid join invite.')
  }
  const peerBytes = fromHex(peerHex)
  const secretBytes = fromHex(secretHex)
  const packed = new Uint8Array(peerBytes.length + secretBytes.length)
  packed.set(peerBytes, 0)
  packed.set(secretBytes, peerBytes.length)
  return encodeBase64Url(packed)
}

export function decodeJoinToken(token: string): { peer: string; secret: string } | undefined {
  if (token.length < 66 || token.length > 87) return undefined
  const bytes = decodeBase64Url(token)
  if (!bytes || bytes.length < 49 || bytes.length > 65) return undefined
  if (bytes[0] !== 0x02 && bytes[0] !== 0x03) return undefined
  return {
    peer: toHex(bytes.subarray(0, 33)),
    secret: toHex(bytes.subarray(33)),
  }
}

export function isValidJoinToken(token: string): boolean {
  return decodeJoinToken(token) !== undefined
}

export function isVersion(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 256 || value.includes('_')) return false
  const parts = versionPattern.exec(value)
  return !!parts && !parts[4]?.split('.').some((part) => /^0\d+$/.test(part))
}

// SemVer precedence ignores build metadata and compares numeric identifiers
// as decimal integers, including numbers too large to represent as doubles.
export function compareVersions(a: string, b: string) {
  const x = versionPattern.exec(a)!,
    y = versionPattern.exec(b)!
  const compare = (l: string, r: string) => (l === r ? 0 : l < r ? -1 : 1)
  const numeric = (l: string, r: string) => l.length - r.length || compare(l, r)
  for (let i = 1; i <= 3; i++) if (x[i] !== y[i]) return numeric(x[i], y[i])
  if (!x[4] || !y[4]) return Number(!x[4]) - Number(!y[4])
  const pre = x[4].split('.'),
    other = y[4].split('.')
  for (let i = 0; i < Math.min(pre.length, other.length); i++) {
    const l = pre[i],
      r = other[i]
    if (l === r) continue
    const n = /^\d+$/.test(l),
      m = /^\d+$/.test(r)
    return n && m ? numeric(l, r) : n !== m ? (n ? -1 : 1) : compare(l, r)
  }
  return pre.length - other.length
}

export function parseCid(value: unknown) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}(?::[0-9a-f]{64}(?:[0-9a-f]{2})?)?$/.test(value))
    throw Error('Invalid Haps content ID.')
  const [hex, key] = value.split(':')
  return { hash: fromHex(hex), key: key ? objectKeyFromHex(key) : undefined }
}

export function manifestHash(cid: string) {
  return nhashEncode(parseCid(cid))
}

export function manifestCid(nhash: string) {
  if (!/^nhash1[a-z0-9]{1,128}$/.test(nhash)) throw Error('Invalid game hash.')
  const cid = nhashDecode(nhash)
  if (nhashEncode(cid) !== nhash) throw Error('Invalid game hash.')
  return toHex(cid.hash) + (cid.key ? ':' + toHex(cid.key) : '')
}

export function isGameName(name: string): boolean {
  return namePattern.test(name)
}

export function gameQuery({ author, name }: Omit<GameAddress, 'version'>) {
  if (!/^[0-9a-f]{64}$/.test(author) || !namePattern.test(name)) throw Error('Invalid game address.')
  return '?game=' + npubEncode(author) + '/' + name
}

export type ListingAddress = { author: string; name: string }
export type ProfileAddress = { author: string }
export type NhashAddress = { nhash: string }
export type SessionParamKey = 'join' | 'world' | 'save'

export type ParsedHashRoute =
  | { kind: 'store' }
  | { kind: 'settings' }
  | { kind: 'create' }
  | { kind: 'profile'; author: string }
  | { kind: 'listing'; author: string; name: string }
  | { kind: 'play'; author: string; name: string; version?: string }
  | { kind: 'nhash'; nhash: string }
  | { kind: 'invalid' }

function decodeStrictNpub(npub: string): string {
  if (!/^npub1[a-z0-9]{58}$/.test(npub)) throw Error('Invalid publisher.')
  const key = decode(npub)
  if (key.type !== 'npub' || npubEncode(key.data) !== npub) throw Error('Invalid publisher.')
  return key.data
}

export function profileHash({ author }: ProfileAddress): string {
  if (!/^[0-9a-f]{64}$/.test(author)) throw Error('Invalid profile address.')
  return '#/' + npubEncode(author)
}

export function profilePath({ author }: ProfileAddress): string {
  if (!/^[0-9a-f]{64}$/.test(author)) throw Error('Invalid profile address.')
  return '/' + npubEncode(author)
}

export function listingHash({ author, name }: ListingAddress): string {
  if (!/^[0-9a-f]{64}$/.test(author) || !namePattern.test(name)) throw Error('Invalid game listing address.')
  return '#/' + npubEncode(author) + '/' + name
}

export function listingPath({ author, name }: ListingAddress): string {
  if (!/^[0-9a-f]{64}$/.test(author) || !namePattern.test(name)) throw Error('Invalid game listing address.')
  return '/' + npubEncode(author) + '/' + name
}

export function playHash({ author, name }: Omit<GameAddress, 'version'>): string {
  if (!/^[0-9a-f]{64}$/.test(author) || !namePattern.test(name)) throw Error('Invalid game address.')
  return '#/' + npubEncode(author) + '/' + name + '/play'
}

export function playPath({ author, name }: Omit<GameAddress, 'version'>): string {
  if (!/^[0-9a-f]{64}$/.test(author) || !namePattern.test(name)) throw Error('Invalid game address.')
  return '/' + npubEncode(author) + '/' + name + '/play'
}

export function nhashHash(nhash: string): string {
  manifestCid(nhash)
  return '#/' + nhash
}

export const settingsHash = '#/settings'

export function extractHashParam(hash: string, key: SessionParamKey): string | undefined {
  if (!hash) return undefined
  if (hash.startsWith('#/')) {
    const qIndex = hash.indexOf('?')
    if (qIndex < 0) return undefined
    const params = new URLSearchParams(hash.slice(qIndex + 1))
    const vals = params.getAll(key)
    return vals.length === 1 && vals[0] ? vals[0] : undefined
  }
  const prefix = '#' + key + '='
  return hash.startsWith(prefix) ? hash.slice(prefix.length) : undefined
}

export function extractSessionHash(hash: string): string {
  if (!hash) return ''
  for (const key of ['join', 'world', 'save'] as const) {
    const val = extractHashParam(hash, key)
    if (val) return `#${key}=${val}`
  }
  return ''
}

export function withHashParam(url: string, key: SessionParamKey, value: string): string {
  const hashIdx = url.indexOf('#')
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url
  const existingHash = hashIdx >= 0 ? url.slice(hashIdx) : ''
  if (existingHash.startsWith('#/')) {
    const qIdx = existingHash.indexOf('?')
    const pathPart = qIdx >= 0 ? existingHash.slice(0, qIdx) : existingHash
    const params = new URLSearchParams(qIdx >= 0 ? existingHash.slice(qIdx + 1) : '')
    params.delete('join')
    params.delete('world')
    params.delete('save')
    params.set(key, value)
    return `${base}${pathPart}?${params.toString()}`
  }
  return `${base}#${key}=${value}`
}

export function withoutHashSessionParams(url: string): string {
  const hashIdx = url.indexOf('#')
  if (hashIdx < 0) return url
  const base = url.slice(0, hashIdx)
  const existingHash = url.slice(hashIdx)
  if (existingHash.startsWith('#/')) {
    const qIdx = existingHash.indexOf('?')
    if (qIdx < 0) return url
    const pathPart = existingHash.slice(0, qIdx)
    const params = new URLSearchParams(existingHash.slice(qIdx + 1))
    params.delete('join')
    params.delete('world')
    params.delete('save')
    const rest = params.toString()
    return rest ? `${base}${pathPart}?${rest}` : `${base}${pathPart}`
  }
  if (
    existingHash.startsWith('#join=') ||
    existingHash.startsWith('#world=') ||
    existingHash.startsWith('#save=')
  ) {
    return base
  }
  return url
}

export function parseHashRoute(hash: string): ParsedHashRoute | null {
  if (!hash.startsWith('#/')) return null
  if (hash.length > 512) return { kind: 'invalid' }
  const body = hash.slice(1)
  const qIdx = body.indexOf('?')
  let rawPath = qIdx >= 0 ? body.slice(0, qIdx) : body
  const rawQuery = qIdx >= 0 ? body.slice(qIdx + 1) : ''
  if (rawPath.length > 1 && rawPath.endsWith('/')) rawPath = rawPath.slice(0, -1)
  if (rawPath === '/') return rawQuery ? { kind: 'invalid' } : { kind: 'store' }

  const segments = rawPath.slice(1).split('/')
  if (segments.some((s) => !s || s === '.' || s === '..')) return { kind: 'invalid' }

  if (segments.length === 1) {
    const [first] = segments
    if (first === 'settings') return rawQuery ? { kind: 'invalid' } : { kind: 'settings' }
    if (first === 'create') return rawQuery ? { kind: 'invalid' } : { kind: 'create' }
    if (first.startsWith('npub1')) {
      if (rawQuery) return { kind: 'invalid' }
      try {
        return { kind: 'profile', author: decodeStrictNpub(first) }
      } catch {
        return { kind: 'invalid' }
      }
    }
    if (first.startsWith('nhash1')) {
      try {
        manifestCid(first)
        return { kind: 'nhash', nhash: first }
      } catch {
        return { kind: 'invalid' }
      }
    }
    return { kind: 'invalid' }
  }

  if (segments.length === 2) {
    if (rawQuery) return { kind: 'invalid' }
    const [npub, name] = segments
    if (!namePattern.test(name)) return { kind: 'invalid' }
    try {
      return { kind: 'listing', author: decodeStrictNpub(npub), name }
    } catch {
      return { kind: 'invalid' }
    }
  }

  if (segments.length === 3 && segments[2] === 'play') {
    const [npub, name] = segments
    if (!namePattern.test(name)) return { kind: 'invalid' }
    let author: string
    try {
      author = decodeStrictNpub(npub)
    } catch {
      return { kind: 'invalid' }
    }
    const params = new URLSearchParams(rawQuery)
    const versions = params.getAll('version')
    if (params.has('nhash') || versions.length > 1) return { kind: 'invalid' }
    if (versions.length && !isVersion(versions[0])) return { kind: 'invalid' }
    return {
      kind: 'play',
      author,
      name,
      ...(versions.length ? { version: versions[0] } : {}),
    }
  }

  return { kind: 'invalid' }
}

export type ParsedPathRoute =
  | { kind: 'profile'; author: string }
  | { kind: 'listing'; author: string; name: string }
  | { kind: 'play'; author: string; name: string; version?: string }
  | { kind: 'invalid' }

/**
 * Parse public path-based web routes:
 * - `/<npub>` (publisher profile)
 * - `/<npub>/<name>` (game listing)
 * - `/<npub>/<name>/play[?version=X.Y.Z]` (direct game play; session secrets stay in `#fragment`)
 *
 * Returns `null` for non-npub paths (`/`, `/create`, assets, etc.) and `{ kind: 'invalid' }`
 * for malformed `/npub1...` paths or disallowed query parameters.
 */
export function parsePathRoute(pathname: string, search = ''): ParsedPathRoute | null {
  if (!pathname.startsWith('/npub1')) return null
  if (pathname.length + search.length > 512) return { kind: 'invalid' }
  let rawPath = pathname
  if (rawPath.length > 1 && rawPath.endsWith('/')) rawPath = rawPath.slice(0, -1)
  const rawQuery = search.startsWith('?') ? search.slice(1) : search
  const segments = rawPath.slice(1).split('/')
  if (segments.some((s) => !s || s === '.' || s === '..')) return { kind: 'invalid' }

  if (segments.length === 1) {
    if (rawQuery) return { kind: 'invalid' }
    try {
      return { kind: 'profile', author: decodeStrictNpub(segments[0]) }
    } catch {
      return { kind: 'invalid' }
    }
  }

  if (segments.length === 2) {
    if (rawQuery) return { kind: 'invalid' }
    const [npub, name] = segments
    if (!namePattern.test(name)) return { kind: 'invalid' }
    try {
      return { kind: 'listing', author: decodeStrictNpub(npub), name }
    } catch {
      return { kind: 'invalid' }
    }
  }

  if (segments.length === 3 && segments[2] === 'play') {
    const [npub, name] = segments
    if (!namePattern.test(name)) return { kind: 'invalid' }
    let author: string
    try {
      author = decodeStrictNpub(npub)
    } catch {
      return { kind: 'invalid' }
    }
    const params = new URLSearchParams(rawQuery)
    for (const key of params.keys()) {
      if (key !== 'version') return { kind: 'invalid' }
    }
    const versions = params.getAll('version')
    if (versions.length > 1) return { kind: 'invalid' }
    if (versions.length && !isVersion(versions[0])) return { kind: 'invalid' }
    return {
      kind: 'play',
      author,
      name,
      ...(versions.length ? { version: versions[0] } : {}),
    }
  }

  return { kind: 'invalid' }
}

export function listingQuery({ author, name }: ListingAddress) {
  if (!/^[0-9a-f]{64}$/.test(author) || !namePattern.test(name)) throw Error('Invalid game listing address.')
  return '?listing=' + npubEncode(author) + '/' + name
}

export function parseListingAddress(search: string, hash = '', pathname = ''): ListingAddress {
  if (hash.startsWith('#/')) {
    const parsed = parseHashRoute(hash)
    if (parsed?.kind === 'listing') return { author: parsed.author, name: parsed.name }
    throw Error('Invalid game listing link.')
  }
  if (!hash && pathname) {
    const pathRoute = parsePathRoute(pathname, search)
    if (pathRoute?.kind === 'listing') return { author: pathRoute.author, name: pathRoute.name }
    if (pathRoute) throw Error('Invalid game listing link.')
  }
  if (search.length > 512) throw Error('Invalid game listing link.')
  const params = new URLSearchParams(search)
  const paths = params.getAll('listing')
  if (paths.length !== 1 || [...params.keys()].some((k) => k !== 'listing'))
    throw Error('Invalid game listing link.')
  const [npub, name, ...rest] = paths[0].split('/')
  if (rest.length || !name || !namePattern.test(name)) throw Error('Invalid game listing link.')
  return { author: decodeStrictNpub(npub), name }
}

export function parseProfileAddress(hash: string, pathname = ''): ProfileAddress {
  if (hash.startsWith('#/')) {
    const parsed = parseHashRoute(hash)
    if (parsed?.kind === 'profile') return { author: parsed.author }
    throw Error('Invalid profile link.')
  }
  if (!hash && pathname) {
    const pathRoute = parsePathRoute(pathname)
    if (pathRoute?.kind === 'profile') return { author: pathRoute.author }
  }
  throw Error('Invalid profile link.')
}

export function parseNhashAddress(hash: string): NhashAddress {
  const parsed = parseHashRoute(hash)
  if (parsed?.kind === 'nhash') return { nhash: parsed.nhash }
  throw Error('Invalid game hash link.')
}

export function parseAddress(input: string, hash = '', pathname = ''): GameAddress {
  const hashInput = input.startsWith('#/') ? input : hash.startsWith('#/') ? hash : ''
  if (hashInput) {
    const parsed = parseHashRoute(hashInput)
    if (parsed?.kind === 'play') {
      return {
        author: parsed.author,
        name: parsed.name,
        ...(parsed.version ? { version: parsed.version } : {}),
      }
    }
    throw Error('Invalid game link.')
  }
  if (input.startsWith('/npub1')) {
    const qIdx = input.indexOf('?')
    const rawPath = qIdx >= 0 ? input.slice(0, qIdx) : input
    const rawSearch = qIdx >= 0 ? input.slice(qIdx) : ''
    const parsed = parsePathRoute(rawPath, rawSearch)
    if (parsed?.kind === 'play') {
      return {
        author: parsed.author,
        name: parsed.name,
        ...(parsed.version ? { version: parsed.version } : {}),
      }
    }
    throw Error('Invalid game link.')
  }
  if (pathname && pathname.startsWith('/npub1')) {
    const parsed = parsePathRoute(pathname, input)
    if (parsed?.kind === 'play') {
      return {
        author: parsed.author,
        name: parsed.name,
        ...(parsed.version ? { version: parsed.version } : {}),
      }
    }
    throw Error('Invalid game link.')
  }
  if (input.length > 512) throw Error('Invalid game link.')
  const params = new URLSearchParams(input)
  const paths = [...params.getAll('game'), ...params.getAll('')]
  const versions = params.getAll('version')
  if (paths.length !== 1 || params.has('nhash') || versions.length > 1) throw Error('Invalid game link.')
  const [npub, name, ...rest] = paths[0].split('/')
  if (rest.length || !name || !namePattern.test(name) || (versions.length && !isVersion(versions[0])))
    throw Error('Invalid game link.')
  return {
    author: decodeStrictNpub(npub),
    name,
    ...(versions.length ? { version: versions[0] } : {}),
  }
}
