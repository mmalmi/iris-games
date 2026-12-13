import { parseAddress } from './haps-address.ts'
import { previousPin, shelf } from './shelf.ts'

export const GAMES_ORIGIN = 'https://games.iris.to'
export const WORLDS_ORIGIN = 'https://worlds.iris.to'

export type LocationLike = {
  origin: string
  pathname: string
  search: string
  hash: string
}

export type PlayerMatch = {
  kind: 'worlds' | 'pond' | 'sandbox' | 'watch'
  key: string
  url: string
  local?: boolean
  localId?: number
  author?: string
  packageName?: string
  nhash?: string
  hash?: string
}

export type ClassifiedRoute =
  | {
      kind: 'library'
      view: 'store' | 'listing' | 'settings' | 'package'
      url: string
      packageKey?: string
      author?: string
      packageName?: string
      nhash?: string
      hash: string
    }
  | {
      kind: 'pond' | 'worlds' | 'sandbox-dev' | 'watch'
      featured: boolean
      key: string
      url: string
      author?: string
      packageName?: string
      nhash?: string
      hash: string
    }

export function normalizeSearch(search: string, hash: string): string {
  return hash ? search : previousPin(search)
}

export function isPackageHash(hash: string): boolean {
  return (
    !hash ||
    hash.startsWith('#join=') ||
    hash.startsWith('#save=') ||
    hash.startsWith('#world=')
  )
}

export function isPackageSearch(search: string, hash: string): boolean {
  const params = new URLSearchParams(search)
  return isPackageHash(hash) && (params.has('game') || params.has(''))
}

export function packageIdentity(search: string, hash: string): {
  key: string
  author?: string
  packageName?: string
  nhash?: string
} {
  try {
    const addr = parseAddress(search)
    const base = `pkg:${addr.author}/${addr.name}`
    const pinPart = addr.nhash ? `@${addr.nhash}` : addr.version ? `@v:${addr.version}` : ''
    const hashPart = hash ? hash : ''
    return {
      key: `${base}${pinPart}${hashPart}`,
      author: addr.author,
      packageName: addr.name,
      nhash: addr.nhash,
    }
  } catch {
    return { key: `raw:${search}${hash}` }
  }
}

export function classifyRoute(loc: LocationLike): ClassifiedRoute {
  const onGames = loc.origin === GAMES_ORIGIN
  const onWorlds = loc.origin === WORLDS_ORIGIN
  const hash = loc.hash || ''
  const search = normalizeSearch(loc.search || '', hash)
  const pathname = loc.pathname || '/'
  const url = pathname + search + hash

  if (hash.startsWith('#watch=')) {
    return { kind: 'watch', featured: false, key: 'watch:' + hash, url, hash }
  }
  if (!hash && (search === shelf.pond.query || search === '?pond')) {
    const id = packageIdentity(shelf.pond.query, '')
    return {
      kind: 'pond',
      featured: true,
      key: 'featured:pond',
      url,
      author: id.author,
      packageName: id.packageName,
      nhash: id.nhash,
      hash,
    }
  }
  if (search === '?sandbox') {
    return { kind: 'sandbox-dev', featured: false, key: 'sandbox-dev', url, hash }
  }
  if (!hash && search === shelf.worlds.query) {
    const id = packageIdentity(shelf.worlds.query, '')
    return {
      kind: 'worlds',
      featured: true,
      key: 'featured:worlds',
      url,
      author: id.author,
      packageName: id.packageName,
      nhash: id.nhash,
      hash,
    }
  }
  if (hash.startsWith('#game=')) {
    return { kind: 'worlds', featured: false, key: 'legacy:' + hash, url, hash }
  }
  if (hash.startsWith('#nhash1')) {
    return { kind: 'worlds', featured: false, key: 'worlds:' + hash, url, hash }
  }

  if (isPackageSearch(search, hash)) {
    const id = packageIdentity(search, hash)
    return {
      kind: 'library',
      view: 'package',
      url,
      packageKey: id.key,
      author: id.author,
      packageName: id.packageName,
      nhash: id.nhash,
      hash,
    }
  }

  const params = new URLSearchParams(search)
  if (!onWorlds && !hash && params.has('listing')) {
    return { kind: 'library', view: 'listing', url, hash }
  }
  if (!onWorlds && !hash && params.has('settings')) {
    return { kind: 'library', view: 'settings', url, hash }
  }
  if (onGames ? !params.has('worlds') : !onWorlds && search === '?games') {
    return { kind: 'library', view: 'store', url, hash }
  }

  const id = packageIdentity(shelf.worlds.query, '')
  return {
    kind: 'worlds',
    featured: true,
    key: 'featured:worlds',
    url,
    author: id.author,
    packageName: id.packageName,
    nhash: id.nhash,
    hash,
  }
}

export function isDockableMenuRoute(route: ClassifiedRoute): boolean {
  return route.kind === 'library' && route.view !== 'package'
}

export function playerMatchesRoute(
  player: PlayerMatch,
  route: ClassifiedRoute,
  historyState: unknown,
): boolean {
  if (player.local) {
    const localState =
      historyState && typeof historyState === 'object' && 'irisLocalPlayer' in historyState
        ? (historyState as { irisLocalPlayer?: unknown }).irisLocalPlayer
        : undefined
    return typeof player.localId === 'number' && localState === player.localId
  }
  if (route.kind === 'library') {
    if (route.view !== 'package') return false
    if (route.packageKey && route.packageKey === player.key) return true
    if (
      route.author &&
      route.packageName &&
      route.author === player.author &&
      route.packageName === player.packageName &&
      (!route.nhash || route.nhash === player.nhash) &&
      (route.hash || '') === (player.hash || '')
    ) {
      return true
    }
    return false
  }
  if (route.key === player.key) return true
  if (
    player.kind === 'worlds' &&
    route.kind === 'worlds' &&
    player.key === 'featured:worlds' &&
    route.key === 'featured:worlds'
  ) {
    return true
  }
  return false
}

export function playerMatchesGameAddress(
  player: PlayerMatch,
  match: { author: string; packageName: string; nhash?: string; hash?: string },
): boolean {
  if (player.local || player.kind === 'watch') return false
  if (!player.author || !player.packageName) return false
  if (player.author !== match.author || player.packageName !== match.packageName) return false
  if (match.nhash && player.nhash && match.nhash !== player.nhash) return false
  const wantedHash = match.hash || ''
  const activeHash = player.hash || ''
  if (wantedHash && wantedHash !== activeHash) return false
  return true
}

export function shouldReplaceHistoryForLaunch(currentSearch: string, currentHash: string): boolean {
  return isPackageSearch(currentSearch, currentHash)
}

export function isSameOriginUrl(href: string, currentOrigin: string, currentHref: string): URL | null {
  try {
    const resolved = new URL(href, currentHref)
    if (resolved.origin !== currentOrigin) return null
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null
    return resolved
  } catch {
    return null
  }
}
