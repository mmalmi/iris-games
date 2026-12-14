export type FeaturedGame = {
  query: string
  version: string
  manifest: string
  title: string
  objective: string
}
declare const __SHELF__: { pond: FeaturedGame; publisher: string; author: string }
export const shelf = __SHELF__

// The first bookmarks identified these exact files by their original Haps
// package version. Restrict that alias to the original manifest.
export function previousPin(query: string) {
  const marker = query.indexOf('&version=')
  if (marker < 0) return query
  const prefix = query.slice(0, marker)
  const version = query.slice(marker + 9)
  const game = shelf.pond
  if (!game.query.startsWith(prefix + '&nhash=')) return query
  if (version === game.version || (version === '1.0.0' && game.version === '1.0.1')) return game.query
  return query
}
