import { listingHash, parseAddress, parseHashRoute, parseListingAddress, playHash } from './haps-address.ts'
import { parseWatch } from './live/links.ts'

// Return only a local fragment. Never hand a pasted origin or an arbitrary path to navigation.
export function searchAddress(input: string): string | undefined {
  const value = input.trim()
  if (!value || value.length > 1024 || /[\s\\]/.test(value)) return
  const site = /^(?:https:\/\/)?games\.iris\.to(?=[/?#]|$)/i.exec(value)
  let rest = site ? value.slice(site[0].length) : value
  if (site && /^\/?(?:create(?:\.html)?\/?)?$/.test(rest)) return rest.includes('create') ? '#/create' : '#/'
  if (site && /^\/?\?/.test(rest)) {
    const [search, session, extra] = rest.replace(/^\//, '').split('#')
    if (extra !== undefined) return
    if (search === '?settings' && !session) return '#/settings'
    if (session && !/^(?:join|world|save)=[a-z0-9.]+$/.test(session)) return
    try {
      if (search.startsWith('?listing=') && !session) return listingHash(parseListingAddress(search))
      const address = parseAddress(search)
      const route = playHash(address)
      const params = [address.version && 'version=' + encodeURIComponent(address.version), session].filter(Boolean)
      rest = route + (params.length ? (route.includes('?') ? '&' : '?') + params.join('&') : '')
    } catch { return }
  }
  if (rest.startsWith('/#')) rest = rest.slice(1)
  if (site && parseWatch(rest)) return rest
  const hash = rest.startsWith('#/') ? rest : '#/' + rest.replace(/^\//, '')
  if (hash.indexOf('?') !== hash.lastIndexOf('?') || hash.includes('#', 1)) return
  const route = parseHashRoute(hash)
  if (!route || route.kind === 'invalid') return
  if (!site && !rest.startsWith('#/') && !/^(profile|listing|play|nhash)$/.test(route.kind)) return
  const params = new URLSearchParams(hash.split('?')[1])
  const allowed = route.kind === 'play' ? ['nhash', 'version'] : []
  const sessions = ['join', 'world', 'save']
  if (sessions.filter((key) => params.has(key)).length > 1) return
  for (const [key, val] of params) {
    if (params.getAll(key).length !== 1 || !val || ![...allowed, ...sessions].includes(key)) return
    if (key === 'join' && !/^0[23][a-f0-9]{64}\.[a-f0-9]{32,64}$/.test(val)) return
    if (key === 'world' && !/^[a-f0-9]{32,64}$/.test(val)) return
    if (key === 'save' && !/^nhash1[a-z0-9]{1,128}$/.test(val)) return
  }
  return hash
}
