import { fromHex, nhashDecode, nhashEncode, objectKeyFromHex, toHex } from '@hashtree/core'
import { decode, npubEncode } from 'nostr-tools/nip19'

export const gameTarget = 'iris-game-v1'
// version is accepted only when opening an old link. New pins are file manifests.
export type GameAddress = { author: string; name: string; nhash?: string; version?: string }
const namePattern = /^[a-z0-9_-]{1,100}$/
const versionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w-]+(?:\.[\w-]+)*))?(?:\+[\w-]+(?:\.[\w-]+)*)?$/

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

export function gameQuery({ author, name, nhash }: Omit<GameAddress, 'version'>) {
  if (!/^[0-9a-f]{64}$/.test(author) || !namePattern.test(name)) throw Error('Invalid game address.')
  if (nhash !== undefined) manifestCid(nhash)
  return '?game=' + npubEncode(author) + '/' + name + (nhash ? '&nhash=' + nhash : '')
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
  | { kind: 'play'; author: string; name: string; nhash?: string; version?: string }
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

export function listingHash({ author, name }: ListingAddress): string {
  if (!/^[0-9a-f]{64}$/.test(author) || !namePattern.test(name)) throw Error('Invalid game listing address.')
  return '#/' + npubEncode(author) + '/' + name
}

export function playHash({ author, name, nhash }: Omit<GameAddress, 'version'>): string {
  if (!/^[0-9a-f]{64}$/.test(author) || !namePattern.test(name)) throw Error('Invalid game address.')
  if (nhash !== undefined) manifestCid(nhash)
  return '#/' + npubEncode(author) + '/' + name + '/play' + (nhash ? '?nhash=' + nhash : '')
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
    const pins = params.getAll('nhash')
    if (versions.length + pins.length > 1) return { kind: 'invalid' }
    if (pins.length) {
      try {
        manifestCid(pins[0])
      } catch {
        return { kind: 'invalid' }
      }
    }
    if (versions.length && !isVersion(versions[0])) return { kind: 'invalid' }
    return {
      kind: 'play',
      author,
      name,
      ...(pins.length ? { nhash: pins[0] } : {}),
      ...(versions.length ? { version: versions[0] } : {}),
    }
  }

  return { kind: 'invalid' }
}

export function listingQuery({ author, name }: ListingAddress) {
  if (!/^[0-9a-f]{64}$/.test(author) || !namePattern.test(name)) throw Error('Invalid game listing address.')
  return '?listing=' + npubEncode(author) + '/' + name
}

export function parseListingAddress(search: string, hash = ''): ListingAddress {
  if (hash.startsWith('#/')) {
    const parsed = parseHashRoute(hash)
    if (parsed?.kind === 'listing') return { author: parsed.author, name: parsed.name }
    throw Error('Invalid game listing link.')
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

export function parseProfileAddress(hash: string): ProfileAddress {
  const parsed = parseHashRoute(hash)
  if (parsed?.kind === 'profile') return { author: parsed.author }
  throw Error('Invalid profile link.')
}

export function parseNhashAddress(hash: string): NhashAddress {
  const parsed = parseHashRoute(hash)
  if (parsed?.kind === 'nhash') return { nhash: parsed.nhash }
  throw Error('Invalid game hash link.')
}

export function parseAddress(input: string, hash = ''): GameAddress {
  const hashInput = input.startsWith('#/') ? input : hash.startsWith('#/') ? hash : ''
  if (hashInput) {
    const parsed = parseHashRoute(hashInput)
    if (parsed?.kind === 'play') {
      return {
        author: parsed.author,
        name: parsed.name,
        ...(parsed.nhash ? { nhash: parsed.nhash } : {}),
        ...(parsed.version ? { version: parsed.version } : {}),
      }
    }
    throw Error('Invalid game link.')
  }
  if (input.length > 512) throw Error('Invalid game link.')
  const params = new URLSearchParams(input)
  const paths = [...params.getAll('game'), ...params.getAll('')]
  const versions = params.getAll('version')
  const pins = params.getAll('nhash')
  if (paths.length !== 1 || versions.length + pins.length > 1) throw Error('Invalid game link.')
  if (pins.length) manifestCid(pins[0])
  const [npub, name, ...rest] = paths[0].split('/')
  if (rest.length || !name || !namePattern.test(name) || (versions.length && !isVersion(versions[0])))
    throw Error('Invalid game link.')
  return {
    author: decodeStrictNpub(npub),
    name,
    ...(pins.length ? { nhash: pins[0] } : {}),
    ...(versions.length ? { version: versions[0] } : {}),
  }
}
