export const GAMES_ORIGIN = 'https://games.iris.to'
export const STORE_URL = `${GAMES_ORIGIN}/`
export const CREATE_URL = `${GAMES_ORIGIN}/create`

export const STORE_TITLE = 'Iris Games — Play browser games with friends'
export const STORE_DESCRIPTION =
  'Play community games solo or with friends right in your browser. Build worlds together, jump into open lobbies, invite friends, or watch and stream live.'

export const CREATE_TITLE = 'Create and publish a browser game · Iris Games'
export const CREATE_OG_TITLE = 'Create and publish a game on Iris Games'
export const CREATE_DESCRIPTION =
  'Build a game from a working starter, playtest it locally, and publish it on Iris Games for friends to play right in the browser — no store account needed.'

export const INDEX_ROBOTS = 'index, follow, max-image-preview:large'
export const NOINDEX_ROBOTS = 'noindex'

export type PageMeta = {
  description: string
  canonical: string
  robots: string
  ogTitle?: string
  ogDescription?: string
  ogUrl?: string
}

export const STORE_META: PageMeta = {
  description: STORE_DESCRIPTION,
  canonical: STORE_URL,
  robots: INDEX_ROBOTS,
  ogTitle: STORE_TITLE,
  ogDescription: STORE_DESCRIPTION,
  ogUrl: STORE_URL,
}

export const CREATE_META: PageMeta = {
  description: CREATE_DESCRIPTION,
  canonical: CREATE_URL,
  robots: INDEX_ROBOTS,
  ogTitle: CREATE_OG_TITLE,
  ogDescription: CREATE_DESCRIPTION,
  ogUrl: CREATE_URL,
}

function upsertMeta(doc: Document, attr: 'name' | 'property', key: string, content: string): void {
  const existing = [...doc.head.querySelectorAll(`meta[${attr}="${key}"]`)]
  const el = existing[0] ?? doc.createElement('meta')
  el.setAttribute(attr, key)
  el.setAttribute('content', content)
  if (!el.parentNode) doc.head.appendChild(el)
  for (let i = 1; i < existing.length; i++) existing[i].remove()
}

function upsertCanonical(doc: Document, href: string): void {
  const existing = [...doc.head.querySelectorAll('link[rel="canonical"]')]
  const el = existing[0] ?? doc.createElement('link')
  el.setAttribute('rel', 'canonical')
  el.setAttribute('href', href)
  if (!el.parentNode) doc.head.appendChild(el)
  for (let i = 1; i < existing.length; i++) existing[i].remove()
}

export function applyPageMeta(meta: PageMeta, doc: Document | undefined = typeof document === 'undefined' ? undefined : document): void {
  if (!doc?.head) return
  upsertMeta(doc, 'name', 'description', meta.description)
  upsertMeta(doc, 'name', 'robots', meta.robots)
  upsertCanonical(doc, meta.canonical)
  if (meta.ogTitle) {
    upsertMeta(doc, 'property', 'og:title', meta.ogTitle)
    upsertMeta(doc, 'name', 'twitter:title', meta.ogTitle)
  }
  const ogDesc = meta.ogDescription ?? meta.description
  upsertMeta(doc, 'property', 'og:description', ogDesc)
  upsertMeta(doc, 'name', 'twitter:description', ogDesc)
  if (meta.ogUrl) {
    upsertMeta(doc, 'property', 'og:url', meta.ogUrl)
  }
}
