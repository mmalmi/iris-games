export interface PreloadImageLike {
  src: string
  referrerPolicy?: string
  decoding?: string
  complete?: boolean
  naturalWidth?: number
  onload: (() => void) | null
  onerror: (() => void) | null
  decode?: () => Promise<void>
}

export interface GalleryPreloaderOptions {
  resolveUrl: (src: string) => string | Promise<string>
  createImage?: () => PreloadImageLike
  maxEntries?: number
}

export function adjacentGalleryUrls(gallery: readonly string[], index: number | null): string[] {
  const total = gallery.length
  if (index === null || !Number.isInteger(index) || index < 0 || index >= total || total <= 1) {
    return []
  }
  const current = gallery[index]
  const next = gallery[(index + 1) % total]
  const prev = gallery[(index + total - 1) % total]
  const urls: string[] = []
  for (const candidate of [next, prev]) {
    if (candidate && candidate !== current && !urls.includes(candidate)) {
      urls.push(candidate)
    }
  }
  return urls
}

export function createGalleryPreloader(options: GalleryPreloaderOptions) {
  const maxEntries = Math.max(2, options.maxEntries ?? 16)
  const createImage =
    options.createImage ?? (typeof Image !== 'undefined' ? () => new Image() as PreloadImageLike : null)
  const cache = new Map<string, PreloadImageLike>()
  const inFlight = new Map<string, Promise<string>>()
  let generation = 0

  function touch(url: string, img: PreloadImageLike) {
    cache.delete(url)
    cache.set(url, img)
    while (cache.size > maxEntries) {
      const oldestKey = cache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = cache.get(oldestKey)
      if (oldest) {
        oldest.onload = null
        oldest.onerror = null
      }
      cache.delete(oldestKey)
    }
  }

  function startImage(resolvedUrl: string) {
    if (!resolvedUrl || !createImage) return
    const existing = cache.get(resolvedUrl)
    if (existing) {
      touch(resolvedUrl, existing)
      return
    }
    const img = createImage()
    touch(resolvedUrl, img)
    img.referrerPolicy = 'no-referrer'
    img.decoding = 'async'
    img.onload = () => {
      void img.decode?.().catch(() => {})
    }
    img.onerror = () => {
      if (cache.get(resolvedUrl) === img) {
        img.onload = null
        img.onerror = null
        cache.delete(resolvedUrl)
      }
    }
    img.src = resolvedUrl
    if (img.complete && (img.naturalWidth ?? 0) > 0) {
      void img.decode?.().catch(() => {})
    }
  }

  function preloadAdjacent(gallery: readonly string[], index: number | null): () => void {
    const targets = adjacentGalleryUrls(gallery, index)
    const run = ++generation
    let cancelled = false
    const isStale = () => cancelled || run !== generation

    for (const raw of targets) {
      let promise = inFlight.get(raw)
      if (!promise) {
        let resolved: string | Promise<string>
        try {
          resolved = options.resolveUrl(raw)
        } catch {
          continue
        }
        if (typeof resolved === 'string') {
          startImage(resolved)
          continue
        }
        const pending = resolved.then(
          (url) => {
            if (inFlight.get(raw) === pending) inFlight.delete(raw)
            return url
          },
          () => {
            if (inFlight.get(raw) === pending) inFlight.delete(raw)
            return ''
          },
        )
        inFlight.set(raw, pending)
        promise = pending
      }
      void promise.then((url) => {
        if (isStale() || !url) return
        startImage(url)
      })
    }

    return () => {
      cancelled = true
    }
  }

  function clear() {
    generation += 1
    inFlight.clear()
    for (const img of cache.values()) {
      img.onload = null
      img.onerror = null
    }
    cache.clear()
  }

  return {
    preloadAdjacent,
    clear,
    size: () => cache.size,
  }
}
