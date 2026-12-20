import assert from 'node:assert/strict'
import test from 'node:test'
import { CanvasGestures } from '../src/sandbox/gestures.ts'

const a = { clientX: 80, clientY: 100, identifier: 1 }
const point = (x: number) => ({ ...a, clientX: x, identifier: 2 })

test('tap, drag, cancellation and reset cannot generate duplicate clicks', () => {
  const g = new CanvasGestures()
  g.update('touchstart', [a])
  assert.equal(g.update('touchmove', [{ ...a, clientY: 103 }]), undefined)
  assert.deepEqual(g.update('touchend', []), { tap: a })
  assert.equal(g.update('touchend', []), undefined)
  g.update('touchstart', [a])
  const drag = { ...a, clientY: 108 }
  assert.deepEqual(g.update('touchmove', [drag]), { drag, dx: 0, dy: 8 })
  assert.equal(g.update('touchend', []), undefined)
  g.update('touchstart', [a])
  assert.equal(g.update('touchcancel', []), undefined)
  g.update('touchstart', [a])
  g.reset()
  assert.equal(g.update('touchend', []), undefined)
})

test('pinch is reversible and lifting one finger resumes drag without a tap or jump', () => {
  const g = new CanvasGestures()
  g.update('touchstart', [a])
  g.update('touchstart', [a, point(180)])
  const spread = g.update('touchmove', [a, point(210)])!.wheel!
  const pinch = g.update('touchmove', [a, point(180)])!.wheel!
  assert.ok(spread < 0 && Math.abs(spread + pinch) < 1e-8)
  assert.equal(g.update('touchend', [point(180)]), undefined)
  assert.deepEqual(g.update('touchmove', [point(189)]), { drag: point(189), dx: 9, dy: 0 })
  assert.equal(g.update('touchend', []), undefined)
  g.update('touchstart', [a, point(180)])
  g.update('touchend', [a])
  assert.equal(g.update('touchend', []), undefined)
})
