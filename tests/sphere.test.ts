import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nearby, local, tiles, advance } from '../src/sphere.ts'
import { norm, east, dot, len, mul, sub, type V } from '../src/math.ts'
test('bounded neighbourhood and centimetre precision at poles and face joins', () => {
  for (const radius of [500, 1200, 4000, 6371000]) {
    for (const at of [
      [0, 1, 0],
      [1, -1, 1],
      [0, 0, -1],
      [-1, 0.1, -1],
    ] as V[]) {
      const n = norm(at),
        adjacent = nearby(n, radius, 0.015, -0.034)
      const [x, y] = local(adjacent, n, radius)
      assert.ok(Math.abs(x - 0.015) < 1e-7 && Math.abs(y + 0.034) < 1e-7)
      const blocks = tiles(n, radius, 100)
      assert.ok(blocks.length > 5 && blocks.length < 750)
      assert.equal(new Set(blocks.map((b) => b.id)).size, blocks.length)
      const p = advance(n, east(n), 1, radius)
      assert.ok(Math.abs(len(mul(sub(p, n), radius)) - 1) < 1e-5)
      assert.ok(Math.abs(dot(p, p) - 1) < 1e-12)
    }
  }
})
