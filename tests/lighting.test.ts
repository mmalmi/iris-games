import assert from 'node:assert/strict'
import test from 'node:test'
import { supportsLighting } from '../src/sandbox/lighting.ts'
import { RenderScale } from '../src/sandbox/wolfenberg/scale.ts'

test('ordinary games and other binaries of the same size use the standard renderer', () => {
  assert.equal(supportsLighting(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])), false)
  assert.equal(supportsLighting(new Uint8Array(1008517)), false)
  assert.equal(supportsLighting(new Uint8Array(1219866)), false)
  assert.equal(supportsLighting(new Uint8Array(1218619)), false)
})

test('lighting reduces resolution after sustained slow frames and recovers gradually', () => {
  const scale = new RenderScale(1000 * 600)
  let time = 1
  const tick = (dt: number) => scale.update((time += dt), 2000, 1200)
  const window = (dt: number) => {
    for (let frame = 1; frame < 1000 / dt; frame++) tick(dt)
    return tick(dt)
  }
  assert.deepEqual(tick(0), [1000, 600])
  assert.deepEqual(window(25), [1000, 600])
  assert.deepEqual(tick(5000), [1000, 600])
  assert.deepEqual(window(25), [1000, 600])
  assert.deepEqual(window(25), [800, 480])
  for (let i = 0; i < 4; i++) window(25)
  assert.deepEqual(window(25), [640, 384])
  for (let i = 0; i < 7; i++) assert.deepEqual(window(16), [640, 384])
  assert.deepEqual(window(16), [800, 480])
  scale.pause()
  assert.deepEqual(tick(16), [800, 480])
  for (let i = 0; i < 8; i++) window(16)
  assert.deepEqual(tick(16), [1000, 600])
})
