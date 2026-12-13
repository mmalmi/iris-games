import { shelf, previousPin } from './shelf'
export const gamesOrigin = 'https://games.iris.to'
export const worldsOrigin = 'https://worlds.iris.to'
export const onGames = location.origin === gamesOrigin
const onWorlds = location.origin === worldsOrigin
export const gameLibrary = onGames || onWorlds ? gamesOrigin + '/' : './?games'
export const settingsRoute = './?settings'
export const collectionRoute = './?library'
export const worldHome = onGames ? './' + shelf.worlds.query : './'
if (!location.hash) {
  const pin = previousPin(location.search)
  if (pin !== location.search) history.replaceState(null, '', pin)
}
export function isFeatured(id: 'worlds' | 'pond') {
  return !location.hash && location.search === shelf[id].query
}
export function usePublicBlocks(id: 'worlds' | 'pond') {
  return (onGames || onWorlds) && isFeatured(id)
}

export function arcade() {
  if (location.hash.startsWith('#watch=')) return 'watch'
  if (isFeatured('pond') || (!location.hash && location.search === '?pond')) return 'pond'
  if (location.search === '?sandbox') return 'sandbox'
  return ''
}

// Both sites serve the same static build. A shared link always plays on
// the host that received it, even when opened from the library in this tab.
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

export function hasCollectionLink() {
  return !location.hash && location.search === '?library'
}

export function showLibrary() {
  if (
    arcade() ||
    isFeatured('worlds') ||
    location.hash.startsWith('#game=') ||
    location.hash.startsWith('#nhash1')
  )
    return false
  if (hasPackageLink()) return true
  if (!onWorlds && (hasListingLink() || hasSettingsLink() || hasCollectionLink())) return true
  return onGames
    ? !new URLSearchParams(location.search).has('worlds')
    : !onWorlds && location.search === '?games'
}
