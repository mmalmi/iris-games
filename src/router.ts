import {
  extractSessionHash,
  parseAddress,
  parseHashRoute,
  parsePathRoute,
} from './haps-address.ts'

export const GAMES_ORIGIN = 'https://games.iris.to'

export type LocationLike = {
  origin: string
  pathname: string
  search: string
  hash: string
}

export type PlayerMatch = {
  kind: 'sandbox' | 'watch'
  key: string
  url: string
  local?: boolean
  localId?: number
  author?: string
  packageName?: string
  nhash?: string
  hash?: string
  releaseId?: string
  payload?: string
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
      kind: 'sandbox-dev' | 'watch'
      key: string
      url: string
      author?: string
      packageName?: string
      nhash?: string
      hash: string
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
      const versionPart = parsed.version ? `@v:${parsed.version}` : ''
      return {
        key: `${base}${versionPart}${sessionPart}`,
        author: parsed.author,
        packageName: parsed.name,
      }
    }
    if (parsed?.kind === 'nhash') {
      return {
        key: `nhash:${parsed.nhash}${sessionPart}`,
        nhash: parsed.nhash,
      }
    }
  }
  if (target.startsWith('/npub1')) {
    const qIdx = target.indexOf('?')
    const rawPath = qIdx >= 0 ? target.slice(0, qIdx) : target
    const rawSearch = qIdx >= 0 ? target.slice(qIdx) : ''
    const parsed = parsePathRoute(rawPath, rawSearch)
    if (parsed?.kind === 'play') {
      const base = `pkg:${parsed.author}/${parsed.name}`
      const versionPart = parsed.version ? `@v:${parsed.version}` : ''
      return {
        key: `${base}${versionPart}${sessionPart}`,
        author: parsed.author,
        packageName: parsed.name,
      }
    }
  }
  try {
    const addr = parseAddress(target)
    const base = `pkg:${addr.author}/${addr.name}`
    const versionPart = addr.version ? `@v:${addr.version}` : ''
    return {
      key: `${base}${versionPart}${sessionPart}`,
      author: addr.author,
      packageName: addr.name,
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
  const search = loc.search || ''
  const pathname = loc.pathname || '/'
  const url = pathname + search + hash

  if (hash.startsWith('#watch=')) {
    return { kind: 'watch', key: 'watch:' + hash, url, hash }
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
      const id = packageIdentity(hash, hash)
      return {
        kind: 'library',
        view: 'package',
        url,
        packageKey: id.key,
        author: parsed.author,
        packageName: parsed.name,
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

  const pathParsed = parsePathRoute(pathname, search)
  if (pathParsed) {
    if (pathParsed.kind === 'invalid') {
      return { kind: 'library', view: 'invalid', url, hash }
    }
    if (pathParsed.kind === 'profile') {
      if (hash) return { kind: 'library', view: 'invalid', url, hash }
      return { kind: 'library', view: 'profile', url, author: pathParsed.author, hash }
    }
    if (pathParsed.kind === 'listing') {
      if (hash) return { kind: 'library', view: 'invalid', url, hash }
      return {
        kind: 'library',
        view: 'listing',
        url,
        author: pathParsed.author,
        packageName: pathParsed.name,
        hash,
      }
    }
    if (pathParsed.kind === 'play') {
      if (!isPackageHash(hash)) return { kind: 'library', view: 'invalid', url, hash }
      const id = packageIdentity(pathname + search, hash)
      return {
        kind: 'library',
        view: 'package',
        url,
        packageKey: id.key,
        author: pathParsed.author,
        packageName: pathParsed.name,
        hash: extractSessionHash(hash),
      }
    }
  }

  if (search === '?sandbox' || new URLSearchParams(search).has('sandbox')) {
    return { kind: 'sandbox-dev', key: 'sandbox-dev', url, hash }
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
  match: { author: string; packageName: string; nhash?: string; hash?: string; releaseId?: string; payload?: string },
): boolean {
  if (player.local || player.kind === 'watch') return false
  if (!player.author || !player.packageName) return false
  if (player.author !== match.author || player.packageName !== match.packageName) return false
  if (match.nhash && player.nhash && match.nhash !== player.nhash) return false
  if (match.releaseId && player.releaseId && match.releaseId !== player.releaseId) return false
  if (match.payload && player.payload && match.payload !== player.payload) return false
  const wantedHash = match.hash || ''
  const activeHash = player.hash || ''
  if (wantedHash && wantedHash !== activeHash) return false
  return true
}

export function shouldReplaceHistoryForLaunch(
  currentSearch: string,
  currentHash: string,
  currentPathname = '/',
): boolean {
  if (currentHash.startsWith('#/')) {
    const parsed = parseHashRoute(currentHash)
    return parsed?.kind === 'play' || parsed?.kind === 'nhash'
  }
  if (parsePathRoute(currentPathname, currentSearch)?.kind === 'play') {
    return true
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
