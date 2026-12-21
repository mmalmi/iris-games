// Fixed pass graph. Games supply WGSL and draw flags, never host code.
import { SandboxRenderer as Original } from '../renderer.ts'
import { DRAW_ALPHA_CUTOUT, MESH_ALPHA_CUTOUT } from '../abi.ts'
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
    this.sceneBuffer = this.buffer(80 + 4096, GPUBufferUsage.UNIFORM)
    this.drawBuffer = this.buffer(1024 * 96, GPUBufferUsage.STORAGE)
    const mobile = matchMedia('(pointer: coarse)').matches
    const shadowSize = mobile ? 1024 : 2048
    this.scale = RenderScale.forDisplay(mobile)
    this.shadow = this.texture(shadowSize, shadowSize, depthFormat)
    this.shadowView = this.shadow.createView()
    const localSize = shaders.localShadow ? shadowSize / 2 : 1
    this.lampShadow = this.texture(localSize, localSize, depthFormat)
    this.lampShadowView = this.lampShadow.createView()
    this.globals = new Float32Array(20 + 1024)
    this.params = new Uint8Array(this.globals.buffer, 80)
    this.lastUniformLen = 0
    this.shadowClear = false
    this.spotClear = false
    this.mirrorClear = false
    this.draws = new ArrayBuffer(1024 * 96)
    this.drawF = new Float32Array(this.draws)
    this.drawU = new Uint32Array(this.draws)
    // Reusable scratch pools to keep render() allocation-free.
    this.pool = Array.from({ length: 1024 }, () => ({ mesh: null, material: 0, id: 0, k: 0, key: 0 }))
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
  build() {
    const d = this.device
    const { world, lens } = this.shaders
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
    const sunDepth = { ...depthStencil, depthBias: 1, depthBiasSlopeScale: 1.55 }
    this.depth = d.createRenderPipeline({
      layout: 'auto',
      vertex: { ...vertex, entryPoint: 'shadow' },
      depthStencil: sunDepth,
    })
    this.spot = this.shaders.localShadow && d.createRenderPipeline({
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
    const material = group([{ texture: {} }, { sampler: {} }])
    const scene = [
      { visibility: vertexStage | pixel, buffer: {} },
      { visibility: vertexStage, buffer: { type: 'read-only-storage' } },
    ]
    // The depth attachment cannot be sampled in this pass. Bind just
    // scene, instances and the same material used by the color pass.
    if (this.shaders.cutoutShadow) {
      this.cutout = d.createRenderPipeline({
        layout: d.createPipelineLayout({ bindGroupLayouts: [group(scene), material] }),
        vertex: { ...vertex, entryPoint: 'cutoutShadow' },
        fragment: { module, entryPoint: 'cutoutFragment', targets: [] },
        depthStencil: sunDepth,
      })
      this.cutoutGroup = this.group(this.cutout, 0, { buffer: this.sceneBuffer }, { buffer: this.drawBuffer })
    }
    const layout = d.createPipelineLayout({
      bindGroupLayouts: [
        group([
          ...scene,
          { texture: { sampleType: 'depth' } },
          { sampler: { type: 'comparison' } },
          { texture: {} },
          { texture: { sampleType: 'depth' } },
          { sampler: {} },
        ]),
        material,
      ],
    })
    this.solid = d.createRenderPipeline({
      layout,
      vertex,
      fragment: { module, entryPoint: 'fragment', targets: [{ format: hdr }] },
      depthStencil,
    })
    this.field = this.shaders.field && d.createRenderPipeline({
      layout,
      vertex: { module, entryPoint: 'fieldVertex' },
      fragment: { module, entryPoint: 'fieldFragment', targets: [{ format: hdr }] },
      depthStencil,
    })
    this.mirrorSolid = this.shaders.reflection && d.createRenderPipeline({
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
      !this.mirrorSolid || this.hdrRgb === hdr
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
    this.spotGroup = this.spot && this.group(this.spot, 0, { buffer: this.sceneBuffer }, { buffer: this.drawBuffer })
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
  material(id, tex, mips = tex.mipLevelCount || 1) {
    const old = this.assets.get(id)?.texture
    if (old) {
      this.imageBytes -= old.width * old.height * 4
      old.destroy()
    }
    this.imageBytes += tex.width * tex.height * 4
    if (this.imageBytes > 96 * 1024 * 1024) throw Error('Texture budget exceeded')
    this.assets.set(id, { texture: tex, group: this.group(this.solid, 1, tex.createView(), this.repeat), mips })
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
    const vLen = m.vertexCount * 36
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
    this.mirrorClear = false
  }
  batch(pass, pipeline, group, items, textured, fallbackGroup) {
    const n = items.length
    if (!n) return
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, group)
    const assets = this.assets
    const isField = pipeline === this.field
    let lastMat = -1,
      lastMesh = null
    for (let i = 0; i < n; ) {
      const first = items[i]
      const { mesh, material, k } = first
      let end = i + 1
      if (isField) {
        while (end < n && (!textured || items[end].material === material) && items[end].k === k + (end - i)) end++
        if (textured && lastMat !== material) {
          pass.setBindGroup(1, assets.get(material)?.group ?? fallbackGroup)
          lastMat = material
        }
        pass.draw(3, end - i, 0, k)
        i = end
        continue
      }
      while (
        end < n &&
        items[end].mesh === mesh &&
        (!textured || items[end].material === material) &&
        items[end].k === k + (end - i)
      ) {
        end++
      }
      if (textured && lastMat !== material) {
        pass.setBindGroup(1, assets.get(material)?.group ?? fallbackGroup)
        lastMat = material
      }
      if (mesh !== lastMesh) {
        pass.setVertexBuffer(0, mesh.v)
        if (mesh.i) pass.setIndexBuffer(mesh.i, 'uint32')
        lastMesh = mesh
      }
      if (mesh.i) pass.drawIndexed(mesh.count, end - i, 0, 0, k)
      else pass.draw(mesh.count, end - i, 0, k)
      i = end
    }
  }
  render(scene, buffer, count, w, h) {
    if (!scene.uniforms || !count || count > this.pool.length) return false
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
    const drawF = this.drawF,
      drawU = this.drawU,
      pool = this.pool
    let elements = 0
    let worldUnsorted = false,
      mirrorUnsorted = false,
      shadowUnsorted = false,
      spotUnsorted = false
    for (let k = 0; k < count; k++) {
      const index = k * 20,
        id = u[index],
        mesh = this.meshes.get(id)
      if (!mesh) continue
      const flags = u[index + 1]
      if (flags & 1024) continue
      elements += mesh.count * (1 + ((flags >>> 12) & 1) + ((flags >>> 13) & 1))
      if (elements > 4000000) return false
      const mirrored = flags & 512
      if (mirrored && !this.mirrorSolid) return false
      const overlay = flags & 8,
        alpha = !(flags & 2048) && (flags & 1 || mesh.flags & 2)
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
      const key = (material << 12) | id
      const item = pool[k]
      item.mesh = mesh
      item.material = material
      item.id = id
      item.k = k
      item.key = key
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
      if (flags & 4096) {
        if (this.cutout && (flags & DRAW_ALPHA_CUTOUT || mesh.flags & MESH_ALPHA_CUTOUT)) {
          cutouts.push(item)
        } else {
          if (shadows.length && shadows[shadows.length - 1].key > key) shadowUnsorted = true
          shadows.push(item)
        }
      }
      if (flags & 8192) {
        if (spotShadows.length && spotShadows[spotShadows.length - 1].key > key) spotUnsorted = true
        spotShadows.push(item)
      }
    }
    this.resize(...this.scale.update(performance.now(), w, h))
    this.globals.set(scene.viewProj)
    this.globals.set(scene.cameraPos, 16)
    this.globals[19] = this.w
    const uLen = scene.uniforms.byteLength
    const prevLen = this.lastUniformLen
    this.params.set(scene.uniforms)
    if (uLen < prevLen) this.params.fill(0, uLen, prevLen)
    this.lastUniformLen = uLen
    this.device.queue.writeBuffer(this.sceneBuffer, 0, this.globals.buffer, 0, 80 + Math.max(uLen, prevLen))
    if (worldUnsorted) world.sort(byKey)
    if (mirrorUnsorted) mirror.sort(byKey)
    if (shadowUnsorted) shadows.sort(byKey)
    if (spotUnsorted) spotShadows.sort(byKey)
    this.device.queue.writeBuffer(this.drawBuffer, 0, this.draws, 0, count * 96)
    const encoder = this.device.createCommandEncoder()
    const fallbackGroup = this.assets.get(0).group
    if (shadows.length || cutouts.length || !this.shadowClear) {
      const pass = encoder.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: zTarget(this.shadowView, 'store'),
      })
      this.batch(pass, this.depth, this.depthGroup, shadows, false, fallbackGroup)
      if (cutouts.length) this.batch(pass, this.cutout, this.cutoutGroup, cutouts, true, fallbackGroup)
      pass.end()
      this.shadowClear = shadows.length === 0 && cutouts.length === 0
    }
    if (this.spot && (spotShadows.length || !this.spotClear)) {
      const pass = encoder.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: zTarget(this.lampShadowView, 'store'),
      })
      this.batch(pass, this.spot, this.spotGroup, spotShadows, false, fallbackGroup)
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
        this.batch(pass, this.mirrorSolid, this.reflected, mirror, true, fallbackGroup)
        this.batch(pass, this.mirrorSkyPipe, this.reflected, mirrorSky, true, fallbackGroup)
        pass.end()
        this.downsample(encoder, this.reflSteps)
        this.mirrorClear = !hasMirror
      }
    }
    const pass = encoder.beginRenderPass({
      colorAttachments: [colorTarget(this.color)],
      depthStencilAttachment: zTarget(this.z, 'discard'),
    })
    // Reserve [0, 0.02] depth for the first-person overlay so it stays in the same
    // render pass without flushing and reloading full-resolution HDR color.
    pass.setViewport(0, 0, this.w, this.h, 0.02, 1)
    this.batch(pass, this.solid, this.world, world, true, fallbackGroup)
    this.batch(pass, this.field, this.world, fields, true, fallbackGroup)
    this.batch(pass, this.skyPipe, this.world, sky, true, fallbackGroup)
    this.batch(pass, this.mist, this.world, mist, true, fallbackGroup)
    if (overlays.length) {
      pass.setViewport(0, 0, this.w, this.h, 0, 0.02)
      this.batch(pass, this.solid, this.world, overlays, true, fallbackGroup)
    }
    pass.end()
    this.screen(encoder, this.bright, this.glow, this.lightGroup)
    this.downsample(encoder, this.blurSteps)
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
