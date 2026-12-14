import {
  extractSessionHash,
  manifestHash,
  parseAddress,
  parseHashRoute,
  playHash,
} from './haps-address.ts'
import { previousPin, shelf } from './shelf.ts'

export const GAMES_ORIGIN = 'https://games.iris.to'

export type LocationLike = {
  origin: string
  pathname: string
  search: string
  hash: string
}

export type PlayerMatch = {
  kind: 'pond' | 'sandbox' | 'watch'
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
      view: 'store' | 'profile' | 'listing' | 'settings' | 'create' | 'package' | 'invalid'
      url: string
      packageKey?: string
      author?: string
      packageName?: string
      nhash?: string
      hash: string
    }
  | {
      kind: 'pond' | 'sandbox-dev' | 'watch'
      featured: boolean
      key: string
      url: string
      author?: string
      packageName?: string
      nhash?: string
      hash: string
    }

export function pondPlayHash(): string {
  if (shelf.pond.query === '?pond') return '?pond'
  return playHash({
    author: shelf.author,
    name: 'pond-hop',
    nhash: manifestHash(shelf.pond.manifest),
  })
}

function isBundledPondPlay(author: string, name: string, nhash?: string, version?: string): boolean {
  if (version) return false
  if (author !== shelf.author || name !== 'pond-hop') return false
  if (shelf.pond.query === '?pond') return !nhash
  return nhash === manifestHash(shelf.pond.manifest)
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

export function packageIdentity(target: string, hash: string): {
  key: string
  author?: string
  packageName?: string
  nhash?: string
} {
  const sessionPart = extractSessionHash(hash || (target.startsWith('#/') ? target : ''))
  if (target.startsWith('#/')) {
    const parsed = parseHashRoute(target)
    if (parsed?.kind === 'play') {
      const base = `pkg:${parsed.author}/${parsed.name}`
      const pinPart = parsed.nhash ? `@${parsed.nhash}` : parsed.version ? `@v:${parsed.version}` : ''
      return {
        key: `${base}${pinPart}${sessionPart}`,
        author: parsed.author,
        packageName: parsed.name,
        nhash: parsed.nhash,
      }
    }
    if (parsed?.kind === 'nhash') {
      return {
        key: `nhash:${parsed.nhash}${sessionPart}`,
        nhash: parsed.nhash,
      }
    }
  }
  try {
    const addr = parseAddress(target)
    const base = `pkg:${addr.author}/${addr.name}`
    const pinPart = addr.nhash ? `@${addr.nhash}` : addr.version ? `@v:${addr.version}` : ''
    return {
      key: `${base}${pinPart}${sessionPart}`,
      author: addr.author,
      packageName: addr.name,
      nhash: addr.nhash,
    }
  } catch {
    return { key: `raw:${target}${sessionPart}` }
  }
}

export function isCreatePath(pathname: string): boolean {
  return pathname === '/create' || pathname === '/create/' || pathname === '/create.html'
}

export function classifyRoute(loc: LocationLike): ClassifiedRoute {
  const hash = loc.hash || ''
  const search = normalizeSearch(loc.search || '', hash)
  const pathname = loc.pathname || '/'
  const url = pathname + search + hash

  if (hash.startsWith('#watch=')) {
    return { kind: 'watch', featured: false, key: 'watch:' + hash, url, hash }
  }

  if (hash.startsWith('#/')) {
    const parsed = parseHashRoute(hash)
    const sessionHash = extractSessionHash(hash)
    if (!parsed || parsed.kind === 'invalid') {
      return { kind: 'library', view: 'invalid', url, hash }
    }
    if (parsed.kind === 'store') {
      return { kind: 'library', view: 'store', url, hash }
    }
    if (parsed.kind === 'settings') {
      return { kind: 'library', view: 'settings', url, hash }
    }
    if (parsed.kind === 'create') {
      return { kind: 'library', view: 'create', url, hash }
    }
    if (parsed.kind === 'profile') {
      return { kind: 'library', view: 'profile', url, author: parsed.author, hash }
    }
    if (parsed.kind === 'listing') {
      return {
        kind: 'library',
        view: 'listing',
        url,
        author: parsed.author,
        packageName: parsed.name,
        hash,
      }
    }
    if (parsed.kind === 'play') {
      if (!sessionHash && isBundledPondPlay(parsed.author, parsed.name, parsed.nhash, parsed.version)) {
        return {
          kind: 'pond',
          featured: true,
          key: 'featured:pond',
          url,
          author: parsed.author,
          packageName: parsed.name,
          nhash: parsed.nhash,
          hash: '',
        }
      }
      const id = packageIdentity(hash, hash)
      return {
        kind: 'library',
        view: 'package',
        url,
        packageKey: id.key,
        author: parsed.author,
        packageName: parsed.name,
        nhash: parsed.nhash,
        hash: sessionHash,
      }
    }
    if (parsed.kind === 'nhash') {
      const id = packageIdentity(hash, hash)
      return {
        kind: 'library',
        view: 'package',
        url,
        packageKey: id.key,
        nhash: parsed.nhash,
        hash: sessionHash,
      }
    }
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
  if (!hash && params.has('listing')) {
    return { kind: 'library', view: 'listing', url, hash }
  }
  if (!hash && params.has('settings')) {
    return { kind: 'library', view: 'settings', url, hash }
  }
  if (isCreatePath(pathname)) {
    return { kind: 'library', view: 'create', url, hash }
  }
  return { kind: 'library', view: 'store', url, hash }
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
    if (
      !route.author &&
      route.nhash &&
      route.nhash === player.nhash &&
      (route.hash || '') === (player.hash || '')
    ) {
      return true
    }
    return false
  }
  return route.key === player.key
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
  if (currentHash.startsWith('#/')) {
    const parsed = parseHashRoute(currentHash)
    return parsed?.kind === 'play' || parsed?.kind === 'nhash'
  }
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
