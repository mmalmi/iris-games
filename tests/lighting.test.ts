import assert from 'node:assert/strict'
import test from 'node:test'
import { gameShaders } from '../src/sandbox/lighting.ts'
import {
  DRAW_BYTES,
  MESH_OP_UPLOAD,
  MESH_SKINNED,
  SCENE_GPU,
  SCENE_GPU_PALETTE,
  SKINNED_VERTEX_BYTES,
  TEX_MIPMAP,
  VERTEX_BYTES,
  readScene,
} from '../src/sandbox/abi.ts'
import { RenderScale } from '../src/sandbox/gpu/scale.ts'
import { gameRenderer } from '../src/sandbox/gpu/render.js'

const body = 'fn light() { for(var i=0u;i<8u;i++){let x=i;} }'
function pack(world = body, lens = body, cutoutShadow?: boolean) {
  function leb(n: number): number[] {
    return n < 128 ? [n] : [(n & 127) | 128, ...leb(n >>> 7)]
  }
  const bytes = Buffer.from(JSON.stringify({ world, lens, reflection: true, cutoutShadow }))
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
  assert.equal(gameShaders(pack(body, body, true))?.cutoutShadow, true)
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

test('desktop restores native resolution on fast displays and sheds pixels under pressure', () => {
  const scale = RenderScale.forDisplay(false)
  let time = 1
  const run = (w: number, h: number, dt = 16, frames = 1) => {
    let size: number[] = []
    for (let i = 0; i < frames; i++) size = scale.update(time += dt, w, h)
    return size
  }
  assert.deepEqual(run(1920, 1080), [1920, 1080])
  assert.deepEqual(run(2560, 1440), [2560, 1440])
  assert.deepEqual(run(3840, 2160), [2560, 1440])
  assert.deepEqual(run(3840, 2160, 16, 510), [3200, 1800])
  assert.deepEqual(run(3840, 2160, 16, 510), [3840, 2160])
  assert.deepEqual(run(3840, 2160, 32, 136), [2560, 1440])
  assert.deepEqual(run(3840, 2160, 32, 260), [1229, 691])
  // A slow docked preview must not leave the full-size view blurry.
  assert.deepEqual(run(400, 225, 50, 100), [256, 144])
  assert.deepEqual(run(2560, 1440), [2560, 1440])
  assert.deepEqual(run(5120, 2880, 16, 1200), [3840, 2160])
})

test('coarse-pointer screens retain the existing budget even at sustained high frame rates', () => {
  const scale = RenderScale.forDisplay(true)
  for (let i = 1; i < 1300; i++) assert.deepEqual(scale.update(i * 16, 2000, 1250), [1200, 750])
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
    createEncoder: 0,
    submit: 0,
    passes: 0,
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
    createBindGroup: () => ({}),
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
            draw() {},
            drawIndexed(count: number, instances: number, _fi: number, _bv: number, firstInstance: number) {
              if (stage === 'shadow' || stage === 'cutoutShadow') shadowDraws.push([stage, firstInstance, instances, textured])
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
    getContext: () => fakeGl, after() {},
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
    })
    const renderer = new Cls(fakeGlCanvas, fakeHudCanvas)
    await renderer.ready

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
    assert.deepEqual(stats.drawIndexedCalls, [{ count: 18, instances: 4, firstInstance: 0 }], 'contiguous instances coalesce')
    assert.ok(rec0.length >= 4, 'draws, uniforms, vertex and index buffers are recycled')

    // Frame 1: update mesh 1 with smaller size + update non-mipmapped tex 3 -> zero new GPUBuffers/GPUTextures and fewer passes (empty shadow/spot/mirror skipped).
    const passesFrame0 = stats.passes
    stats.passes = 0
    stats.drawIndexedCalls.length = 0
    const buf1Before = stats.createBuffer
    const destroy1Before = stats.destroyBuffer
    const tex1Before = stats.createTexture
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
          { texId: 3, width: 32, height: 16, flags: 0, rgba: new ArrayBuffer(32 * 16 * 4) },
        ],
        hudOps: [],
        audioCues: [],
      },
      640, 360, 1,
    )
    assert.equal(stats.createBuffer, buf1Before, 'dynamic mesh update reuses existing GPUBuffers')
    assert.equal(stats.destroyBuffer, destroy1Before, 'dynamic mesh update destroys no GPUBuffers')
    assert.equal(stats.createTexture, tex1Before, 'non-mipmapped texture update reuses existing GPUTexture')
    assert.equal(stats.createEncoder - enc1Before, 1, 'non-mipmapped texture update creates no extra command encoder')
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
        skinning: true, auxTexture: true,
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
      skinRenderer.dispose()
    } finally {
      fakeDevice.createCommandEncoder = origCreatePass
      fakeDevice.queue.writeBuffer = origWriteBuf
    }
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
