import { guideLinks } from './site-links'
import { shelf, previousPin } from './shelf'
export const gamesOrigin = 'https://games.iris.to'
export const onGames = location.origin === gamesOrigin
export const gameLibrary = onGames ? gamesOrigin + '/' : '/'
export const settingsRoute = '/?settings'
export const createRoute = guideLinks(new URL(location.href)).create
if (!location.hash) {
  const pin = previousPin(location.search)
  if (pin !== location.search) history.replaceState(null, '', pin)
}
export function isFeatured(id: 'pond') {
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
  const params = new URLSearchParams(location.search)
  return (
    (!location.hash ||
      location.hash.startsWith('#join=') ||
      location.hash.startsWith('#save=') ||
      location.hash.startsWith('#world=')) &&
    (params.has('game') || params.has(''))
  )
}

export function hasListingLink() {
  return !location.hash && new URLSearchParams(location.search).has('listing')
}

export function hasSettingsLink() {
  return !location.hash && new URLSearchParams(location.search).has('settings')
}

export function hasCreateLink() {
  const p = location.pathname
  return p === '/create' || p === '/create/' || p === '/create.html'
}

export function showLibrary() {
  return !arcade()
}
