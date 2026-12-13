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

export function listingQuery({ author, name }: ListingAddress) {
  if (!/^[0-9a-f]{64}$/.test(author) || !namePattern.test(name)) throw Error('Invalid game listing address.')
  return '?listing=' + npubEncode(author) + '/' + name
}

export function parseListingAddress(search: string): ListingAddress {
  if (search.length > 512) throw Error('Invalid game listing link.')
  const params = new URLSearchParams(search)
  const paths = params.getAll('listing')
  if (paths.length !== 1 || [...params.keys()].some((k) => k !== 'listing'))
    throw Error('Invalid game listing link.')
  const [npub, name, ...rest] = paths[0].split('/')
  if (rest.length || !/^npub1[a-z0-9]{58}$/.test(npub) || !name || !namePattern.test(name))
    throw Error('Invalid game listing link.')
  const key = decode(npub)
  if (key.type !== 'npub' || npubEncode(key.data) !== npub) throw Error('Invalid publisher.')
  return { author: key.data, name }
}

export function parseAddress(search: string): GameAddress {
  if (search.length > 512) throw Error('Invalid game link.')
  const params = new URLSearchParams(search)
  const paths = [...params.getAll('game'), ...params.getAll('')]
  const versions = params.getAll('version')
  const pins = params.getAll('nhash')
  if (paths.length !== 1 || versions.length + pins.length > 1) throw Error('Invalid game link.')
  if (pins.length) manifestCid(pins[0])
  const [npub, name, ...rest] = paths[0].split('/')
  if (
    rest.length ||
    !/^npub1[a-z0-9]{58}$/.test(npub) ||
    !name ||
    !namePattern.test(name) ||
    (versions.length && !isVersion(versions[0]))
  )
    throw Error('Invalid game link.')
  const key = decode(npub)
  if (key.type !== 'npub' || npubEncode(key.data) !== npub) throw Error('Invalid publisher.')
  return {
    author: key.data,
    name,
    ...(pins.length ? { nhash: pins[0] } : {}),
    ...(versions.length ? { version: versions[0] } : {}),
  }
}
