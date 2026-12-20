import { test } from 'node:test'
import assert from 'node:assert/strict'
import { firstItemPastViewport, reconcileViewportSafeList } from '../src/list-stability.ts'

test('firstItemPastViewport binary-searches visible + above prefix cleanly', () => {
  const tops = [-120, -60, 0, 60, 120, 180, 240, 300]
  assert.equal(firstItemPastViewport(tops.length, (i) => tops[i]!, 200), 6)
  assert.equal(firstItemPastViewport(tops.length, (i) => tops[i]!, -120), 0)
  assert.equal(firstItemPastViewport(tops.length, (i) => tops[i]!, 500), 8)
  assert.equal(firstItemPastViewport(0, () => 0, 200), 0)
})

test('reconcileViewportSafeList appends below-viewport items silently without buffering', () => {
  const starters = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const incoming = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }]
  const res = reconcileViewportSafeList({
    current: starters,
    incoming,
    keyOf: (x) => x.id,
    protectedCount: 3,
  })
  assert.equal(res.pending, null)
  assert.equal(res.pendingNewCount, 0)
  assert.deepEqual(res.displayed.map((x) => x.id), ['a', 'b', 'c', 'd', 'e'])
  // Preserves exact references inside the protected prefix.
  assert.equal(res.displayed[0], starters[0])
  assert.equal(res.displayed[2], starters[2])
})

test('reconcileViewportSafeList holds above/in-viewport inserts and reorders until approved', () => {
  const current = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]
  // New item 'x' inserts above 'b', and new item 'e' appends below the viewport.
  const incoming = [{ id: 'a' }, { id: 'x' }, { id: 'y' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }]
  const res = reconcileViewportSafeList({
    current,
    incoming,
    keyOf: (x) => x.id,
    protectedCount: 3,
  })
  // Protected prefix [a, b, c] stays stationary; below-viewport 'e' still appends silently.
  assert.deepEqual(res.displayed.map((x) => x.id), ['a', 'b', 'c', 'd', 'e'])
  assert.equal(res.pendingNewCount, 2)
  assert.ok(res.pendingChanges >= 2)
  assert.deepEqual(res.pending?.map((x) => x.id), incoming.map((x) => x.id))

  // Approving applies the full incoming order.
  const approved = reconcileViewportSafeList({
    current: res.displayed,
    incoming: res.pending!,
    keyOf: (x) => x.id,
    protectedCount: 3,
    allowHeadUpdate: true,
  })
  assert.equal(approved.pending, null)
  assert.deepEqual(approved.displayed.map((x) => x.id), incoming.map((x) => x.id))
})

test('reconcileViewportSafeList detects removal or reorder inside the protected prefix', () => {
  const current = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const incoming = [{ id: 'b' }, { id: 'a' }, { id: 'c' }]
  const res = reconcileViewportSafeList({
    current,
    incoming,
    keyOf: (x) => x.id,
    protectedCount: 2,
  })
  assert.deepEqual(res.displayed.map((x) => x.id), ['a', 'b', 'c'])
  assert.equal(res.pendingNewCount, 0)
  assert.ok(res.pendingChanges > 0)
  assert.deepEqual(res.pending?.map((x) => x.id), ['b', 'a', 'c'])
})

test('reconcileViewportSafeList never silently appends an item whose canonical index is inside protectedCount', () => {
  const current = [{ id: 's1' }, { id: 's2' }, { id: 'r1' }, { id: 'r2' }]
  // Partial refresh has starters + 1 brand-new item at index 2 (inside protectedCount=4).
  const partial = [{ id: 's1' }, { id: 's2' }, { id: 'new1' }]
  const res = reconcileViewportSafeList({
    current,
    incoming: partial,
    keyOf: (x) => x.id,
    protectedCount: 4,
  })
  assert.deepEqual(res.displayed.map((x) => x.id), ['s1', 's2', 'r1', 'r2'])
  assert.equal(res.pendingNewCount, 1)
  assert.deepEqual(res.pending?.map((x) => x.id), ['s1', 's2', 'new1'])
})
