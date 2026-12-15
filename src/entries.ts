import { guideLinks, usesPathRoutes } from './site-links'
import {
  listingHash,
  listingPath,
  parseHashRoute,
  parsePathRoute,
  playHash,
  playPath,
  profileHash,
  profilePath,
  settingsHash,
  type GameAddress,
  type ListingAddress,
  type ProfileAddress,
} from './haps-address'
export const gamesOrigin = 'https://games.iris.to'
export const onGames = location.origin === gamesOrigin
export const gameLibrary = onGames ? gamesOrigin + '/' : '/'
export const settingsRoute = usesPathRoutes() ? '/' + settingsHash : './' + settingsHash
export const createRoute = guideLinks(new URL(location.href)).create

export function profileHref(address: ProfileAddress): string {
  return usesPathRoutes() ? profilePath(address) : './' + profileHash(address)
}

export function listingHref(address: ListingAddress): string {
  return usesPathRoutes() ? listingPath(address) : './' + listingHash(address)
}

export function playHref(address: Omit<GameAddress, 'version'>): string {
  return usesPathRoutes() ? playPath(address) : './' + playHash(address)
}

function isSessionOrEmptyHash(hash: string): boolean {
  return !hash || hash.startsWith('#join=') || hash.startsWith('#save=') || hash.startsWith('#world=')
}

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
  if (isSessionOrEmptyHash(location.hash) && parsePathRoute(location.pathname, location.search)?.kind === 'play') {
    return true
  }
  const params = new URLSearchParams(location.search)
  return isSessionOrEmptyHash(location.hash) && (params.has('game') || params.has(''))
}

export function hasProfileLink() {
  if (location.hash.startsWith('#/')) {
    return parseHashRoute(location.hash)?.kind === 'profile'
  }
  return !location.hash && parsePathRoute(location.pathname, location.search)?.kind === 'profile'
}

export function hasListingLink() {
  if (location.hash.startsWith('#/')) {
    return parseHashRoute(location.hash)?.kind === 'listing'
  }
  if (!location.hash && parsePathRoute(location.pathname, location.search)?.kind === 'listing') {
    return true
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
  if (location.hash.startsWith('#/')) {
    return parseHashRoute(location.hash)?.kind === 'invalid'
  }
  const parsedPath = parsePathRoute(location.pathname, location.search)
  if (!parsedPath) return false
  if (parsedPath.kind === 'invalid') return true
  if (parsedPath.kind === 'play') return !isSessionOrEmptyHash(location.hash)
  return Boolean(location.hash)
}

export function showLibrary() {
  return !arcade()
}
