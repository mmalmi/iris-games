import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { Runner, Gait, face, Visitor, jogSpeed } from '../src/movement.ts'
import { defaultEquipment, stats, wear } from '../src/equipment.ts'
import { front, up, len, mul } from '../src/math.ts'

test('sprint has a finite reserve, cooldown and recovery, extra capacity must be earned', () => {
  const base = defaultEquipment([])
  const kit = stats([], base)
  const r = new Runner()
  r.fit(kit)
  assert.ok(r.step(kit, true, true, false, true) > jogSpeed)
  for (let i = 0; i < 380; i++) r.step(kit, true, true, false, true)
  assert.ok(r.exhausted && !r.sprinting)
  assert.equal(r.energy, 0)
  for (let i = 0; i < 190; i++) r.step(kit, false, true, false, true)
  assert.ok(!r.exhausted && r.energy > 30)
  const fraction = r.energy / kit.stamina
  r.fit(stats([], wear(base, 'coat')))
  assert.ok(Math.abs(r.energy / 125 - fraction) < 1e-5)
  const heavy = stats([{ kind: 'piano' }, { kind: 'piano' }], base)
  assert.ok(r.step(heavy, true, true, false, true) < jogSpeed)
  assert.equal(r.sprinting, false)
  assert.equal(r.step(kit, true, false, true, true), 1.8)
})

test('step cadence comes from terrain-relative displacement; jumps change posture and land once', () => {
  const g = new Gait()
  let steps = 0
  for (let i = 0; i <= 120; i++) if (g.update([i * 0.07, 6371000, 0], true, false, i / 60)) steps++
  assert.ok(steps >= 6 && steps <= 8)
  const phase = g.motion.phase
  g.update([8.4, 6371000.5, 0], false, false, 2.1)
  assert.ok(g.motion.air > 0.8 && g.motion.vertical > 0)
  g.update([8.4, 6371000.3, 0], false, false, 2.2)
  assert.ok(g.update([8.4, 6371000, 0], true, false, 2.3))
  assert.ok(g.motion.land > 0)
  assert.ok(!g.update([8.4, 6371000, 0], true, false, 2.4))
  assert.equal(g.motion.phase, phase)
})

test('reversals keep an upright basis and nearby visitors interpolate without sliding across teleports', () => {
  const turned = face(front, mul(front, -1), up, 1 / 60)
  assert.ok(Math.abs(len(turned) - 1) < 1e-9 && Math.abs(turned[0]) > 0.1)
  const pose = { position: mul(up, 1200), color: '#ffffff', name: 'Traveler' }
  const visitor = new Visitor(pose, 0)
  visitor.update({ ...pose, position: [1, 1200, 0] }, 0.16)
  visitor.advance(0.24)
  assert.ok(Math.abs(visitor.position[0] - 0.5) < 1e-7)
  visitor.update({ ...pose, position: [45, 1200, 0] }, 0.32)
  visitor.advance(0.33)
  assert.equal(visitor.position[0], 45)
})
