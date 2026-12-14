import { guideLinks } from './site-links'
import { parseHashRoute, settingsHash } from './haps-address'
export const gamesOrigin = 'https://games.iris.to'
export const onGames = location.origin === gamesOrigin
export const gameLibrary = onGames ? gamesOrigin + '/' : '/'
export const settingsRoute = './' + settingsHash
export const createRoute = guideLinks(new URL(location.href)).create

export function arcade() {
  if (location.hash.startsWith('#watch=')) return 'watch'
  if (location.search === '?sandbox') return 'sandbox'
  return ''
}

export function hasPackageLink() {
  if (location.hash.startsWith('#/')) {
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
