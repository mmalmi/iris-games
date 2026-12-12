import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { overlaps, type Solid } from '../src/obstacles.ts'
import type { V } from '../src/math.ts'

test('collision clearance follows tilted trunks and low branches, including at Earth scale', () => {
  for (const r of [500, 1200, 6371000]) {
    const up: V = [1, 0, 0]
    const tree: Solid = { center: [r + 2, 0, 0], up, halfHeight: 2, radius: 0.35, tree: true }
    assert.equal(overlaps(tree, [r + 3, 0.6, 0], 0.4), true)
    assert.equal(overlaps(tree, [r + 0.5, 0.91, 0], 0.4), false)
    assert.equal(overlaps(tree, [r + 4.5, 0, 0], 0.4), false)
    const arm: Solid = { center: [r + 1.4, 1, 0], axis: [0, 1, 0], up, half: [0.18, 0.15, 1] }
    assert.equal(overlaps(arm, [r + 1.29, 1.9, 0.1], 0.37), true)
    assert.equal(overlaps(arm, [r + 1.29, 1.9, 0.7], 0.37), false)
    assert.equal(overlaps(arm, [r + 0.45, 1.9, 0.1], 0.45), false)
  }
})
