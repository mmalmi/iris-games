export const SWIPE_MIN_DISTANCE_PX = 56
export const SWIPE_QUICK_DISTANCE_PX = 28
export const SWIPE_QUICK_DURATION_MS = 260
export const DIRECTION_LOCK_DISTANCE_PX = 8
export const SETTLE_DURATION_MS = 180
export const CLICK_SUPPRESSION_MS = 400
export const MOUSE_DRAG_THRESHOLD_PX = 6

export type SwipeDirection = 'pending' | 'horizontal' | 'vertical'

export interface CarouselSlide<T> {
  item: T
  index: number
  slot: number
  position: -1 | 0 | 1
  key: string
}

export function wrapCarouselIndex(value: number, length: number): number {
  if (length <= 0) return 0
  return ((value % length) + length) % length
}

export function reconcileCenterSlot(
  centerSlot: number,
  targetIndex: number,
  length: number,
  itemsChanged: boolean,
): number {
  const next = wrapCarouselIndex(targetIndex, length)
  if (itemsChanged || length <= 0) return next
  if (wrapCarouselIndex(centerSlot, length) === next) return centerSlot
  if (wrapCarouselIndex(centerSlot + 1, length) === next) return centerSlot + 1
  if (wrapCarouselIndex(centerSlot - 1, length) === next) return centerSlot - 1
  return next
}

export function buildCarouselSlides<T>(
  centerSlot: number,
  items: readonly T[],
  keyOf: (item: T, index: number) => string,
): CarouselSlide<T>[] {
  if (!items.length) return []
  // Keep the active item first in DOM order so focus, screen readers, and
  // accessible queries resolve to the visible slide.
  const positions: CarouselSlide<T>['position'][] = items.length === 1 ? [0] : [0, -1, 1]
  return positions.map((position) => {
    const slot = centerSlot + position
    const index = wrapCarouselIndex(slot, items.length)
    const item = items[index]!
    const baseKey = keyOf(item, index)
    const key = `${items.length === 2 ? slot : index}:${baseKey}`
    return { item, index, slot, position, key }
  })
}

export function resolveSwipeDirection(deltaX: number, deltaY: number): SwipeDirection {
  if (Math.hypot(deltaX, deltaY) < DIRECTION_LOCK_DISTANCE_PX) return 'pending'
  return Math.abs(deltaX) > Math.abs(deltaY) ? 'horizontal' : 'vertical'
}

export function resolveSwipeStep(params: {
  direction: SwipeDirection
  deltaX: number
  deltaY: number
  elapsedMs: number
}): -1 | 0 | 1 {
  const isHorizontal =
    params.direction === 'horizontal' ||
    (params.direction === 'pending' && Math.abs(params.deltaX) > Math.abs(params.deltaY))
  if (!isHorizontal) return 0
  const absX = Math.abs(params.deltaX)
  const shouldNavigate =
    absX >= SWIPE_MIN_DISTANCE_PX ||
    (params.elapsedMs <= SWIPE_QUICK_DURATION_MS && absX >= SWIPE_QUICK_DISTANCE_PX)
  if (!shouldNavigate) return 0
  return params.deltaX < 0 ? 1 : -1
}

export function resolveHorizontalWheelDelta(event: {
  deltaX: number
  deltaY: number
  shiftKey?: boolean
}): number {
  const absX = Math.abs(event.deltaX)
  const absY = Math.abs(event.deltaY)
  if (event.shiftKey && absY > 0 && absX === 0) return event.deltaY
  if (absX > 0 && absX > absY) return event.deltaX
  return 0
}

export function scrollStripByPage(el: HTMLElement | null, direction: -1 | 1): void {
  if (!el) return
  const step = Math.max(180, Math.round(el.clientWidth * 0.72))
  const reducedMotion =
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  el.scrollBy({
    left: direction * step,
    behavior: reducedMotion ? 'auto' : 'smooth',
  })
}

export interface HorizontalDragState {
  scrollable: boolean
  canScrollLeft: boolean
  canScrollRight: boolean
  dragging: boolean
}

export interface HorizontalDragOptions {
  key?: unknown
  onStateChange?: (state: HorizontalDragState) => void
}

/**
 * Enables desktop mouse click-and-drag scrolling and Shift/horizontal wheel scrolling
 * on an overflow-x strip while preserving native touch swiping and preventing
 * accidental clicks on child controls right after a drag.
 */
export function horizontalDragScroll(node: HTMLElement, options: HorizontalDragOptions = {}) {
  let onStateChange = options.onStateChange
  let frame = 0
  let activeDragCleanup: (() => void) | null = null
  let suppressClickTimer: ReturnType<typeof setTimeout> | null = null
  let suppressClickListener: ((ev: MouseEvent) => void) | null = null

  const clearClickSuppressor = () => {
    if (suppressClickTimer !== null) {
      clearTimeout(suppressClickTimer)
      suppressClickTimer = null
    }
    if (suppressClickListener) {
      node.removeEventListener('click', suppressClickListener, true)
      suppressClickListener = null
    }
  }

  let isDragging = false

  const updateState = () => {
    frame = 0
    const maxScroll = Math.max(0, node.scrollWidth - node.clientWidth)
    const scrollable = maxScroll > 2
    const canScrollLeft = scrollable && node.scrollLeft > 2
    const canScrollRight = scrollable && node.scrollLeft < maxScroll - 2
    node.dataset.scrollable = scrollable ? 'true' : 'false'
    node.dataset.fadeLeft = canScrollLeft ? 'true' : 'false'
    node.dataset.fadeRight = canScrollRight ? 'true' : 'false'
    onStateChange?.({ scrollable, canScrollLeft, canScrollRight, dragging: isDragging })
  }

  const scheduleUpdate = () => {
    if (frame) return
    if (typeof requestAnimationFrame === 'function') {
      frame = requestAnimationFrame(updateState)
    } else {
      updateState()
    }
  }

  const onDragStart = (event: DragEvent) => {
    if (node.scrollWidth > node.clientWidth + 1) {
      event.preventDefault()
    }
  }

  const onWheel = (event: WheelEvent) => {
    if (node.scrollWidth <= node.clientWidth + 1) return
    const delta = resolveHorizontalWheelDelta(event)
    if (delta === 0) return
    // Let native horizontal wheel scroll naturally unless Shift+wheel translates vertical wheel.
    if (event.shiftKey && Math.abs(event.deltaY) > 0 && Math.abs(event.deltaX) === 0) {
      event.preventDefault()
      event.stopPropagation()
      node.scrollLeft += delta
      updateState()
    }
  }

  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse' || event.button !== 0 || node.scrollWidth <= node.clientWidth + 1) {
      return
    }
    const target = event.target as HTMLElement | null
    if (target?.closest('input, textarea, select, [contenteditable="true"], [data-carousel-control]')) {
      return
    }
    activeDragCleanup?.()
    clearClickSuppressor()
    const pointerId = event.pointerId
    const startX = event.clientX
    const startScrollLeft = node.scrollLeft
    let dragging = false

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      const dx = moveEvent.clientX - startX
      if (!dragging) {
        if (Math.abs(dx) < MOUSE_DRAG_THRESHOLD_PX) return
        dragging = true
        isDragging = true
        node.dataset.dragging = 'true'
        node.style.scrollSnapType = 'none'
      }
      node.scrollLeft = startScrollLeft - dx
      updateState()
    }

    const finishDrag = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) return
      activeDragCleanup?.()
      if (dragging) {
        clearClickSuppressor()
        const suppressClick = (clickEvent: MouseEvent) => {
          clickEvent.preventDefault()
          clickEvent.stopPropagation()
          clearClickSuppressor()
        }
        suppressClickListener = suppressClick
        node.addEventListener('click', suppressClick, { capture: true, once: true })
        suppressClickTimer = setTimeout(clearClickSuppressor, 150)
      }
    }

    activeDragCleanup = () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', finishDrag)
      window.removeEventListener('pointercancel', finishDrag)
      const wasDragging = isDragging
      isDragging = false
      delete node.dataset.dragging
      node.style.scrollSnapType = ''
      activeDragCleanup = null
      if (wasDragging) updateState()
    }

    window.addEventListener('pointermove', onPointerMove, { passive: true })
    window.addEventListener('pointerup', finishDrag, { passive: true })
    window.addEventListener('pointercancel', finishDrag, { passive: true })
  }

  node.addEventListener('pointerdown', onPointerDown)
  node.addEventListener('dragstart', onDragStart)
  node.addEventListener('wheel', onWheel, { passive: false })
  node.addEventListener('scroll', scheduleUpdate, { passive: true })

  const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleUpdate) : null
  resizeObserver?.observe(node)

  const mutationObserver =
    typeof MutationObserver !== 'undefined' ? new MutationObserver(scheduleUpdate) : null
  mutationObserver?.observe(node, { childList: true, subtree: true })

  updateState()
  scheduleUpdate()

  return {
    update(nextOptions: HorizontalDragOptions = {}) {
      onStateChange = nextOptions.onStateChange
      scheduleUpdate()
    },
    destroy() {
      if (frame && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame)
      }
      activeDragCleanup?.()
      clearClickSuppressor()
      node.removeEventListener('pointerdown', onPointerDown)
      node.removeEventListener('dragstart', onDragStart)
      node.removeEventListener('wheel', onWheel)
      node.removeEventListener('scroll', scheduleUpdate)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      delete node.dataset.dragging
      delete node.dataset.scrollable
      delete node.dataset.fadeLeft
      delete node.dataset.fadeRight
    },
  }
}
