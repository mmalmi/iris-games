// Fixed player code, lazy-loaded only for the reviewed Wolfenberg build.
// Reuse the stock renderer for the HUD, WebGL fallback and other chapters.
import { SandboxRenderer as Original } from '../renderer.ts'
import fixtures from './lights.json'
import world from './world.wgsl?raw'
import lens from './lens.wgsl?raw'
import { RenderScale } from './scale.ts'

const rgba = (n) => [0, 8, 16, 24].map((shift) => ((n >>> shift) & 255) / 255)
const hdr = 'rgba16float'
const depthFormat = 'depth24plus'
const format = 'rgba8unorm'
const colorTarget = (view, loadOp = 'clear') => ({
  view,
  loadOp,
  storeOp: 'store',
  clearValue: { r: 0, g: 0, b: 0, a: 1 },
})
const zTarget = (view) => ({ view, depthLoadOp: 'clear', depthClearValue: 1, depthStoreOp: 'store' })

class Studio {
  constructor(device, canvas) {
    this.device = device
    this.canvas = canvas
    this.ctx = canvas.getContext('webgpu')
    this.output = navigator.gpu.getPreferredCanvasFormat()
    this.ctx.configure({ device, format: this.output, alphaMode: 'opaque' })
    this.meshes = new Map()
    this.assets = new Map()
    this.smooth = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' })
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
    this.lampShadow = this.texture(shadowSize / 2, shadowSize / 2, depthFormat)
    this.globals = new Float32Array(120)
    this.draws = new ArrayBuffer(512 * 96)
    this.drawF = new Float32Array(this.draws)
    this.drawU = new Uint32Array(this.draws)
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
    const fragment = { module, entryPoint: 'fragment', targets: [{ format: hdr }] }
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
        ]),
        group([{ texture: {} }, { sampler: {} }]),
      ],
    })
    this.solid = d.createRenderPipeline({ layout, vertex, fragment, depthStencil })
    const blend = {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
      alpha: { srcFactor: 'zero', dstFactor: 'one' },
    }
    this.mist = d.createRenderPipeline({
      layout,
      vertex,
      depthStencil: { ...depthStencil, depthWriteEnabled: false },
      fragment: { ...fragment, targets: [{ format: hdr, blend }] },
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
    this.copyLight = fullscreen('copy', hdr)
    this.bright = fullscreen('bright', hdr)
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
    for (const args of steps) this.screen(encoder, ...args)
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
    const mips = Math.min(6, 1 + Math.floor(Math.log2(Math.max(halfW, halfH))))
    const color = this.texture(w, h, hdr),
      z = this.texture(w, h, depthFormat)
    const mirror = this.texture(halfW, halfH, hdr, mips),
      mirrorZ = this.texture(halfW, halfH, depthFormat)
    const glow = this.texture(halfW, halfH, hdr, mips)
    this.targets = [color, z, mirror, mirrorZ, glow]
    this.color = color.createView()
    this.z = z.createView()
    this.mirror = mirror.createView({ mipLevelCount: 1 })
    this.mirrorZ = mirrorZ.createView()
    this.glow = glow.createView({ mipLevelCount: 1 })
    this.reflSteps = this.chain(mirror, this.copyLight)
    this.blurSteps = this.chain(glow, this.copyLight)
    this.lightGroup = this.group(this.bright, 0, this.color, this.smooth)
    this.finalGroup = this.group(this.lens, 0, this.color, this.smooth, glow.createView())
    const lighting = (view) =>
      this.group(
        this.solid,
        0,
        { buffer: this.sceneBuffer },
        { buffer: this.drawBuffer },
        this.shadow.createView(),
        this.pcf,
        view,
        this.lampShadow.createView(),
      )
    this.world = lighting(mirror.createView())
    this.reflected = lighting(this.assets.get(0).texture.createView())
  }
  light(scene, yard, strength) {
    const [x, y, z] = scene.cameraPos,
      values = this.globals
    values.fill(0)
    values.set(scene.viewProj)
    values.set([x, y, z, this.w], 16)
    values.set([Math.round(x / 4) * 4, Math.round(y / 4) * 4, 0, this.w / this.h], 20)
    const lights = fixtures[+yard]
      .map(([a, b, c, color, kind]) => ({
        a,
        b,
        c,
        color,
        kind,
        dist: (a - x) ** 2 + (b - y) ** 2 + (c - z) ** 2,
      }))
      .sort((a, b) => a.dist - b.dist)
    for (let i = 0; i < Math.min(12, lights.length); ++i) {
      const { a, b, c, color, kind } = lights[i]
      const power = (kind === 0 ? 46500 : kind === 3 ? 30000 : 64000) * strength
      const [blue, green, red] = rgba(color)
      values.set([a, b, c, kind === 0 ? 265 : 370], 24 + 4 * i)
      values.set([power * red * red, power * green * green, power * blue * blue, kind], 72 + 4 * i)
    }
    this.device.queue.writeBuffer(this.sceneBuffer, 0, values)
  }
  render(scene, buffer, count, w, h) {
    if (!count || count > 512) return false
    const u = new Uint32Array(buffer),
      f = new Float32Array(buffer)
    let street = false,
      yard = false,
      mirrored = false,
      strength = 1
    const world = [],
      mirror = [],
      mist = [],
      gun = [],
      shadows = []
    for (let k = 0; k < count; k++) {
      const index = k * 20,
        id = u[index],
        mesh = this.meshes.get(id)
      if (!mesh) continue
      // The freight paving grid in rain.h has 240 × 270 quads. It is
      // available before the optional chapter decorations have arrived.
      if (id === 119) {
        street = true
        yard = mesh.count === 240 * 270 * 6
      }
      if (id === 9) strength = (u[index + 2] & 255) / 255
      if (id === 115) continue
      if (id === 1 && f[index + 14] < 0) mirrored = true
      // Stock WebGL sees the mirrored world through a translucent floor.
      // Here the opaque paving shader samples a separate reflection target.
      const overlay = u[index + 1] & 8,
        alpha = id !== 119 && (u[index + 1] & 1 || mesh.flags & 2)
      if (alpha || overlay) mirrored = false
      const pass = overlay ? 2 : alpha ? 1 : 0
      const material = u[index + 3] || mesh.material
      this.drawF.set(f.subarray(index + 4, index + 20), k * 24)
      this.drawF.set(rgba(u[index + 2]), k * 24 + 16)
      this.drawU.set([id, material, +mirrored, pass], k * 24 + 20)
      const item = { mesh, material, k }
      ;(overlay ? gun : alpha ? mist : mirrored ? mirror : world).push(item)
      if (!overlay && !mirrored && !alpha && id !== 119 && id !== 7 && id !== 9) shadows.push(item)
    }
    if (!street) return false
    this.resize(...this.scale.update(performance.now(), w, h))
    this.light(scene, yard, strength)
    this.device.queue.writeBuffer(this.drawBuffer, 0, this.draws, 0, count * 96)
    const encoder = this.device.createCommandEncoder()
    const batch = (pass, pipeline, group, items) => {
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, group)
      let last = -1
      for (const { mesh, material, k } of items) {
        if (pipeline !== this.depth && pipeline !== this.spot && last !== material) {
          pass.setBindGroup(1, (this.assets.get(material) ?? this.assets.get(0)).group)
          last = material
        }
        pass.setVertexBuffer(0, mesh.v)
        if (mesh.i) {
          pass.setIndexBuffer(mesh.i, 'uint32')
          pass.drawIndexed(mesh.count, 1, 0, 0, k)
        } else pass.draw(mesh.count, 1, 0, k)
      }
    }
    let pass = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: zTarget(this.shadow.createView()),
    })
    batch(pass, this.depth, this.depthGroup, shadows)
    pass.end()
    pass = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: zTarget(this.lampShadow.createView()),
    })
    batch(pass, this.spot, this.spotGroup, shadows)
    pass.end()
    pass = encoder.beginRenderPass({
      colorAttachments: [colorTarget(this.mirror)],
      depthStencilAttachment: zTarget(this.mirrorZ),
    })
    batch(pass, this.solid, this.reflected, mirror)
    pass.end()
    this.downsample(encoder, this.reflSteps)
    pass = encoder.beginRenderPass({
      colorAttachments: [colorTarget(this.color)],
      depthStencilAttachment: zTarget(this.z),
    })
    batch(pass, this.solid, this.world, world)
    batch(pass, this.mist, this.world, mist)
    pass.end()
    if (gun.length) {
      pass = encoder.beginRenderPass({
        colorAttachments: [colorTarget(this.color, 'load')],
        depthStencilAttachment: zTarget(this.z),
      })
      batch(pass, this.solid, this.world, gun)
      pass.end()
    }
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
    const device = (this.device = await adapter.requestDevice())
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
