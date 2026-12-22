// Fixed pass graph. Games supply WGSL and draw flags, never host code.
import { SandboxRenderer as Original } from '../renderer.ts'
import {
  DRAW_ALPHA_CUTOUT,
  MAX_DRAWS,
  MAX_GPU_LIGHTS,
  MAX_GPU_PALETTE,
  MAX_GPU_UNIFORMS,
  MESH_ALPHA_CUTOUT,
  MESH_SKINNED,
  SKINNED_VERTEX_BYTES,
  VERTEX_BYTES,
} from '../abi.ts'
import { RenderScale } from './scale.ts'

const hdr = 'rgba16float'
const depthFormat = 'depth24plus'
const format = 'rgba8unorm'
const INV255 = 1 / 255
const MAX_ELEMENTS = 8 * 1024 * 1024
const byKey = (a, b) => a.key - b.key
const colorTarget = (view, loadOp = 'clear') => ({
  view,
  loadOp,
  storeOp: 'store',
  clearValue: { r: 0, g: 0, b: 0, a: 1 },
})
const gbufTarget = (view) => ({
  view,
  loadOp: 'clear',
  storeOp: 'store',
  clearValue: { r: 0.5, g: 0.5, b: 1, a: 0 },
})
const zTarget = (view, depthStoreOp = 'store') => ({
  view,
  depthLoadOp: 'clear',
  depthClearValue: 1,
  depthStoreOp,
})
const makeItem = () => ({
  mesh: null,
  material: 0,
  aux: 0,
  id: 0,
  src: 0,
  k: 0,
  key: 0,
  mirrored: 0,
  pass: 0,
  boneBase: 0,
  shadowKind: 0,
  spot: false,
  skinned: false,
})

class Studio {
  constructor(device, canvas, shaders) {
    this.shaders = shaders
    this.device = device
    this.canvas = canvas
    this.ctx = canvas.getContext('webgpu')
    this.output = navigator.gpu.getPreferredCanvasFormat()
    this.hdrRgb = device.features.has('rg11b10ufloat-renderable') ? 'rg11b10ufloat' : hdr
    this.ctx.configure({ device, format: this.output, alphaMode: 'opaque' })
    this.meshes = new Map()
    this.meshBytes = this.imageBytes = 0
    this.assets = new Map()
    this.matPairs = new Map()
    this.smooth = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' })
    this.isoRepeat = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
    })
    this.repeat = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      maxAnisotropy: 4,
    })
    this.pcf = device.createSampler({ compare: 'less-equal', magFilter: 'linear', minFilter: 'linear' })
    this.sceneBuffer = this.buffer(80 + MAX_GPU_UNIFORMS, GPUBufferUsage.UNIFORM)
    this.drawCap = 1024
    this.drawBuffer = this.buffer(this.drawCap * 96, GPUBufferUsage.STORAGE)
    if (shaders.skinning) {
      const initPalette = new Float32Array(16)
      initPalette[0] = initPalette[5] = initPalette[10] = initPalette[15] = 1
      this.paletteBuffer = this.buffer(MAX_GPU_PALETTE, GPUBufferUsage.STORAGE)
      device.queue.writeBuffer(this.paletteBuffer, 0, initPalette.buffer, 0, 64)
    }
    if (shaders.lights) {
      this.lightsScratch = new Uint8Array(MAX_GPU_LIGHTS)
      this.lastLightsLen = 0
      this.lightsBuffer = this.buffer(MAX_GPU_LIGHTS, GPUBufferUsage.STORAGE, this.lightsScratch.buffer, MAX_GPU_LIGHTS)
    }
    const mobile = matchMedia('(pointer: coarse)').matches
    const shadowSize = mobile ? 1024 : 2048
    this.scale = RenderScale.forDisplay(mobile)
    this.shadow = this.texture(shadowSize, shadowSize, depthFormat)
    this.shadowView = this.shadow.createView()
    const localSize = shaders.localShadow ? shadowSize / 2 : 1
    this.lampShadow = this.texture(localSize, localSize, depthFormat)
    this.lampShadowView = this.lampShadow.createView()
    this.globals = new Float32Array(20 + MAX_GPU_UNIFORMS / 4)
    this.params = new Uint8Array(this.globals.buffer, 80)
    this.lastUniformLen = 0
    this.shadowClear = false
    this.spotClear = false
    this.mirrorClear = false
    this.draws = new ArrayBuffer(this.drawCap * 96)
    this.drawF = new Float32Array(this.draws)
    this.drawU = new Uint32Array(this.draws)
    // Reusable scratch pools to keep render() allocation-free.
    this.pool = Array.from({ length: this.drawCap }, makeItem)
    this.worldList = []
    this.fieldList = []
    this.skyList = []
    this.mirrorList = []
    this.mirrorSkyList = []
    this.mistList = []
    this.overlayList = []
    this.shadowList = []
    this.cutoutList = []
    this.spotList = []
    this.lastDraws = 0
    this.lastDrawCalls = 0
    this.build()
    const white = this.texture(1, 1, format)
    device.queue.writeTexture(
      { texture: white },
      new Uint8Array([255, 255, 255, 255]),
      {},
      { width: 1, height: 1 },
    )
    this.material(0, white)
  }
  texture(width, height, format, mipLevelCount = 1) {
    return this.device.createTexture({
      size: [width, height],
      format,
      mipLevelCount,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    })
  }
  buffer(size, flags, data, byteLen = size) {
    const b = this.device.createBuffer({ size, usage: flags | GPUBufferUsage.COPY_DST })
    if (data && byteLen > 0) this.device.queue.writeBuffer(b, 0, data, 0, byteLen)
    return b
  }
  group(pipeline, index, ...values) {
    const layout = pipeline.getBindGroupLayout(index)
    return this.device.createBindGroup({
      layout,
      entries: values.map((resource, binding) => ({ binding, resource })),
    })
  }
  groupExplicit(layout, entries) {
    return this.device.createBindGroup({
      layout,
      entries: entries.map(([binding, resource]) => ({ binding, resource })),
    })
  }
  build() {
    const d = this.device
    const { world, lens, skinning, auxTexture, gbuffer, postScene, lights } = this.shaders
    const module = d.createShaderModule({ code: world }),
      post = d.createShaderModule({ code: lens })
    const staticBuffers = [
      {
        arrayStride: VERTEX_BYTES,
        attributes: ['float32x3', 'float32x3', 'float32x2', 'unorm8x4'].map((format, shaderLocation) => ({
          shaderLocation,
          offset: [0, 12, 24, 32][shaderLocation],
          format,
        })),
      },
    ]
    const skinnedBuffers = [
      {
        arrayStride: SKINNED_VERTEX_BYTES,
        attributes: ['float32x3', 'float32x3', 'float32x2', 'unorm8x4', 'uint8x4', 'unorm8x4'].map(
          (format, shaderLocation) => ({
            shaderLocation,
            offset: [0, 12, 24, 32, 36, 40][shaderLocation],
            format,
          }),
        ),
      },
    ]
    const vertex = { module, buffers: staticBuffers, entryPoint: 'vertex' }
    const skinVertex = { module, buffers: skinnedBuffers, entryPoint: 'skinVertex' }
    const depthStencil = { format: depthFormat, depthCompare: 'less-equal', depthWriteEnabled: true }
    const sunDepth = { ...depthStencil, depthBias: 1, depthBiasSlopeScale: 1.55 }
    const spotDepth = { ...depthStencil, depthBias: 1, depthBiasSlopeScale: 1.4 }
    const vertexStage = GPUShaderStage.VERTEX,
      pixel = GPUShaderStage.FRAGMENT
    const groupLayout = (entries) =>
      d.createBindGroupLayout({
        entries: entries.map((item, idx) => ({ binding: item.binding ?? idx, visibility: pixel, ...item })),
      })
    this.materialLayout = groupLayout(
      auxTexture ? [{ texture: {} }, { sampler: {} }, { texture: {} }] : [{ texture: {} }, { sampler: {} }],
    )
    const sceneEntries = [
      { binding: 0, visibility: vertexStage | pixel, buffer: {} },
      { binding: 1, visibility: vertexStage, buffer: { type: 'read-only-storage' } },
    ]
    const skinSceneEntries = skinning
      ? [...sceneEntries, { binding: 7, visibility: vertexStage, buffer: { type: 'read-only-storage' } }]
      : sceneEntries
    this.shadowSceneLayout = groupLayout(sceneEntries)
    const shadowLayout = d.createPipelineLayout({ bindGroupLayouts: [this.shadowSceneLayout] })
    const cutoutLayout = d.createPipelineLayout({ bindGroupLayouts: [this.shadowSceneLayout, this.materialLayout] })
    this.depth = d.createRenderPipeline({
      layout: shadowLayout,
      vertex: { ...vertex, entryPoint: 'shadow' },
      depthStencil: sunDepth,
    })
    this.spot =
      this.shaders.localShadow &&
      d.createRenderPipeline({
        layout: shadowLayout,
        vertex: { ...vertex, entryPoint: 'localShadow' },
        depthStencil: spotDepth,
      })
    if (this.shaders.cutoutShadow) {
      this.cutout = d.createRenderPipeline({
        layout: cutoutLayout,
        vertex: { ...vertex, entryPoint: 'cutoutShadow' },
        fragment: { module, entryPoint: 'cutoutFragment', targets: [] },
        depthStencil: sunDepth,
      })
    }
    this.worldSceneLayout = groupLayout([
      ...sceneEntries,
      { binding: 2, texture: { sampleType: 'depth' } },
      { binding: 3, sampler: { type: 'comparison' } },
      { binding: 4, texture: {} },
      { binding: 5, texture: { sampleType: 'depth' } },
      { binding: 6, sampler: {} },
      ...(skinning ? [{ binding: 7, visibility: vertexStage, buffer: { type: 'read-only-storage' } }] : []),
      ...(lights ? [{ binding: 8, visibility: pixel, buffer: { type: 'read-only-storage' } }] : []),
    ])
    const layout = d.createPipelineLayout({ bindGroupLayouts: [this.worldSceneLayout, this.materialLayout] })
    const solidTargets = gbuffer ? [{ format: hdr }, { format }] : [{ format: hdr }]
    const blend = {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
      alpha: { srcFactor: 'zero', dstFactor: 'one' },
    }
    const gbufBlend = {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    }
    const mistTargets = gbuffer
      ? [{ format: hdr, blend }, { format, blend: gbufBlend }]
      : [{ format: hdr, blend }]
    this.solid = d.createRenderPipeline({
      layout,
      vertex,
      fragment: { module, entryPoint: 'fragment', targets: solidTargets },
      depthStencil,
    })
    this.field =
      this.shaders.field &&
      d.createRenderPipeline({
        layout,
        vertex: { module, entryPoint: 'fieldVertex' },
        fragment: { module, entryPoint: 'fieldFragment', targets: solidTargets },
        depthStencil,
      })
    this.mirrorSolid =
      this.shaders.reflection &&
      d.createRenderPipeline({
        layout,
        vertex,
        fragment: { module, entryPoint: 'mirrorFragment', targets: [{ format: this.hdrRgb }] },
        depthStencil,
      })
    this.skyPipe = d.createRenderPipeline({
      layout,
      vertex,
      fragment: { module, entryPoint: 'skyFragment', targets: solidTargets },
      depthStencil,
    })
    this.mirrorSkyPipe =
      !this.mirrorSolid || (this.hdrRgb === hdr && !gbuffer)
        ? this.skyPipe
        : d.createRenderPipeline({
            layout,
            vertex,
            fragment: { module, entryPoint: 'skyFragment', targets: [{ format: this.hdrRgb }] },
            depthStencil,
          })
    this.mist = d.createRenderPipeline({
      layout,
      vertex,
      depthStencil: { ...depthStencil, depthWriteEnabled: false },
      fragment: { module, entryPoint: 'mistFragment', targets: mistTargets },
    })
    if (skinning) {
      this.skinShadowSceneLayout = groupLayout(skinSceneEntries)
      const skinShadowLayout = d.createPipelineLayout({ bindGroupLayouts: [this.skinShadowSceneLayout] })
      const skinCutoutLayout = d.createPipelineLayout({
        bindGroupLayouts: [this.skinShadowSceneLayout, this.materialLayout],
      })
      this.skinDepth = d.createRenderPipeline({
        layout: skinShadowLayout,
        vertex: { ...skinVertex, entryPoint: 'skinShadow' },
        depthStencil: sunDepth,
      })
      this.skinSpot =
        this.shaders.localShadow &&
        d.createRenderPipeline({
          layout: skinShadowLayout,
          vertex: { ...skinVertex, entryPoint: 'skinLocalShadow' },
          depthStencil: spotDepth,
        })
      if (this.shaders.cutoutShadow) {
        this.skinCutout = d.createRenderPipeline({
          layout: skinCutoutLayout,
          vertex: { ...skinVertex, entryPoint: 'skinCutoutShadow' },
          fragment: { module, entryPoint: 'cutoutFragment', targets: [] },
          depthStencil: sunDepth,
        })
      }
      this.skinSolid = d.createRenderPipeline({
        layout,
        vertex: skinVertex,
        fragment: { module, entryPoint: 'fragment', targets: solidTargets },
        depthStencil,
      })
      this.skinMirror =
        this.shaders.reflection &&
        d.createRenderPipeline({
          layout,
          vertex: skinVertex,
          fragment: { module, entryPoint: 'mirrorFragment', targets: [{ format: this.hdrRgb }] },
          depthStencil,
        })
      this.skinMist = d.createRenderPipeline({
        layout,
        vertex: skinVertex,
        depthStencil: { ...depthStencil, depthWriteEnabled: false },
        fragment: { module, entryPoint: 'mistFragment', targets: mistTargets },
      })
    }
    this.bindShadowGroups()
    const fullscreen = (entryPoint, format) =>
      d.createRenderPipeline({
        layout: 'auto',
        vertex: { module: post, entryPoint: 'screen' },
        fragment: { module: post, entryPoint, targets: [{ format }] },
      })
    this.copy = fullscreen('copy', format)
    this.copyLight = fullscreen('copy', this.hdrRgb)
    this.tentLight = fullscreen('tent', this.hdrRgb)
    this.bright = fullscreen('bright', this.hdrRgb)
    if (postScene || gbuffer) {
      this.lensLayout = groupLayout([
        { binding: 0, texture: {} },
        { binding: 1, sampler: {} },
        { binding: 2, texture: {} },
        ...(postScene ? [{ binding: 3, buffer: {} }] : []),
        ...(gbuffer ? [{ binding: 4, texture: {} }, { binding: 5, texture: {} }] : []),
      ])
      const lensPipelineLayout = d.createPipelineLayout({ bindGroupLayouts: [this.lensLayout] })
      this.lens = d.createRenderPipeline({
        layout: lensPipelineLayout,
        vertex: { module: post, entryPoint: 'screen' },
        fragment: { module: post, entryPoint: 'lens', targets: [{ format: this.output }] },
      })
    } else {
      this.lensLayout = null
      this.lens = fullscreen('lens', this.output)
    }
  }
  bindShadowGroups() {
    this.depthGroup = this.groupExplicit(this.shadowSceneLayout, [
      [0, { buffer: this.sceneBuffer }],
      [1, { buffer: this.drawBuffer }],
    ])
    this.spotGroup = this.spot && this.depthGroup
    this.cutoutGroup = this.cutout && this.depthGroup
    if (this.shaders.skinning) {
      this.skinDepthGroup = this.groupExplicit(this.skinShadowSceneLayout, [
        [0, { buffer: this.sceneBuffer }],
        [1, { buffer: this.drawBuffer }],
        [7, { buffer: this.paletteBuffer }],
      ])
    }
  }
  bindWorldGroups(mirrorView) {
    const lighting = (view) =>
      this.groupExplicit(this.worldSceneLayout, [
        [0, { buffer: this.sceneBuffer }],
        [1, { buffer: this.drawBuffer }],
        [2, this.shadowView],
        [3, this.pcf],
        [4, view],
        [5, this.lampShadowView],
        [6, this.isoRepeat],
        ...(this.shaders.skinning ? [[7, { buffer: this.paletteBuffer }]] : []),
        ...(this.shaders.lights ? [[8, { buffer: this.lightsBuffer }]] : []),
      ])
    this.world = lighting(mirrorView)
    this.reflected = lighting(this.assets.get(0).view)
  }
  ensureDrawCapacity(needed) {
    if (needed <= this.drawCap) return
    let next = this.drawCap
    while (next < needed && next < MAX_DRAWS) next = Math.min(MAX_DRAWS, next * 2)
    this.drawCap = next
    this.drawBuffer.destroy()
    this.drawBuffer = this.buffer(next * 96, GPUBufferUsage.STORAGE)
    this.draws = new ArrayBuffer(next * 96)
    this.drawF = new Float32Array(this.draws)
    this.drawU = new Uint32Array(this.draws)
    while (this.pool.length < next) this.pool.push(makeItem())
    this.bindShadowGroups()
    if (this.mirrorFullView) this.bindWorldGroups(this.mirrorFullView)
  }
  material(id, tex, mips = tex.mipLevelCount || 1) {
    const old = this.assets.get(id)?.texture
    if (old) {
      this.imageBytes -= old.width * old.height * 4
      old.destroy()
    }
    this.imageBytes += tex.width * tex.height * 4
    if (this.imageBytes > 96 * 1024 * 1024) throw Error('Texture budget exceeded')
    const view = tex.createView()
    if (this.shaders.auxTexture) {
      this.matPairs.clear()
      const whiteView = id === 0 ? view : this.assets.get(0).view
      const group = this.groupExplicit(this.materialLayout, [
        [0, view],
        [1, this.repeat],
        [2, whiteView],
      ])
      this.assets.set(id, { texture: tex, view, group, mips })
    } else {
      const group = this.groupExplicit(this.materialLayout, [
        [0, view],
        [1, this.repeat],
      ])
      this.assets.set(id, { texture: tex, view, group, mips })
    }
  }
  materialGroup(albedoId, auxId, fallbackGroup) {
    if (!this.shaders.auxTexture || !auxId) return this.assets.get(albedoId)?.group ?? fallbackGroup
    const key = (albedoId << 8) | auxId
    let group = this.matPairs.get(key)
    if (group) return group
    const fallback = this.assets.get(0)
    const a = this.assets.get(albedoId) ?? fallback
    const b = this.assets.get(auxId) ?? fallback
    group = this.groupExplicit(this.materialLayout, [
      [0, a.view],
      [1, this.repeat],
      [2, b.view],
    ])
    this.matPairs.set(key, group)
    return group
  }
  image(slot, source, batchEncoder) {
    const { width: w, height: h } = source
    const wantsMip = !source.rgba || Boolean(source.flags & 4)
    const mips = wantsMip ? 1 + Math.floor(Math.log2(Math.max(w, h))) : 1
    const existing = this.assets.get(slot)
    let tex
    if (existing && existing.mips === mips && existing.texture.width === w && existing.texture.height === h) {
      tex = existing.texture
    } else {
      tex = this.texture(w, h, format, mips)
      this.material(slot, tex, mips)
    }
    if (source.rgba)
      this.device.queue.writeTexture({ texture: tex }, source.rgba, { bytesPerRow: 4 * w }, [w, h])
    else this.device.queue.copyExternalImageToTexture({ source }, { texture: tex }, [w, h])
    if (mips > 1) {
      if (batchEncoder) {
        batchEncoder.enc ??= this.device.createCommandEncoder()
        this.downsample(batchEncoder.enc, this.chain(tex, this.copy))
      } else {
        const encoder = this.device.createCommandEncoder()
        this.downsample(encoder, this.chain(tex, this.copy))
        this.device.queue.submit([encoder.finish()])
      }
    }
  }
  images(ops) {
    const batch = { enc: null }
    for (let i = 0; i < ops.length; i++) {
      const t = ops[i]
      this.image(t.texId, t, batch)
    }
    if (batch.enc) this.device.queue.submit([batch.enc.finish()])
  }
  mesh(m) {
    const old = this.meshes.get(m.meshId)
    if (m.op !== 1 || m.vertexCount === 0) {
      if (old) {
        this.meshBytes -= old.v.size + (old.i?.size ?? 0)
        old.v.destroy()
        old.i?.destroy()
        this.meshes.delete(m.meshId)
      }
      return
    }
    const stride = m.flags & MESH_SKINNED ? SKINNED_VERTEX_BYTES : VERTEX_BYTES
    const vLen = m.vertexCount * stride
    const iLen = m.indexCount * 4
    const count = m.indexCount || m.vertexCount
    if (old) {
      const vFit = old.v.size >= vLen && (old.v.size <= 65536 || old.v.size <= vLen * 4)
      const iFit =
        iLen === 0
          ? !old.i
          : Boolean(old.i && old.i.size >= iLen && (old.i.size <= 65536 || old.i.size <= iLen * 4))
      if (vFit && iFit) {
        this.device.queue.writeBuffer(old.v, 0, m.vertices, 0, vLen)
        if (iLen > 0) this.device.queue.writeBuffer(old.i, 0, m.indices, 0, iLen)
        old.material = m.texId
        old.count = count
        old.flags = m.flags
        return
      }
      const oldBytes = old.v.size + (old.i?.size ?? 0)
      let nextV = vFit ? old.v.size : vLen > old.v.size ? Math.min(Math.max(vLen, old.v.size * 2), vLen * 2) : vLen
      let nextI = iFit
        ? (old.i?.size ?? 0)
        : iLen === 0
          ? 0
          : old.i && iLen > old.i.size
            ? Math.min(Math.max(iLen, old.i.size * 2), iLen * 2)
            : iLen
      if (this.meshBytes - oldBytes + nextV + nextI > 96 * 1024 * 1024) {
        nextV = vFit ? old.v.size : vLen
        nextI = iFit ? (old.i?.size ?? 0) : iLen
      }
      const totalBytes = this.meshBytes - oldBytes + nextV + nextI
      if (totalBytes > 96 * 1024 * 1024) throw Error('Geometry budget exceeded')
      if (!vFit) {
        old.v.destroy()
        old.v = this.buffer(nextV, GPUBufferUsage.VERTEX, m.vertices, vLen)
      } else {
        this.device.queue.writeBuffer(old.v, 0, m.vertices, 0, vLen)
      }
      if (!iFit) {
        old.i?.destroy()
        old.i = iLen ? this.buffer(nextI, GPUBufferUsage.INDEX, m.indices, iLen) : null
      } else if (iLen > 0) {
        this.device.queue.writeBuffer(old.i, 0, m.indices, 0, iLen)
      }
      this.meshBytes = totalBytes
      old.material = m.texId
      old.count = count
      old.flags = m.flags
      return
    }
    if (this.meshBytes + vLen + iLen > 96 * 1024 * 1024) throw Error('Geometry budget exceeded')
    this.meshBytes += vLen + iLen
    const v = this.buffer(vLen, GPUBufferUsage.VERTEX, m.vertices, vLen)
    const i = iLen ? this.buffer(iLen, GPUBufferUsage.INDEX, m.indices, iLen) : null
    this.meshes.set(m.meshId, { v, i, material: m.texId, count, flags: m.flags })
  }
  chain(tex, pipeline) {
    const slices = Array.from({ length: tex.mipLevelCount }, (_, baseMipLevel) =>
      tex.createView({ baseMipLevel, mipLevelCount: 1 }),
    )
    return slices.slice(1).map((out, i) => [pipeline, out, this.group(pipeline, 0, slices[i], this.smooth)])
  }
  downsample(encoder, steps) {
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]
      this.screen(encoder, s[0], s[1], s[2])
    }
  }
  screen(encoder, pipeline, view, group) {
    const pass = encoder.beginRenderPass({ colorAttachments: [colorTarget(view)] })
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, group)
    pass.draw(3)
    pass.end()
  }
  resize(w, h) {
    if (w === this.w && h === this.h) return
    this.w = this.canvas.width = w
    this.h = this.canvas.height = h
    for (const tex of this.targets || []) tex.destroy()
    const halfW = Math.max(1, w >> 1),
      halfH = Math.max(1, h >> 1)
    const mirW = this.mirrorSolid ? Math.max(1, w >> 2) : 1,
      mirH = this.mirrorSolid ? Math.max(1, h >> 2) : 1
    const mips = Math.min(6, 1 + Math.floor(Math.log2(Math.max(halfW, halfH))))
    const mirMips = Math.min(4, 1 + Math.floor(Math.log2(Math.max(mirW, mirH))))
    const color = this.texture(w, h, hdr),
      z = this.texture(w, h, depthFormat)
    const mirror = this.texture(mirW, mirH, this.hdrRgb, mirMips),
      mirrorZ = this.texture(mirW, mirH, depthFormat)
    const glow = this.texture(halfW, halfH, this.hdrRgb, mips)
    const targets = [color, z, mirror, mirrorZ, glow]
    this.color = color.createView()
    this.z = z.createView()
    this.mirror = mirror.createView({ mipLevelCount: 1 })
    this.mirrorZ = mirrorZ.createView()
    this.glow = glow.createView({ mipLevelCount: 1 })
    let radianceFull = null
    if (this.shaders.gbuffer) {
      const radMips = Math.min(4, 1 + Math.floor(Math.log2(Math.max(halfW, halfH))))
      const gbuf = this.texture(w, h, format)
      const radiance = this.texture(halfW, halfH, this.hdrRgb, radMips)
      targets.push(gbuf, radiance)
      this.gbuf = gbuf.createView()
      this.radianceMip0 = radiance.createView({ mipLevelCount: 1 })
      radianceFull = radiance.createView()
      this.radianceSteps = this.chain(radiance, this.tentLight)
      this.radianceGroup = this.group(this.tentLight, 0, this.color, this.smooth)
    } else {
      this.gbuf = null
      this.radianceMip0 = null
      this.radianceSteps = null
      this.radianceGroup = null
    }
    this.targets = targets
    this.reflSteps = this.chain(mirror, this.copyLight)
    this.blurSteps = this.chain(glow, this.tentLight)
    this.lightGroup = this.group(this.bright, 0, this.color, this.smooth)
    const glowFull = glow.createView()
    if (this.lensLayout) {
      this.finalGroup = this.groupExplicit(this.lensLayout, [
        [0, this.color],
        [1, this.smooth],
        [2, glowFull],
        ...(this.shaders.postScene ? [[3, { buffer: this.sceneBuffer }]] : []),
        ...(this.shaders.gbuffer ? [[4, this.gbuf], [5, radianceFull]] : []),
      ])
    } else {
      this.finalGroup = this.group(this.lens, 0, this.color, this.smooth, glowFull)
    }
    this.mirrorFullView = mirror.createView()
    this.bindWorldGroups(this.mirrorFullView)
    this.mirrorClear = false
  }
  batch(pass, pipeline, group, items, textured, fallbackGroup, skinPipeline = null, skinGroup = group) {
    const n = items.length
    if (!n) return
    const isField = pipeline === this.field
    let activePipe = null,
      activeGroup = null,
      lastMatKey = -1,
      lastMesh = null
    for (let i = 0; i < n; ) {
      const first = items[i]
      const { mesh, material, aux, k, skinned } = first
      const pipe = skinned && skinPipeline ? skinPipeline : pipeline
      const grp = skinned && skinPipeline ? skinGroup : group
      const matKey = (material << 8) | aux
      let end = i + 1
      if (isField) {
        while (end < n && (!textured || ((items[end].material << 8) | items[end].aux) === matKey) && items[end].k === k + (end - i))
          end++
        if (pipe !== activePipe) {
          pass.setPipeline(pipe)
          activePipe = pipe
        }
        if (grp !== activeGroup) {
          pass.setBindGroup(0, grp)
          activeGroup = grp
        }
        if (textured && lastMatKey !== matKey) {
          pass.setBindGroup(1, this.materialGroup(material, aux, fallbackGroup))
          lastMatKey = matKey
        }
        pass.draw(3, end - i, 0, k)
        this.lastDrawCalls++
        i = end
        continue
      }
      while (
        end < n &&
        items[end].mesh === mesh &&
        items[end].skinned === skinned &&
        (!textured || ((items[end].material << 8) | items[end].aux) === matKey) &&
        items[end].k === k + (end - i)
      ) {
        end++
      }
      if (pipe !== activePipe) {
        pass.setPipeline(pipe)
        activePipe = pipe
      }
      if (grp !== activeGroup) {
        pass.setBindGroup(0, grp)
        activeGroup = grp
      }
      if (textured && lastMatKey !== matKey) {
        pass.setBindGroup(1, this.materialGroup(material, aux, fallbackGroup))
        lastMatKey = matKey
      }
      if (mesh !== lastMesh) {
        pass.setVertexBuffer(0, mesh.v)
        if (mesh.i) pass.setIndexBuffer(mesh.i, 'uint32')
        lastMesh = mesh
      }
      if (mesh.i) pass.drawIndexed(mesh.count, end - i, 0, 0, k)
      else pass.draw(mesh.count, end - i, 0, k)
      this.lastDrawCalls++
      i = end
    }
  }
  render(scene, buffer, count, w, h) {
    if (!scene.uniforms || !count || count > MAX_DRAWS) return false
    this.ensureDrawCapacity(count)
    const u = new Uint32Array(buffer, 0, count * 20),
      f = new Float32Array(buffer, 0, count * 20)
    const world = this.worldList,
      fields = this.fieldList,
      sky = this.skyList,
      mirror = this.mirrorList,
      mirrorSky = this.mirrorSkyList,
      mist = this.mistList,
      overlays = this.overlayList,
      shadows = this.shadowList,
      cutouts = this.cutoutList,
      spotShadows = this.spotList
    world.length =
      fields.length =
      sky.length =
      mirror.length =
      mirrorSky.length =
      mist.length =
      overlays.length =
      shadows.length =
      cutouts.length =
      spotShadows.length =
        0
    const pool = this.pool
    let elements = 0
    let worldUnsorted = false,
      mirrorUnsorted = false
    for (let k = 0; k < count; k++) {
      const index = k * 20,
        id = u[index],
        mesh = this.meshes.get(id)
      if (!mesh) continue
      const flags = u[index + 1]
      if (flags & 1024) continue
      const skinned = (mesh.flags & MESH_SKINNED) !== 0
      if (skinned && !this.shaders.skinning) return false
      elements += mesh.count * (1 + ((flags >>> 12) & 1) + ((flags >>> 13) & 1))
      if (elements > MAX_ELEMENTS) return false
      const mirrored = flags & 512
      if (mirrored && !this.mirrorSolid) return false
      const overlay = flags & 8,
        alpha = !(flags & 2048) && (flags & 1 || mesh.flags & 2)
      const pass = overlay ? 2 : alpha ? 1 : 0
      const rawTex = u[index + 3]
      const material = (rawTex & 0xffff) || mesh.material
      const aux = this.shaders.auxTexture ? (rawTex >>> 16) & 0xffff : 0
      const shadowKind =
        flags & 4096
          ? this.cutout && (flags & DRAW_ALPHA_CUTOUT || mesh.flags & MESH_ALPHA_CUTOUT)
            ? 2
            : 1
          : 0
      const shadowOrder = shadowKind === 1 ? 0 : shadowKind === 2 ? 1 : 2
      // Keep identical (skinned, material, aux, meshId) draws contiguous, with
      // solid shadow casters first and cutout casters second for instanced shadow passes.
      const key =
        (skinned ? 1 : 0) * 0x400000000 +
        ((material << 8) | aux) * 0x4000 +
        id * 4 +
        shadowOrder
      const item = pool[k]
      item.mesh = mesh
      item.material = material
      item.aux = aux
      item.id = id
      item.src = k
      item.k = k
      item.key = key
      item.mirrored = mirrored ? 1 : 0
      item.pass = pass
      item.boneBase = skinned ? (flags >>> 16) & 0xffff : 0
      item.shadowKind = shadowKind
      item.spot = (flags & 8192) !== 0
      item.skinned = skinned
      if (overlay) overlays.push(item)
      else if (alpha) mist.push(item)
      else if (mirrored) {
        if (flags & 256) mirrorSky.push(item)
        else {
          if (mirror.length && mirror[mirror.length - 1].key > key) mirrorUnsorted = true
          mirror.push(item)
        }
      } else if (flags & 256) sky.push(item)
      else if (flags & 16384) {
        if (!this.field || fields.length >= 8) return false
        fields.push(item)
      } else {
        if (world.length && world[world.length - 1].key > key) worldUnsorted = true
        world.push(item)
      }
    }
    if (worldUnsorted) world.sort(byKey)
    if (mirrorUnsorted) mirror.sort(byKey)

    // Pack draw instances in sorted pass order so identical (material, mesh) draws
    // occupy contiguous instance indices and coalesce into single GPU instanced calls.
    const drawF = this.drawF,
      drawU = this.drawU
    let slot = 0
    const packList = (list) => {
      for (let i = 0; i < list.length; i++) {
        const item = list[i]
        const index = item.src * 20
        const dst = slot * 24
        for (let m = 0; m < 16; m++) drawF[dst + m] = f[index + 4 + m]
        const tint = u[index + 2]
        drawF[dst + 16] = (tint & 255) * INV255
        drawF[dst + 17] = ((tint >>> 8) & 255) * INV255
        drawF[dst + 18] = ((tint >>> 16) & 255) * INV255
        drawF[dst + 19] = ((tint >>> 24) & 255) * INV255
        drawU[dst + 20] = item.id
        drawU[dst + 21] = item.material
        drawU[dst + 22] = item.mirrored | (item.boneBase << 1)
        drawU[dst + 23] = item.pass
        item.k = slot++
        if (item.shadowKind === 1) shadows.push(item)
        else if (item.shadowKind === 2) cutouts.push(item)
        if (item.spot) spotShadows.push(item)
      }
    }
    packList(world)
    packList(mirror)
    packList(fields)
    packList(sky)
    packList(mirrorSky)
    packList(mist)
    packList(overlays)

    this.resize(...this.scale.update(performance.now(), w, h))
    this.globals.set(scene.viewProj)
    this.globals.set(scene.cameraPos, 16)
    this.globals[19] = this.w
    const totalLen = scene.uniforms.byteLength
    const uLen = Math.min(totalLen, MAX_GPU_UNIFORMS)
    const prevLen = this.lastUniformLen
    this.params.set(scene.uniforms.subarray(0, uLen))
    if (uLen < prevLen) this.params.fill(0, uLen, prevLen)
    this.lastUniformLen = uLen
    this.device.queue.writeBuffer(this.sceneBuffer, 0, this.globals.buffer, 0, 80 + Math.max(uLen, prevLen))
    if (this.lightsBuffer) {
      const lLen = totalLen > MAX_GPU_UNIFORMS ? Math.min(totalLen - MAX_GPU_UNIFORMS, MAX_GPU_LIGHTS) : 0
      const prevLights = this.lastLightsLen
      if (lLen > 0 || prevLights > 0) {
        if (lLen > 0) this.lightsScratch.set(scene.uniforms.subarray(MAX_GPU_UNIFORMS, MAX_GPU_UNIFORMS + lLen))
        if (lLen < prevLights) this.lightsScratch.fill(0, lLen, prevLights)
        const writeLights = Math.min(MAX_GPU_LIGHTS, (Math.max(lLen, prevLights) + 3) & ~3)
        this.lastLightsLen = lLen
        this.device.queue.writeBuffer(this.lightsBuffer, 0, this.lightsScratch.buffer, 0, writeLights)
      }
    }
    const paletteOffset = MAX_GPU_UNIFORMS + (this.lightsBuffer ? MAX_GPU_LIGHTS : 0)
    if (this.paletteBuffer && totalLen > paletteOffset) {
      const pLen = Math.min(totalLen - paletteOffset, MAX_GPU_PALETTE)
      this.device.queue.writeBuffer(
        this.paletteBuffer,
        0,
        scene.uniforms.buffer,
        scene.uniforms.byteOffset + paletteOffset,
        pLen,
      )
    }
    if (slot > 0) this.device.queue.writeBuffer(this.drawBuffer, 0, this.draws, 0, slot * 96)
    this.lastDraws = slot
    this.lastDrawCalls = 0
    const encoder = this.device.createCommandEncoder()
    const fallbackGroup = this.assets.get(0).group
    if (shadows.length || cutouts.length || !this.shadowClear) {
      const pass = encoder.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: zTarget(this.shadowView, 'store'),
      })
      this.batch(pass, this.depth, this.depthGroup, shadows, false, fallbackGroup, this.skinDepth, this.skinDepthGroup)
      if (cutouts.length)
        this.batch(
          pass,
          this.cutout,
          this.cutoutGroup,
          cutouts,
          true,
          fallbackGroup,
          this.skinCutout,
          this.skinDepthGroup,
        )
      pass.end()
      this.shadowClear = shadows.length === 0 && cutouts.length === 0
    }
    if (this.spot && (spotShadows.length || !this.spotClear)) {
      const pass = encoder.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: zTarget(this.lampShadowView, 'store'),
      })
      this.batch(pass, this.spot, this.spotGroup, spotShadows, false, fallbackGroup, this.skinSpot, this.skinDepthGroup)
      pass.end()
      this.spotClear = spotShadows.length === 0
    }
    if (this.mirrorSolid) {
      const hasMirror = mirror.length > 0 || mirrorSky.length > 0
      if (hasMirror || !this.mirrorClear) {
        const pass = encoder.beginRenderPass({
          colorAttachments: [colorTarget(this.mirror)],
          depthStencilAttachment: zTarget(this.mirrorZ, 'discard'),
        })
        this.batch(pass, this.mirrorSolid, this.reflected, mirror, true, fallbackGroup, this.skinMirror, this.reflected)
        this.batch(pass, this.mirrorSkyPipe, this.reflected, mirrorSky, true, fallbackGroup)
        pass.end()
        this.downsample(encoder, this.reflSteps)
        this.mirrorClear = !hasMirror
      }
    }
    const pass = encoder.beginRenderPass({
      colorAttachments: this.shaders.gbuffer
        ? [colorTarget(this.color), gbufTarget(this.gbuf)]
        : [colorTarget(this.color)],
      depthStencilAttachment: zTarget(this.z, 'discard'),
    })
    // Reserve [0, 0.02] depth for the first-person overlay so it stays in the same
    // render pass without flushing and reloading full-resolution HDR color.
    pass.setViewport(0, 0, this.w, this.h, 0.02, 1)
    this.batch(pass, this.solid, this.world, world, true, fallbackGroup, this.skinSolid, this.world)
    this.batch(pass, this.field, this.world, fields, true, fallbackGroup)
    this.batch(pass, this.skyPipe, this.world, sky, true, fallbackGroup)
    this.batch(pass, this.mist, this.world, mist, true, fallbackGroup, this.skinMist, this.world)
    if (overlays.length) {
      pass.setViewport(0, 0, this.w, this.h, 0, 0.02)
      this.batch(pass, this.solid, this.world, overlays, true, fallbackGroup, this.skinSolid, this.world)
    }
    pass.end()
    this.screen(encoder, this.bright, this.glow, this.lightGroup)
    this.downsample(encoder, this.blurSteps)
    if (this.shaders.gbuffer) {
      this.screen(encoder, this.tentLight, this.radianceMip0, this.radianceGroup)
      this.downsample(encoder, this.radianceSteps)
    }
    this.screen(encoder, this.lens, this.ctx.getCurrentTexture().createView(), this.finalGroup)
    this.device.queue.submit([encoder.finish()])
    return true
  }
}

export function gameRenderer(shaders) {
  return class extends GameRenderer {
    constructor(canvas, hud) { super(canvas, hud, shaders) }
  }
}

class GameRenderer extends Original {
  constructor(canvas, hud, shaders) {
    super(canvas, hud)
    this.preview = document.createElement('canvas')
    this.preview.dataset.studio = 'waiting'
    this.preview.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;display:none;pointer-events:none'
    canvas.after(this.preview)
    this.enabled = true
    this.toggle = (e) => {
      if (e.key === 'F8' && !e.repeat) this.enabled = !this.enabled
    }
    window.addEventListener('keydown', this.toggle)
    this.ready = this.initGpu(shaders).catch((e) => this.fail(e))
  }
  getStats() {
    if (this.studio && this.enabled && this.preview.dataset.studio === 'on') {
      return {
        backend: 'WebGPU',
        width: this.studio.w || 0,
        height: this.studio.h || 0,
        draws: this.studio.lastDraws,
        drawCalls: this.studio.lastDrawCalls,
        renderScale: this.studio.scale.currentScale,
      }
    }
    return super.getStats()
  }
  fail(e) {
    if (this.closed || this.preview.dataset.studio === 'fallback') return
    console.warn('Game WebGPU unavailable', e?.message || e)
    this.preview.style.display = 'none'
    this.preview.dataset.studio = 'fallback'
    this.enabled = false
    this.studio = undefined
    this.device?.destroy()
  }
  async initGpu(shaders) {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter) return this.fail('No WebGPU adapter')
    const requiredFeatures = adapter.features.has('rg11b10ufloat-renderable') ? ['rg11b10ufloat-renderable'] : []
    const device = (this.device = await adapter.requestDevice({ requiredFeatures }))
    if (this.closed) {
      device.destroy()
      return
    }
    device.onuncapturederror = (e) => this.fail(e.error)
    device.lost.then(() => {
      if (!this.closed) this.fail('Device lost')
    })
    device.pushErrorScope('validation')
    const studio = new Studio(device, this.preview, shaders)
    const error = await device.popErrorScope()
    if (error) throw error
    if (this.closed || this.preview.dataset.studio === 'fallback') return
    this.studio = studio
    this.preview.dataset.studio = 'ready'
  }
  async loadAssetTexture(slot, bytes, mime) {
    await Promise.all([this.ready, super.loadAssetTexture(slot, bytes, mime)])
    if (this.studio) {
      try {
        this.studio.image(slot, this.textures.get(slot).canvas)
      } catch (e) {
        this.fail(e)
      }
    }
  }
  render(frame, ...args) {
    if (this.studio) {
      if (!frame.scene?.uniforms) this.preview.style.display = 'none'
      try {
        for (const m of frame.meshOps) this.studio.mesh(m)
        if (frame.texOps.length) this.studio.images(frame.texOps)
      } catch (e) {
        this.fail(e)
      }
    }
    return super.render(frame, ...args)
  }
  drawScene(scene, buf, count) {
    let show = false
    if (this.studio && this.enabled) {
      try {
        show = this.studio.render(scene, buf, count, this.glCanvas.width, this.glCanvas.height)
      } catch (e) {
        this.fail(e)
      }
    }
    if (!show || document.hidden) this.studio?.scale.pause()
    this.preview.style.display = show ? 'block' : 'none'
    if (this.studio) this.preview.dataset.studio = show ? 'on' : 'off'
    if (!show) super.drawScene(scene, buf, count)
  }
  dispose() {
    window.removeEventListener('keydown', this.toggle)
    this.closed = true
    this.device?.destroy()
    this.preview.remove()
    super.dispose()
  }
}
