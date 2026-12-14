import { guideLinks } from './site-links'
import { shelf, previousPin } from './shelf'
import { extractSessionHash, manifestHash, parseHashRoute, settingsHash } from './haps-address'
export const gamesOrigin = 'https://games.iris.to'
export const onGames = location.origin === gamesOrigin
export const gameLibrary = onGames ? gamesOrigin + '/' : '/'
export const settingsRoute = './' + settingsHash
export const createRoute = guideLinks(new URL(location.href)).create
if (!location.hash) {
  const pin = previousPin(location.search)
  if (pin !== location.search) history.replaceState(null, '', pin)
}
export function isFeatured(id: 'pond') {
  if (location.hash.startsWith('#/')) {
    const parsed = parseHashRoute(location.hash)
    if (parsed?.kind !== 'play' || parsed.version || extractSessionHash(location.hash)) return false
    if (parsed.author !== shelf.author || parsed.name !== 'pond-hop') return false
    return shelf[id].query === '?pond' ? !parsed.nhash : parsed.nhash === manifestHash(shelf[id].manifest)
  }
  return !location.hash && location.search === shelf[id].query
}
export function usePublicBlocks(id: 'pond') {
  return onGames && isFeatured(id)
}

export function arcade() {
  if (location.hash.startsWith('#watch=')) return 'watch'
  if (isFeatured('pond') || (!location.hash && location.search === '?pond')) return 'pond'
  if (location.search === '?sandbox') return 'sandbox'
  return ''
}

export function hasPackageLink() {
  if (location.hash.startsWith('#/')) {
    if (isFeatured('pond')) return false
    const parsed = parseHashRoute(location.hash)
    return parsed?.kind === 'play' || parsed?.kind === 'nhash'
  }
  const params = new URLSearchParams(location.search)
  return (
    (!location.hash ||
      location.hash.startsWith('#join=') ||
      location.hash.startsWith('#save=') ||
      location.hash.startsWith('#world=')) &&
    (params.has('game') || params.has(''))
  )
}

export function hasProfileLink() {
  return parseHashRoute(location.hash)?.kind === 'profile'
}

export function hasListingLink() {
  if (location.hash.startsWith('#/')) {
    return parseHashRoute(location.hash)?.kind === 'listing'
  }
  return !location.hash && new URLSearchParams(location.search).has('listing')
}

export function hasSettingsLink() {
  if (location.hash.startsWith('#/')) {
    return parseHashRoute(location.hash)?.kind === 'settings'
  }
  return !location.hash && new URLSearchParams(location.search).has('settings')
}

export function hasCreateLink() {
  if (location.hash.startsWith('#/')) {
    return parseHashRoute(location.hash)?.kind === 'create'
  }
  const p = location.pathname
  return p === '/create' || p === '/create/' || p === '/create.html'
}

export function hasInvalidHashLink() {
  return location.hash.startsWith('#/') && parseHashRoute(location.hash)?.kind === 'invalid'
}

export function showLibrary() {
  return !arcade()
}
