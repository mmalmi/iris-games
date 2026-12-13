export type FeaturedGame = { query: string; manifest: string; title: string; objective: string }
declare const __SHELF__: Record<'pond' | 'worlds', FeaturedGame> & { publisher: string }
export const shelf = __SHELF__
