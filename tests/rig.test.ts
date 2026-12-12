import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { animate, joint, point, stride, type Motion } from '../src/rig.ts'
import { len, sub, tau } from '../src/math.ts'

const standing: Motion = {
  phase: 0,
  speed: 0,
  air: 0,
  vertical: 0,
  land: 0,
  action: 0,
  flight: false,
  time: 0,
}
const pose = (overrides: Partial<Motion>) => animate({ ...standing, ...overrides })
const hip = (bones: Float32Array) => point(bones, joint.hips, 0, 0.82, 0)
const foot = (bones: Float32Array) => point(bones, joint.rightFoot, -0.112, 0, 0)
const hand = (bones: Float32Array) => point(bones, joint.rightHand, -0.258, 0.76, 0.047)

test('walk, jog and sprint plant the support boot and swing arms opposite the legs', () => {
  for (const speed of [1.8, 4.5, 8, 12]) {
    const sample = (metres: number) => pose({ speed, phase: (tau * metres) / stride(speed) })
    const a = sample(0.24),
      b = sample(0.42)
    assert.ok(Math.abs(foot(a)[1]) < 1e-6)
    assert.ok(Math.abs(foot(b)[1]) < 1e-6)
    assert.ok(Math.abs(foot(a)[2] - foot(b)[2] - 0.18) < 1e-6)
    assert.ok(hand(b)[2] > hand(a)[2])
    assert.ok(foot(sample(stride(speed) * 0.77))[1] > 0.06)
    const start = sample(0),
      end = sample(stride(speed))
    assert.ok(start.every((v, i) => Math.abs(v - end[i]) < 1e-5))
  }
})

test('all joint transforms stay finite and limbs remain attached over a full stride', () => {
  for (const speed of [0, 0.5, 1.8, 4.5, 8, 12])
    for (let i = 0; i < 128; i++) {
      const m = pose({ speed, phase: (i * tau) / 128 })
      assert.ok(m.every(Number.isFinite))
      for (const s of [-1, 1]) {
        const leg = s < 0 ? joint.rightThigh : joint.leftThigh
        for (const [a, b, x, y] of [
          [joint.hips, leg, 0.112, 0.82],
          [leg, leg + 1, 0.112, 0.45],
          [leg + 1, leg + 2, 0.112, 0.145],
          [joint.chest, leg + 3, 0.232, 1.188],
          [leg + 3, leg + 4, 0.246, 0.975],
        ]) {
          assert.ok(len(sub(point(m, a, x * s, y, 0), point(m, b, x * s, y, 0))) < 1e-6)
        }
      }
    }
})

test('actions reach, breathing moves the chest and landing compresses both legs', () => {
  const idle = pose({})
  assert.ok(hand(pose({ action: 0.5 }))[2] > hand(idle)[2] + 0.3)
  assert.ok(hip(pose({ land: 1 }))[1] < hip(idle)[1] - 0.12)
  assert.ok(foot(pose({ air: 1, vertical: 5 }))[1] > foot(pose({ air: 1, vertical: -5 }))[1])
  assert.ok(foot(pose({ flight: true }))[2] < -0.2)
  assert.ok(point(pose({ time: 0.7 }), joint.chest, 0, 1.2, 0)[1] > point(idle, joint.chest, 0, 1.2, 0)[1])
  assert.deepEqual(foot(idle), foot(pose({ time: 0.7 })))
})

test('the cloak trails from the shoulders and the lantern stays suspended from the moving hand', () => {
  const hem = (bones: Float32Array) => point(bones, joint.hem, 0, 0.49, -0.41)
  const running = pose({ speed: 8, phase: 2.1 })
  assert.ok(hem(running)[2] < hem(pose({}))[2] - 0.15)
  for (const bones of [
    running,
    pose({ air: 1, vertical: -4 }),
    pose({ action: 0.5 }),
    pose({ flight: true }),
  ]) {
    const handle = point(bones, joint.lantern, -0.261, 0.74, 0.047)
    assert.ok(len(sub(handle, point(bones, joint.rightHand, -0.261, 0.74, 0.047))) < 1e-6)
    assert.ok(point(bones, joint.lantern, -0.319, 0.484, 0.047)[1] < handle[1] - 0.23)
  }
})
