import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DIRECTION_LOCK_DISTANCE_PX,
  SWIPE_MIN_DISTANCE_PX,
  SWIPE_QUICK_DISTANCE_PX,
  SWIPE_QUICK_DURATION_MS,
  buildCarouselSlides,
  reconcileCenterSlot,
  resolveHorizontalWheelDelta,
  resolveSwipeDirection,
  resolveSwipeStep,
  wrapCarouselIndex,
} from '../src/swipe-carousel.ts'

describe('swipe carousel math and slide handoff', () => {
  it('wraps positive and negative indices cleanly', () => {
    assert.equal(wrapCarouselIndex(0, 0), 0)
    assert.equal(wrapCarouselIndex(0, 2), 0)
    assert.equal(wrapCarouselIndex(1, 2), 1)
    assert.equal(wrapCarouselIndex(2, 2), 0)
    assert.equal(wrapCarouselIndex(-1, 2), 1)
    assert.equal(wrapCarouselIndex(-3, 2), 1)
    assert.equal(wrapCarouselIndex(-1, 4), 3)
    assert.equal(wrapCarouselIndex(7, 4), 3)
  })

  it('builds 3-slide windows with active first and stable keys through handoff', () => {
    assert.deepEqual(buildCarouselSlides(0, [], (v) => String(v)), [])

    const single = buildCarouselSlides(0, ['only'], (v) => v)
    assert.equal(single.length, 1)
    assert.equal(single[0].position, 0)
    assert.equal(single[0].item, 'only')

    // Two-item loop uses slot keys so prev and next neighbors stay distinct and survive handoff.
    const twoAt0 = buildCarouselSlides(0, ['worlds', 'pond'], (v) => v)
    assert.deepEqual(
      twoAt0.map((s) => [s.position, s.index, s.item, s.key]),
      [
        [0, 0, 'worlds', '0:worlds'],
        [-1, 1, 'pond', '-1:pond'],
        [1, 1, 'pond', '1:pond'],
      ],
    )
    const twoAt1 = buildCarouselSlides(1, ['worlds', 'pond'], (v) => v)
    assert.equal(twoAt1[0].key, twoAt0[2].key)
    assert.equal(twoAt1[1].key, twoAt0[0].key)

    const twoAtNeg1 = buildCarouselSlides(-1, ['worlds', 'pond'], (v) => v)
    assert.equal(twoAtNeg1[0].key, twoAt0[1].key)
    assert.equal(twoAtNeg1[2].key, twoAt0[0].key)

    // Multi-item loop keeps index keys so incoming slide DOM node stays mounted across transitions.
    const fourAt0 = buildCarouselSlides(0, ['a', 'b', 'c', 'd'], (v) => v)
    assert.deepEqual(
      fourAt0.map((s) => [s.position, s.index, s.item, s.key]),
      [
        [0, 0, 'a', '0:a'],
        [-1, 3, 'd', '3:d'],
        [1, 1, 'b', '1:b'],
      ],
    )
    const fourAt1 = buildCarouselSlides(1, ['a', 'b', 'c', 'd'], (v) => v)
    assert.equal(fourAt1[0].key, fourAt0[2].key)
    assert.equal(fourAt1[1].key, fourAt0[0].key)
  })

  it('reconciles external index updates while preserving neighbor slot continuity', () => {
    assert.equal(reconcileCenterSlot(4, 0, 2, false), 4)
    assert.equal(reconcileCenterSlot(4, 1, 2, false), 5)
    assert.equal(reconcileCenterSlot(3, 0, 4, false), 4)
    assert.equal(reconcileCenterSlot(0, 3, 4, false), -1)
    assert.equal(reconcileCenterSlot(0, 2, 4, false), 2)
    assert.equal(reconcileCenterSlot(5, 1, 3, true), 1)
  })

  it('locks swipe direction past threshold and resolves distance or quick flick steps', () => {
    assert.equal(resolveSwipeDirection(DIRECTION_LOCK_DISTANCE_PX - 1, 0), 'pending')
    assert.equal(resolveSwipeDirection(DIRECTION_LOCK_DISTANCE_PX, 2), 'horizontal')
    assert.equal(resolveSwipeDirection(-12, 4), 'horizontal')
    assert.equal(resolveSwipeDirection(4, 12), 'vertical')
    assert.equal(resolveSwipeDirection(10, 10), 'vertical')

    assert.equal(
      resolveSwipeStep({ direction: 'horizontal', deltaX: -SWIPE_MIN_DISTANCE_PX, deltaY: 0, elapsedMs: 500 }),
      1,
    )
    assert.equal(
      resolveSwipeStep({ direction: 'horizontal', deltaX: SWIPE_MIN_DISTANCE_PX, deltaY: 0, elapsedMs: 500 }),
      -1,
    )
    assert.equal(
      resolveSwipeStep({
        direction: 'horizontal',
        deltaX: -(SWIPE_MIN_DISTANCE_PX - 1),
        deltaY: 0,
        elapsedMs: SWIPE_QUICK_DURATION_MS + 100,
      }),
      0,
    )
    assert.equal(
      resolveSwipeStep({
        direction: 'horizontal',
        deltaX: -SWIPE_QUICK_DISTANCE_PX,
        deltaY: 0,
        elapsedMs: SWIPE_QUICK_DURATION_MS,
      }),
      1,
    )
    assert.equal(
      resolveSwipeStep({
        direction: 'horizontal',
        deltaX: SWIPE_QUICK_DISTANCE_PX,
        deltaY: 0,
        elapsedMs: 120,
      }),
      -1,
    )
    assert.equal(
      resolveSwipeStep({ direction: 'vertical', deltaX: -120, deltaY: 160, elapsedMs: 100 }),
      0,
    )
  })

  it('resolves horizontal wheel deltas without capturing vertical page scroll', () => {
    assert.equal(resolveHorizontalWheelDelta({ deltaX: 0, deltaY: 120 }), 0)
    assert.equal(resolveHorizontalWheelDelta({ deltaX: 10, deltaY: 80 }), 0)
    assert.equal(resolveHorizontalWheelDelta({ deltaX: 48, deltaY: 4 }), 48)
    assert.equal(resolveHorizontalWheelDelta({ deltaX: -36, deltaY: 12 }), -36)
    assert.equal(resolveHorizontalWheelDelta({ deltaX: 0, deltaY: 100, shiftKey: true }), 100)
    assert.equal(resolveHorizontalWheelDelta({ deltaX: 0, deltaY: -80, shiftKey: true }), -80)
  })
})
