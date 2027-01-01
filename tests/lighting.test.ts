import assert from 'node:assert/strict'
import test from 'node:test'
import { gameShaders } from '../src/sandbox/lighting.ts'
import {
  DEFAULT_GPU_LIGHTS,
  DEFAULT_GPU_UNIFORMS,
  DRAW_ALPHA_CUTOUT,
  DRAW_ALT_SOLID,
  DRAW_BYTES,
  DRAW_INDIRECT_GROUP,
  DRAW_OVERLAY,
  DRAW_TRANSLUCENT,
  INPUT_RENDERER_MASK,
  INPUT_WEBGL,
  INPUT_WEBGL_MANUAL,
  INPUT_WEBGPU,
  MAX_GPU_LIGHTS,
  MAX_GPU_PALETTE,
  MAX_GPU_UNIFORMS,
  MAX_MESHES,
  MESH_OP_INSTANCES,
  MESH_OP_UPLOAD,
  MESH_SHADER_TAG_SHIFT,
  MESH_SKINNED,
  SCENE_GPU,
  SCENE_GPU_PALETTE,
  SCENE_GPU_TIER_FULL,
  SCENE_GPU_TIER_HIGH,
  SCENE_GPU_TIER_LOW,
  SCENE_GPU_TIER_MED,
  SCENE_RES_50,
  SCENE_RES_75,
  SCENE_RES_NATIVE,
  SKINNED_VERTEX_BYTES,
  TEX_MIPMAP,
  VERTEX_BYTES,
  readScene,
  type SceneData,
} from '../src/sandbox/abi.ts'
import { RES_MODE_50, RES_MODE_75, RES_MODE_AUTO, RES_MODE_NATIVE, RenderScale } from '../src/sandbox/gpu/scale.ts'
import { gameRenderer } from '../src/sandbox/gpu/render.js'
import { computeStartupProgress } from '../src/sandbox/startup-progress.ts'

const body = 'fn light() { for(var i=0u;i<8u;i++){let x=i;} }'
function pack(world = body, lens = body, extra: Record<string, unknown> = {}) {
  function leb(n: number): number[] {
    return n < 128 ? [n] : [(n & 127) | 128, ...leb(n >>> 7)]
  }
  const bytes = Buffer.from(JSON.stringify({ world, lens, reflection: true, ...extra }))
  const section = [11, ...Buffer.from('iris.gpu.v1'), ...bytes]
  return new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 0, ...leb(section.length), ...section])
}

test('reads optional bounded shader sections without compiling the WASM', () => {
  const wasm = pack()
  assert.ok(WebAssembly.validate(wasm))
  const profile = gameShaders(wasm)!
  assert.equal(profile.world, body)
  assert.equal(profile.reflection, true)
  assert.equal(profile.field, false)
  assert.equal(profile.cutoutShadow, false)
  assert.equal(profile.gbuffer, false)
  assert.equal(profile.postScene, false)
  assert.equal(profile.lights, false)
  const nextGen = gameShaders(pack(body, body, { cutoutShadow: true, gbuffer: true, postScene: true, lights: true }))!
  assert.equal(nextGen.cutoutShadow, true)
  assert.equal(nextGen.gbuffer, true)
  assert.equal(nextGen.postScene, true)
  assert.equal(nextGen.lights, true)
  assert.equal(nextGen.lampShadow, false)
  assert.equal(nextGen.temporal, false)
  const fullGen = gameShaders(pack(body, body, { gbuffer: true, postScene: true, lights: true, lampShadow: true, temporal: true }))!
  assert.equal(fullGen.lampShadow, true)
  assert.equal(fullGen.lamps, 1)
  assert.equal(fullGen.uniformBytes, DEFAULT_GPU_UNIFORMS)
  assert.equal(fullGen.lightsBytes, DEFAULT_GPU_LIGHTS)
  for (const [lamps, drawn] of [[4, 4], [9, 4], [0, 1], ['x', 1]])
    assert.equal(gameShaders(pack(body, body, { lampShadow: true, lamps }))!.lamps, drawn)
  assert.equal(gameShaders(pack(body, body, { uniformBytes: 65456 }))!.uniformBytes, 65456)
  assert.equal(gameShaders(pack(body, body, { uniformBytes: 256, lightsBytes: 65536 }))!.lightsBytes, 65536)
  for (const badU of [0, 8, 24, 65472, -16, 4096.5, '8192', true, null])
    assert.equal(gameShaders(pack(body, body, { uniformBytes: badU })), undefined, String(badU))
  for (const badL of [0, 8, 24, 65552, -16, 1024.5, '1024', true, null])
    assert.equal(gameShaders(pack(body, body, { lightsBytes: badL })), undefined, String(badL))
  assert.equal(fullGen.temporal, true)
  assert.equal(fullGen.cutoutPrepass, false)
  assert.equal(gameShaders(pack(body, body, { cutoutPrepass: true }))!.cutoutPrepass, false)
  assert.equal(gameShaders(pack(body, body, { cutoutSolid: true, cutoutPrepass: true }))!.cutoutPrepass, true)
  assert.equal(fullGen.splitSolid, false)
  assert.equal(gameShaders(pack(body, body, { splitSolid: true }))!.splitSolid, true)
  assert.equal(fullGen.tierVariants, false)
  assert.equal(gameShaders(pack(body, body, { tierVariants: true }))!.tierVariants, true)
  assert.equal(fullGen.cloudHalf, false)
  assert.equal(fullGen.skyWgsl, undefined)
  assert.equal(fullGen.cutoutPrepassWgsl, undefined)
  const splitMod = gameShaders(pack(body, body, { cloudHalf: true, skyWgsl: body, cutoutPrepassWgsl: body }))!
  assert.equal(splitMod.cloudHalf, true)
  assert.equal(splitMod.skyWgsl, body)
  assert.equal(splitMod.cutoutPrepassWgsl, body)
  assert.equal(gameShaders(pack(body, body, { skyWgsl: 'fn x(){loop{}}' })), undefined)
  assert.equal(gameShaders(pack(body, body, { cutoutPrepassWgsl: 'fn x(){while(true){}}' })), undefined)
  assert.equal(gameShaders(wasm.slice(0, 8)), undefined)
  assert.equal(gameShaders(wasm.slice(0, -1)), undefined)
  assert.equal(gameShaders(new Uint8Array([...wasm, ...wasm.slice(8)])), undefined)
  assert.ok(gameShaders(pack(body + ' '.repeat(100000))))
  assert.equal(gameShaders(pack(body, 'fn x(){loop {}}')), undefined)
})

test('rejects compute stages, extensions, atomics, and unbounded while/loop constructs', () => {
  for (const code of [
    'while(true){}', 'loop {}', '/* // */ loop {}', 'enable f16;',
    'var x: atomic<u32>;', 'let x=1; } @compute @workgroup_size(1) fn work(){',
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

  // SCENE_GPU accepts up to MAX_GPU_UNIFORMS (8192 B) and rejects sizes above it.
  const wide = new Uint8Array(128 + MAX_GPU_UNIFORMS + 16)
  const wideView = new DataView(wide.buffer)
  wideView.setUint32(76, SCENE_GPU, true)
  wideView.setUint32(120, 128, true)
  wideView.setUint32(124, MAX_GPU_UNIFORMS, true)
  wide[128 + MAX_GPU_UNIFORMS - 1] = 77
  const wideScene = readScene(wideView, 0)
  assert.equal(wideScene.uniforms?.byteLength, MAX_GPU_UNIFORMS)
  assert.equal(wideScene.uniforms?.[MAX_GPU_UNIFORMS - 1], 77)
  wideView.setUint32(124, MAX_GPU_UNIFORMS + 16, true)
  assert.equal(readScene(wideView, 0).uniforms, undefined)

  // SCENE_GPU | SCENE_GPU_PALETTE accepts MAX_GPU_UNIFORMS + MAX_GPU_LIGHTS (9216 B).
  const big = new Uint8Array(128 + MAX_GPU_UNIFORMS + MAX_GPU_LIGHTS)
  const bigView = new DataView(big.buffer)
  bigView.setUint32(76, SCENE_GPU | SCENE_GPU_PALETTE, true)
  bigView.setUint32(120, 128, true)
  bigView.setUint32(124, MAX_GPU_UNIFORMS + MAX_GPU_LIGHTS, true)
  big[128 + MAX_GPU_UNIFORMS + 16] = 99
  const bigScene = readScene(bigView, 0)
  assert.equal(bigScene.uniforms?.byteLength, MAX_GPU_UNIFORMS + MAX_GPU_LIGHTS)
  assert.equal(bigScene.uniforms?.[MAX_GPU_UNIFORMS + 16], 99)
})

test('lighting reduces resolution smoothly in 0.92x steps and recovers cleanly on 60 Hz', () => {
  const scale = new RenderScale(1000 * 600)
  let time = 1
  const tick = (dt: number) => scale.update((time += dt), 2000, 1200)
  const window = (dt: number) => {
    for (let frame = 1; frame < 500 / dt; frame++) tick(dt)
    return tick(dt)
  }
  assert.deepEqual(tick(0), [1000, 600])
  // Brief 0.5 s spike and 5 s pause do not trigger downscaling.
  assert.deepEqual(window(25), [1000, 600])
  assert.deepEqual(tick(5000), [1000, 600])
  assert.deepEqual(window(25), [1000, 600])
  // 2 consecutive slow 500 ms windows (<50 fps) step smoothly by 0.92x.
  assert.deepEqual(window(25), [920, 552])
  // Severe overload (>32 ms) steps down in a single 500 ms window.
  assert.deepEqual(window(36), [846, 508])
  // Sustained overload floors cleanly at 2/3 linear (667x400 for 1000x600 base).
  for (let i = 0; i < 8; i++) window(36)
  assert.deepEqual(tick(36), [667, 400])
  // Locked 60 Hz (16.67 ms) recovers step by step back to base.
  for (let i = 0; i < 40; i++) window(16.67)
  assert.deepEqual(tick(16.67), [1000, 600])
  scale.pause()
  assert.deepEqual(tick(16.67), [1000, 600])
})

test('desktop boosts to 4K only with headroom, drops 4K above 18 ms, and keeps universal floors under pressure', () => {
  const scale = RenderScale.forDisplay(false)
  let time = 1
  const run = (w: number, h: number, dt = 16, frames = 1) => {
    let size: number[] = []
    for (let i = 0; i < frames; i++) size = scale.update((time += dt), w, h)
    return size
  }
  assert.deepEqual(run(1920, 1080), [1920, 1080])
  assert.deepEqual(run(2560, 1440), [2560, 1440])
  assert.deepEqual(run(3840, 2160), [2560, 1440])
  // Sustained <16.5 ms steps smoothly up toward native 4K.
  assert.deepEqual(run(3840, 2160, 16, 520), [2783, 1565])
  assert.deepEqual(run(3840, 2160, 16, 3200), [3840, 2160])
  // Above base (4K), 19 ms frames (>18 ms) shed back toward 1440p instead of staying stuck at 19-21 ms.
  const after19 = run(3840, 2160, 19, 120)
  assert.ok(after19[0] < 3840, `expected 19 ms frames to shed 4K boost, got ${after19}`)
  // Under sustained heavy pressure (>32 ms crisis), universal floor reaches 640x360 so any GPU stays playable.
  assert.deepEqual(run(3840, 2160, 36, 500), [640, 360])
  // Small windows (<= 640x360) never degrade below native crispness even under load, and resizing resets DRS cleanly.
  assert.deepEqual(run(640, 360, 50, 120), [640, 360])
  assert.deepEqual(run(400, 225, 50, 120), [400, 225])
  assert.deepEqual(run(1920, 1080, 50, 200), [640, 360])
  assert.deepEqual(run(2560, 1440), [2560, 1440])
  assert.deepEqual(run(5120, 2880, 16, 4000), [3840, 2160])
})

test('5 fps desktop startup (200 ms frames) does not reset RenderScale and drops rapidly within 1.5 s', () => {
  const scale = RenderScale.forDisplay(false)
  let time = 1
  assert.deepEqual(scale.update(time, 2560, 1440), [2560, 1440])
  // Single 200 ms startup hitch followed by 60 Hz must NOT trigger downscaling.
  scale.update((time += 200), 2560, 1440)
  for (let i = 0; i < 60; i++) {
    assert.deepEqual(scale.update((time += 16.67), 2560, 1440), [2560, 1440])
  }
  // Sustained 5 fps (200 ms/frame): must NOT pause/reset, and must shed >=75% of pixels within 7 frames (1.4 s).
  let out: [number, number] = [2560, 1440]
  for (let i = 0; i < 7; i++) {
    out = scale.update((time += 200), 2560, 1440)
  }
  assert.ok(out[0] <= 1280 && out[1] <= 720, `5 fps startup must drop to <=720p within 1.4 s, got ${out}`)
})

test('coarse-pointer screens never boost above 900k px and shed smoothly to 360k px floor under load', () => {
  const scale = RenderScale.forDisplay(true)
  let time = 1
  const run = (dt: number, frames: number) => {
    let size: number[] = []
    for (let i = 0; i < frames; i++) size = scale.update((time += dt), 2000, 1250)
    return size
  }
  assert.deepEqual(run(16, 1300), [1200, 750])
  const steps: string[] = ['1200x750']
  for (let i = 0; i < 300; i++) {
    const [w, h] = scale.update((time += 36), 2000, 1250)
    const tag = `${w}x${h}`
    if (steps[steps.length - 1] !== tag) steps.push(tag)
  }
  assert.ok(steps.length >= 6, `mobile must take >=6 smooth DRS steps, got ${steps.join(' -> ')}`)
  const floor = scale.update((time += 36), 2000, 1250)
  assert.deepEqual(floor, [759, 474])
  // Recovers smoothly at 60 Hz without overshooting 900k px.
  assert.deepEqual(run(16.67, 2400), [1200, 750])
})

test('RenderScale holds steady at 50-55 fps, cuts back below 50 fps, and backs off on oscillation', () => {
  const scale = RenderScale.forDisplay(false)
  let time = 1
  const run = (w: number, h: number, dt: number, frames: number) => {
    let size: number[] = []
    for (let i = 0; i < frames; i++) size = scale.update((time += dt), w, h)
    return size
  }
  assert.deepEqual(run(3840, 2160, 16, 1), [2560, 1440])
  assert.ok(Math.abs(scale.currentScale - 2 / 3) < 1e-6)
  // 55.5 fps (18 ms) and 50.5 fps (19.8 ms) hold steady at 1440p: no 4K boost, no premature downscale.
  assert.deepEqual(run(3840, 2160, 18, 600), [2560, 1440])
  assert.deepEqual(run(3840, 2160, 19.8, 200), [2560, 1440])
  // Sustained 40 fps (25 ms > 20 ms) cuts back smoothly by 0.92x after 1 s (two 500 ms windows).
  assert.deepEqual(run(3840, 2160, 25, 45), [2355, 1325])
  assert.ok(Math.abs(scale.currentScale - (2 / 3) * 0.92) < 1e-6)
  // Locked 60 Hz (16.67 ms) recovers back to 1440p cleanly, then backs off if immediately stalled again.
  assert.deepEqual(run(3840, 2160, 16.67, 210), [2560, 1440])
  assert.deepEqual(run(3840, 2160, 25, 45), [2355, 1325])
  assert.deepEqual(run(3840, 2160, 16.67, 210), [2355, 1325])
})

test('a slow but playable desktop keeps a sharp picture', () => {
  let time = 1
  // A Retina screen on a graphics chip whose frame time grows with the pixels, and one that waits for something else.
  const settle = (frameMs: (pixels: number) => number, seconds: number) => {
    const scale = RenderScale.forDisplay(false)
    let [w, h] = scale.update(time, 3456, 2160)
    let least = w
    for (let end = time + seconds * 1000; time < end; ) {
      ;[w, h] = scale.update((time += frameMs(w * h)), 3456, 2160)
      least = Math.min(least, w)
    }
    return [w, least]
  }
  // 26 ms at the start: fewer pixels help and settle cleanly near 50 fps without collapsing to blur.
  const [width] = settle(pixels => 17 + (9 * pixels) / (2560 * 1440), 20)
  assert.ok(width >= 1300 && width < 2100, `${width}`)
  // 24 ms whatever the size: it tries three steps, finds them useless and goes back.
  const [back, tried] = settle(() => 24, 20)
  assert.ok(back > 2400 && tried < back, `${tried} ${back}`)
  // At 20 fps speed comes first.
  const [crisis] = settle(() => 50, 20)
  assert.ok(crisis < 1250, `${crisis}`)
})

test('RenderScale fixed resolution modes lock scale under load and reset cleanly on Auto', () => {
  const scale = RenderScale.forDisplay(false)
  let time = 1
  for (let i = 0; i < 40; i++) {
    assert.deepEqual(scale.update((time += 50), 5120, 2880, RES_MODE_NATIVE), [5120, 2880])
    assert.equal(scale.currentScale, 1)
  }
  assert.deepEqual(scale.update((time += 50), 3840, 2160, RES_MODE_75), [2880, 1620])
  assert.equal(scale.currentScale, 0.75)
  assert.deepEqual(scale.update((time += 50), 3840, 2160, RES_MODE_50), [1920, 1080])
  assert.equal(scale.currentScale, 0.5)
  // Switching back to Auto starts cleanly at 1440p base with no stale slow-frame history.
  assert.deepEqual(scale.update((time += 16.67), 3840, 2160, RES_MODE_AUTO), [2560, 1440])
})

test('RenderScale climbs to native 4K on locked 60 Hz and backs off cleanly when above-base stalls', () => {
  const fast = RenderScale.forDisplay(false)
  let time = 1
  let out: [number, number] = fast.update(time, 3840, 2160)
  assert.deepEqual(out, [2560, 1440])
  for (let i = 0; i < 3200; i++) out = fast.update((time += 16.67), 3840, 2160)
  assert.deepEqual(out, [3840, 2160])

  const capped = RenderScale.forDisplay(false)
  time = 1
  let cur = capped.update(time, 3840, 2160)
  let flips = 0
  for (let i = 0; i < 180 * 60; i++) {
    const dt = cur[0] > 2560 ? 22.0 : 16.67
    const next = capped.update((time += dt), 3840, 2160)
    if (next[0] !== cur[0] || next[1] !== cur[1]) {
      flips++
      cur = next
    }
  }
  assert.deepEqual(cur, [2560, 1440])
  assert.ok(flips <= 6, `expected <= 6 boost/drop flips over 3 min, got ${flips}`)
})

test('readScene pools and transfers shader uniforms when pool and transfer list are supplied', () => {
  const bytes = new Uint8Array(180)
  const view = new DataView(bytes.buffer, 4)
  view.setUint32(76, 256, true)
  view.setUint32(120, 128, true)
  view.setUint32(124, 32, true)
  bytes[132] = 77
  const pooled = new ArrayBuffer(32)
  const pool = [pooled]
  const transfer: Transferable[] = []
  const scene = readScene(view, 0, transfer, pool)
  assert.equal(scene.uniforms?.buffer, pooled)
  assert.equal(scene.uniforms?.[0], 77)
  assert.deepEqual(transfer, [pooled])
  assert.equal(pool.length, 0)
})

test('WebGPU Studio reuses dynamic mesh buffers, honors TEX_MIPMAP, coalesces instances and skips clean empty passes', async () => {
  const stats = {
    createBuffer: 0,
    destroyBuffer: 0,
    createTexture: 0,
    createBindGroup: 0,
    createEncoder: 0,
    submit: 0,
    passes: 0,
    webglContexts: 0,
    drawIndexedCalls: [] as Array<{ count: number; instances: number; firstInstance: number }>,
  }
  const shadowDraws: Array<[string, number, number, boolean]> = []
  const fakeDevice = {
    features: new Set(['rg11b10ufloat-renderable']),
    lost: new Promise(() => {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
    destroy() {},
    createSampler: () => ({}),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: ({ vertex, fragment }: { vertex: { entryPoint: string }; fragment?: { targets: unknown[] } }) => {
      if (vertex.entryPoint === 'cutoutShadow') assert.deepEqual(fragment?.targets, [])
      return { getBindGroupLayout: () => ({}), entry: vertex.entryPoint }
    },
    createBuffer: ({ size }: { size: number }) => {
      stats.createBuffer++
      return { size, destroy: () => { stats.destroyBuffer++ } }
    },
    createTexture: ({ size, mipLevelCount = 1 }: { size: [number, number]; mipLevelCount?: number }) => {
      stats.createTexture++
      return {
        width: size[0],
        height: size[1],
        mipLevelCount,
        createView: () => ({}),
        destroy() {},
      }
    },
    createBindGroup: () => {
      stats.createBindGroup++
      return {}
    },
    createCommandEncoder: () => {
      stats.createEncoder++
      return {
        beginRenderPass: () => {
          stats.passes++
          let stage = '', textured = false
          return {
            setPipeline(p: { entry: string }) { stage = p.entry; textured = false },
            setBindGroup(group: number) { if (group === 1) textured = true },
            setVertexBuffer() {},
            setIndexBuffer() {},
            setViewport() {},
            setScissorRect() {},
            draw() {},
            drawIndexed(count: number, instances: number, _fi: number, _bv: number, firstInstance: number) {
              if (stage === 'shadow' || stage === 'cutoutShadow' || stage === 'localShadow') {
                shadowDraws.push([stage, firstInstance, instances, textured])
              }
              stats.drawIndexedCalls.push({ count, instances, firstInstance })
            },
            end() {},
          }
        },
        finish: () => ({}),
      }
    },
    queue: {
      writeBuffer(..._args: unknown[]) {},
      writeTexture() {},
      copyExternalImageToTexture() {},
      submit() { stats.submit++ },
    },
  }
  const fakeGl = {
    canvas: { width: 640, height: 360, style: { imageRendering: '' } },
    ARRAY_BUFFER: 1, ELEMENT_ARRAY_BUFFER: 2, STATIC_DRAW: 3, DYNAMIC_DRAW: 4,
    VERTEX_SHADER: 5, FRAGMENT_SHADER: 6, COMPILE_STATUS: 7, LINK_STATUS: 8,
    TEXTURE0: 9, TEXTURE1: 10, TEXTURE_2D: 11, RGBA: 12, RGBA8: 13, R8: 14, RED: 15,
    UNSIGNED_BYTE: 16, UNSIGNED_INT: 17, FLOAT: 18, UNPACK_ALIGNMENT: 19,
    TEXTURE_WRAP_S: 20, TEXTURE_WRAP_T: 21, TEXTURE_MIN_FILTER: 22, TEXTURE_MAG_FILTER: 23,
    REPEAT: 24, CLAMP_TO_EDGE: 25, NEAREST: 26, LINEAR: 27,
    NEAREST_MIPMAP_LINEAR: 28, LINEAR_MIPMAP_LINEAR: 29,
    COLOR_BUFFER_BIT: 30, DEPTH_BUFFER_BIT: 31, DEPTH_TEST: 32, CULL_FACE: 33,
    BLEND: 34, BACK: 35, SRC_ALPHA: 36, ONE_MINUS_SRC_ALPHA: 37, TRIANGLES: 38, LINES: 39,
    createShader: () => ({}), shaderSource() {}, compileShader() {}, getShaderParameter: () => true,
    createProgram: () => ({}), attachShader() {}, linkProgram() {}, deleteShader() {},
    getProgramParameter: () => true, getUniformLocation: () => ({}), useProgram() {},
    uniform1i() {}, uniform2f() {}, uniform3f() {}, uniform3fv() {}, uniform4f() {}, uniform4fv() {},
    uniformMatrix4fv() {}, createVertexArray: () => ({}), bindVertexArray() {}, deleteVertexArray() {},
    createBuffer: () => ({}), bindBuffer() {}, deleteBuffer() {}, bufferData() {}, bufferSubData() {},
    enableVertexAttribArray() {}, vertexAttribPointer() {}, createTexture: () => ({}), deleteTexture() {},
    activeTexture() {}, bindTexture() {}, pixelStorei() {}, texStorage2D() {}, texSubImage2D() {},
    texImage2D() {}, texParameteri() {}, generateMipmap() {}, viewport() {}, clearColor() {},
    depthMask() {}, clear() {}, disable() {}, enable() {}, cullFace() {}, blendFunc() {},
    drawArrays() {}, drawElements() {}, flush() {}, deleteProgram() {},
  }
  const fakePreview = {
    width: 0, height: 0, dataset: {} as Record<string, string>, style: { cssText: '', display: '' },
    getContext: () => ({ configure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) }),
    remove() {},
  }
  const fakeGlCanvas = {
    width: 640, height: 360, style: { imageRendering: '' },
    getContext: () => { stats.webglContexts++; return fakeGl }, after() {},
  } as unknown as HTMLCanvasElement
  const fakeHudCanvas = {
    width: 640, height: 360, style: { display: '' },
    getContext: () => ({
      canvas: { width: 640, height: 360, style: { display: '' } },
      fillText() {}, clearRect() {}, setTransform() {}, fillRect() {}, drawImage() {},
    }),
  } as unknown as HTMLCanvasElement

  const saved = {
    WebGL2RenderingContext: (globalThis as Record<string, unknown>).WebGL2RenderingContext,
    GPUBufferUsage: (globalThis as Record<string, unknown>).GPUBufferUsage,
    GPUTextureUsage: (globalThis as Record<string, unknown>).GPUTextureUsage,
    GPUShaderStage: (globalThis as Record<string, unknown>).GPUShaderStage,
    matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  }
  ;(globalThis as Record<string, unknown>).WebGL2RenderingContext = function () {}
  ;(globalThis as Record<string, unknown>).GPUBufferUsage = { UNIFORM: 1, STORAGE: 2, VERTEX: 4, INDEX: 8, COPY_DST: 16 }
  ;(globalThis as Record<string, unknown>).GPUTextureUsage = { RENDER_ATTACHMENT: 1, TEXTURE_BINDING: 2, COPY_DST: 4 }
  ;(globalThis as Record<string, unknown>).GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  ;(globalThis as Record<string, unknown>).matchMedia = () => ({ matches: false })
  ;(globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} }
  ;(globalThis as Record<string, unknown>).document = { hidden: false, pointerLockElement: null, createElement: () => fakePreview }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      gpu: {
        getPreferredCanvasFormat: () => 'bgra8unorm',
        requestAdapter: async () => ({
          features: new Set(['rg11b10ufloat-renderable']),
          requestDevice: async () => fakeDevice,
        }),
      },
    },
  })
  try {
    const Cls = gameRenderer({
      world: '',
      lens: '',
      reflection: true,
      localShadow: true,
      field: false,
      cutoutShadow: true,
      skinning: false,
      auxTexture: false,
      gbuffer: false,
      postScene: false,
      lights: false,
      lampShadow: false,
      temporal: false,
      giHalf: false,
      lampCull: false,
      cutoutSolid: false,
    })
    const renderer = new Cls(fakeGlCanvas, fakeHudCanvas)
    await renderer.ready

    assert.equal(renderer.gpuInputFlags & INPUT_RENDERER_MASK, INPUT_WEBGPU)
    const toggle = () => (renderer as unknown as { toggle(e: { key: string }): void }).toggle({ key: 'F8' })
    toggle()
    assert.equal(renderer.gpuInputFlags & INPUT_RENDERER_MASK, INPUT_WEBGL_MANUAL)
    toggle()
    assert.equal(renderer.gpuInputFlags & INPUT_RENDERER_MASK, INPUT_WEBGPU)
    const draws = new ArrayBuffer(4 * DRAW_BYTES)
    const u = new Uint32Array(draws)
    for (let i = 0; i < 4; i++) {
      u[i * 20 + 0] = 1
      u[i * 20 + 1] = 0
      u[i * 20 + 2] = 0xffffffff
      u[i * 20 + 3] = 1
    }
    const baseScene = {
      viewProj: new Float32Array(16),
      cameraPos: [0, 0, 0] as [number, number, number],
      flags: 256,
      uniforms: new Uint8Array(64),
      sunDir: [0, 1, 0] as [number, number, number],
      fogNear: 10, fogFar: 100,
      skyTop: 0xffffffff, skyHorizon: 0xffffffff, fogColor: 0xffffffff, sunColor: 0xffffffff, ambientColor: 0xffffffff,
    }
    // Frame 0: upload mesh 1 + two mipmapped textures + one non-mipmapped texture.
    const tex0Before = stats.createTexture
    const enc0Before = stats.createEncoder
    const buf0Before = stats.createBuffer
    const rec0 = renderer.render(
      {
        stepFlags: 1,
        scene: { ...baseScene, uniforms: new Uint8Array(64) },
        draws: draws.slice(0),
        drawsCount: 4,
        meshOps: [{
          op: MESH_OP_UPLOAD, meshId: 1, texId: 1, flags: 0,
          vertices: new ArrayBuffer(12 * VERTEX_BYTES), vertexCount: 12,
          indices: new ArrayBuffer(18 * 4), indexCount: 18,
        }],
        texOps: [
          { texId: 1, width: 16, height: 16, flags: TEX_MIPMAP, rgba: new ArrayBuffer(16 * 16 * 4) },
          { texId: 2, width: 16, height: 16, flags: TEX_MIPMAP, rgba: new ArrayBuffer(16 * 16 * 4) },
          { texId: 3, width: 32, height: 16, flags: 0, rgba: new ArrayBuffer(32 * 16 * 4) },
        ],
        hudOps: [],
        audioCues: [],
      },
      640, 360, 1,
    )
    assert.equal(stats.createBuffer - buf0Before, 2, 'initial mesh allocates 1 VBO + 1 IBO')
    // 3 texOps + 5 render targets created on first resize = 8 textures, and all mipmap downsamples share 1 encoder (+1 frame encoder = 2)
    assert.equal(stats.createTexture - tex0Before, 8)
    assert.equal(stats.createEncoder - enc0Before, 2, 'mipmapped texOps share one encoder')
    assert.equal(stats.webglContexts, 0, 'WebGPU Studio never initializes or duplicates uploads into WebGL2')
    assert.deepEqual(stats.drawIndexedCalls, [{ count: 18, instances: 4, firstInstance: 0 }], 'contiguous instances coalesce')
    assert.equal(rec0.length, 2, 'draws and uniforms are recycled; what a lost device would need again is kept')

    // Frame 1: update mesh 1 with smaller size + re-upload same-size mipmapped tex 1 & non-mipmapped tex 3
    // -> zero new GPUBuffers/GPUTextures/mip BindGroups and fewer passes (empty shadow/spot/mirror skipped).
    const passesFrame0 = stats.passes
    stats.passes = 0
    stats.drawIndexedCalls.length = 0
    const buf1Before = stats.createBuffer
    const destroy1Before = stats.destroyBuffer
    const tex1Before = stats.createTexture
    const bg1Before = stats.createBindGroup
    const enc1Before = stats.createEncoder
    renderer.render(
      {
        stepFlags: 1,
        scene: { ...baseScene, uniforms: new Uint8Array(64) },
        draws: draws.slice(0),
        drawsCount: 4,
        meshOps: [{
          op: MESH_OP_UPLOAD, meshId: 1, texId: 1, flags: 0,
          vertices: new ArrayBuffer(10 * VERTEX_BYTES), vertexCount: 10,
          indices: new ArrayBuffer(12 * 4), indexCount: 12,
        }],
        texOps: [
          { texId: 1, width: 16, height: 16, flags: TEX_MIPMAP, rgba: new ArrayBuffer(16 * 16 * 4) },
          { texId: 3, width: 32, height: 16, flags: 0, rgba: new ArrayBuffer(32 * 16 * 4) },
        ],
        hudOps: [],
        audioCues: [],
      },
      640, 360, 1,
    )
    assert.equal(stats.createBuffer, buf1Before, 'dynamic mesh update reuses existing GPUBuffers')
    assert.equal(stats.destroyBuffer, destroy1Before, 'dynamic mesh update destroys no GPUBuffers')
    assert.equal(stats.createTexture, tex1Before, 'texture updates reuse existing GPUTextures')
    assert.equal(stats.createBindGroup, bg1Before, 'mipmapped texture re-upload reuses cached mip chain bind groups')
    assert.equal(stats.createEncoder - enc1Before, 2, 'mipmapped re-upload uses one shared mip encoder + one frame encoder')
    assert.equal(stats.webglContexts, 0, 'WebGL2 remains completely unused while WebGPU Studio is active')
    assert.ok(stats.passes < passesFrame0, 'clean empty shadow/spot/mirror passes are skipped on subsequent frames')
    assert.deepEqual(stats.drawIndexedCalls, [{ count: 12, instances: 4, firstInstance: 0 }])
    // Texture cutouts and solid casters share one directional depth
    // target. Adjacent cutouts still batch and stale silhouettes are cleared.
    const cast = (flags: number[], meshFlags = 0) => {
      shadowDraws.length = 0
      stats.passes = 0
      flags.forEach((value, i) => { u[i * 20 + 1] = value })
      renderer.render({
        stepFlags: 1, scene: { ...baseScene, uniforms: new Uint8Array(64) },
        draws: draws.slice(0), drawsCount: flags.length,
        meshOps: [{
          op: MESH_OP_UPLOAD, meshId: 1, texId: 1, flags: meshFlags,
          vertices: new ArrayBuffer(10 * VERTEX_BYTES), vertexCount: 10,
          indices: new ArrayBuffer(12 * 4), indexCount: 12,
        }],
        texOps: [], hudOps: [], audioCues: [],
      }, 640, 360, 1)
      return stats.passes
    }
    const mixed = cast([4096, 4096 | 16, 4096 | 16, 16])
    assert.deepEqual(shadowDraws, [['shadow', 0, 1, false], ['cutoutShadow', 1, 2, true]])
    assert.equal(cast([4096], 1), mixed)
    assert.deepEqual(shadowDraws, [['cutoutShadow', 0, 1, true]])
    assert.equal(cast([0]), mixed)
    assert.equal(cast([0]), mixed - 1)

    // localShadow (flag 8192) re-renders every non-empty frame (never skips odd frames, which
    // would desync shaders projecting from live cameraPos/uniforms) and clears once when emptied.
    const spotPass = cast([8192])
    assert.deepEqual(shadowDraws, [['localShadow', 0, 1, false]])
    assert.equal(cast([8192]), spotPass, 'localShadow must stay active on consecutive non-empty frames')
    assert.deepEqual(shadowDraws, [['localShadow', 0, 1, false]])
    assert.equal(cast([0]), spotPass, 'localShadow clears stale depth once when transitioning to empty')
    assert.deepEqual(shadowDraws, [])
    assert.equal(cast([0]), spotPass - 1, 'clean empty localShadow pass is skipped on subsequent empty frames')

    // Interleaved opaque draws [mesh1, mesh2, mesh1, mesh2] pack in sorted order and coalesce into 2 instanced calls.
    stats.drawIndexedCalls.length = 0
    const interleaved = new ArrayBuffer(4 * DRAW_BYTES)
    const iu = new Uint32Array(interleaved)
    for (let i = 0; i < 4; i++) {
      iu[i * 20 + 0] = (i & 1) + 1 // 1, 2, 1, 2
      iu[i * 20 + 1] = 0
      iu[i * 20 + 2] = 0xffffffff
      iu[i * 20 + 3] = 1
    }
    renderer.render({
      stepFlags: 1,
      scene: { ...baseScene, uniforms: new Uint8Array(64) },
      draws: interleaved,
      drawsCount: 4,
      meshOps: [{
        op: MESH_OP_UPLOAD, meshId: 2, texId: 1, flags: 0,
        vertices: new ArrayBuffer(6 * VERTEX_BYTES), vertexCount: 6,
        indices: new ArrayBuffer(6 * 4), indexCount: 6,
      }],
      texOps: [], hudOps: [], audioCues: [],
    }, 640, 360, 1)
    assert.deepEqual(stats.drawIndexedCalls, [
      { count: 12, instances: 2, firstInstance: 0 },
      { count: 6, instances: 2, firstInstance: 2 },
    ], 'interleaved opaque draws sort-pack into contiguous GPU instanced draws')

    // > 1024 draws dynamically grow drawBuffer up to 8192 without falling back.
    stats.drawIndexedCalls.length = 0
    const many = new ArrayBuffer(1200 * DRAW_BYTES)
    const mu = new Uint32Array(many)
    for (let i = 0; i < 1200; i++) {
      mu[i * 20 + 0] = 2
      mu[i * 20 + 2] = 0xffffffff
      mu[i * 20 + 3] = 1
    }
    renderer.render({
      stepFlags: 1,
      scene: { ...baseScene, uniforms: new Uint8Array(64) },
      draws: many,
      drawsCount: 1200,
      meshOps: [], texOps: [], hudOps: [], audioCues: [],
    }, 640, 360, 1)
    assert.deepEqual(stats.drawIndexedCalls, [{ count: 6, instances: 1200, firstInstance: 0 }])
    assert.equal(renderer.getStats().draws, 1200)
    assert.equal(renderer.getStats().drawCalls, 1)
    assert.equal(renderer.getStats().renderScale, 1)
    renderer.dispose()

    // Opt-in skinning + auxTexture pipelines bind bone palette (binding 7) and aux texture (group 1 binding 2).
    const stages: string[] = []
    let paletteWriteBytes = 0
    const origCreatePass = fakeDevice.createCommandEncoder
    const origWriteBuf = fakeDevice.queue.writeBuffer
    fakeDevice.createCommandEncoder = () => {
      const enc = origCreatePass()
      const origBegin = enc.beginRenderPass
      enc.beginRenderPass = () => {
        const pass = origBegin()
        const origPipe = pass.setPipeline
        pass.setPipeline = (p: { entry: string }) => {
          stages.push(p.entry)
          origPipe(p)
        }
        return pass
      }
      return enc
    }
    fakeDevice.queue.writeBuffer = (...args: unknown[]) => {
      if (args[4] === 128) paletteWriteBytes = 128
    }
    try {
      const SkinCls = gameRenderer({
        world: '', lens: '', reflection: false, localShadow: false, field: false, cutoutShadow: false,
        skinning: true, auxTexture: true, gbuffer: false, postScene: false, lights: false,
        lampShadow: false, temporal: false, giHalf: false, lampCull: false, cutoutSolid: false,
      })
      const skinRenderer = new SkinCls(fakeGlCanvas, fakeHudCanvas)
      await skinRenderer.ready
      const skinDraws = new ArrayBuffer(DRAW_BYTES)
      const su = new Uint32Array(skinDraws)
      su[0] = 1
      su[1] = 4096 | (3 << 16) // shadow + boneBase=3
      su[2] = 0xffffffff
      su[3] = 1 | (2 << 16) // albedo=1, aux=2
      skinRenderer.render({
        stepFlags: 1,
        scene: { ...baseScene, flags: SCENE_GPU | SCENE_GPU_PALETTE, uniforms: new Uint8Array(4096 + 128) },
        draws: skinDraws,
        drawsCount: 1,
        meshOps: [{
          op: MESH_OP_UPLOAD, meshId: 1, texId: 1, flags: MESH_SKINNED,
          vertices: new ArrayBuffer(4 * SKINNED_VERTEX_BYTES), vertexCount: 4,
          indices: new ArrayBuffer(6 * 4), indexCount: 6,
        }],
        texOps: [
          { texId: 1, width: 4, height: 4, flags: 0, rgba: new ArrayBuffer(64) },
          { texId: 2, width: 4, height: 4, flags: 0, rgba: new ArrayBuffer(64) },
        ],
        hudOps: [], audioCues: [],
      }, 640, 360, 1)
      assert.ok(stages.includes('skinShadow'), 'skinned shadow caster runs skinShadow pipeline')
      assert.ok(stages.includes('skinVertex'), 'skinned mesh runs skinVertex pipeline')
      assert.equal(paletteWriteBytes, 128, 'bone palette tail uploaded past 4096 B uniform block')

      // Verify meshId === MAX_MESHES (16384) does not collide in sort key with aux === 1.
      const hiDraws = new ArrayBuffer(3 * DRAW_BYTES)
      const hu = new Uint32Array(hiDraws)
      // draw 0: mesh MAX_MESHES, mat 1, aux 0; draw 1: mesh 2, mat 1, aux 1; draw 2: mesh MAX_MESHES, mat 1, aux 0
      hu[0] = MAX_MESHES; hu[2] = 0xffffffff; hu[3] = 1
      hu[20] = 2; hu[22] = 0xffffffff; hu[23] = 1 | (1 << 16)
      hu[40] = MAX_MESHES; hu[42] = 0xffffffff; hu[43] = 1
      stats.drawIndexedCalls.length = 0
      skinRenderer.render({
        stepFlags: 1,
        scene: { ...baseScene, flags: SCENE_GPU, uniforms: new Uint8Array(64) },
        draws: hiDraws,
        drawsCount: 3,
        meshOps: [
          {
            op: MESH_OP_UPLOAD, meshId: MAX_MESHES, texId: 1, flags: 0,
            vertices: new ArrayBuffer(3 * VERTEX_BYTES), vertexCount: 3,
            indices: new ArrayBuffer(3 * 4), indexCount: 3,
          },
          {
            op: MESH_OP_UPLOAD, meshId: 2, texId: 1, flags: 0,
            vertices: new ArrayBuffer(6 * VERTEX_BYTES), vertexCount: 6,
            indices: new ArrayBuffer(6 * 4), indexCount: 6,
          },
        ],
        texOps: [], hudOps: [], audioCues: [],
      }, 640, 360, 1)
      assert.deepEqual(stats.drawIndexedCalls, [
        { count: 3, instances: 2, firstInstance: 0 },
        { count: 6, instances: 1, firstInstance: 2 },
      ], 'meshId === MAX_MESHES sorts cleanly before aux === 1 and coalesces both instances')
      skinRenderer.dispose()
    } finally {
      fakeDevice.createCommandEncoder = origCreatePass
      fakeDevice.queue.writeBuffer = origWriteBuf
    }

    // Opt-in gbuffer + postScene + lights (+ skinning + reflection + field): verify MRT, radiance mip chain,
    // binding 8 dynamic lights with zero-padding, palette offset 5120, and explicit lens bindings 0..5.
    const nextPipelines: Array<{
      vs: string
      fs?: string
      layout: unknown
      targets?: Array<{ format: string; blend?: unknown }>
      depthStencil?: { depthWriteEnabled?: boolean; depthCompare?: string; depthBias?: number }
    }> = []
    const bindGroupLayouts: Array<{ entries: Array<{ binding: number; visibility: number; buffer?: unknown; texture?: unknown; sampler?: unknown }> }> = []
    const bindGroups: Array<{ layout: unknown; entries: Array<{ binding: number; resource: unknown }> }> = []
    const createdTextures: Array<{ width: number; height: number; format: string; mipLevelCount: number }> = []
    const createdBuffers: Array<{ id: number; size: number; usage: number; destroy: () => void }> = []
    const bufferWrites: Array<{ bufId: number; offset: number; bytes: Uint8Array }> = []
    const renderPasses: Array<{
      colorAttachments: Array<{ view: unknown; clearValue?: { r: number; g: number; b: number; a: number } }>
      pipelines: string[]
    }> = []

    const nextDevice = {
      features: new Set(['rg11b10ufloat-renderable']),
      lost: new Promise(() => {}),
      pushErrorScope() {},
      popErrorScope: async () => null,
      destroy() {},
      createSampler: () => ({}),
      createShaderModule: () => ({}),
      createBindGroupLayout: (desc: { entries: Array<{ binding: number; visibility: number; buffer?: unknown; texture?: unknown; sampler?: unknown }> }) => {
        bindGroupLayouts.push(desc)
        return desc
      },
      createPipelineLayout: (desc: { bindGroupLayouts: unknown[] }) => desc,
      createRenderPipeline: (desc: {
        layout: unknown
        vertex: { entryPoint: string }
        fragment?: { entryPoint: string; targets: Array<{ format: string; blend?: unknown }> }
        depthStencil?: { depthWriteEnabled?: boolean; depthCompare?: string; depthBias?: number }
      }) => {
        nextPipelines.push({
          vs: desc.vertex.entryPoint,
          fs: desc.fragment?.entryPoint,
          layout: desc.layout,
          targets: desc.fragment?.targets,
          depthStencil: desc.depthStencil,
        })
        return {
          getBindGroupLayout: () => ({ autoFor: desc.fragment?.entryPoint ?? desc.vertex.entryPoint }),
          entry: desc.fragment?.entryPoint ?? desc.vertex.entryPoint,
        }
      },
      createBuffer: ({ size, usage }: { size: number; usage: number }) => {
        const b = { id: createdBuffers.length, size, usage, destroy() {} }
        createdBuffers.push(b)
        return b
      },
      createTexture: ({ size, format, mipLevelCount = 1 }: { size: [number, number]; format: string; mipLevelCount?: number }) => {
        const t = {
          width: size[0],
          height: size[1],
          format,
          mipLevelCount,
          createView: (opts?: { baseMipLevel?: number; mipLevelCount?: number }) => ({
            texFormat: format,
            w: size[0],
            h: size[1],
            mips: mipLevelCount,
            opts,
          }),
          destroy() {},
        }
        createdTextures.push({ width: size[0], height: size[1], format, mipLevelCount })
        return t
      },
      createBindGroup: (desc: { layout: unknown; entries: Array<{ binding: number; resource: unknown }> }) => {
        bindGroups.push(desc)
        return desc
      },
      createCommandEncoder: () => ({
        beginRenderPass: (desc: {
          colorAttachments: Array<{ view: unknown; clearValue?: { r: number; g: number; b: number; a: number } }>
        }) => {
          const rec = { colorAttachments: desc.colorAttachments, pipelines: [] as string[] }
          renderPasses.push(rec)
          return {
            setPipeline(p: { entry: string }) { rec.pipelines.push(p.entry) },
            setBindGroup() {},
            setVertexBuffer() {},
            setIndexBuffer() {},
            setViewport() {},
            setScissorRect() {},
            draw() {},
            drawIndexed() {},
            end() {},
          }
        },
        finish: () => ({}),
      }),
      queue: {
        writeBuffer(buf: { id: number }, dstOffset: number, src: ArrayBuffer, srcOffset = 0, byteLen?: number) {
          const len = byteLen ?? src.byteLength - srcOffset
          bufferWrites.push({
            bufId: buf.id,
            offset: dstOffset,
            bytes: new Uint8Array(src, srcOffset, len).slice(),
          })
        },
        writeTexture() {},
        copyExternalImageToTexture() {},
        submit() {},
      },
    }
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        gpu: {
          getPreferredCanvasFormat: () => 'bgra8unorm',
          requestAdapter: async () => ({
            features: new Set(['rg11b10ufloat-renderable']),
            requestDevice: async () => nextDevice,
          }),
        },
      },
    })
    const NextCls = gameRenderer({
      world: '', lens: '', reflection: true, localShadow: false, field: true, cutoutShadow: false,
      skinning: true, auxTexture: false, gbuffer: true, postScene: true, lights: true,
      lampShadow: false, temporal: false, giHalf: false, lampCull: false, cutoutSolid: false,
    })
    const nextRenderer = new NextCls(fakeGlCanvas, fakeHudCanvas)
    await nextRenderer.ready

    // 1. Lights buffer allocated (default 1024 B) and zero-initialized.
    const lightsBuf = createdBuffers.find((b) => b.size === DEFAULT_GPU_LIGHTS)
    assert.ok(lightsBuf, 'lightsBuffer allocated at default 1024 B')
    const initLightsWrite = bufferWrites.find((w) => w.bufId === lightsBuf.id)
    assert.ok(initLightsWrite && initLightsWrite.bytes.length === DEFAULT_GPU_LIGHTS)
    assert.ok(initLightsWrite.bytes.every((v) => v === 0), 'lightsBuffer initialized to zeros')

    // 2. shadowSceneLayout & worldSceneLayout expose binding 8 (VERTEX | FRAGMENT, read-only-storage)
    //    so lampShadow vertex shaders and world fragment shaders share the exact live lights table.
    const worldLayoutDesc = bindGroupLayouts.find((l) => l.entries.some((e) => e.binding === 8))
    assert.ok(worldLayoutDesc, 'scene layout includes binding 8')
    const b8 = worldLayoutDesc.entries.find((e) => e.binding === 8)!
    assert.equal(b8.visibility, 3 /* VERTEX | FRAGMENT */)
    assert.deepEqual(b8.buffer, { type: 'read-only-storage' })

    // 3. MRT 2-target pipelines vs single-target mirror pipelines (including background & lazy skinned variants).
    const nextStudio = (nextRenderer as unknown as {
      studio: { warmup: Promise<unknown>; ensureLazy(k: string): void; lazyPipes: Map<string, { promise?: Promise<unknown> }> }
    }).studio
    await nextStudio.warmup
    nextStudio.ensureLazy('skinMist')
    nextStudio.ensureLazy('skinMirror')
    await Promise.all([...nextStudio.lazyPipes.values()].map((e) => e.promise))
    const byPipe = (vs: string, fs: string) => nextPipelines.find((p) => p.vs === vs && p.fs === fs)
    for (const [vs, fs] of [['vertex', 'fragment'], ['fieldVertex', 'fieldFragment'], ['vertex', 'skyFragment'], ['skinVertex', 'fragment']]) {
      const p = byPipe(vs, fs)
      assert.deepEqual(p?.targets?.map((t) => t.format), ['rgba16float', 'rgba8unorm'], `${vs}/${fs} outputs 2 targets`)
    }
    for (const [vs, fs] of [['vertex', 'mistFragment'], ['skinVertex', 'mistFragment']]) {
      const p = byPipe(vs, fs)
      assert.deepEqual(p?.targets?.map((t) => t.format), ['rgba16float', 'rgba8unorm'], `${vs}/${fs} outputs 2 targets`)
      assert.deepEqual(p?.targets?.[1].blend, {
        color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
      })
    }
    const mirrorSkyPipes = nextPipelines.filter((p) => p.vs === 'vertex' && p.fs === 'skyFragment')
    assert.equal(mirrorSkyPipes.length, 2, 'mirrorSkyPipe is separate single-target pipeline when gbuffer=true')
    assert.deepEqual(mirrorSkyPipes[1].targets?.map((t) => t.format), ['rg11b10ufloat'])
    assert.deepEqual(byPipe('vertex', 'mirrorFragment')?.targets?.map((t) => t.format), ['rg11b10ufloat'])
    assert.deepEqual(byPipe('skinVertex', 'mirrorFragment')?.targets?.map((t) => t.format), ['rg11b10ufloat'])

    // 4. Explicit lensLayout has bindings 0,1,2,3,4,5 (FRAGMENT) and lens pipeline uses it (not 'auto').
    const lensPipe = byPipe('screen', 'lens')!
    assert.notEqual(lensPipe.layout, 'auto')
    const lensLayoutDesc = (lensPipe.layout as { bindGroupLayouts: Array<{ entries: Array<{ binding: number; visibility: number }> }> }).bindGroupLayouts[0]
    assert.deepEqual(lensLayoutDesc.entries.map((e) => e.binding), [0, 1, 2, 3, 4, 5])
    assert.ok(lensLayoutDesc.entries.every((e) => e.visibility === 2 /* FRAGMENT */))

    // 5. Render 3 frames: verify MRT pass clear, radiance pyramid passes, lights upload + zero-padding, palette at 5120.
    const paletteBuf = createdBuffers.find((b) => b.size === MAX_GPU_PALETTE)!
    const nextDraws = new ArrayBuffer(DRAW_BYTES)
    const nu = new Uint32Array(nextDraws)
    nu[0] = 1; nu[1] = 0; nu[2] = 0xffffffff; nu[3] = 0

    // Frame 0: default 4096 uniforms + default 1024 lights (first 128 B non-zero) + 64 B palette (at offset 5120)
    const u0 = new Uint8Array(DEFAULT_GPU_UNIFORMS + DEFAULT_GPU_LIGHTS + 64)
    u0.fill(0xaa, DEFAULT_GPU_UNIFORMS, DEFAULT_GPU_UNIFORMS + 128)
    u0.fill(0x55, DEFAULT_GPU_UNIFORMS + DEFAULT_GPU_LIGHTS, DEFAULT_GPU_UNIFORMS + DEFAULT_GPU_LIGHTS + 64)
    bufferWrites.length = 0
    renderPasses.length = 0
    nextRenderer.render({
      stepFlags: 1,
      scene: { ...baseScene, flags: SCENE_GPU | SCENE_GPU_PALETTE, uniforms: u0 },
      draws: nextDraws.slice(0), drawsCount: 1,
      meshOps: [{
        op: MESH_OP_UPLOAD, meshId: 1, texId: 0, flags: 0,
        vertices: new ArrayBuffer(3 * VERTEX_BYTES), vertexCount: 3,
        indices: new ArrayBuffer(3 * 4), indexCount: 3,
      }],
      texOps: [], hudOps: [], audioCues: [],
    }, 640, 360, 1)

    // Check gbuf (640x360 rgba8unorm 1 mip) & radiance (320x180 rg11b10ufloat 4 mips) created on resize.
    assert.ok(createdTextures.some((t) => t.width === 640 && t.height === 360 && t.format === 'rgba8unorm' && t.mipLevelCount === 1))
    assert.ok(createdTextures.some((t) => t.width === 320 && t.height === 180 && t.format === 'rg11b10ufloat' && t.mipLevelCount === 4))

    // Check main color pass has 2 attachments with gbuf clear { 0.5, 0.5, 1, 0 }.
    const worldPass = renderPasses.find((p) => p.colorAttachments.length === 2)!
    assert.ok(worldPass, 'main world pass uses 2 MRT color attachments')
    assert.deepEqual(worldPass.colorAttachments[1].clearValue, { r: 0.5, g: 0.5, b: 1, a: 0 })

    // Check radiance mip0 + 3 mip chain tent passes ran alongside bloom (bright + 5 bloom tent + 4 radiance tent = 9 tent).
    const tentPasses = renderPasses.filter((p) => p.pipelines.includes('tent'))
    assert.equal(tentPasses.length, 5 + 4, '5 bloom tent steps + 1 radiance mip0 + 3 radiance mip steps')

    // Check finalGroup bound bindings 0,1,2,3,4,5 and world group bound binding 8 = lightsBuf.
    const finalGrp = bindGroups.find((g) => g.layout === lensLayoutDesc)!
    assert.deepEqual(finalGrp.entries.map((e) => e.binding), [0, 1, 2, 3, 4, 5])
    const worldGrp = bindGroups.find((g) => g.layout === worldLayoutDesc)!
    assert.equal((worldGrp.entries.find((e) => e.binding === 8)?.resource as { buffer: unknown }).buffer, lightsBuf)

    // Check palette uploaded from offset 5120 (not 4096!) and lights uploaded from 4096.
    const palWrite = bufferWrites.find((w) => w.bufId === paletteBuf.id)!
    assert.equal(palWrite.bytes.length, 64)
    assert.ok(palWrite.bytes.every((v) => v === 0x55), 'palette reads from offset 5120 when lights && skinning')
    const lWrite0 = bufferWrites.find((w) => w.bufId === lightsBuf.id)!
    assert.equal(lWrite0.bytes.length, DEFAULT_GPU_LIGHTS)
    assert.equal(lWrite0.bytes[0], 0xaa)

    // Frame 1: shorter lights (only 32 B past 4096) -> must zero-pad stale bytes 32..1024!
    const u1 = new Uint8Array(DEFAULT_GPU_UNIFORMS + 32)
    u1.fill(0xbb, DEFAULT_GPU_UNIFORMS, DEFAULT_GPU_UNIFORMS + 32)
    bufferWrites.length = 0
    nextRenderer.render({
      stepFlags: 1,
      scene: { ...baseScene, flags: SCENE_GPU | SCENE_GPU_PALETTE, uniforms: u1 },
      draws: nextDraws.slice(0), drawsCount: 1,
      meshOps: [], texOps: [], hudOps: [], audioCues: [],
    }, 640, 360, 1)
    const lWrite1 = bufferWrites.find((w) => w.bufId === lightsBuf.id)!
    assert.equal(lWrite1.bytes.length, DEFAULT_GPU_LIGHTS, 'zero-pads full previous lights span')
    assert.ok(lWrite1.bytes.subarray(0, 32).every((v) => v === 0xbb))
    assert.ok(lWrite1.bytes.subarray(32).every((v) => v === 0), 'stale lights tail zero-padded')

    // Frame 2: no lights tail (4096 B uniforms) -> must zero-pad remaining 32 B!
    bufferWrites.length = 0
    nextRenderer.render({
      stepFlags: 1,
      scene: { ...baseScene, flags: SCENE_GPU, uniforms: new Uint8Array(DEFAULT_GPU_UNIFORMS) },
      draws: nextDraws.slice(0), drawsCount: 1,
      meshOps: [], texOps: [], hudOps: [], audioCues: [],
    }, 640, 360, 1)
    const lWrite2 = bufferWrites.find((w) => w.bufId === lightsBuf.id)!
    assert.equal(lWrite2.bytes.length, 32)
    assert.ok(lWrite2.bytes.every((v) => v === 0), 'remaining lights bytes zeroed when lights absent')
    nextRenderer.dispose()

    // Opt-in 64 KiB uniforms + 4 KiB lights: sceneBuffer is 80 + 65456, lights start at 65456, palette at 65456 + 4096.
    const wideLightsBytes = 4096
    createdBuffers.length = 0
    bufferWrites.length = 0
    const Cls8k = gameRenderer({
      world: '', lens: '', reflection: false, localShadow: false, field: false, cutoutShadow: false,
      skinning: true, auxTexture: false, gbuffer: false, postScene: false, lights: true,
      lampShadow: false, uniformBytes: MAX_GPU_UNIFORMS, lightsBytes: wideLightsBytes, temporal: false, giHalf: false, lampCull: false, cutoutSolid: false,
    })
    const r8k = new Cls8k(fakeGlCanvas, fakeHudCanvas)
    await r8k.ready
    const sceneBuf8k = createdBuffers.find((b) => b.size === 80 + MAX_GPU_UNIFORMS)!
    const lightsBuf8k = createdBuffers.find((b) => b.size === wideLightsBytes)!
    const palBuf8k = createdBuffers.find((b) => b.size === MAX_GPU_PALETTE)!
    assert.ok(sceneBuf8k, 'sceneBuffer allocates 80 + uniformBytes (65536 B)')
    assert.ok(lightsBuf8k, 'lightsBuffer allocates lightsBytes (4096 B)')
    const u8k = new Uint8Array(MAX_GPU_UNIFORMS + wideLightsBytes + 64)
    u8k[MAX_GPU_UNIFORMS - 1] = 0x33
    u8k.fill(0x77, MAX_GPU_UNIFORMS, MAX_GPU_UNIFORMS + wideLightsBytes)
    u8k.fill(0x99, MAX_GPU_UNIFORMS + wideLightsBytes, MAX_GPU_UNIFORMS + wideLightsBytes + 64)
    bufferWrites.length = 0
    r8k.render({
      stepFlags: 1,
      scene: { ...baseScene, flags: SCENE_GPU | SCENE_GPU_PALETTE, uniforms: u8k },
      draws: nextDraws.slice(0), drawsCount: 1,
      meshOps: [{
        op: MESH_OP_UPLOAD, meshId: 1, texId: 0, flags: 0,
        vertices: new ArrayBuffer(3 * VERTEX_BYTES), vertexCount: 3,
        indices: new ArrayBuffer(3 * 4), indexCount: 3,
      }],
      texOps: [], hudOps: [], audioCues: [],
    }, 640, 360, 1)
    const sWrite8k = bufferWrites.find((w) => w.bufId === sceneBuf8k.id)!
    assert.equal(sWrite8k.bytes.length, 80 + MAX_GPU_UNIFORMS)
    assert.equal(sWrite8k.bytes[80 + MAX_GPU_UNIFORMS - 1], 0x33)
    const lWrite8k = bufferWrites.find((w) => w.bufId === lightsBuf8k.id)!
    assert.equal(lWrite8k.bytes.length, wideLightsBytes)
    assert.equal(lWrite8k.bytes[wideLightsBytes - 1], 0x77, 'lights read from uniformBytes..uniformBytes+lightsBytes')
    const pWrite8k = bufferWrites.find((w) => w.bufId === palBuf8k.id)!
    assert.ok(pWrite8k.bytes.every((v) => v === 0x99), 'palette reads from uniformBytes + lightsBytes')
    r8k.dispose()

    // Verify sparse lens layouts: postScene-only ([0,1,2,3]) and gbuffer-only ([0,1,2,4,5]).
    for (const [postScene, gbuffer, expected] of [
      [true, false, [0, 1, 2, 3]],
      [false, true, [0, 1, 2, 4, 5]],
    ] as const) {
      nextPipelines.length = 0
      const ClsVariant = gameRenderer({
        world: '', lens: '', reflection: false, localShadow: false, field: false, cutoutShadow: false,
        skinning: false, auxTexture: false, gbuffer, postScene, lights: false,
        lampShadow: false, temporal: false, giHalf: false, lampCull: false, cutoutSolid: false,
      })
      const r = new ClsVariant(fakeGlCanvas, fakeHudCanvas)
      await r.ready
      const lp = nextPipelines.find((p) => p.vs === 'screen' && p.fs === 'lens')!
      const ll = (lp.layout as { bindGroupLayouts: Array<{ entries: Array<{ binding: number }> }> }).bindGroupLayouts[0]
      assert.deepEqual(ll.entries.map((e) => e.binding), [...expected])
      r.dispose()
    }

    // Verify lampShadow (@binding(9)) + temporal (resolve pass + 24-bit depth store + ping-pong history + temporalBuffer).
    nextPipelines.length = 0
    const ClsTemporal = gameRenderer({
      world: '', lens: '', reflection: false, localShadow: false, field: false, cutoutShadow: false,
      skinning: false, auxTexture: false, gbuffer: true, postScene: true, lights: true,
      lampShadow: true, temporal: true, giHalf: false, lampCull: false, cutoutSolid: false,
    })
    const tr = new ClsTemporal(fakeGlCanvas, fakeHudCanvas)
    await tr.ready
    const tWorldPipe = nextPipelines.find((p) => p.vs === 'vertex' && p.fs === 'fragment')!
    const tWorldLayout = (tWorldPipe.layout as { bindGroupLayouts: Array<{ entries: Array<{ binding: number }> }> }).bindGroupLayouts[0]
    assert.ok(tWorldLayout.entries.some((e) => e.binding === 9), 'lampShadow binds @binding(9) depth texture')
    const tResolvePipe = nextPipelines.find((p) => p.vs === 'screen' && p.fs === 'resolve')!
    const tResolveLayout = (tResolvePipe.layout as { bindGroupLayouts: Array<{ entries: Array<{ binding: number }> }> }).bindGroupLayouts[0]
    assert.deepEqual(tResolveLayout.entries.map((e) => e.binding), [0, 1, 3, 4, 5, 6, 7, 8])
    assert.ok(nextPipelines.some((p) => p.vs === 'lampShadow'), 'lampShadow vertex pipeline created')
    assert.ok(!nextPipelines.some((p) => p.vs === 'lampShadow1'), 'one lamp needs one pipeline')
    tr.dispose()

    // Verify giHalf + lampCull + cutoutSolid + splitSolid: creates half-res `gi`, `cutoutSolidFragment`,
    // depth prepass, and `solidFragment` + `altSolidFragment` pipelines, routes DRAW_ALT_SOLID draws,
    // and signals `-1` in `temporal.info.z` until history has been written at least once.
    nextPipelines.length = 0
    createdBuffers.length = 0
    bufferWrites.length = 0
    renderPasses.length = 0
    const ClsGiHalf = gameRenderer({
      world: '', lens: '', reflection: false, localShadow: false, field: false, cutoutShadow: false,
      skinning: false, auxTexture: false, gbuffer: true, postScene: true, lights: true,
      lampShadow: true, lamps: 4, temporal: true, giHalf: true, lampCull: true, cutoutSolid: true, cutoutPrepass: true, splitSolid: true,
    })
    const gr = new ClsGiHalf(fakeGlCanvas, fakeHudCanvas)
    await gr.ready
    const giPipe = nextPipelines.find((p) => p.vs === 'screen' && p.fs === 'gi')!
    assert.ok(giPipe, 'giHalf creates half-res gi pipeline')
    assert.deepEqual(nextPipelines.filter((p) => p.vs?.startsWith('lampShadow')).map((p) => p.vs), ['lampShadow', 'lampShadow1', 'lampShadow2', 'lampShadow3'])
    const giLayout = (giPipe.layout as { bindGroupLayouts: Array<{ entries: Array<{ binding: number }> }> }).bindGroupLayouts[0]
    assert.deepEqual(giLayout.entries.map((e) => e.binding), [0, 1, 3, 4, 5, 6, 7, 8])
    const rPipe = nextPipelines.find((p) => p.vs === 'screen' && p.fs === 'resolve')!
    const rLayout = (rPipe.layout as { bindGroupLayouts: Array<{ entries: Array<{ binding: number }> }> }).bindGroupLayouts[0]
    assert.deepEqual(rLayout.entries.map((e) => e.binding), [0, 1, 3, 4, 5, 6, 7, 8, 9])
    const cutPrePipe = nextPipelines.find((p) => p.vs === 'vertex' && p.fs === 'cutoutPrepassFragment')!
    const cutSolidPipe = nextPipelines.find((p) => p.vs === 'vertex' && p.fs === 'cutoutSolidFragment')!
    const solidPipe = nextPipelines.find((p) => p.vs === 'vertex' && p.fs === 'solidFragment')!
    const altSolidPipe = nextPipelines.find((p) => p.vs === 'vertex' && p.fs === 'altSolidFragment')!
    assert.ok(cutPrePipe, 'cutoutPrepass creates cutoutPrepassFragment pipeline')
    assert.deepEqual(cutPrePipe.targets, [], 'cutoutPrepassFragment writes depth only (no color targets)')
    assert.equal(cutPrePipe.depthStencil?.depthWriteEnabled, true)
    assert.equal(cutPrePipe.depthStencil?.depthCompare, 'less-equal')
    assert.ok(cutSolidPipe, 'cutoutSolid creates cutoutSolidFragment pipeline')
    assert.equal(cutSolidPipe.depthStencil?.depthWriteEnabled, false, 'cutoutPrepass disables depth write in cutoutSolidFragment')
    const lift = (p: typeof cutPrePipe) => p.depthStencil?.depthBias ?? 0
    assert.ok(lift(cutPrePipe) > 0 && lift(cutSolidPipe) === 0, 'the prepass lies a hair behind what is shaded afterwards')
    assert.ok(nextPipelines.some((p) => p.vs === 'vertex' && !p.fs), 'cutoutSolid creates opaque depth prepass pipeline')
    assert.ok(solidPipe, 'splitSolid creates solidFragment pipeline')
    assert.equal(solidPipe.depthStencil?.depthCompare, 'less-equal', 'equal depth leaves holes where a driver rounds differently')
    assert.equal(solidPipe.depthStencil?.depthWriteEnabled, false)
    assert.ok(altSolidPipe, 'splitSolid creates altSolidFragment pipeline')
    assert.equal(altSolidPipe.depthStencil?.depthCompare, 'less-equal')
    assert.equal(altSolidPipe.depthStencil?.depthWriteEnabled, false)
    const temporalBuf = createdBuffers.find((b) => b.size === 208)!
    assert.ok(temporalBuf, 'temporal creates 208 B temporal uniform buffer')

    // Verify SceneState resolution flags (Auto 4K swapchain, Native 1:1 even on 5K, 75%, 50%)
    // plus DRAW_ALT_SOLID routing and temporal.info.z (-1 fresh, 1 valid, 0 camera jump).
    const resMesh = {
      op: MESH_OP_UPLOAD as typeof MESH_OP_UPLOAD, meshId: 1, texId: 0, flags: 0,
      vertices: new ArrayBuffer(3 * VERTEX_BYTES), vertexCount: 3,
      indices: new ArrayBuffer(3 * 4), indexCount: 3,
    }
    const splitDraws = new ArrayBuffer(3 * DRAW_BYTES)
    const su = new Uint32Array(splitDraws)
    su[0] = 1; su[1] = 0; su[2] = 0xffffffff; su[3] = 0
    su[20] = 1; su[21] = DRAW_ALT_SOLID; su[22] = 0xffffffff; su[23] = 0
    su[40] = 1; su[41] = DRAW_ALPHA_CUTOUT; su[42] = 0xffffffff; su[43] = 0
    const renderRes = (flags: number, w: number, h: number, dpr: number, upload = false, camX = 0) => {
      renderPasses.length = 0
      bufferWrites.length = 0
      gr.render({
        stepFlags: 1,
        scene: { ...baseScene, cameraPos: [camX, 0, 0], flags, uniforms: new Uint8Array(DEFAULT_GPU_UNIFORMS) },
        draws: splitDraws.slice(0), drawsCount: 3,
        meshOps: upload ? [resMesh] : [],
        texOps: [], hudOps: [], audioCues: [],
      }, w, h, dpr)
      const preview = (gr as unknown as { preview: { width: number; height: number } }).preview
      const tWrite = bufferWrites.find((bw) => bw.bufId === temporalBuf.id)!
      const histFlag = new DataView(tWrite.bytes.buffer, tWrite.bytes.byteOffset, tWrite.bytes.byteLength).getFloat32(50 * 4, true)
      return {
        stats: gr.getStats(),
        disp: [preview.width, preview.height],
        histFlag,
        passes: renderPasses.slice(),
      }
    }
    // Auto on 4K canvas renders 3D at 1440p base while presenting on a 4K swapchain for single-pass CAS.
    const auto4k = renderRes(SCENE_GPU, 1920, 1080, 2, true, 0)
    assert.equal(auto4k.stats.width, 2560)
    assert.equal(auto4k.stats.height, 1440)
    assert.deepEqual(auto4k.disp, [3840, 2160])
    assert.equal(auto4k.histFlag, -1, 'fresh target signals -1 so shaders never sample uninitialized history')
    const zPrePass = auto4k.passes.find((p) => p.colorAttachments.length === 0 && p.pipelines.includes('vertex'))!
    assert.ok(zPrePass, 'depth prepass runs before color pass')
    assert.ok(zPrePass.pipelines.includes('cutoutPrepassFragment'), 'depth prepass includes cutoutPrepassFragment for cutout draws')
    const splitWorldPass = auto4k.passes.find((p) => p.colorAttachments.length === 2)!
    assert.ok(splitWorldPass.pipelines.includes('cutoutSolidFragment'), 'cutout draw runs cutoutSolidFragment')
    assert.ok(splitWorldPass.pipelines.includes('solidFragment'), 'regular solid draw runs solidFragment')
    assert.ok(splitWorldPass.pipelines.includes('altSolidFragment'), 'DRAW_ALT_SOLID draw runs altSolidFragment')
    // Second frame at same resolution with small camera motion -> history valid (1).
    const steady = renderRes(SCENE_GPU, 1920, 1080, 2, false, 1)
    assert.equal(steady.histFlag, 1, 'steady frame marks history valid (1)')
    // Large camera teleport (>10 m) at same resolution -> history exists but invalidated (0).
    const jumped = renderRes(SCENE_GPU, 1920, 1080, 2, false, 50)
    assert.equal(jumped.histFlag, 0, 'camera jump marks history invalid (0) while keeping valid history buffer')
    // Native locks 1:1 render + swapchain even on 5K (2560x1440 @ dpr=2) and resets histFlag to -1 on resize.
    const native5k = renderRes(SCENE_GPU | SCENE_RES_NATIVE, 2560, 1440, 2, false, 50)
    assert.equal(native5k.histFlag, -1, 'resize recreates history targets and signals -1')
    assert.equal(native5k.stats.width, 5120)
    assert.equal(native5k.stats.height, 2880)
    assert.equal(native5k.stats.renderScale, 1)
    assert.deepEqual(native5k.disp, [5120, 2880])
    // 75% and 50% lock internal scale while keeping a crisp 4K swapchain.
    const r75 = renderRes(SCENE_GPU | SCENE_RES_75, 1920, 1080, 2)
    assert.equal(r75.stats.width, 2880)
    assert.equal(r75.stats.height, 1620)
    assert.deepEqual(r75.disp, [3840, 2160])
    const r50 = renderRes(SCENE_GPU | SCENE_RES_50, 1920, 1080, 2)
    assert.equal(r50.stats.width, 1920)
    assert.equal(r50.stats.height, 1080)
    assert.deepEqual(r50.disp, [3840, 2160])
    gr.dispose()
  } finally {
    ;(globalThis as Record<string, unknown>).WebGL2RenderingContext = saved.WebGL2RenderingContext
    ;(globalThis as Record<string, unknown>).GPUBufferUsage = saved.GPUBufferUsage
    ;(globalThis as Record<string, unknown>).GPUTextureUsage = saved.GPUTextureUsage
    ;(globalThis as Record<string, unknown>).GPUShaderStage = saved.GPUShaderStage
    ;(globalThis as Record<string, unknown>).matchMedia = saved.matchMedia
    ;(globalThis as Record<string, unknown>).window = saved.window
    ;(globalThis as Record<string, unknown>).document = saved.document
    if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator)
    else Reflect.deleteProperty(globalThis, 'navigator')
  }
})

test('WebGPU Studio compiles pipelines concurrently with createRenderPipelineAsync, reports monotonic progress, batches asset bitmaps, and falls back cleanly on async errors', async () => {
  const saved = {
    WebGL2RenderingContext: (globalThis as Record<string, unknown>).WebGL2RenderingContext,
    GPUBufferUsage: (globalThis as Record<string, unknown>).GPUBufferUsage,
    GPUTextureUsage: (globalThis as Record<string, unknown>).GPUTextureUsage,
    GPUShaderStage: (globalThis as Record<string, unknown>).GPUShaderStage,
    matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  }
  const pendingResolvers: Array<{ entry: string; resolve: (p: unknown) => void; reject: (err: Error) => void }> = []
  const bound: string[] = []
  let encoderCount = 0
  let submitCount = 0
  let glUploads = 0
  let throwOnCopyExternal = false
  let copyExternalCount = 0

  const fakeDevice = {
    features: new Set(['rg11b10ufloat-renderable']),
    lost: new Promise(() => {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
    destroy() {},
    createSampler: () => ({}),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipelineAsync: (desc: { vertex: { entryPoint: string }; fragment?: { entryPoint: string } }) =>
      new Promise((resolve, reject) => {
        pendingResolvers.push({
          entry: desc.fragment?.entryPoint ?? desc.vertex.entryPoint,
          resolve,
          reject,
        })
      }),
    createBuffer: ({ size }: { size: number }) => ({ size, destroy() {} }),
    createTexture: ({ size, mipLevelCount = 1 }: { size: [number, number]; mipLevelCount?: number }) => ({
      width: size[0],
      height: size[1],
      mipLevelCount,
      createView: () => ({}),
      destroy() {},
    }),
    createBindGroup: () => ({}),
    createCommandEncoder: () => {
      encoderCount++
      return {
        beginRenderPass: () => ({
          setPipeline(p: { entry: string }) { bound.push(p.entry) },
          setBindGroup() {},
          setViewport() {},
          setVertexBuffer() {},
          setIndexBuffer() {},
          draw() {},
          drawIndexed() {},
          end() {},
        }),
        finish: () => ({}),
      }
    },
    queue: {
      writeBuffer() {},
      writeTexture() {},
      copyExternalImageToTexture() {
        copyExternalCount++
        if (throwOnCopyExternal) throw new Error('GPU texture upload failed')
      },
      submit() {
        submitCount++
      },
    },
  }
  const fakeGl = {
    canvas: { width: 640, height: 360, style: { imageRendering: '' } },
    ARRAY_BUFFER: 1, ELEMENT_ARRAY_BUFFER: 2, STATIC_DRAW: 3, DYNAMIC_DRAW: 4,
    VERTEX_SHADER: 5, FRAGMENT_SHADER: 6, COMPILE_STATUS: 7, LINK_STATUS: 8,
    TEXTURE0: 9, TEXTURE1: 10, TEXTURE_2D: 11, RGBA: 12, RGBA8: 13, R8: 14, RED: 15,
    UNSIGNED_BYTE: 16, UNSIGNED_INT: 17, FLOAT: 18, UNPACK_ALIGNMENT: 19,
    TEXTURE_WRAP_S: 20, TEXTURE_WRAP_T: 21, TEXTURE_MIN_FILTER: 22, TEXTURE_MAG_FILTER: 23,
    REPEAT: 24, CLAMP_TO_EDGE: 25, NEAREST: 26, LINEAR: 27,
    NEAREST_MIPMAP_LINEAR: 28, LINEAR_MIPMAP_LINEAR: 29,
    COLOR_BUFFER_BIT: 30, DEPTH_BUFFER_BIT: 31, DEPTH_TEST: 32, CULL_FACE: 33,
    BLEND: 34, BACK: 35, SRC_ALPHA: 36, ONE_MINUS_SRC_ALPHA: 37, TRIANGLES: 38, LINES: 39,
    createShader: () => ({}), shaderSource() {}, compileShader() {}, getShaderParameter: () => true,
    createProgram: () => ({}), attachShader() {}, linkProgram() {}, deleteShader() {},
    getProgramParameter: () => true, getUniformLocation: () => ({}), useProgram() {},
    uniform1i() {}, createVertexArray: () => ({}), bindVertexArray() {}, deleteVertexArray() {},
    createBuffer: () => ({}), bindBuffer() {}, deleteBuffer() {}, bufferData() {}, bufferSubData() {},
    enableVertexAttribArray() {}, vertexAttribPointer() {}, createTexture: () => ({}), deleteTexture() {},
    activeTexture() {}, bindTexture() {}, pixelStorei() {}, texStorage2D() {}, texSubImage2D() {},
    texImage2D() { glUploads++ }, texParameteri() {}, generateMipmap() {},
    viewport() {}, clearColor() {}, depthMask() {}, clear() {}, disable() {}, enable() {},
    cullFace() {}, blendFunc() {}, drawArrays() {}, drawElements() {}, flush() {}, deleteProgram() {},
  }
  const fakePreview = {
    width: 0, height: 0, dataset: {} as Record<string, string>, style: { cssText: '', display: '' },
    getContext: () => ({ configure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) }),
    remove() {},
  }
  const fakeGlCanvas = {
    width: 640, height: 360, style: { imageRendering: '' },
    getContext: () => fakeGl, after() {},
  } as unknown as HTMLCanvasElement
  const fakeHudCanvas = {
    width: 640, height: 360, style: { display: '' },
    getContext: () => ({
      canvas: { width: 640, height: 360, style: { display: '' } },
      fillText() {}, clearRect() {}, setTransform() {}, fillRect() {}, drawImage() {},
    }),
  } as unknown as HTMLCanvasElement

  ;(globalThis as Record<string, unknown>).WebGL2RenderingContext = function () {}
  ;(globalThis as Record<string, unknown>).GPUBufferUsage = { UNIFORM: 1, STORAGE: 2, VERTEX: 4, INDEX: 8, COPY_DST: 16 }
  ;(globalThis as Record<string, unknown>).GPUTextureUsage = { RENDER_ATTACHMENT: 1, TEXTURE_BINDING: 2, COPY_DST: 4 }
  ;(globalThis as Record<string, unknown>).GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  ;(globalThis as Record<string, unknown>).matchMedia = () => ({ matches: false })
  ;(globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} }
  ;(globalThis as Record<string, unknown>).document = { hidden: false, pointerLockElement: null, createElement: () => fakePreview }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      gpu: {
        getPreferredCanvasFormat: () => 'bgra8unorm',
        requestAdapter: async () => ({
          features: new Set(['rg11b10ufloat-renderable']),
          requestDevice: async () => fakeDevice,
        }),
      },
    },
  })

  try {
    const progress: number[] = []
    const infos: Array<{ doneCount: number; totalCount: number } | undefined> = []
    const Cls = gameRenderer(
      {
        world: 'w'.repeat(128 * 1024), lens: 'l'.repeat(20 * 1024), reflection: false, localShadow: true, field: true, cutoutShadow: true,
        skinning: true, auxTexture: false, gbuffer: true, postScene: true, lights: true,
        lampShadow: true, temporal: true, giHalf: true, lampCull: true, cutoutSolid: true, cutoutPrepass: true,
      },
      (frac, info) => {
        progress.push(frac)
        infos.push(info)
      },
    )
    const renderer = new Cls(fakeGlCanvas, fakeHudCanvas)
    // Allow requestAdapter + requestDevice microtasks to reach Studio.build().
    for (let i = 0; i < 6; i++) await Promise.resolve()
    assert.equal(
      pendingResolvers.length,
      14,
      'Phase 1 launches only the 14 core frame-1 pipelines (including Z-prepass) concurrently before any resolves',
    )
    // Resolve every core pipeline EXCEPT the heavy main world `fragment` pipeline first:
    // GPU progress must not prematurely surge past 65% before `fragment` compiles.
    const solidIdx = pendingResolvers.findIndex((p) => p.entry === 'fragment')
    assert.ok(solidIdx >= 0, 'main world fragment pipeline must be queued in Phase 1')
    const [solidItem] = pendingResolvers.splice(solidIdx, 1)
    for (const item of pendingResolvers.splice(0)) {
      item.resolve({ getBindGroupLayout: () => ({}), entry: item.entry })
    }
    for (let i = 0; i < 6; i++) await Promise.resolve()
    const beforeSolid = progress[progress.length - 1]
    const beforeInfo = infos[infos.length - 1]
    assert.deepEqual(beforeInfo, { doneCount: 13, totalCount: 14 })
    assert.ok(
      beforeSolid < 0.6,
      `large world shader must reserve substantial weight for main fragment pipeline (got ${beforeSolid})`,
    )
    const startupBeforeSolid = computeStartupProgress({
      hasGpuShaders: true,
      shaderBytes: 148 * 1024,
      assetCount: 0,
      gpu: beforeSolid,
      gpuDone: beforeInfo?.doneCount,
      gpuTotal: beforeInfo?.totalCount,
      gpuSlow: true,
      assets: 1,
      boot: 1,
    })
    assert.equal(startupBeforeSolid.label, 'Preparing graphics (13/14)…')
    assert.ok(
      startupBeforeSolid.percent < 68,
      `startup must not stall near 75% while main world shader still compiles (got ${startupBeforeSolid.percent}%)`,
    )
    solidItem.resolve({ getBindGroupLayout: () => ({}), entry: solidItem.entry })
    await renderer.ready
    assert.ok(progress.length >= 15, 'progress ticks at device ready, build start, and per core pipeline')
    assert.equal(progress[progress.length - 1], 1)
    assert.deepEqual(infos[infos.length - 1], { doneCount: 14, totalCount: 14 })
    for (let i = 1; i < progress.length; i++) {
      assert.ok(progress[i] >= progress[i - 1], `progress must be monotonic: ${progress[i - 1]} -> ${progress[i]}`)
    }
    // Phase 2 background warmup starts right after Phase 1 with bounded concurrency (3 workers
    // so macOS MTLCompilerService is never flooded), covering all 11 surface/skinned pipelines
    // while rare skinMist and skinCutout stay lazy.
    assert.equal(
      pendingResolvers.length,
      3,
      'Phase 2 caps concurrent background pipeline compilations at 3 workers',
    )
    // Before Phase 2 completes, an opaque draw tagged DRAW_ALPHA_CUTOUT (e.g. mist/fade)
    // falls back to the plain solid pipeline instead of vanishing.
    const solidBeforeWarmup = (renderer as unknown as {
      studio: {
        solid: unknown
        solidCutout: unknown
        mesh(m: unknown): void
        render(s: unknown, b: ArrayBuffer, c: number, w: number, h: number): boolean
        lastDrawCalls: number
      }
    }).studio
    assert.ok(solidBeforeWarmup.solid && !solidBeforeWarmup.solidCutout)
    solidBeforeWarmup.mesh({ meshId: 7, op: 1, texId: 0, flags: 0, vertexCount: 3, indexCount: 0, vertices: new ArrayBuffer(3 * 36), indices: null })
    const mistDraw = new ArrayBuffer(80)
    const mu = new Uint32Array(mistDraw)
    mu[0] = 7
    mu[1] = 16 /* DRAW_ALPHA_CUTOUT */
    mu[2] = 0xffffffff
    assert.equal(
      solidBeforeWarmup.render(
        { viewProj: new Float32Array(16), cameraPos: new Float32Array(3), uniforms: new Uint8Array(64) },
        mistDraw,
        1,
        640,
        360,
      ),
      true,
    )
    assert.equal(solidBeforeWarmup.lastDrawCalls, 2, 'opaque DRAW_ALPHA_CUTOUT draw falls back to prepass + solid while cutout warms up')

    const bgEntries: string[] = []
    while (pendingResolvers.length) {
      assert.ok(pendingResolvers.length <= 3, `background concurrency exceeded 3 (${pendingResolvers.length})`)
      for (const item of pendingResolvers.splice(0)) {
        bgEntries.push(item.entry)
        item.resolve({ getBindGroupLayout: () => ({}), entry: item.entry })
      }
      await new Promise((r) => setTimeout(r, 0))
    }
    const studio = (renderer as unknown as {
      studio: { warmup: Promise<unknown>; ensureLazy(k: string): void; skinMist: unknown }
    }).studio
    await studio.warmup
    assert.equal(
      bgEntries.length,
      11,
      'Phase 2 launches 11 surface/skinned background pipelines while keeping rare skinMist/skinCutout lazy',
    )
    assert.equal(
      bgEntries.filter((e) => e === 'cutoutSolidFragment').length,
      2,
      'Phase 2 warms both static solidCutout and skinSolidCutout',
    )
    assert.ok(!bgEntries.includes('mistFragment'), 'skinMist stays lazy until a skinned mist draw occurs')
    // Triggering a lazy skinned pipeline compiles it once on demand.
    studio.ensureLazy('skinMist')
    assert.equal(pendingResolvers.length, 1, 'ensureLazy compiles skinMist on first demand')
    pendingResolvers.splice(0)[0].resolve({ getBindGroupLayout: () => ({}), entry: 'mistFragment' })
    await Promise.resolve()
    assert.ok(studio.skinMist, 'lazy skinMist pipeline assigned after resolve')

    // Batched uploadAssetBitmaps shares a single mipmap encoder submit across multiple bitmaps.
    encoderCount = 0
    submitCount = 0
    const mkBitmap = (w: number, h: number) => ({ width: w, height: h, close() {} }) as unknown as ImageBitmap
    renderer.uploadAssetBitmaps([
      { slot: 1, bitmap: mkBitmap(32, 32) },
      { slot: 2, bitmap: mkBitmap(64, 64) },
      { slot: 3, bitmap: mkBitmap(16, 16) },
    ])
    assert.equal(encoderCount, 1, 'batched asset bitmaps share one mipmap command encoder')
    assert.equal(submitCount, 1, 'batched asset bitmaps submit once')

    // Lazy single-asset uploadAssetBitmap defers WebGPU upload & mipmap generation until drawn in 3D,
    // so 2D-only HUD backdrops never trigger 4K GPU texture uploads or mipmap render passes.
    copyExternalCount = 0
    encoderCount = 0
    submitCount = 0
    renderer.uploadAssetBitmap(40, mkBitmap(3840, 2160))
    assert.equal(copyExternalCount, 0, 'lazy asset bitmap stages without immediate WebGPU copy')
    assert.equal(encoderCount, 0, 'lazy asset bitmap creates no mipmap command encoder before 3D use')
    assert.equal(submitCount, 0, 'lazy asset bitmap submits no GPU work before 3D use')

    // First 3D draw referencing slot 40 materializes the staged bitmap into WebGPU.
    const drawWithSlot40 = new ArrayBuffer(80)
    const d40 = new Uint32Array(drawWithSlot40)
    d40[0] = 7
    d40[1] = 0
    d40[2] = 0xffffffff
    d40[3] = 40
    assert.equal(
      solidBeforeWarmup.render(
        { viewProj: new Float32Array(16), cameraPos: new Float32Array(3), uniforms: new Uint8Array(64) },
        drawWithSlot40,
        1,
        640,
        360,
      ),
      true,
    )
    assert.equal(copyExternalCount, 1, 'staged asset bitmap uploads to WebGPU on first 3D draw referencing its slot')

    // If the graphics fail while the game runs, a new device gets all shapes and pictures again, and WebGL2 stays out of it.
    renderer.render({
      stepFlags: 1, scene: undefined, drawsCount: 0, texOps: [], hudOps: [], audioCues: [],
      meshOps: [{ op: 1, meshId: 77, texId: 0, flags: 0, vertexCount: 3, indexCount: 0, vertices: new ArrayBuffer(3 * 36) }],
    } as unknown as Parameters<typeof renderer.render>[0], 640, 360, 1)
    throwOnCopyExternal = true
    glUploads = 0
    renderer.uploadAssetBitmaps([
      { slot: 1, bitmap: mkBitmap(16, 16) },
      { slot: 2, bitmap: mkBitmap(16, 16) },
    ])
    assert.equal(glUploads, 0)
    assert.equal(fakePreview.dataset.studio, 'reopening')
    throwOnCopyExternal = false
    pendingResolvers.length = 0
    while (!pendingResolvers.length) await new Promise((done) => setTimeout(done, 20))
    for (const item of pendingResolvers.splice(0)) item.resolve({ getBindGroupLayout: () => ({}), entry: item.entry })
    const again = renderer as unknown as { studio?: { meshes: Map<number, unknown>; stagedBitmaps: Map<number, unknown> } }
    while (!again.studio) await new Promise((done) => setTimeout(done, 5))
    assert.ok(again.studio.meshes.has(77), 'the new device gets the shapes that were sent before the loss')
    assert.deepEqual([...again.studio.stagedBitmaps.keys()].sort((a, b) => a - b), [1, 2, 3, 40])
    renderer.dispose()

    // Hold all background compilations. Dedicated lean modules can have different WGSL
    // from the full variant, and the default opaque shader cannot decode terrain attributes.
    pendingResolvers.length = 0
    fakePreview.dataset = {}
    const Named = gameRenderer({
      world: 'world', lens: 'lens', reflection: false, localShadow: false, field: false, cutoutShadow: false,
      skinning: false, auxTexture: false, gbuffer: false, postScene: false, lights: false,
      lampShadow: false, temporal: false, giHalf: false, lampCull: false, cutoutSolid: true, cutoutPrepass: true,
      materials: [
        { name: 'terrain', stage: 'solid', fragment: 'altSolidFragment', wgsl: 'full' },
        { name: 'terrainLean', stage: 'solid', fragment: 'altSolidFragment', wgsl: 'small', lean: true },
        { name: 'foliage', stage: 'cutout', fragment: 'cutoutSolidFragment', wgsl: 'leaves', lean: true },
      ],
    })
    const named = new Named(fakeGlCanvas, fakeHudCanvas)
    for (let i = 0; i < 6; i++) await Promise.resolve()
    for (const item of pendingResolvers.splice(0)) item.resolve({ getBindGroupLayout: () => ({}), entry: item.entry })
    await named.ready
    const boot = (named as unknown as { studio: typeof solidBeforeWarmup }).studio
    boot.mesh({ meshId: 7, op: 1, texId: 0, flags: 0, vertexCount: 3, indexCount: 0, vertices: new ArrayBuffer(3 * 36), indices: null })
    const draws = new Uint32Array(40)
    draws.set([7, 2 << 16, 0xffffffff])
    draws.set([7, 3 << 16, 0xffffffff], 20)
    const scene = { viewProj: new Float32Array(16), cameraPos: new Float32Array(3), uniforms: new Uint8Array(64) }
    bound.length = 0
    assert.ok(boot.render(scene, draws.buffer, 2, 640, 360))
    assert.ok(bound.includes('altSolidFragment'), 'terrain must use its full shader during warmup')
    assert.ok(bound.includes('cutoutPrepassFragment') && bound.includes('cutoutSolidFragment'), 'foliage needs depth and colour on the first frame')
    const warming = pendingResolvers.splice(0)
    assert.ok(warming.some((item) => item.entry === 'altSolidFragment'), 'specializations stay off the startup path')
    for (const item of warming) item.resolve({ getBindGroupLayout: () => ({}), entry: item.entry + 'Lean' })
    await Promise.resolve()
    await Promise.resolve()
    bound.length = 0
    assert.ok(boot.render(scene, draws.buffer, 2, 640, 360))
    assert.ok(bound.includes('altSolidFragmentLean') && bound.includes('cutoutSolidFragmentLean'))
    named.dispose()

    // Rejected async pipeline falls back cleanly to WebGL2 without rejecting renderer.ready.
    throwOnCopyExternal = false
    pendingResolvers.length = 0
    fakePreview.dataset = {}
    const BadCls = gameRenderer({
      world: '', lens: '', reflection: false, localShadow: false, field: false, cutoutShadow: false,
      skinning: false, auxTexture: false, gbuffer: false, postScene: false, lights: false,
      lampShadow: false, temporal: false, giHalf: false, lampCull: false, cutoutSolid: false,
    })
    const badRenderer = new BadCls(fakeGlCanvas, fakeHudCanvas)
    for (let i = 0; i < 6; i++) await Promise.resolve()
    assert.ok(pendingResolvers.length > 0)
    pendingResolvers[0].reject(Object.assign(new Error('Invalid WGSL'), { reason: 'validation' }))
    for (let i = 1; i < pendingResolvers.length; i++) pendingResolvers[i].resolve({ getBindGroupLayout: () => ({}) })
    await badRenderer.ready
    assert.equal(fakePreview.dataset.studio, 'fallback')
    assert.equal(badRenderer.gpuInputFlags & INPUT_RENDERER_MASK, INPUT_WEBGL)
    assert.equal(badRenderer.webgpuIssue, 'WebGPU setup failed')
    badRenderer.dispose()

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true, value: { gpu: { requestAdapter: async () => null } },
    })
    const noAdapter = new BadCls(fakeGlCanvas, fakeHudCanvas)
    await noAdapter.ready
    assert.equal(noAdapter.gpuInputFlags & INPUT_RENDERER_MASK, INPUT_WEBGL)
    assert.equal(noAdapter.webgpuIssue, 'No WebGPU adapter')
    noAdapter.dispose()
  } finally {
    ;(globalThis as Record<string, unknown>).WebGL2RenderingContext = saved.WebGL2RenderingContext
    ;(globalThis as Record<string, unknown>).GPUBufferUsage = saved.GPUBufferUsage
    ;(globalThis as Record<string, unknown>).GPUTextureUsage = saved.GPUTextureUsage
    ;(globalThis as Record<string, unknown>).GPUShaderStage = saved.GPUShaderStage
    ;(globalThis as Record<string, unknown>).matchMedia = saved.matchMedia
    ;(globalThis as Record<string, unknown>).window = saved.window
    ;(globalThis as Record<string, unknown>).document = saved.document
    if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator)
    else Reflect.deleteProperty(globalThis, 'navigator')
  }
})

test('computeStartupProgress smoothly weights concurrent GPU, asset, and boot work without stalling at 10% or jumping to 75%', () => {
  let prev = 5
  const step = (input: { hasGpuShaders: boolean; assetCount: number; gpu: number; assets: number; boot: number; bootLabel?: string }) => {
    const view = computeStartupProgress({ ...input, previousPercent: prev })
    assert.ok(view.percent >= prev && view.percent <= 95)
    prev = view.percent
    return view
  }

  // WebGPU game with 8 eager assets: early GPU + parallel asset decode + parallel WASM boot advance smoothly.
  const s0 = step({ hasGpuShaders: true, assetCount: 8, gpu: 0.08, assets: 0, boot: 0 })
  assert.equal(s0.label, 'Preparing graphics…')
  assert.equal(s0.percent, 10)

  const s1 = step({ hasGpuShaders: true, assetCount: 8, gpu: 0.45, assets: 0.85, boot: 0.25 })
  assert.equal(s1.label, 'Preparing graphics…')
  assert.ok(s1.percent > 35 && s1.percent < 65, `expected smooth mid-progress, got ${s1.percent}`)

  const s2 = step({ hasGpuShaders: true, assetCount: 8, gpu: 0.8, assets: 0.85, boot: 1 })
  assert.equal(s2.label, 'Preparing graphics…')
  assert.ok(s2.percent >= 75 && s2.percent < 90, `got ${s2.percent}`)

  const s3 = step({ hasGpuShaders: true, assetCount: 8, gpu: 1, assets: 1, boot: 1 })
  assert.equal(s3.label, 'Starting game…')
  assert.equal(s3.percent, 95)

  // WebGL game with no GPU shaders and 0 assets tracks WASM boot directly.
  prev = 5
  const w0 = step({ hasGpuShaders: false, assetCount: 0, gpu: 1, assets: 1, boot: 0.25, bootLabel: 'Generating world…' })
  assert.equal(w0.label, 'Generating world…')
  assert.equal(w0.percent, 28)
  const w1 = step({ hasGpuShaders: false, assetCount: 0, gpu: 1, assets: 1, boot: 1 })
  assert.equal(w1.percent, 95)

  // Large-shader WebGPU game with lazy assets (assetCount = 0): fast boot does not jump near 75%,
  // and slow compilation exposes accurate pipeline step count.
  const l0 = computeStartupProgress({
    hasGpuShaders: true,
    shaderBytes: 148 * 1024,
    assetCount: 0,
    gpu: 0.14,
    gpuDone: 6,
    gpuTotal: 11,
    gpuSlow: false,
    assets: 1,
    boot: 1,
    previousPercent: 5,
  })
  assert.equal(l0.label, 'Preparing graphics…')
  assert.ok(l0.percent >= 25 && l0.percent <= 40, `expected moderate early progress when boot finishes first, got ${l0.percent}`)
  const l1 = computeStartupProgress({
    hasGpuShaders: true,
    shaderBytes: 148 * 1024,
    assetCount: 0,
    gpu: 0.49,
    gpuDone: 10,
    gpuTotal: 11,
    gpuSlow: true,
    assets: 1,
    boot: 1,
    previousPercent: l0.percent,
  })
  assert.equal(l1.label, 'Preparing graphics (10/11)…')
  assert.ok(l1.percent > l0.percent && l1.percent < 65, `expected realistic pre-solid progress, got ${l1.percent}`)
  const l2 = computeStartupProgress({
    hasGpuShaders: true,
    shaderBytes: 148 * 1024,
    assetCount: 0,
    gpu: 1,
    gpuDone: 11,
    gpuTotal: 11,
    gpuSlow: true,
    assets: 1,
    boot: 1,
    previousPercent: l1.percent,
  })
  assert.equal(l2.label, 'Starting game…')
  assert.equal(l2.percent, 95)
})

test('WebGPU Studio caps in-flight GPU frames via onSubmittedWorkDone and fails open against deadlocks', async () => {
  const resolvers: Array<() => void> = []
  const fakeDevice = {
    features: new Set(['rg11b10ufloat-renderable']),
    lost: new Promise(() => {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
    destroy() {},
    createSampler: () => ({}),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBuffer: ({ size }: { size: number }) => ({ size, destroy() {} }),
    createTexture: ({ size }: { size: [number, number] }) => ({
      width: size[0],
      height: size[1],
      createView: () => ({}),
      destroy() {},
    }),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({
        setPipeline() {},
        setBindGroup() {},
        setVertexBuffer() {},
        setIndexBuffer() {},
        setViewport() {},
        draw() {},
        drawIndexed() {},
        end() {},
      }),
      finish: () => ({}),
    }),
    queue: {
      writeBuffer() {},
      writeTexture() {},
      copyExternalImageToTexture() {},
      submit() {},
      onSubmittedWorkDone() {
        return new Promise<void>((resolve) => resolvers.push(resolve))
      },
    },
  }
  const fakePreview = {
    width: 0,
    height: 0,
    dataset: {} as Record<string, string>,
    style: { cssText: '', display: '' },
    getContext: () => ({ configure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) }),
    remove() {},
  }
  const fakeGlCanvas = { width: 640, height: 360, style: { imageRendering: '' }, getContext: () => null, after() {} } as unknown as HTMLCanvasElement
  const fakeHudCanvas = {
    width: 640,
    height: 360,
    style: { display: '' },
    getContext: () => ({ canvas: { width: 640, height: 360, style: { display: '' } }, fillText() {}, clearRect() {}, setTransform() {}, fillRect() {}, drawImage() {} }),
  } as unknown as HTMLCanvasElement

  const saved = {
    WebGL2RenderingContext: (globalThis as Record<string, unknown>).WebGL2RenderingContext,
    GPUBufferUsage: (globalThis as Record<string, unknown>).GPUBufferUsage,
    GPUTextureUsage: (globalThis as Record<string, unknown>).GPUTextureUsage,
    GPUShaderStage: (globalThis as Record<string, unknown>).GPUShaderStage,
    matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  }
  ;(globalThis as Record<string, unknown>).WebGL2RenderingContext = class {}
  ;(globalThis as Record<string, unknown>).GPUBufferUsage = { UNIFORM: 1, STORAGE: 2, VERTEX: 4, INDEX: 8, COPY_DST: 16 }
  ;(globalThis as Record<string, unknown>).GPUTextureUsage = { COPY_DST: 1, TEXTURE_BINDING: 2, RENDER_ATTACHMENT: 4 }
  ;(globalThis as Record<string, unknown>).GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  ;(globalThis as Record<string, unknown>).matchMedia = () => ({ matches: true })
  ;(globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} }
  ;(globalThis as Record<string, unknown>).document = { hidden: false, createElement: () => fakePreview }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      gpu: {
        getPreferredCanvasFormat: () => 'bgra8unorm',
        requestAdapter: async () => ({
          features: new Set(['rg11b10ufloat-renderable']),
          limits: { maxStorageBufferBindingSize: 64 << 20 },
          requestDevice: async () => fakeDevice,
        }),
      },
    },
  })
  try {
    const Cls = gameRenderer({
      world: '', lens: '', reflection: false, localShadow: false, field: false, cutoutShadow: false,
      skinning: false, auxTexture: false, gbuffer: false, postScene: false, lights: false,
      lampShadow: false, temporal: false, giHalf: false, lampCull: false, cutoutSolid: false,
    })
    const renderer = new Cls(fakeGlCanvas, fakeHudCanvas) as unknown as {
      ready: Promise<void>
      gpuBusy: boolean
      setOnGpuReady: (cb: (() => void) | null) => void
      studio: { inFlight: number; lastSubmitAt: number; backpressureFailOpenMs: number }
      render: (frame: unknown, w: number, h: number, dpr: number) => unknown[]
      dispose: () => void
    }
    await renderer.ready
    const makeFrame = (uploadMesh: boolean) => {
      const draws = new ArrayBuffer(DRAW_BYTES)
      const u = new Uint32Array(draws)
      u[0] = 1
      u[1] = 0
      u[2] = 0xffffffff
      u[3] = 1
      return {
        meshOps: uploadMesh
          ? [{ op: MESH_OP_UPLOAD, meshId: 1, flags: 0, vertices: new Float32Array(30).buffer, indices: new Uint32Array([0, 1, 2]).buffer }]
          : [],
        texOps: [],
        hudOps: [],
        draws,
        drawsCount: 1,
        scene: {
          viewProj: new Float32Array(16),
          cameraPos: [0, 0, 0] as [number, number, number],
          flags: 256,
          sunDir: [0, 1, 0] as [number, number, number],
          fogNear: 10,
          fogFar: 100,
          skyTop: 0xffffffff,
          skyHorizon: 0xffffffff,
          fogColor: 0xffffffff,
          sunColor: 0xffffffff,
          ambientColor: 0xffffffff,
          uniforms: new Uint8Array(64),
        },
      }
    }
    assert.equal(renderer.gpuBusy, false)
    renderer.render(makeFrame(true), 640, 360, 1)
    assert.equal(renderer.studio.inFlight, 1)
    assert.equal(renderer.gpuBusy, false, '1 frame in flight must not stall')
    renderer.render(makeFrame(false), 640, 360, 1)
    assert.equal(renderer.studio.inFlight, 2)
    assert.equal(renderer.gpuBusy, true, '2 frames in flight must backpressure to prevent multi-second queue lag')

    let gpuReadyCount = 0
    renderer.setOnGpuReady(() => {
      gpuReadyCount++
    })

    // Completing one GPU frame immediately clears backpressure and wakes pending GPU-ready listeners.
    resolvers.shift()!()
    await Promise.resolve()
    assert.equal(renderer.studio.inFlight, 1)
    assert.equal(renderer.gpuBusy, false)
    assert.equal(gpuReadyCount, 1, 'onGpuReady must fire when inFlight drops below backpressureMax')

    // Completing a non-backpressured frame (1 -> 0) must not emit spurious wakeups.
    resolvers.shift()!()
    await Promise.resolve()
    assert.equal(renderer.studio.inFlight, 0)
    assert.equal(gpuReadyCount, 1)

    // Reaching 2 in-flight again fails open after 250 ms so a stalled driver never deadlocks.
    renderer.render(makeFrame(false), 640, 360, 1)
    renderer.render(makeFrame(false), 640, 360, 1)
    assert.equal(renderer.gpuBusy, true)
    renderer.studio.lastSubmitAt = performance.now() - renderer.studio.backpressureFailOpenMs - 5
    assert.equal(renderer.gpuBusy, false, 'fail-open timeout must prevent deadlocks on hung drivers')
    renderer.dispose()
    // Disposing must suppress late onSubmittedWorkDone wakeups.
    while (resolvers.length) resolvers.shift()!()
    await Promise.resolve()
    assert.equal(gpuReadyCount, 1)
  } finally {
    ;(globalThis as Record<string, unknown>).WebGL2RenderingContext = saved.WebGL2RenderingContext
    ;(globalThis as Record<string, unknown>).GPUBufferUsage = saved.GPUBufferUsage
    ;(globalThis as Record<string, unknown>).GPUTextureUsage = saved.GPUTextureUsage
    ;(globalThis as Record<string, unknown>).GPUShaderStage = saved.GPUShaderStage
    ;(globalThis as Record<string, unknown>).matchMedia = saved.matchMedia
    ;(globalThis as Record<string, unknown>).window = saved.window
    ;(globalThis as Record<string, unknown>).document = saved.document
    if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator)
    else Reflect.deleteProperty(globalThis, 'navigator')
  }
})

test('universal desktop scaling starts native up to 1440p, sheds quality before pixels, and recovers cleanly', () => {
  const scale = RenderScale.forDisplay(false)
  let time = 1
  const run = (w: number, h: number, dt = 16, frames = 1, preferQualityFirst = false) => {
    let size: number[] = []
    for (let i = 0; i < frames; i++) {
      scale.updateSize((time += dt), w, h, RES_MODE_AUTO, preferQualityFirst)
      size = [scale.outW, scale.outH]
    }
    return size
  }
  assert.deepEqual(run(1920, 1080), [1920, 1080])
  assert.deepEqual(run(1280, 800), [1280, 800])
  // Moderate load holds native resolution while quality tiers are shedding first.
  assert.deepEqual(run(1920, 1080, 25, 120, true), [1920, 1080])
  // Moderate pixel-bound load after quality reaches Low stops at the 854x480 soft floor (never drops to 360p).
  let softSize: number[] = []
  for (let i = 0; i < 400; i++) {
    const pixelFrac = (scale.outW * scale.outH) / (1920 * 1080)
    const dt = 20.5 + 10.5 * pixelFrac
    scale.updateSize((time += dt), 1920, 1080, RES_MODE_AUTO, false)
    softSize = [scale.outW, scale.outH]
  }
  assert.equal(softSize[0] * softSize[1] >= 854 * 480, true)
  assert.equal(softSize[0] < 1000, true)
  // Sustained heavy load (>32 ms crisis) still reaches the 640x360 crisis floor on any GPU.
  assert.deepEqual(run(1920, 1080, 40, 260, false), [640, 360])
  // Locked 60 Hz climbs smoothly back to native 1080p.
  const recovered = run(1920, 1080, 16, 8000, false)
  assert.equal(recovered[0], 1920)
  assert.equal(recovered[1], 1080)
  // Non-pixel-bound moderate load trips the futile detector and snaps back to native 1080p.
  assert.deepEqual(run(1920, 1080, 26, 400, false), [1920, 1080])
})

test('tierVariants boots universally on MAX_TIER=0, upgrades drawn tiers asynchronously, and sizes shadows by tier', async () => {
  const bootCompiled: Array<{ entry: string; constants: Record<string, number> | undefined }> = []
  const compiled: Array<{ entry: string; constants: Record<string, number> | undefined }> = []
  const asyncQueue: Array<{ resolve: (p: unknown) => void; reject: (e: Error) => void }> = []
  let bootDone = false
  const fakeDevice = {
    features: new Set(['rg11b10ufloat-renderable']),
    limits: { maxStorageBufferBindingSize: 64 << 20 },
    lost: new Promise(() => {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
    addEventListener() {},
    destroy() {},
    createShaderModule: () => ({}),
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: (desc: { fragment?: { entryPoint?: string; constants?: Record<string, number> } }) => ({
      tag: `${desc.fragment?.entryPoint ?? 'v'}:${JSON.stringify(desc.fragment?.constants ?? {})}`,
      getBindGroupLayout: () => ({}),
    }),
    createRenderPipelineAsync: (desc: { fragment?: { entryPoint?: string; constants?: Record<string, number> } }) => {
      const constants = desc.fragment?.constants
      if (!bootDone) {
        bootCompiled.push({ entry: desc.fragment?.entryPoint ?? '', constants: constants ? { ...constants } : undefined })
        return Promise.resolve({
          tag: `boot:${desc.fragment?.entryPoint ?? 'v'}:${constants?.MAX_TIER ?? 'full'}`,
          getBindGroupLayout: () => ({}),
        })
      }
      compiled.push({
        entry: desc.fragment?.entryPoint ?? '',
        constants: constants ? { ...constants } : undefined,
      })
      return new Promise((resolve, reject) => {
        asyncQueue.push({
          resolve: () => resolve({ tag: `tier:${desc.fragment?.entryPoint}:${constants?.MAX_TIER ?? 3}`, getBindGroupLayout: () => ({}) }),
          reject,
        })
      })
    },
    createBuffer: ({ size }: { size: number }) => ({ size, destroy() {} }),
    createTexture: ({ size }: { size: [number, number] }) => ({
      width: size[0],
      height: size[1],
      createView: () => ({}),
      destroy() {},
    }),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({
        setPipeline() {},
        setBindGroup() {},
        setVertexBuffer() {},
        setIndexBuffer() {},
        setViewport() {},
        draw() {},
        drawIndexed() {},
        end() {},
      }),
      finish: () => ({}),
    }),
    queue: {
      writeBuffer() {},
      writeTexture() {},
      copyExternalImageToTexture() {},
      submit() {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
  }
  const fakePreview = {
    width: 0,
    height: 0,
    dataset: {} as Record<string, string>,
    style: { cssText: '', display: '' },
    getContext: () => ({ configure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) }),
    remove() {},
  }
  const fakeGlCanvas = { width: 640, height: 360, style: { imageRendering: '' }, getContext: () => null, after() {} } as unknown as HTMLCanvasElement
  const fakeHudCanvas = {
    width: 640,
    height: 360,
    style: { display: '' },
    getContext: () => ({ canvas: { width: 640, height: 360, style: { display: '' } }, fillText() {}, clearRect() {}, setTransform() {}, fillRect() {}, drawImage() {} }),
  } as unknown as HTMLCanvasElement
  const saved = {
    WebGL2RenderingContext: (globalThis as Record<string, unknown>).WebGL2RenderingContext,
    GPUBufferUsage: (globalThis as Record<string, unknown>).GPUBufferUsage,
    GPUTextureUsage: (globalThis as Record<string, unknown>).GPUTextureUsage,
    GPUShaderStage: (globalThis as Record<string, unknown>).GPUShaderStage,
    matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  }
  ;(globalThis as Record<string, unknown>).WebGL2RenderingContext = class {}
  ;(globalThis as Record<string, unknown>).GPUBufferUsage = { UNIFORM: 1, STORAGE: 2, VERTEX: 4, INDEX: 8, COPY_DST: 16 }
  ;(globalThis as Record<string, unknown>).GPUTextureUsage = { COPY_DST: 1, TEXTURE_BINDING: 2, RENDER_ATTACHMENT: 4 }
  ;(globalThis as Record<string, unknown>).GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  ;(globalThis as Record<string, unknown>).matchMedia = () => ({ matches: false })
  ;(globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} }
  ;(globalThis as Record<string, unknown>).document = { hidden: false, createElement: () => fakePreview }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      gpu: {
        getPreferredCanvasFormat: () => 'bgra8unorm',
        requestAdapter: async () => ({
          features: new Set(['rg11b10ufloat-renderable']),
          limits: { maxStorageBufferBindingSize: 64 << 20 },
          requestDevice: async () => fakeDevice,
        }),
      },
    },
  })
  try {
    const Cls = gameRenderer({
      world: '', lens: '', reflection: false, localShadow: false, field: false, cutoutShadow: false,
      skinning: false, auxTexture: false, gbuffer: false, postScene: false, lights: false,
      lampShadow: false, temporal: false, giHalf: false, lampCull: false, cutoutSolid: false,
      splitSolid: true, tierVariants: true,
    })
    const renderer = new Cls(fakeGlCanvas, fakeHudCanvas) as unknown as {
      ready: Promise<void>
      studio: {
        activeTier: number
        activeTierSince: number
        tierPipe: (name: string, tier: number, fallback: unknown, used?: boolean, allowCompile?: boolean) => unknown
      }
      render: (frame: unknown, w: number, h: number, dpr: number) => unknown[]
      dispose: () => void
    }
    await renderer.ready
    bootDone = true
    assert.ok(
      bootCompiled.some((c) => c.entry === 'altSolidFragment' && c.constants?.MAX_TIER === 0),
      'boot must compile tierVariants pipelines on fast MAX_TIER=0 universally',
    )
    const makeFrame = (tierFlag: number, uploadMesh: boolean, drawFlags: number) => {
      const draws = new ArrayBuffer(DRAW_BYTES)
      const u = new Uint32Array(draws)
      u[0] = 1
      u[1] = drawFlags
      u[2] = 0xffffffff
      u[3] = 1
      return {
        meshOps: uploadMesh
          ? [{ op: MESH_OP_UPLOAD, meshId: 1, flags: 0, vertices: new Float32Array(30).buffer, indices: new Uint32Array([0, 1, 2]).buffer }]
          : [],
        texOps: [],
        hudOps: [],
        draws,
        drawsCount: 1,
        scene: {
          viewProj: new Float32Array(16),
          cameraPos: [0, 0, 0] as [number, number, number],
          flags: 256 | tierFlag,
          sunDir: [0, 1, 0] as [number, number, number],
          fogNear: 10,
          fogFar: 100,
          skyTop: 0xffffffff,
          skyHorizon: 0xffffffff,
          fogColor: 0xffffffff,
          sunColor: 0xffffffff,
          ambientColor: 0xffffffff,
          uniforms: new Uint8Array(64),
        },
      }
    }
    // Transient single frames (<600 ms dwell) do not kick off higher-tier compiles prematurely.
    const firstFrame = performance.now()
    renderer.render(makeFrame(SCENE_GPU_TIER_FULL, true, DRAW_ALT_SOLID), 640, 360, 1)
    assert.ok(renderer.studio.activeTierSince >= firstFrame)
    renderer.render(makeFrame(SCENE_GPU_TIER_HIGH, false, DRAW_ALT_SOLID), 640, 360, 1)
    renderer.render(makeFrame(SCENE_GPU_TIER_MED, false, DRAW_ALT_SOLID), 640, 360, 1)
    assert.equal(compiled.length, 0)
    // Low (MAX_TIER=0) is already cached from fast boot (zero extra compiles) and switches shadows to 1024.
    renderer.render(makeFrame(SCENE_GPU_TIER_LOW, false, DRAW_ALT_SOLID), 640, 360, 1)
    assert.equal(compiled.length, 0)
    assert.equal((renderer.studio as unknown as { shadow: { width: number } }).shadow.width, 1024)
    // Switching back to High restores 2048 shadows.
    renderer.render(makeFrame(SCENE_GPU_TIER_HIGH, false, DRAW_ALT_SOLID), 640, 360, 1)
    assert.equal((renderer.studio as unknown as { shadow: { width: number } }).shadow.width, 2048)
    // Sparse Orbit-like frames (1 draw < 20) held past dwell on tierBootLow DO upgrade out of MAX_TIER=0.
    const studioInternals = renderer.studio as unknown as { activeTierSince: number; tierCompiling: boolean }
    studioInternals.activeTierSince = performance.now() - 1000
    renderer.render(makeFrame(SCENE_GPU_TIER_HIGH, false, DRAW_ALT_SOLID), 640, 360, 1)
    assert.equal(compiled.length, 1, 'held sparse/Orbit frame on tierBootLow must upgrade')
    assert.equal(compiled[0].entry, 'altSolidFragment')
    assert.equal(compiled[0].constants?.MAX_TIER, 2)
    assert.equal(studioInternals.tierCompiling, true)
    asyncQueue.shift()!.resolve(null)
    await Promise.resolve()
    // Upgrading a drawn pipeline to Med/Ultra compiles asynchronously and swaps cleanly.
    const fallback = { tag: 'fallback' }
    renderer.studio.activeTier = 1
    assert.equal(renderer.studio.tierPipe('altSolid', 1, fallback, true, true), fallback)
    assert.equal(compiled.length, 2)
    assert.equal(compiled[1].entry, 'altSolidFragment')
    assert.equal(compiled[1].constants?.MAX_TIER, 1)
    asyncQueue.shift()!.resolve(null)
    await Promise.resolve()
    const resolved = renderer.studio.tierPipe('altSolid', 1, fallback, true, true) as { tag: string }
    assert.equal(resolved.tag, 'tier:altSolidFragment:1')
    // Ultra (tier 3) upgrades from MAX_TIER=0 boot to unspecialized Ultra when held.
    renderer.studio.activeTier = 3
    assert.equal(renderer.studio.tierPipe('altSolid', 3, fallback, true, true), fallback)
    assert.equal(compiled.length, 3)
    assert.equal(compiled[2].constants?.MAX_TIER, undefined)
    asyncQueue.shift()!.resolve(null)
    await Promise.resolve()
    assert.equal((renderer.studio.tierPipe('altSolid', 3, fallback, true, true) as { tag: string }).tag, 'tier:altSolidFragment:3')
    // Failed compiles warn once, are recorded once, and never retried in a loop.
    const savedWarn = console.warn
    const warnings: unknown[][] = []
    console.warn = (...args: unknown[]) => warnings.push(args)
    try {
      renderer.studio.activeTier = 2
      assert.equal(renderer.studio.tierPipe('mist', 2, fallback, true, true), fallback)
      assert.equal(compiled.length, 4)
      asyncQueue.shift()!.reject(new Error('driver rejected'))
      await Promise.resolve()
      await Promise.resolve()
      assert.equal(renderer.studio.tierPipe('mist', 2, fallback, true, true), fallback)
      assert.equal(compiled.length, 4, 'failed tier compile must not retry')
      assert.equal(warnings.length, 1, 'failed tier compile must log a warning instead of failing silently')
    } finally {
      console.warn = savedWarn
    }
    renderer.dispose()
  } finally {
    ;(globalThis as Record<string, unknown>).WebGL2RenderingContext = saved.WebGL2RenderingContext
    ;(globalThis as Record<string, unknown>).GPUBufferUsage = saved.GPUBufferUsage
    ;(globalThis as Record<string, unknown>).GPUTextureUsage = saved.GPUTextureUsage
    ;(globalThis as Record<string, unknown>).GPUShaderStage = saved.GPUShaderStage
    ;(globalThis as Record<string, unknown>).matchMedia = saved.matchMedia
    ;(globalThis as Record<string, unknown>).window = saved.window
    ;(globalThis as Record<string, unknown>).document = saved.document
    if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator)
    else Reflect.deleteProperty(globalThis, 'navigator')
  }
})

test('Studio packs MeshUpload 16-bit shaderTag into Instance.info.w for direct and indirect draws', async () => {
  const fakeDevice = {
    features: new Set(['rg11b10ufloat-renderable', 'indirect-first-instance']),
    limits: { maxStorageBufferBindingSize: 64 << 20 },
    lost: new Promise(() => {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
    addEventListener() {},
    destroy() {},
    createShaderModule: () => ({}),
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createRenderPipelineAsync: () => Promise.resolve({ getBindGroupLayout: () => ({}) }),
    createBuffer: ({ size }: { size: number }) => ({ size, destroy() {} }),
    createTexture: ({ size }: { size: [number, number] }) => ({
      width: size[0],
      height: size[1],
      createView: () => ({}),
      destroy() {},
    }),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups() {},
        end() {},
      }),
      beginRenderPass: () => ({
        setPipeline() {},
        setBindGroup() {},
        setVertexBuffer() {},
        setIndexBuffer() {},
        setViewport() {},
        draw() {},
        drawIndexed() {},
        drawIndirect() {},
        drawIndexedIndirect() {},
        end() {},
      }),
      finish: () => ({}),
    }),
    queue: {
      writeBuffer() {},
      writeTexture() {},
      copyExternalImageToTexture() {},
      submit() {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
  }
  const fakePreview = {
    width: 0,
    height: 0,
    dataset: {} as Record<string, string>,
    style: { cssText: '', display: '' },
    getContext: () => ({ configure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) }),
    remove() {},
  }
  const fakeGlCanvas = { width: 320, height: 180, style: { imageRendering: '' }, getContext: () => null, after() {} } as unknown as HTMLCanvasElement
  const fakeHudCanvas = {
    width: 320,
    height: 180,
    style: { display: '' },
    getContext: () => ({ canvas: { width: 320, height: 180, style: { display: '' } }, fillText() {}, clearRect() {}, setTransform() {}, fillRect() {}, drawImage() {} }),
  } as unknown as HTMLCanvasElement
  const saved = {
    WebGL2RenderingContext: (globalThis as Record<string, unknown>).WebGL2RenderingContext,
    GPUBufferUsage: (globalThis as Record<string, unknown>).GPUBufferUsage,
    GPUTextureUsage: (globalThis as Record<string, unknown>).GPUTextureUsage,
    GPUShaderStage: (globalThis as Record<string, unknown>).GPUShaderStage,
    matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  }
  ;(globalThis as Record<string, unknown>).WebGL2RenderingContext = class {}
  ;(globalThis as Record<string, unknown>).GPUBufferUsage = { UNIFORM: 1, STORAGE: 2, VERTEX: 4, INDEX: 8, COPY_DST: 16, INDIRECT: 32 }
  ;(globalThis as Record<string, unknown>).GPUTextureUsage = { COPY_DST: 1, TEXTURE_BINDING: 2, RENDER_ATTACHMENT: 4 }
  ;(globalThis as Record<string, unknown>).GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  ;(globalThis as Record<string, unknown>).matchMedia = () => ({ matches: false })
  ;(globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} }
  ;(globalThis as Record<string, unknown>).document = { hidden: false, createElement: () => fakePreview }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      gpu: {
        getPreferredCanvasFormat: () => 'bgra8unorm',
        requestAdapter: async () => ({
          features: new Set(['rg11b10ufloat-renderable', 'indirect-first-instance']),
          limits: { maxStorageBufferBindingSize: 64 << 20 },
          requestDevice: async () => fakeDevice,
        }),
      },
    },
  })
  try {
    const Cls = gameRenderer({
      world: '', lens: '', reflection: false, localShadow: false, field: false, cutoutShadow: false,
      skinning: false, auxTexture: false, gbuffer: false, postScene: false, lights: false,
      lampShadow: false, temporal: false, giHalf: false, lampCull: false, cutoutSolid: false,
      splitSolid: false, tierVariants: false,
    })
    const renderer = new Cls(fakeGlCanvas, fakeHudCanvas) as unknown as {
      ready: Promise<void>
      studio: { drawU: Uint32Array; indirect: { groupU: Uint32Array } }
      render: (frame: unknown, w: number, h: number, dpr: number) => unknown[]
      dispose: () => void
    }
    await renderer.ready
    const draws = new ArrayBuffer(DRAW_BYTES * 4)
    const u = new Uint32Array(draws)
    // 0: mesh 1 (tag 0x0000, solid pass 0)
    u[0] = 1
    u[1] = 0
    u[2] = 0xffffffff
    // 1: mesh 2 (tag 0x80a5, translucent pass 1)
    u[20] = 2
    u[21] = DRAW_TRANSLUCENT
    u[22] = 0xffffffff
    // 2: mesh 3 (tag 0x1234, overlay pass 2)
    u[40] = 3
    u[41] = DRAW_OVERLAY
    u[42] = 0xffffffff
    // 3: indirect group 10 targeting mesh 4 (tag 0x00c3, solid pass 0)
    u[60] = 10
    u[61] = DRAW_INDIRECT_GROUP
    u[62] = 0xffffffff

    const instBuf = new ArrayBuffer(80)
    const instF = new Float32Array(instBuf)
    instF[0] = 1
    instF[4] = 1
    instF[9] = 1
    instF[14] = 1
    instF[19] = 1

    const verts = () => new Float32Array(27).buffer
    const idx = () => new Uint32Array([0, 1, 2]).buffer
    renderer.render(
      {
        meshOps: [
          { op: MESH_OP_UPLOAD, meshId: 1, texId: 0, flags: 0, vertices: verts(), indices: idx() },
          { op: MESH_OP_UPLOAD, meshId: 2, texId: 0, flags: (0x80a5 << MESH_SHADER_TAG_SHIFT) >>> 0, vertices: verts(), indices: idx() },
          { op: MESH_OP_UPLOAD, meshId: 3, texId: 0, flags: (0x1234 << MESH_SHADER_TAG_SHIFT) >>> 0, vertices: verts(), indices: idx() },
          { op: MESH_OP_UPLOAD, meshId: 4, texId: 0, flags: (0x00c3 << MESH_SHADER_TAG_SHIFT) >>> 0, vertices: verts(), indices: idx() },
          { op: MESH_OP_INSTANCES, groupId: 10, texId: 0, auxId: 0, targetMeshId: 4, flags: 0, instanceCount: 1, instances: instBuf },
        ],
        texOps: [],
        hudOps: [],
        draws,
        drawsCount: 4,
        scene: {
          viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
          cameraPos: [0, 0, 0] as [number, number, number],
          flags: 256,
          sunDir: [0, 1, 0] as [number, number, number],
          fogNear: 10,
          fogFar: 100,
          skyTop: 0xffffffff,
          skyHorizon: 0xffffffff,
          fogColor: 0xffffffff,
          sunColor: 0xffffffff,
          ambientColor: 0xffffffff,
          uniforms: new Uint8Array(64),
        },
      },
      320,
      180,
      1,
    )
    const byId = new Map<number, number>()
    for (let slot = 0; slot < 3; slot++) {
      byId.set(renderer.studio.drawU[slot * 24 + 20]!, renderer.studio.drawU[slot * 24 + 23]!)
    }
    assert.equal(byId.get(1), 0)
    assert.equal(byId.get(2), ((0x80a5 << 16) | 1) >>> 0)
    assert.equal(byId.get(3), ((0x1234 << 16) | 2) >>> 0)
    assert.equal(renderer.studio.indirect.groupU[3], (0x00c3 << 16) >>> 0)
    renderer.dispose()
  } finally {
    ;(globalThis as Record<string, unknown>).WebGL2RenderingContext = saved.WebGL2RenderingContext
    ;(globalThis as Record<string, unknown>).GPUBufferUsage = saved.GPUBufferUsage
    ;(globalThis as Record<string, unknown>).GPUTextureUsage = saved.GPUTextureUsage
    ;(globalThis as Record<string, unknown>).GPUShaderStage = saved.GPUShaderStage
    ;(globalThis as Record<string, unknown>).matchMedia = saved.matchMedia
    ;(globalThis as Record<string, unknown>).window = saved.window
    ;(globalThis as Record<string, unknown>).document = saved.document
    if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator)
    else Reflect.deleteProperty(globalThis, 'navigator')
  }
})

test('WebGL reads moving bones past custom uniforms and lights even without a WebGPU adapter or module', async () => {
  const { SandboxRenderer } = await import('../src/sandbox/renderer.ts')
  const old = Object.getOwnPropertyDescriptor(globalThis, 'WebGL2RenderingContext')
  Object.defineProperty(globalThis, 'WebGL2RenderingContext', { value: class {}, configurable: true })
  try {
    const canvas = { style: {}, getContext: () => ({}) } as unknown as HTMLCanvasElement
    const layout = gameShaders(pack(body, body, { skinning: true, uniformBytes: 8192, lights: true, lightsBytes: 60672 }))!
    class Probe extends SandboxRenderer {
      readBones(uniforms: Uint8Array) {
        return this.palette({ uniforms } as SceneData)
      }
    }
    const host = new Probe(canvas, canvas, layout)
    assert.equal(host.gpuInputFlags & INPUT_RENDERER_MASK, INPUT_WEBGL)
    assert.equal(new Probe(canvas, canvas).gpuInputFlags & INPUT_RENDERER_MASK, 0)
    const at = layout.uniformBytes! + layout.lightsBytes!
    const bytes = new Uint8Array(16 + at + 64)
    const tail = bytes.subarray(16)
    const bone = new Float32Array(bytes.buffer, 16 + at)
    for (const value of [0.25, -0.75]) {
      bone[12] = value
      assert.equal(host.readBones(tail)?.[12], value)
    }
    assert.equal(host.readBones(tail.subarray(0, at + 48)), undefined)
    assert.equal(new Probe(canvas, canvas).readBones(tail), undefined)
  } finally {
    if (old) Object.defineProperty(globalThis, 'WebGL2RenderingContext', old)
    else Reflect.deleteProperty(globalThis, 'WebGL2RenderingContext')
  }
})

test('WebGPU Studio handles zero-draw menu frames without WebGL2 fallback and syncs real fallbacks once', async () => {
  let submits = 0
  let glContextRequests = 0
  let hudClears = 0
  const fakeDevice = {
    features: new Set(['rg11b10ufloat-renderable']),
    lost: new Promise(() => {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
    destroy() {},
    createSampler: () => ({}),
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBuffer: ({ size }: { size: number }) => ({ size, destroy() {} }),
    createTexture: ({ size }: { size: [number, number] }) => ({
      width: size[0],
      height: size[1],
      createView: () => ({}),
      destroy() {},
    }),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => ({
        setPipeline() {},
        setBindGroup() {},
        setVertexBuffer() {},
        setIndexBuffer() {},
        setViewport() {},
        draw() {},
        drawIndexed() {},
        end() {},
      }),
      finish: () => ({}),
    }),
    queue: {
      writeBuffer() {},
      writeTexture() {},
      copyExternalImageToTexture() {},
      submit() { submits++ },
    },
  }
  const fakePreview = {
    width: 0,
    height: 0,
    dataset: {} as Record<string, string>,
    style: { cssText: '', display: '' },
    getContext: () => ({ configure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) }),
    remove() {},
  }
  const fakeGlCanvas = {
    width: 640,
    height: 360,
    style: { imageRendering: '' },
    getContext: () => {
      glContextRequests++
      return null
    },
    after() {},
  } as unknown as HTMLCanvasElement
  const fakeHudCanvas = {
    width: 640,
    height: 360,
    style: { display: '' },
    getContext: () => ({
      canvas: { width: 640, height: 360, style: { display: '' } },
      fillText() {},
      clearRect() { hudClears++ },
      setTransform() {},
      fillRect() {},
      drawImage() {},
    }),
  } as unknown as HTMLCanvasElement

  const saved = {
    WebGL2RenderingContext: (globalThis as Record<string, unknown>).WebGL2RenderingContext,
    GPUBufferUsage: (globalThis as Record<string, unknown>).GPUBufferUsage,
    GPUTextureUsage: (globalThis as Record<string, unknown>).GPUTextureUsage,
    GPUShaderStage: (globalThis as Record<string, unknown>).GPUShaderStage,
    matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  }
  ;(globalThis as Record<string, unknown>).WebGL2RenderingContext = class {}
  ;(globalThis as Record<string, unknown>).GPUBufferUsage = { UNIFORM: 1, STORAGE: 2, VERTEX: 4, INDEX: 8, COPY_DST: 16 }
  ;(globalThis as Record<string, unknown>).GPUTextureUsage = { COPY_DST: 1, TEXTURE_BINDING: 2, RENDER_ATTACHMENT: 4 }
  ;(globalThis as Record<string, unknown>).GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  ;(globalThis as Record<string, unknown>).matchMedia = () => ({ matches: false })
  ;(globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} }
  ;(globalThis as Record<string, unknown>).document = { hidden: false, createElement: () => fakePreview }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      gpu: {
        getPreferredCanvasFormat: () => 'bgra8unorm',
        requestAdapter: async () => ({
          features: new Set(['rg11b10ufloat-renderable']),
          limits: { maxStorageBufferBindingSize: 64 << 20 },
          requestDevice: async () => fakeDevice,
        }),
      },
    },
  })
  try {
    const Cls = gameRenderer({
      world: '', lens: '', reflection: false, localShadow: false, field: false, cutoutShadow: false,
      skinning: false, auxTexture: false, gbuffer: false, postScene: false, lights: false,
      lampShadow: false, temporal: false, giHalf: false, lampCull: false, cutoutSolid: false,
    })
    const renderer = new Cls(fakeGlCanvas, fakeHudCanvas) as unknown as {
      ready: Promise<void>
      untold: boolean
      studio: { render: (...args: unknown[]) => boolean }
      getStats: () => { backend: string; draws: number; width: number; height: number }
      uploadAssetBitmap: (slot: number, bitmap: { width: number; height: number; close: () => void }) => void
      render: (frame: unknown, w: number, h: number, dpr: number) => unknown[]
      dispose: () => void
    }
    await renderer.ready
    const base = {
      viewProj: new Float32Array(16),
      cameraPos: [0, 0, 0] as [number, number, number],
      flags: 256,
      sunDir: [0, 1, 0] as [number, number, number],
      fogNear: 10,
      fogFar: 100,
      skyTop: 0xff223344,
      skyHorizon: 0xff112233,
      fogColor: 0xffffffff,
      sunColor: 0xffffffff,
      ambientColor: 0xffffffff,
      uniforms: new Uint8Array(64),
    }
    const drawBuf = new ArrayBuffer(DRAW_BYTES)
    const du = new Uint32Array(drawBuf)
    du[0] = 1
    du[1] = 0
    du[2] = 0xffffffff
    du[3] = 0

    // Render one 3D frame with mesh + texture + bitmap so `kept` and `hudLayer` are populated.
    renderer.uploadAssetBitmap(17, { width: 64, height: 64, close() {} })
    renderer.render({
      meshOps: [{ op: MESH_OP_UPLOAD, meshId: 1, texId: 0, flags: 0, vertexCount: 3, indexCount: 3, vertices: new Float32Array(30).buffer, indices: new Uint32Array([0, 1, 2]).buffer }],
      texOps: [{ texId: 2, width: 2, height: 2, flags: 0, rgba: new Uint8Array(16).buffer }],
      hudOps: [{ op: 1, x: 0, y: 0, w: 640, h: 360, rgba: 0xff000000 }],
      draws: drawBuf.slice(0),
      drawsCount: 1,
      scene: base,
    }, 640, 360, 1)
    assert.equal(fakePreview.dataset.studio, 'on')
    assert.equal(glContextRequests, 0, 'WebGPU active path must not create WebGL2 context')

    // Transition to 0-draw opaque game menu: stays on WebGPU, clears once, skips idle GPU & HUD work.
    submits = 0
    hudClears = 0
    for (let i = 0; i < 5; i++) {
      renderer.render({
        meshOps: [],
        texOps: [],
        hudOps: [{ op: 1, x: 0, y: 0, w: 640, h: 360, rgba: 0xff000000 }],
        hudUnchanged: i > 0,
        draws: undefined,
        drawsCount: 0,
        scene: base,
      }, 640, 360, 1)
    }
    assert.equal(fakePreview.dataset.studio, 'on', '0-draw menu frame must keep WebGPU active')
    assert.equal(glContextRequests, 0, '0-draw menu frame must not fall back to WebGL2')
    assert.equal(submits, 1, 'consecutive identical 0-draw menu frames clear the swapchain once')
    assert.equal(hudClears, 0, 'unchanged menu HUD must not repaint every frame')
    assert.equal(renderer.getStats().backend, 'WebGPU')
    assert.equal(renderer.getStats().draws, 0)

    // When Studio genuinely declines consecutive frames, `plain()` must sync `kept` ONCE (not every frame).
    const proto = Object.getPrototypeOf(Object.getPrototypeOf(Object.getPrototypeOf(renderer)))
    const origSuperRender = proto.render
    const origSuperBitmap = proto.uploadAssetBitmap
    const origSuperDrawScene = proto.drawScene
    let plainMeshReplays = 0
    let plainBitmapReplays = 0
    proto.uploadAssetBitmap = () => { plainBitmapReplays++ }
    proto.drawScene = () => {}
    proto.render = function (frame: { meshOps: unknown[]; scene?: unknown; draws?: unknown; drawsCount?: number }) {
      plainMeshReplays += frame.meshOps.length
      if (frame.scene) this.drawScene(frame.scene, frame.draws, frame.drawsCount ?? 0)
      return []
    }
    try {
      let studioCalls = 0
      renderer.studio.render = () => {
        studioCalls++
        return false
      }
      for (let i = 0; i < 4; i++) {
        renderer.render({
          meshOps: [],
          texOps: [],
          hudOps: [],
          hudUnchanged: true,
          draws: drawBuf.slice(0),
          drawsCount: 1,
          scene: base,
        }, 640, 360, 1)
      }
      assert.equal(studioCalls, 4, 'fallback frame must not invoke studio.render twice via drawScene')
      assert.equal(plainMeshReplays, 1, 'kept meshes must sync to WebGL2 once across consecutive fallback frames')
      assert.equal(plainBitmapReplays, 1, 'kept bitmaps must sync to WebGL2 once across consecutive fallback frames')
      assert.equal(renderer.untold, false, 'WebGL2 remains synced while fallback frames carry no skipped uploads')
    } finally {
      proto.render = origSuperRender
      proto.uploadAssetBitmap = origSuperBitmap
      proto.drawScene = origSuperDrawScene
    }
    renderer.dispose()
  } finally {
    ;(globalThis as Record<string, unknown>).WebGL2RenderingContext = saved.WebGL2RenderingContext
    ;(globalThis as Record<string, unknown>).GPUBufferUsage = saved.GPUBufferUsage
    ;(globalThis as Record<string, unknown>).GPUTextureUsage = saved.GPUTextureUsage
    ;(globalThis as Record<string, unknown>).GPUShaderStage = saved.GPUShaderStage
    ;(globalThis as Record<string, unknown>).matchMedia = saved.matchMedia
    ;(globalThis as Record<string, unknown>).window = saved.window
    ;(globalThis as Record<string, unknown>).document = saved.document
    if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator)
    else Reflect.deleteProperty(globalThis, 'navigator')
  }
})
