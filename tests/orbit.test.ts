import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { ORBIT_PITCH_LIMIT, ORBIT_PITCH_SCALE, ORBIT_YAW_SCALE, OrbitRoll } from '../src/orbit.ts'

function flick(roll: OrbitRoll, steps: number, dx: number, dy: number, stepMs = 16, releaseDelay = 4) {
  roll.start(0)
  let t = 0
  for (let i = 0; i < steps; i++) {
    t += stepMs
    roll.drag(-dx * ORBIT_YAW_SCALE, dy * ORBIT_PITCH_SCALE, Math.hypot(dx, dy), t)
  }
  roll.release(t + releaseDelay)
}

test('flicking rolls the planet with smooth, framerate-independent decay until rest', () => {
  const a = new OrbitRoll()
  const b = new OrbitRoll()
  flick(a, 5, 25, 10)
  flick(b, 5, 25, 10)
  assert.equal(a.coasting, true)
  assert.ok(a.vyaw < -5, `expected negative yaw velocity, got ${a.vyaw}`)
  assert.ok(a.vpitch > 1.5, `expected positive pitch velocity, got ${a.vpitch}`)
  const startVyaw = a.vyaw
  const startVpitch = a.vpitch

  let poseA = { yaw: 0, pitch: 0 }
  for (let i = 0; i < 20; i++) poseA = a.step(0.016, poseA.yaw, poseA.pitch)
  let poseB = { yaw: 0, pitch: 0 }
  for (let i = 0; i < 40; i++) poseB = b.step(0.008, poseB.yaw, poseB.pitch)

  assert.ok(Math.abs(poseA.yaw - poseB.yaw) < 1e-12)
  assert.ok(Math.abs(poseA.pitch - poseB.pitch) < 1e-12)
  assert.ok(Math.abs(a.vyaw - b.vyaw) < 1e-12)
  assert.ok(Math.abs(a.vpitch - b.vpitch) < 1e-12)
  assert.ok(poseA.yaw < -1)
  assert.ok(poseA.pitch > 0.3)

  for (let i = 0; i < 400 && a.coasting; i++) poseA = a.step(0.016, poseA.yaw, poseA.pitch)
  assert.equal(a.coasting, false)
  assert.equal(a.vyaw, 0)
  assert.equal(a.vpitch, 0)
  assert.ok(Math.abs(poseA.yaw - startVyaw / 2.4) < 0.005)
  assert.ok(Math.abs(poseA.pitch - startVpitch / 2.4) < 0.005)
})

test('pausing before release, micro-clicks and reduced motion leave no inertia', () => {
  const paused = new OrbitRoll()
  flick(paused, 4, 30, 0, 16, 95)
  assert.equal(paused.coasting, false)
  assert.equal(paused.vyaw, 0)

  const click = new OrbitRoll()
  flick(click, 1, 3, 2, 16, 2)
  assert.equal(click.coasting, false)

  const reduced = new OrbitRoll()
  reduced.start(0)
  reduced.drag(-0.4, 0.1, 70, 16)
  reduced.release(20, true)
  assert.equal(reduced.coasting, false)
})

test('grabbing stops a coasting planet while post-release capture loss preserves coasting', () => {
  const roll = new OrbitRoll()
  flick(roll, 4, 35, 0)
  assert.equal(roll.coasting, true)
  // lostpointercapture fires right after pointerup; it must not kill the released spin.
  roll.cancel()
  assert.equal(roll.coasting, true)

  // Grabbing the spinning planet catches it immediately.
  roll.start(120)
  assert.equal(roll.coasting, false)
  assert.equal(roll.vyaw, 0)
  assert.equal(roll.vpitch, 0)

  // Canceling an active drag without pointerup leaves zero inertia.
  roll.drag(-0.5, 0.2, 80, 136)
  roll.cancel()
  assert.equal(roll.coasting, false)
})

test('hard flicks preserve diagonal direction under speed cap and clamp cleanly at poles', () => {
  const roll = new OrbitRoll()
  roll.start(0)
  roll.drag(-1.2, 0.6, 220, 16)
  roll.release(18)
  const speed = Math.hypot(roll.vyaw, roll.vpitch)
  assert.ok(Math.abs(speed - 12) < 1e-9, `expected capped speed 12, got ${speed}`)
  assert.ok(Math.abs(roll.vyaw / roll.vpitch + 2) < 1e-9, 'expected diagonal direction preserved')

  const pose = roll.step(0.05, 0, ORBIT_PITCH_LIMIT - 0.02)
  assert.equal(pose.pitch, ORBIT_PITCH_LIMIT)
  assert.equal(roll.vpitch, 0)
  assert.ok(roll.vyaw < -5)
  assert.equal(roll.coasting, true)
})

test('holding still after pointerdown before a quick flick still launches inertia', () => {
  const roll = new OrbitRoll()
  roll.start(0)
  roll.drag(-0.3, 0, 50, 300)
  roll.drag(-0.3, 0, 50, 316)
  roll.release(320)
  assert.equal(roll.coasting, true)
  assert.ok(roll.vyaw < -8, `expected fast flick velocity, got ${roll.vyaw}`)
})
