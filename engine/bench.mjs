// Run after 'pnpm physics' to exercise exactly the WASM shipped to the browser.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { BALL_LIMIT, PLAYER_RADIUS, loadPhysics } from '../src/physics.ts'

const raw = readFileSync(new URL('../public/physics.wasm', import.meta.url))
assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(raw)), [])
globalThis.fetch = async (path) => {
  assert.equal(path, './physics.wasm')
  return new Response(raw)
}
const physics = await loadPhysics()
console.log({ bytes: raw.length, gzip: gzipSync(raw, { level: 9 }).length })

const radius = 34,
  dt = 1 / 60,
  still = [0, 0, 0]
for (const [gravity, expected] of [
  [2, 4.76],
  [9.81, 2.14],
  [22, 1.42],
]) {
  physics.reset(radius, [0, -1, 0], gravity)
  let peak = 0
  for (let frame = 0; frame < 320; frame++) {
    physics.step(dt, still, frame === 0)
    peak = Math.max(peak, -physics.position()[1] - radius - PLAYER_RADIUS)
  }
  assert(Math.abs(peak - expected) < 0.05, `jump height ${peak} at gravity ${gravity}`)
  assert(physics.grounded())
}

// Exercise absolute JS/WASM coordinates at scale, including two floating-origin
// shifts and replacing colliders as new neighbourhoods stream in.
for (const size of [1200, 4000, 6_371_000]) {
  physics.reset(size, [0, -1, 0])
  const id = physics.toss([-3, -size - 1, 0], still, 0.35)
  for (let frame = 0; frame < 1400; frame++) {
    const [x, y] = physics.position()
    const angle = Math.atan2(x, -y)
    if (frame % 120 === 0) {
      physics.replaceObstacles([{ center: [x, y, 3], radius: 1 }])
    }
    physics.step(dt, [6 * Math.cos(angle), 6 * Math.sin(angle), 0], false)
    assert(physics.grounded())
    assert(Math.abs(Math.hypot(...physics.position()) - size - PLAYER_RADIUS) < 0.005)
  }
  assert(physics.position()[0] > 135)
  assert(Math.abs(Math.hypot(...physics.ball(id)) - size - 0.35) < 0.005)
}

// Check the production ABI on a tilted globe with the avatar under a moving sail.
for (const size of [1200, 6_371_000]) {
  const normal = [0, 0.6, 0.8]
  const hub = normal.map((a) => a * (size + 5.84))
  physics.reset(size, normal)
  physics.rotor(hub, [0, -0.8, 0.6], normal, -0.55, 0.47)
  let hits = 0,
    displacement = 0
  for (let i = 0; i < 180; i++) {
    physics.step(dt, still, false)
    if (physics.struck()) hits++
    displacement = Math.max(displacement, Math.abs(physics.position()[0]))
  }
  assert(hits >= 1 && hits < 5 && displacement > 0.6, 'The rotating sail must knock the player aside')
}

// Keep the original small globe for comparable timings with 24 balls.
function measure(mode) {
  physics.reset(radius, [0, 1, 0])
  for (let i = 0; i < 170; i++) {
    const y = 1 - (2 * (i + 0.5)) / 170
    const r = radius * Math.sqrt(1 - y * y)
    physics.obstacle([r * Math.cos(2.4 * i), radius * y, r * Math.sin(2.4 * i)], 0.55)
  }
  const times = []
  for (let i = 0; i < 3000; i++) {
    const start = performance.now()
    const [x, y, z] = physics.position()
    const angle = Math.atan2(x, y)
    const c = Math.cos(angle),
      s = Math.sin(angle)
    if (mode === 'play' && i % 10 === 0) {
      const slot = physics.toss([x + 2 * c, y - 2 * s, z], [9 * c + 4 * s, -9 * s + 4 * c, 0], 0.36)
      assert.equal(slot, (i / 10) % BALL_LIMIT)
    }
    physics.step(dt, mode === 'idle' ? still : [6 * c, -6 * s, 0], mode !== 'idle' && i % 135 === 0)
    assert(physics.position().every(Number.isFinite))
    if (mode === 'play' && i >= 240) {
      for (let b = 0; b < BALL_LIMIT; b++) assert(physics.ball(b).every(Number.isFinite))
    }
    if (i >= 600) times.push(performance.now() - start)
  }
  times.sort((a, b) => a - b)
  const ms = (p) => +times[Math.floor(times.length * p)].toFixed(4)
  return { mode, p50_ms: ms(0.5), p95_ms: ms(0.95), p99_ms: ms(0.99) }
}
measure('walk') // Warm up the WASM compiler before measuring idle.
console.table(['idle', 'walk', 'play'].map(measure))
