import {
  isValidJoinToken,
  listingHash,
  listingPath,
  parseAddress,
  parseHashRoute,
  parseListingAddress,
  playHash,
  playPath,
  profilePath,
} from './haps-address.ts'
import { parseWatch } from './live/links.ts'
import { usesPathRoutes } from './site-links.ts'

// Return only a local path or fragment. Never hand a pasted origin or an arbitrary path to navigation.
export function searchAddress(input: string, preferPathRoutes = usesPathRoutes()): string | undefined {
  const value = input.trim()
  if (!value || value.length > 1024 || /[\s\\]/.test(value)) return
  const site = /^(?:https:\/\/)?games\.iris\.to(?=[/?#]|$)/i.exec(value)
  let rest = site ? value.slice(site[0].length) : value
  if (site && /^\/?(?:create(?:\.html)?\/?)?$/.test(rest)) {
    return rest.includes('create') ? (preferPathRoutes ? '/create' : '#/create') : preferPathRoutes ? '/' : '#/'
  }
  if (site && /^\/?\?/.test(rest)) {
    const [search, session, extra] = rest.replace(/^\//, '').split('#')
    if (extra !== undefined) return
    if (search === '?settings' && !session) return '#/settings'
    if (session && !/^(?:join|world|save)=[A-Za-z0-9_-]+$/.test(session)) return
    try {
      if (search.startsWith('?listing=') && !session) {
        const addr = parseListingAddress(search)
        return preferPathRoutes ? listingPath(addr) : listingHash(addr)
      }
      const address = parseAddress(search)
      const route = playHash(address)
      const params = [address.version && 'version=' + encodeURIComponent(address.version), session].filter(Boolean)
      rest = route + (params.length ? (route.includes('?') ? '&' : '?') + params.join('&') : '')
    } catch { return }
  }
  if (rest.startsWith('/#')) rest = rest.slice(1)
  if (site && parseWatch(rest)) return rest

  // Handle clean path URLs with a trailing #join=/#world=/#save= session fragment (e.g. games.iris.to/npub/game/play#join=...)
  let pathSession = ''
  if (!rest.startsWith('#/')) {
    const hashIdx = rest.indexOf('#')
    if (hashIdx >= 0) {
      pathSession = rest.slice(hashIdx + 1)
      if (!/^(?:join|world|save)=[A-Za-z0-9_-]+$/.test(pathSession)) return
      rest = rest.slice(0, hashIdx)
    }
  }

  const hash = rest.startsWith('#/') ? rest : '#/' + rest.replace(/^\//, '')
  if (hash.indexOf('?') !== hash.lastIndexOf('?') || hash.includes('#', 1)) return
  const route = parseHashRoute(hash)
  if (!route || route.kind === 'invalid') return
  if (!site && !rest.startsWith('#/') && !/^(profile|listing|play|nhash)$/.test(route.kind)) return
  const params = new URLSearchParams(hash.split('?')[1])
  if (pathSession) {
    if (route.kind !== 'play') return
    const eqIdx = pathSession.indexOf('=')
    const key = pathSession.slice(0, eqIdx)
    const val = pathSession.slice(eqIdx + 1)
    if (params.has(key)) return
    params.set(key, val)
  }
  const allowed = route.kind === 'play' ? ['version'] : []
  const sessions = ['join', 'world', 'save']
  if (sessions.filter((key) => params.has(key)).length > 1) return
  for (const [key, val] of params) {
    if (params.getAll(key).length !== 1 || !val || ![...allowed, ...sessions].includes(key)) return
    if (key === 'join' && !isValidJoinToken(val)) return
    if (key === 'world' && !/^[a-f0-9]{32,64}$/.test(val)) return
    if (key === 'save' && !/^nhash1[a-z0-9]{1,128}$/.test(val)) return
  }

  if (preferPathRoutes) {
    if (route.kind === 'profile') return profilePath({ author: route.author })
    if (route.kind === 'listing') return listingPath({ author: route.author, name: route.name })
    if (route.kind === 'play') {
      const version = params.get('version')
      const sessionKey = sessions.find((key) => params.has(key))
      const sessionFrag = sessionKey ? `#${sessionKey}=${params.get(sessionKey)}` : ''
      const queryPart = version ? `?version=${encodeURIComponent(version)}` : ''
      return `${playPath({ author: route.author, name: route.name })}${queryPart}${sessionFrag}`
    }
    if (route.kind === 'create') return '/create'
    if (route.kind === 'store') return '/'
  }

  if (pathSession) {
    const base = hash.split('?')[0]
    const qs = params.toString()
    return qs ? `${base}?${qs}` : base
  }
  return hash
}
