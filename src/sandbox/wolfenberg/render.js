// Fixed player code, lazy-loaded only for the reviewed Wolfenberg build.
// Reuse the stock renderer for the HUD, WebGL fallback and other chapters.
import { SandboxRenderer as Original } from '../renderer.ts'
import fixtures from './lights.json'
import world from './world.wgsl?raw'
import lens from './lens.wgsl?raw'
import { RenderScale } from './scale.ts'

const hdr = 'rgba16float'
const depthFormat = 'depth24plus'
const format = 'rgba8unorm'
const INV255 = 1 / 255
const byKey = (a, b) => a.key - b.key
const colorTarget = (view, loadOp = 'clear') => ({
  view,
  loadOp,
  storeOp: 'store',
  clearValue: { r: 0, g: 0, b: 0, a: 1 },
})
const zTarget = (view, depthStoreOp = 'store') => ({
  view,
  depthLoadOp: 'clear',
  depthClearValue: 1,
  depthStoreOp,
})

class Studio {
  constructor(device, canvas) {
    this.device = device
    this.canvas = canvas
    this.ctx = canvas.getContext('webgpu')
    this.output = navigator.gpu.getPreferredCanvasFormat()
    this.hdrRgb = device.features.has('rg11b10ufloat-renderable') ? 'rg11b10ufloat' : hdr
    this.ctx.configure({ device, format: this.output, alphaMode: 'opaque' })
    this.meshes = new Map()
    this.assets = new Map()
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
    this.sceneBuffer = this.buffer(120 * 4, GPUBufferUsage.UNIFORM)
    this.drawBuffer = this.buffer(512 * 96, GPUBufferUsage.STORAGE)
    const mobile = matchMedia('(pointer: coarse)').matches
    const shadowSize = mobile ? 1024 : 2048
    this.scale = new RenderScale(mobile ? 900000 : 2073600)
    this.shadow = this.texture(shadowSize, shadowSize, depthFormat)
    this.shadowView = this.shadow.createView()
    this.lampShadow = this.texture(shadowSize / 2, shadowSize / 2, depthFormat)
    this.lampShadowView = this.lampShadow.createView()
    this.globals = new Float32Array(120)
    this.draws = new ArrayBuffer(512 * 96)
    this.drawF = new Float32Array(this.draws)
    this.drawU = new Uint32Array(this.draws)
    // Reusable scratch pools to keep render() allocation-free.
    this.pool = Array.from({ length: 512 }, () => ({ mesh: null, material: 0, id: 0, k: 0, key: 0 }))
    this.worldList = []
    this.groundList = []
    this.skyList = []
    this.mirrorList = []
    this.mirrorSkyList = []
    this.mistList = []
    this.gunList = []
    this.shadowList = []
    this.spotList = []
    this.lightDist = new Float32Array(12)
    this.lightIdx = new Int32Array(12)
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
  buffer(size, flags, data) {
    const b = this.device.createBuffer({ size, usage: flags | GPUBufferUsage.COPY_DST })
    if (data) this.device.queue.writeBuffer(b, 0, data)
    return b
  }
  group(pipeline, index, ...values) {
    const layout = pipeline.getBindGroupLayout(index)
    return this.device.createBindGroup({
      layout,
      entries: values.map((resource, binding) => ({ binding, resource })),
    })
  }
  build() {
    const d = this.device
    const module = d.createShaderModule({ code: world }),
      post = d.createShaderModule({ code: lens })
    const buffers = [
      {
        arrayStride: 36,
        attributes: ['float32x3', 'float32x3', 'float32x2', 'unorm8x4'].map((format, shaderLocation) => ({
          shaderLocation,
          offset: [0, 12, 24, 32][shaderLocation],
          format,
        })),
      },
    ]
    const vertex = { module, buffers, entryPoint: 'vertex' }
    const depthStencil = { format: depthFormat, depthCompare: 'less-equal', depthWriteEnabled: true }
    this.depth = d.createRenderPipeline({
      layout: 'auto',
      vertex: { ...vertex, entryPoint: 'shadow' },
      depthStencil: { ...depthStencil, depthBias: 1, depthBiasSlopeScale: 1.55 },
    })
    this.spot = d.createRenderPipeline({
      layout: 'auto',
      vertex: { ...vertex, entryPoint: 'localShadow' },
      depthStencil: { ...depthStencil, depthBias: 1, depthBiasSlopeScale: 1.4 },
    })
    const vertexStage = GPUShaderStage.VERTEX,
      pixel = GPUShaderStage.FRAGMENT
    const group = (entries) =>
      d.createBindGroupLayout({
        entries: entries.map((item, binding) => ({ binding, visibility: pixel, ...item })),
      })
    const layout = d.createPipelineLayout({
      bindGroupLayouts: [
        group([
          { visibility: vertexStage | pixel, buffer: {} },
          { visibility: vertexStage, buffer: { type: 'read-only-storage' } },
          { texture: { sampleType: 'depth' } },
          { sampler: { type: 'comparison' } },
          { texture: {} },
          { texture: { sampleType: 'depth' } },
          { sampler: {} },
        ]),
        group([{ texture: {} }, { sampler: {} }]),
      ],
    })
    this.solid = d.createRenderPipeline({
      layout,
      vertex,
      fragment: { module, entryPoint: 'fragment', targets: [{ format: hdr }] },
      depthStencil,
    })
    this.mirrorSolid = d.createRenderPipeline({
      layout,
      vertex,
      fragment: { module, entryPoint: 'mirrorFragment', targets: [{ format: this.hdrRgb }] },
      depthStencil,
    })
    this.skyPipe = d.createRenderPipeline({
      layout,
      vertex,
      fragment: { module, entryPoint: 'skyFragment', targets: [{ format: hdr }] },
      depthStencil,
    })
    this.mirrorSkyPipe =
      this.hdrRgb === hdr
        ? this.skyPipe
        : d.createRenderPipeline({
            layout,
            vertex,
            fragment: { module, entryPoint: 'skyFragment', targets: [{ format: this.hdrRgb }] },
            depthStencil,
          })
    const blend = {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
      alpha: { srcFactor: 'zero', dstFactor: 'one' },
    }
    this.mist = d.createRenderPipeline({
      layout,
      vertex,
      depthStencil: { ...depthStencil, depthWriteEnabled: false },
      fragment: { module, entryPoint: 'mistFragment', targets: [{ format: hdr, blend }] },
    })
    this.depthGroup = this.group(this.depth, 0, { buffer: this.sceneBuffer }, { buffer: this.drawBuffer })
    this.spotGroup = this.group(this.spot, 0, { buffer: this.sceneBuffer }, { buffer: this.drawBuffer })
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
    this.lens = fullscreen('lens', this.output)
  }
  material(id, tex) {
    this.assets.get(id)?.texture.destroy()
    this.assets.set(id, { texture: tex, group: this.group(this.solid, 1, tex.createView(), this.repeat) })
  }
  image(slot, source) {
    const { width: w, height: h } = source
    const tex = this.texture(w, h, format, 1 + Math.floor(Math.log2(Math.max(w, h))))
    if (source.rgba)
      this.device.queue.writeTexture({ texture: tex }, source.rgba, { bytesPerRow: 4 * w }, [w, h])
    else this.device.queue.copyExternalImageToTexture({ source }, { texture: tex }, [w, h])
    const encoder = this.device.createCommandEncoder()
    this.downsample(encoder, this.chain(tex, this.copy))
    this.device.queue.submit([encoder.finish()])
    this.material(slot, tex)
  }
  mesh(m) {
    const old = this.meshes.get(m.meshId)
    old?.v.destroy()
    old?.i?.destroy()
    this.meshes.delete(m.meshId)
    if (m.op !== 1) return
    const v = this.buffer(m.vertexCount * 36, GPUBufferUsage.VERTEX, m.vertices)
    const i = m.indexCount ? this.buffer(m.indexCount * 4, GPUBufferUsage.INDEX, m.indices) : null
    this.meshes.set(m.meshId, { v, i, material: m.texId, count: m.indexCount || m.vertexCount, flags: m.flags })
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
    // Ground reflections always sample lod >= 1.08 (rough >= 0.18, lod = rough * 6),
    // so quarter-resolution avoids rendering an unsampled mip 0 while matching blur.
    const mirW = Math.max(1, w >> 2),
      mirH = Math.max(1, h >> 2)
    const mips = Math.min(6, 1 + Math.floor(Math.log2(Math.max(halfW, halfH))))
    const mirMips = Math.min(4, 1 + Math.floor(Math.log2(Math.max(mirW, mirH))))
    const color = this.texture(w, h, hdr),
      z = this.texture(w, h, depthFormat)
    const mirror = this.texture(mirW, mirH, this.hdrRgb, mirMips),
      mirrorZ = this.texture(mirW, mirH, depthFormat)
    const glow = this.texture(halfW, halfH, this.hdrRgb, mips)
    this.targets = [color, z, mirror, mirrorZ, glow]
    this.color = color.createView()
    this.z = z.createView()
    this.mirror = mirror.createView({ mipLevelCount: 1 })
    this.mirrorZ = mirrorZ.createView()
    this.glow = glow.createView({ mipLevelCount: 1 })
    this.reflSteps = this.chain(mirror, this.copyLight)
    this.blurSteps = this.chain(glow, this.tentLight)
    this.lightGroup = this.group(this.bright, 0, this.color, this.smooth)
    this.finalGroup = this.group(this.lens, 0, this.color, this.smooth, glow.createView())
    const lighting = (view) =>
      this.group(
        this.solid,
        0,
        { buffer: this.sceneBuffer },
        { buffer: this.drawBuffer },
        this.shadowView,
        this.pcf,
        view,
        this.lampShadowView,
        this.isoRepeat,
      )
    this.world = lighting(mirror.createView())
    this.reflected = lighting(this.assets.get(0).texture.createView())
  }
  light(scene, yard, strength) {
    const [x, y, z] = scene.cameraPos,
      values = this.globals
    values.fill(0)
    values.set(scene.viewProj)
    values[16] = x
    values[17] = y
    values[18] = z
    values[19] = this.w
    const fx = Math.round(x / 4) * 4,
      fy = Math.round(y / 4) * 4
    values[20] = fx
    values[21] = fy
    values[23] = this.w / this.h
    const list = fixtures[+yard]
    const bestD = this.lightDist,
      bestI = this.lightIdx
    let n = 0
    for (let i = 0; i < list.length; ++i) {
      const f = list[i]
      const dx = f[0] - x,
        dy = f[1] - y,
        dz = f[2] - z
      const d = dx * dx + dy * dy + dz * dz
      if (n < 12) {
        let j = n++
        while (j > 0 && d < bestD[j - 1]) {
          bestD[j] = bestD[j - 1]
          bestI[j] = bestI[j - 1]
          j--
        }
        bestD[j] = d
        bestI[j] = i
      } else if (d < bestD[11]) {
        let j = 11
        while (j > 0 && d < bestD[j - 1]) {
          bestD[j] = bestD[j - 1]
          bestI[j] = bestI[j - 1]
          j--
        }
        bestD[j] = d
        bestI[j] = i
      }
    }
    for (let i = 0; i < n; ++i) {
      const f = list[bestI[i]]
      const a = f[0],
        b = f[1],
        c = f[2],
        color = f[3],
        kind = f[4]
      const power = (kind === 0 ? 32900 : kind === 3 ? 17700 : 39500) * strength
      const blue = (color & 255) * INV255,
        green = ((color >>> 8) & 255) * INV255,
        red = ((color >>> 16) & 255) * INV255
      const r = kind === 0 ? 265 : 370
      const lo = 24 + 4 * i,
        po = 72 + 4 * i
      values[lo] = a
      values[lo + 1] = b
      values[lo + 2] = c
      values[lo + 3] = 1 / (r * r)
      values[po] = power * red * red
      values[po + 1] = power * green * green
      values[po + 2] = power * blue * blue
      values[po + 3] = kind
    }
    this.device.queue.writeBuffer(this.sceneBuffer, 0, values)
    return n > 0 ? list[bestI[0]] : null
  }
  render(scene, buffer, count, w, h) {
    if (!count || count > 512) return false
    const u = new Uint32Array(buffer, 0, count * 20),
      f = new Float32Array(buffer, 0, count * 20)
    let street = false,
      yard = false,
      mirrored = false,
      strength = 1
    const world = this.worldList,
      ground = this.groundList,
      sky = this.skyList,
      mirror = this.mirrorList,
      mirrorSky = this.mirrorSkyList,
      mist = this.mistList,
      gun = this.gunList,
      shadows = this.shadowList,
      spotShadows = this.spotList
    world.length =
      ground.length =
      sky.length =
      mirror.length =
      mirrorSky.length =
      mist.length =
      gun.length =
      shadows.length =
      spotShadows.length =
        0
    const drawF = this.drawF,
      drawU = this.drawU,
      pool = this.pool
    for (let k = 0; k < count; k++) {
      const index = k * 20,
        id = u[index],
        mesh = this.meshes.get(id)
      if (!mesh) continue
      // Accept both the 240×270 and optimized 120×135 freight paving grids.
      if (id === 119) {
        street = true
        yard = mesh.count === 240 * 270 * 6 || mesh.count === 120 * 135 * 6
      }
      if (id === 9) strength = (u[index + 2] & 255) * INV255
      if (id === 115) continue
      if (id === 1 && f[index + 14] < 0) mirrored = true
      // Stock WebGL sees the mirrored world through a translucent floor.
      // Here the opaque paving shader samples a separate reflection target.
      const flags = u[index + 1]
      const overlay = flags & 8,
        alpha = id !== 119 && (flags & 1 || mesh.flags & 2)
      if (alpha || overlay) mirrored = false
      const pass = overlay ? 2 : alpha ? 1 : 0
      const material = u[index + 3] || mesh.material
      const dst = k * 24
      for (let m = 0; m < 16; m++) drawF[dst + m] = f[index + 4 + m]
      const tint = u[index + 2]
      drawF[dst + 16] = (tint & 255) * INV255
      drawF[dst + 17] = ((tint >>> 8) & 255) * INV255
      drawF[dst + 18] = ((tint >>> 16) & 255) * INV255
      drawF[dst + 19] = ((tint >>> 24) & 255) * INV255
      drawU[dst + 20] = id
      drawU[dst + 21] = material
      drawU[dst + 22] = mirrored ? 1 : 0
      drawU[dst + 23] = pass
      const item = pool[k]
      item.mesh = mesh
      item.material = material
      item.id = id
      item.k = k
      item.key = (material << 12) | id
      if (overlay) gun.push(item)
      else if (alpha) mist.push(item)
      else if (mirrored) (id === 7 ? mirrorSky : mirror).push(item)
      else if (id === 7) sky.push(item)
      else if (id === 119) ground.push(item)
      else {
        world.push(item)
        if (id !== 9) shadows.push(item)
      }
    }
    if (!street) return false
    this.resize(...this.scale.update(performance.now(), w, h))
    const lamp0 = this.light(scene, yard, strength)
    // Cull distant instanced shadow casters outside the moon or lamp shadow frustum.
    const fx = this.globals[20],
      fy = this.globals[21]
    const lx = lamp0 ? lamp0[0] : 0,
      ly = lamp0 ? lamp0[1] : 0
    let sWrite = 0
    for (let i = 0; i < shadows.length; i++) {
      const item = shadows[i],
        id = item.id
      if (id === 1 || id === 32 || id === 121 || id === 122) {
        shadows[sWrite++] = item
        spotShadows.push(item)
        continue
      }
      const off = item.k * 24,
        px = drawF[off + 12],
        py = drawF[off + 13]
      const mdx = px - fx,
        mdy = py - fy
      if (mdx * mdx + mdy * mdy <= 1300 * 1300) shadows[sWrite++] = item
      const ldx = px - lx,
        ldy = py - ly
      const lim = id === 30 || id === 31 ? 580 : 440
      if (ldx * ldx + ldy * ldy <= lim * lim) spotShadows.push(item)
    }
    shadows.length = sWrite
    world.sort(byKey)
    mirror.sort(byKey)
    shadows.sort(byKey)
    spotShadows.sort(byKey)
    this.device.queue.writeBuffer(this.drawBuffer, 0, this.draws, 0, count * 96)
    const encoder = this.device.createCommandEncoder()
    const assets = this.assets,
      fallbackGroup = assets.get(0).group
    const batch = (pass, pipeline, group, items, textured) => {
      if (!items.length) return
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, group)
      let lastMat = -1,
        lastMesh = null
      for (let i = 0; i < items.length; i++) {
        const { mesh, material, k } = items[i]
        if (textured && lastMat !== material) {
          pass.setBindGroup(1, (assets.get(material)?.group) ?? fallbackGroup)
          lastMat = material
        }
        if (mesh !== lastMesh) {
          pass.setVertexBuffer(0, mesh.v)
          if (mesh.i) pass.setIndexBuffer(mesh.i, 'uint32')
          lastMesh = mesh
        }
        if (mesh.i) pass.drawIndexed(mesh.count, 1, 0, 0, k)
        else pass.draw(mesh.count, 1, 0, k)
      }
    }
    let pass = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: zTarget(this.shadowView, 'store'),
    })
    batch(pass, this.depth, this.depthGroup, shadows, false)
    pass.end()
    pass = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: zTarget(this.lampShadowView, 'store'),
    })
    batch(pass, this.spot, this.spotGroup, spotShadows, false)
    pass.end()
    pass = encoder.beginRenderPass({
      colorAttachments: [colorTarget(this.mirror)],
      depthStencilAttachment: zTarget(this.mirrorZ, 'discard'),
    })
    batch(pass, this.mirrorSolid, this.reflected, mirror, true)
    batch(pass, this.mirrorSkyPipe, this.reflected, mirrorSky, true)
    pass.end()
    this.downsample(encoder, this.reflSteps)
    pass = encoder.beginRenderPass({
      colorAttachments: [colorTarget(this.color)],
      depthStencilAttachment: zTarget(this.z, 'discard'),
    })
    // Reserve [0, 0.02] depth for the first-person overlay so it stays in the same
    // render pass without flushing and reloading full-resolution HDR color.
    pass.setViewport(0, 0, this.w, this.h, 0.02, 1)
    batch(pass, this.solid, this.world, world, true)
    batch(pass, this.solid, this.world, ground, true)
    batch(pass, this.skyPipe, this.world, sky, true)
    batch(pass, this.mist, this.world, mist, true)
    if (gun.length) {
      pass.setViewport(0, 0, this.w, this.h, 0, 0.02)
      batch(pass, this.solid, this.world, gun, true)
    }
    pass.end()
    this.screen(encoder, this.bright, this.glow, this.lightGroup)
    this.downsample(encoder, this.blurSteps)
    this.screen(encoder, this.lens, this.ctx.getCurrentTexture().createView(), this.finalGroup)
    this.device.queue.submit([encoder.finish()])
    return true
  }
}

export class WolfenbergRenderer extends Original {
  constructor(canvas, hud) {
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
    this.ready = this.initGpu().catch((e) => this.fail(e))
  }
  fail(e) {
    if (this.closed || this.preview.dataset.studio === 'fallback') return
    console.warn('Lighting preview unavailable', e?.message || e)
    this.preview.style.display = 'none'
    this.preview.dataset.studio = 'fallback'
    this.enabled = false
    this.studio = undefined
    this.device?.destroy()
  }
  async initGpu() {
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
    const studio = new Studio(device, this.preview)
    const error = await device.popErrorScope()
    if (error) throw error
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
      try {
        for (const m of frame.meshOps) this.studio.mesh(m)
        for (const t of frame.texOps) this.studio.image(t.texId, t)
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
