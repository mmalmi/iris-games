import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { supportsLighting } from '../src/sandbox/lighting.ts'
import { RenderScale } from '../src/sandbox/wolfenberg/scale.ts'

test('ordinary games and other binaries of the same size use the standard renderer', () => {
  assert.equal(supportsLighting(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])), false)
  assert.equal(supportsLighting(new Uint8Array(1008517)), false)
  assert.equal(supportsLighting(new Uint8Array(1219866)), false)
  assert.equal(supportsLighting(new Uint8Array(1218619)), false)
  assert.equal(supportsLighting(new Uint8Array(1219224)), false)
  assert.equal(supportsLighting(new Uint8Array(1222398)), false)
  assert.equal(supportsLighting(new Uint8Array(1229150)), false)
  assert.equal(supportsLighting(new Uint8Array(1232489)), false)
  assert.equal(supportsLighting(new Uint8Array(1221083)), false)
  assert.equal(supportsLighting(new Uint8Array(1220991)), false)
  assert.equal(supportsLighting(new Uint8Array(1222963)), false)
  assert.equal(supportsLighting(new Uint8Array(1269203)), false)
  assert.equal(supportsLighting(new Uint8Array(1273900)), false)
})

test('Wolfenberg WebGPU pipeline preserves compatibility and render-pass optimizations', () => {
  const renderJs = readFileSync(new URL('../src/sandbox/wolfenberg/render.js', import.meta.url), 'utf8')
  const worldWgsl = readFileSync(new URL('../src/sandbox/wolfenberg/world.wgsl', import.meta.url), 'utf8')
  const lensWgsl = readFileSync(new URL('../src/sandbox/wolfenberg/lens.wgsl', import.meta.url), 'utf8')
  assert.match(renderJs, /240 \* 270 \* 6/, 'keeps legacy freight paving detection')
  assert.match(renderJs, /120 \* 135 \* 6/, 'supports optimized freight paving detection')
  assert.match(renderJs, /zTarget\(this\.z,\s*'discard'\)/, 'discards transient scene depth')
  assert.match(renderJs, /setViewport\(0,\s*0,\s*this\.w,\s*this\.h,\s*0,\s*0\.02\)/, 'merges overlay in main pass')
  assert.match(worldWgsl, /for\(var i=0u;i<12u;i\+\+\)/, 'keeps statically unrollable light loop')
  assert.match(worldWgsl, /for\(var i=0u;i<8u;i\+\+\)/, 'keeps statically unrollable mist loop')
  assert.match(lensWgsl, /if \(z<5000\.\)/, 'skips SSAO on sky pixels')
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
