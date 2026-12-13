// The two sites share a build. Launch published games on the original origin
// to keep saved profiles, inventory, and same-origin multiplayer rooms together.
const games = 'https://games.iris.to'
const worlds = 'https://worlds.iris.to'
const published = location.origin === games || location.origin === worlds
export const gameLibrary = published ? games + '/' : './?games'
export const player = published ? worlds + '/' : './'
export const showLibrary = published ? location.origin === games : location.search === '?games'
