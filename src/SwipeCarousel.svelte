<script lang="ts" generics="T">
  import { onDestroy, type Snippet } from 'svelte'
  import {
    CLICK_SUPPRESSION_MS,
    DIRECTION_LOCK_DISTANCE_PX,
    SETTLE_DURATION_MS,
    buildCarouselSlides,
    reconcileCenterSlot,
    resolveSwipeDirection,
    resolveSwipeStep,
    wrapCarouselIndex,
    type CarouselSlide,
    type SwipeDirection,
  } from './swipe-carousel'

  interface Props {
    items: readonly T[]
    index?: number
    keyOf: (item: T, index: number) => string
    ariaLabel?: string
    class?: string
    slideClass?: string
    testId?: string
    keyboardNav?: boolean
    onIndexChange?: (index: number) => void
    slide: Snippet<[CarouselSlide<T>]>
    overlay?: Snippet<
      [
        {
          index: number
          count: number
          navigate: (delta: number, animated?: boolean) => void
          goTo: (targetIndex: number) => void
        },
      ]
    >
  }

  let {
    items,
    index = 0,
    keyOf,
    ariaLabel = undefined,
    class: className = '',
    slideClass = '',
    testId = undefined,
    keyboardNav = false,
    onIndexChange,
    slide,
    overlay,
  }: Props = $props()

  let carouselEl = $state<HTMLDivElement | null>(null)
  let internalSlot = $state(0)
  let syncedIndex = $state<number | null>(null)
  let syncedItemsKey = $state('')
  let pointerId = $state<number | null>(null)
  let pointerStartX = 0
  let pointerStartY = 0
  let pointerStartedAt = 0
  let pointerDirection = $state<SwipeDirection>('pending')
  let dragX = $state(0)
  let settleStep = $state<number | null>(null)
  let settleTimer: ReturnType<typeof setTimeout> | null = null
  let suppressClickUntil = 0

  const settling = $derived(settleStep !== null)
  const itemsKey = $derived(items.map((item, i) => keyOf(item, i)).join('\n'))
  const activeCenterSlot = $derived.by(() => {
    if (settling) return internalSlot
    const itemsChanged = itemsKey !== syncedItemsKey
    if (!itemsChanged && index === syncedIndex) return internalSlot
    return reconcileCenterSlot(internalSlot, index, items.length, itemsChanged)
  })
  const slides = $derived(buildCarouselSlides(activeCenterSlot, items, keyOf))
  const currentIndex = $derived(slides[0]?.index ?? 0)
  const canSwipe = $derived(items.length > 1)
  const isDragging = $derived(pointerDirection === 'horizontal')

  $effect(() => {
    if (settling) return
    const nextSlot = activeCenterSlot
    const nextIndex = index
    const nextKey = itemsKey
    if (internalSlot !== nextSlot || syncedIndex !== nextIndex || syncedItemsKey !== nextKey) {
      internalSlot = nextSlot
      syncedIndex = nextIndex
      syncedItemsKey = nextKey
    }
  })

  function prefersReducedMotion(): boolean {
    return (
      typeof window !== 'undefined' &&
      Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
    )
  }

  function resetPointer(): void {
    pointerId = null
    pointerDirection = 'pending'
    pointerStartX = 0
    pointerStartY = 0
    pointerStartedAt = 0
  }

  function commitStep(step: number): void {
    const nextSlot = activeCenterSlot + step
    const wrapped = wrapCarouselIndex(nextSlot, items.length)
    internalSlot = nextSlot
    syncedIndex = wrapped
    syncedItemsKey = itemsKey
    onIndexChange?.(wrapped)
  }

  function finishNavigation(): void {
    if (settleStep === null) return
    if (settleTimer) {
      clearTimeout(settleTimer)
      settleTimer = null
    }
    const step = settleStep
    settleStep = null
    if (step !== 0) {
      commitStep(step)
    }
  }

  function settle(step: number): void {
    const width = carouselEl?.clientWidth ?? 0
    const currentOffset = dragX
    const targetOffset = -step * width
    if (prefersReducedMotion() || (width > 0 && Math.abs(targetOffset - currentOffset) < 0.5)) {
      dragX = 0
      if (step !== 0) commitStep(step)
      return
    }
    settleStep = step
    dragX = 0
    if (settleTimer) clearTimeout(settleTimer)
    // Hidden frames or synthetic drags without paint may never emit transitionend.
    settleTimer = setTimeout(finishNavigation, SETTLE_DURATION_MS + 80)
  }

  export function navigate(delta: number, animated = false): void {
    if (items.length <= 1) return
    if (settling) {
      if (animated) return
      finishNavigation()
    }
    if (animated) {
      settle(delta)
      return
    }
    commitStep(delta)
  }

  export function goTo(targetIndex: number): void {
    if (items.length <= 1) return
    if (settling) finishNavigation()
    const nextSlot = reconcileCenterSlot(activeCenterSlot, targetIndex, items.length, false)
    const wrapped = wrapCarouselIndex(nextSlot, items.length)
    internalSlot = nextSlot
    syncedIndex = wrapped
    syncedItemsKey = itemsKey
    onIndexChange?.(wrapped)
  }

  export function isClickSuppressed(): boolean {
    return Date.now() < suppressClickUntil
  }

  function isCarouselControl(target: EventTarget | null): boolean {
    return (
      target instanceof Element &&
      Boolean(target.closest('[data-carousel-control], input, textarea, select'))
    )
  }

  function isInteractiveContent(target: EventTarget | null): boolean {
    return (
      target instanceof Element &&
      Boolean(target.closest('a, button, input, textarea, select, [role="button"], [role="link"]'))
    )
  }

  function handlePointerDown(event: PointerEvent): void {
    if (!settling) {
      suppressClickUntil = 0
    }
    if (items.length <= 1 || settling || !event.isPrimary || event.button !== 0) {
      return
    }
    if (isCarouselControl(event.target)) {
      return
    }
    pointerId = event.pointerId
    pointerStartX = event.clientX
    pointerStartY = event.clientY
    pointerStartedAt = Date.now()
    pointerDirection = 'pending'
    dragX = 0
    if (event.pointerType === 'mouse' && !isInteractiveContent(event.target)) {
      event.preventDefault()
    }
  }

  function handlePointerMove(event: PointerEvent): void {
    if (pointerId !== event.pointerId) return
    const deltaX = event.clientX - pointerStartX
    const deltaY = event.clientY - pointerStartY
    if (pointerDirection === 'pending') {
      pointerDirection = resolveSwipeDirection(deltaX, deltaY)
    }
    if (pointerDirection === 'vertical') {
      dragX = 0
      resetPointer()
      return
    }
    if (pointerDirection === 'horizontal') {
      try {
        carouselEl?.setPointerCapture(event.pointerId)
      } catch {
        // Synthetic test events and inactive pointers may reject capture.
      }
      event.preventDefault()
      dragX = deltaX
      if (Math.abs(deltaX) >= DIRECTION_LOCK_DISTANCE_PX) {
        suppressClickUntil = Date.now() + CLICK_SUPPRESSION_MS
      }
    }
  }

  function handlePointerUp(event: PointerEvent): void {
    if (pointerId !== event.pointerId) return
    const deltaX = event.clientX - pointerStartX
    const deltaY = event.clientY - pointerStartY
    const elapsedMs = Date.now() - pointerStartedAt
    const direction = pointerDirection
    const isHorizontal =
      direction === 'horizontal' ||
      (direction === 'pending' && Math.abs(deltaX) > Math.abs(deltaY))
    const step = resolveSwipeStep({ direction, deltaX, deltaY, elapsedMs })
    if (isHorizontal && Math.abs(deltaX) >= DIRECTION_LOCK_DISTANCE_PX) {
      suppressClickUntil = Date.now() + CLICK_SUPPRESSION_MS
    }
    try {
      carouselEl?.releasePointerCapture(event.pointerId)
    } catch {
      // The pointer may already have been released by the browser.
    }
    resetPointer()

    if (step === 0) {
      if (Math.abs(dragX) < 1) {
        dragX = 0
        return
      }
      settle(0)
      return
    }

    event.preventDefault()
    navigate(step, true)
  }

  function handlePointerCancel(event: PointerEvent): void {
    if (pointerId !== event.pointerId) return
    resetPointer()
    if (Math.abs(dragX) >= 1) {
      settle(0)
    } else {
      dragX = 0
    }
  }

  function handleWindowPointerDown(event: PointerEvent): void {
    if (event.isPrimary) {
      suppressClickUntil = 0
    }
  }

  function handleWindowBlur(): void {
    if (pointerId === null) return
    resetPointer()
    if (Math.abs(dragX) >= 1) {
      settle(0)
    } else {
      dragX = 0
    }
  }

  function handleClickCapture(event: MouseEvent): void {
    if ((Date.now() < suppressClickUntil || settling) && !isCarouselControl(event.target)) {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  function handleDragStart(event: DragEvent): void {
    if (items.length > 1) {
      event.preventDefault()
    }
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!keyboardNav || items.length <= 1) return
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (
      event.target instanceof Element &&
      event.target.closest('input, textarea, select, [contenteditable="true"]')
    ) {
      return
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      navigate(-1)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      navigate(1)
    }
  }

  onDestroy(() => {
    if (settleTimer) {
      clearTimeout(settleTimer)
      settleTimer = null
    }
  })
</script>

<svelte:window onblur={handleWindowBlur} onpointerdown={handleWindowPointerDown} />

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  bind:this={carouselEl}
  class={`swipe-carousel ${className}`.trim()}
  data-testid={testId}
  data-swipeable={canSwipe ? 'true' : 'false'}
  data-dragging={isDragging ? 'true' : undefined}
  data-settling={settling ? 'true' : undefined}
  role={ariaLabel ? 'region' : undefined}
  aria-label={ariaLabel}
  onpointerdown={handlePointerDown}
  onpointermove={handlePointerMove}
  onpointerup={handlePointerUp}
  onpointercancel={handlePointerCancel}
  onclickcapture={handleClickCapture}
  ondragstart={handleDragStart}
  onkeydown={handleKeydown}
>
  {#each slides as entry (entry.key)}
    <div
      class={`swipe-slide ${slideClass}`.trim()}
      class:settling
      class:offscreen={entry.position !== 0}
      data-testid={testId && entry.position === 0 ? `${testId}-active` : undefined}
      data-slide-position={entry.position}
      aria-hidden={entry.position === 0 ? undefined : 'true'}
      inert={entry.position === 0 ? undefined : true}
      style:transition-duration={settling ? `${SETTLE_DURATION_MS}ms` : '0ms'}
      style:transform={`translate3d(calc(${(entry.position - (settleStep ?? 0)) * 100}% + ${dragX}px), 0, 0)`}
      style:will-change={isDragging || settling ? 'transform' : undefined}
      ontransitionend={(event) => {
        if (event.target === event.currentTarget && entry.position === 0 && event.propertyName === 'transform') {
          finishNavigation()
        }
      }}
    >
      {@render slide(entry)}
    </div>
  {/each}

  {@render overlay?.({
    index: currentIndex,
    count: items.length,
    navigate,
    goTo,
  })}
</div>

<style>
  .swipe-carousel {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
  }
  .swipe-carousel[data-swipeable='true'] {
    touch-action: pan-y pinch-zoom;
    user-select: none;
    -webkit-user-select: none;
    cursor: grab;
  }
  .swipe-carousel[data-dragging='true'] {
    cursor: grabbing;
  }
  .swipe-slide {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  .swipe-slide.settling {
    transition-property: transform;
    transition-timing-function: cubic-bezier(0.22, 1, 0.36, 1);
  }
  .swipe-slide.offscreen {
    pointer-events: none;
  }
  .swipe-carousel[data-swipeable='true'] :global(img) {
    -webkit-user-drag: none;
    user-select: none;
  }
</style>
