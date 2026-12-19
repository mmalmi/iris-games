import assert from 'node:assert/strict'
import test from 'node:test'
import { gameShaders } from '../src/sandbox/lighting.ts'
import { readScene } from '../src/sandbox/abi.ts'
import { RenderScale } from '../src/sandbox/gpu/scale.ts'

const body = 'fn light() { for(var i=0u;i<8u;i++){let x=i;} }'
function pack(world = body, lens = body) {
  function leb(n: number): number[] {
    return n < 128 ? [n] : [(n & 127) | 128, ...leb(n >>> 7)]
  }
  const bytes = Buffer.from(JSON.stringify({ world, lens, reflection: true }))
  const section = [11, ...Buffer.from('iris.gpu.v1'), ...bytes]
  return new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 0, ...leb(section.length), ...section])
}

test('reads optional bounded shader sections without compiling the WASM', () => {
  const wasm = pack()
  assert.ok(WebAssembly.validate(wasm))
  const profile = gameShaders(wasm)!
  assert.match(profile.world, /let i=irisIndex1/)
  assert.equal(profile.reflection, true)
  assert.equal(profile.field, false)
  assert.equal(gameShaders(wasm.slice(0, 8)), undefined)
  assert.equal(gameShaders(wasm.slice(0, -1)), undefined)
  assert.equal(gameShaders(new Uint8Array([...wasm, ...wasm.slice(8)])), undefined)
  assert.equal(gameShaders(pack(' '.repeat(50000))), undefined)
  assert.equal(gameShaders(pack(body, 'fn x(){loop {}}')), undefined)
})

test('rejects unbounded control flow and excessive shader expansion', () => {
  for (const code of [
    'while(true){}', 'loop {}', 'for(;;){}', 'for(var i=0u;i<97u;i++){}',
    'var irisIndex1=0u;', '/* // */ loop {}', 'var a:array<f32,99999>;',
    'for(var i=0u;i<96u;i++){for(var j=0u;j<96u;j++){let v=vec4f(0);}}',
    'f();', 'let x=1; } @compute @workgroup_size(1) fn work(){',
  ]) assert.equal(gameShaders(pack('fn f(){' + code + '}')), undefined, code)
})

test('copies aligned per-frame shader data with bounds independent of WASM memory', () => {
  const bytes = new Uint8Array(180)
  const view = new DataView(bytes.buffer, 4)
  view.setUint32(76, 256, true)
  view.setUint32(120, 128, true)
  view.setUint32(124, 32, true)
  bytes[132] = 45
  const scene = readScene(view, 0)
  bytes[132] = 0
  assert.equal(scene.uniforms?.[0], 45)
  for (const n of [31, 64, 4112, 0xffffffff]) {
    view.setUint32(124, n, true)
    assert.equal(readScene(view, 0).uniforms, undefined)
  }
  view.setUint32(124, 32, true)
  view.setUint32(120, 0xfffffffc, true)
  assert.equal(readScene(view, 0).uniforms, undefined)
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
