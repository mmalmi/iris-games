export const gamesOrigin = 'https://games.iris.to'
export const worldsOrigin = 'https://worlds.iris.to'
export const onGames = location.origin === gamesOrigin
const onWorlds = location.origin === worldsOrigin
export const gameLibrary = onGames || onWorlds ? gamesOrigin + '/' : './?games'
export const worldHome = onGames ? './?worlds' : './'

// Both sites serve the same static build. A shared link always plays on
// the host that received it, even when opened from the library in this tab.
export function showLibrary() {
  if (location.hash.startsWith('#game=') || location.hash.startsWith('#nhash1')) return false
  return onGames
    ? !new URLSearchParams(location.search).has('worlds')
    : !onWorlds && location.search === '?games'
}
