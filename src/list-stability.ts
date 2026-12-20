// Viewport-safe list updates and infinite scroll modeled after Iris Social:
// - Never insert, reorder, or remove items at or above the visible viewport without user approval.
// - Append items that belong strictly below/after the viewport without shifting painted rows.
// - Support vertical scroll containers, horizontal strips (narrow mobile), and document scroll.

export interface ReconcileListOptions<T> {
  current: readonly T[]
  incoming: readonly T[]
  keyOf: (item: T) => string
  protectedCount: number
  allowHeadUpdate?: boolean
}

export interface ReconcileListResult<T> {
  displayed: T[]
  pending: T[] | null
  pendingNewCount: number
  pendingChanges: number
}

/**
 * Binary-search the first rendered child whose leading edge is at or past `viewportEnd`.
 * Every child with index `< result` is above or intersecting the viewport.
 */
export function firstItemPastViewport(
  length: number,
  edgeAt: (index: number) => number,
  viewportEnd: number,
): number {
  let lo = 0
  let hi = length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (edgeAt(mid) < viewportEnd) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Count how many items at the start of `items` are currently above or inside the visible viewport
 * of `container` (either a scrollable container or the window viewport when `scrollContainer` is false).
 */
export function countProtectedItems<T>(
  container: HTMLElement | null | undefined,
  items: readonly T[],
  keyOf: (item: T) => string,
  options: { itemSelector?: string; keyAttr?: string; scrollContainer?: boolean } = {},
): number {
  if (!container || !items.length || typeof window === 'undefined') return 0
  const itemSelector = options.itemSelector ?? ':scope > [data-list-key]'
  const keyAttr = options.keyAttr ?? 'data-list-key'
  const nodes = container.querySelectorAll<HTMLElement>(itemSelector)
  if (!nodes.length) return 0

  const containerRect = container.getBoundingClientRect()
  const style = getComputedStyle(container)
  const horizontal = style.flexDirection === 'row' || style.flexDirection === 'row-reverse'
  const useContainerBounds = options.scrollContainer ?? true
  const viewportStart = useContainerBounds ? (horizontal ? containerRect.left : containerRect.top) : 0
  const viewportEnd = useContainerBounds
    ? horizontal
      ? containerRect.right
      : containerRect.bottom
    : horizontal
      ? window.innerWidth
      : window.innerHeight

  if (viewportEnd <= viewportStart) return 0

  const edgeAt = (index: number) => {
    const rect = nodes[index]!.getBoundingClientRect()
    return horizontal ? rect.left : rect.top
  }
  const reached = firstItemPastViewport(nodes.length, edgeAt, viewportEnd)
  if (reached === 0) return 0

  const lastKey = nodes[reached - 1]?.getAttribute(keyAttr)
  if (!lastKey) return 0
  const idx = items.findIndex((item) => keyOf(item) === lastKey)
  return idx >= 0 ? idx + 1 : 0
}

/**
 * Reconcile `incoming` against `current` while holding `current[0..protectedCount)` stationary.
 * - If `incoming` preserves the exact key prefix `[0..protectedCount)`, any tail changes apply
 *   immediately (below/after the viewport, zero layout shift).
 * - Otherwise, keep `current[0..protectedCount)` untouched, silently append any new items that belong
 *   strictly after the protected prefix, and return `pending` so the UI can ask the user to apply
 *   the above/in-viewport update.
 */
export function reconcileViewportSafeList<T>(options: ReconcileListOptions<T>): ReconcileListResult<T> {
  const { current, incoming, keyOf, allowHeadUpdate = false } = options
  const protectedCount = Math.max(0, Math.min(options.protectedCount, current.length))
  if (allowHeadUpdate || protectedCount === 0) {
    return {
      displayed: [...incoming],
      pending: null,
      pendingNewCount: 0,
      pendingChanges: 0,
    }
  }

  let prefixMatches = incoming.length >= protectedCount
  if (prefixMatches) {
    for (let i = 0; i < protectedCount; i++) {
      if (keyOf(incoming[i]!) !== keyOf(current[i]!)) {
        prefixMatches = false
        break
      }
    }
  }

  if (prefixMatches) {
    // Keep existing object identities in the protected prefix to avoid redundant DOM updates.
    const displayed: T[] = new Array(incoming.length)
    for (let i = 0; i < protectedCount; i++) displayed[i] = current[i]!
    for (let i = protectedCount; i < incoming.length; i++) displayed[i] = incoming[i]!
    return { displayed, pending: null, pendingNewCount: 0, pendingChanges: 0 }
  }

  const protectedSlice = current.slice(0, protectedCount)
  const protectedKeys = new Set(protectedSlice.map(keyOf))
  const currentKeys = new Set(current.map(keyOf))

  // Determine the farthest position any protected item occupies in `incoming`.
  // New items that appear strictly after that boundary belong below/after the viewport
  // and can append silently without shifting anything visible.
  let lastProtectedIncomingIndex = -1
  const incomingIndex = new Map<string, number>()
  for (let i = 0; i < incoming.length; i++) {
    const k = keyOf(incoming[i]!)
    incomingIndex.set(k, i)
    if (protectedKeys.has(k)) lastProtectedIncomingIndex = i
  }

  let pendingNewCount = 0
  let pendingChanges = 0
  for (let i = 0; i < protectedCount; i++) {
    const pk = keyOf(protectedSlice[i]!)
    const nextPos = incomingIndex.get(pk)
    if (nextPos === undefined || nextPos !== i) pendingChanges++
  }

  const tailBelow: T[] = []
  const seenTail = new Set<string>(protectedKeys)
  // Keep existing below-viewport tail items that are still present, then append below-viewport additions.
  for (let i = protectedCount; i < current.length; i++) {
    const item = current[i]!
    const k = keyOf(item)
    if (incomingIndex.has(k) && !seenTail.has(k)) {
      seenTail.add(k)
      tailBelow.push(incoming[incomingIndex.get(k)!]!)
    }
  }
  for (let i = 0; i < incoming.length; i++) {
    const item = incoming[i]!
    const k = keyOf(item)
    if (protectedKeys.has(k)) continue
    const isNew = !currentKeys.has(k)
    const aboveOrInside = i < protectedCount || lastProtectedIncomingIndex < 0 || i < lastProtectedIncomingIndex
    if (aboveOrInside) {
      if (isNew) pendingNewCount++
      pendingChanges++
    } else if (!seenTail.has(k)) {
      seenTail.add(k)
      tailBelow.push(item)
    }
  }

  if (pendingNewCount === 0 && pendingChanges === 0) {
    return {
      displayed: [...protectedSlice, ...tailBelow],
      pending: null,
      pendingNewCount: 0,
      pendingChanges: 0,
    }
  }

  return {
    displayed: [...protectedSlice, ...tailBelow],
    pending: [...incoming],
    pendingNewCount,
    pendingChanges,
  }
}

export interface InfiniteScrollParams {
  root?: HTMLElement | null
  hasMore: boolean
  preloadPx?: number
  onLoadMore: () => void
  progress?: number
}

/**
 * Svelte action placed on a bottom/end sentinel element inside a scrollable list (vertical or horizontal)
 * or document-scrolling list. Uses IntersectionObserver + ResizeObserver + passive scroll fallback.
 */
export function infiniteScroll(node: HTMLElement, initial: InfiniteScrollParams) {
  let params = initial
  if (typeof window === 'undefined' || typeof IntersectionObserver === 'undefined') {
    return {
      update(next: InfiniteScrollParams) {
        params = next
      },
      destroy() {},
    }
  }

  let frameId = 0
  let observer: IntersectionObserver | null = null
  let resizeObserver: ResizeObserver | null = null
  let attachedRoot: HTMLElement | null | undefined = undefined
  let sentinelNear = false

  const preload = () => params.preloadPx ?? 320

  const isWithinMargin = () => {
    if (!params.hasMore || node.getClientRects().length === 0) return false
    const margin = preload()
    const rect = node.getBoundingClientRect()
    const root = params.root ?? null
    if (root) {
      const rootRect = root.getBoundingClientRect()
      const horizontal = getComputedStyle(root).flexDirection.startsWith('row')
      return horizontal ? rect.left <= rootRect.right + margin : rect.top <= rootRect.bottom + margin
    }
    return rect.top <= window.innerHeight + margin
  }

  const check = () => {
    if (isWithinMargin()) params.onLoadMore()
  }

  const schedule = () => {
    if (frameId) return
    frameId = window.requestAnimationFrame(() => {
      frameId = 0
      check()
    })
  }

  const onScroll = () => {
    if (sentinelNear || isWithinMargin()) schedule()
  }

  const detach = () => {
    observer?.disconnect()
    observer = null
    resizeObserver?.disconnect()
    resizeObserver = null
    if (attachedRoot !== undefined) {
      const target: HTMLElement | Window = attachedRoot ?? window
      target.removeEventListener('scroll', onScroll)
      attachedRoot = undefined
    }
  }

  const attach = () => {
    detach()
    const root = params.root ?? null
    attachedRoot = root
    const margin = preload()
    observer = new IntersectionObserver(
      (entries) => {
        sentinelNear = Boolean(entries[0]?.isIntersecting)
        if (sentinelNear) schedule()
      },
      {
        root,
        rootMargin: `0px ${margin}px ${margin}px 0px`,
        threshold: 0,
      },
    )
    observer.observe(node)

    const target: HTMLElement | Window = root ?? window
    target.addEventListener('scroll', onScroll, { passive: true })
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => schedule())
      if (root) resizeObserver.observe(root)
      if (node.parentElement && node.parentElement !== root) resizeObserver.observe(node.parentElement)
    }
    schedule()
  }

  window.addEventListener('resize', onScroll, { passive: true })
  attach()

  return {
    update(next: InfiniteScrollParams) {
      const rootChanged = (next.root ?? null) !== (params.root ?? null) || (next.preloadPx ?? 320) !== preload()
      const progressChanged = next.progress !== params.progress || next.hasMore !== params.hasMore
      params = next
      if (rootChanged) attach()
      else if (progressChanged && next.hasMore) schedule()
    },
    destroy() {
      if (frameId) window.cancelAnimationFrame(frameId)
      detach()
      window.removeEventListener('resize', onScroll)
    },
  }
}
