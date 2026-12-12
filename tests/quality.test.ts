import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { RenderBudget, detailed } from '../src/quality.ts'

test('detail adapts to sustained frame times, resists spikes and recovers gradually', () => {
  const b = new RenderBudget()
  const run = (frames: number, ms: number) => {
    for (let i = 0; i < frames; i++) b.sample(ms)
  }
  b.sample(880)
  run(100, 16)
  assert.equal(b.tier, 2)
  run(100, 48)
  assert.equal(b.tier, 0)
  run(125, 16)
  assert.equal(b.tier, 0)
  run(1000, 16)
  assert.equal(b.tier, 2)
  run(50, 350)
  assert.equal(b.tier, 0)
})
test('budget caps pixels and keeps nearby scenery stable across tile boundaries', () => {
  const b = new RenderBudget()
  for (const tier of [0, 1, 2]) {
    b.tier = tier
    assert.equal(b.scale(360, 780, 1), 1)
    const area = 3840 * 2160 * b.scale(3840, 2160, 2) ** 2
    assert.ok(area <= [1150001, 2240001, 4220001][tier])
    assert.ok(detailed(8, 12, tier))
    assert.ok(!detailed(100, 12, tier, true))
  }
  assert.ok(detailed(42, 12, 2, true))
  assert.ok(!detailed(42, 12, 2, false))
  assert.ok(!detailed(40, 12, 0, true))
})
