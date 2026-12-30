// WebGPU game renderer adapter. Composes Studio (WebGPU) + HudLayer (2D HUD)
// without duplicating meshes, textures, or framebuffers into WebGL2 while WebGPU is active.
import { SandboxRenderer as Original } from '../renderer.ts'
import {
  INPUT_GPU_INDIRECT,
  INPUT_MESH_TANGENT,
  INPUT_TEX_ASTC,
  INPUT_TEX_BC,
  MAX_TEXTURE_DIM,
  MESH_OP_INSTANCES,
  MESH_OP_UPLOAD,
  TEX_COMPRESSED_MASK,
} from '../abi.ts'
import { Studio } from './studio.js'

// Detect non-Apple integrated/fallback GPUs (e.g. Intel Iris Xe / UHD, AMD laptop iGPU)
// so browser WebGPU uses the same responsive dynamic-resolution budget as native wgpu.
function isIntegratedWebGpuAdapter(adapter) {
  if (!adapter) return false
  if (adapter.isFallbackAdapter) return true
  const info = adapter.info || {}
  const vendor = String(info.vendor || '').toLowerCase()
  const arch = String(info.architecture || '').toLowerCase()
  const desc = String(info.description || '').toLowerCase()
  if (vendor.includes('apple') || vendor.includes('nvidia')) return false
  if (vendor.includes('intel')) {
    // Discrete Intel Arc (Alchemist / Battlemage) uses xe-hpg / xe2; integrated parts use gen-* / xe-lpg.
    if (arch.includes('xe-hpg') || arch.includes('xe2') || desc.includes('arc')) return false
    return true
  }
  if (desc.includes('radeon(tm) graphics') || desc.includes('vega ') || desc.includes('renoir') || desc.includes('cezanne') || desc.includes('rembrandt') || desc.includes('phoenix') || desc.includes('radeon 680m') || desc.includes('radeon 780m')) {
    return true
  }
  return false
}

export function gameRenderer(shaders, onProgress) {
  return class extends GameRenderer {
    constructor(canvas, hud) {
      super(canvas, hud, shaders, onProgress)
    }
  }
}

class GameRenderer extends Original {
  constructor(canvas, hud, shaders, onProgress) {
    super(canvas, hud)
    this.preview = document.createElement('canvas')
    this.preview.dataset.studio = 'waiting'
    this.preview.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;display:none;pointer-events:none'
    canvas.after(this.preview)
    this.enabled = true
    this.profilingEnabled = false
    this.lastShow = false
    this.lastStudioAttr = 'waiting'
    this.toggle = (e) => {
      if (e.key === 'F8' && !e.repeat) this.enabled = !this.enabled
    }
    window.addEventListener('keydown', this.toggle)
    this.ready = this.initGpu(shaders, onProgress).catch((e) => this.fail(e))
  }
  setPreview(show, attr) {
    if (show !== this.lastShow) {
      this.preview.style.display = show ? 'block' : 'none'
      this.lastShow = show
    }
    if (attr !== undefined && attr !== this.lastStudioAttr) {
      this.preview.dataset.studio = attr
      this.lastStudioAttr = attr
    }
  }
  pauseScale() {
    this.studio?.scale.pause()
  }
  get gpuBusy() {
    return Boolean(this.studio && this.enabled && this.studio.isBackpressured)
  }
  get gpuInputFlags() {
    if (this.studio && this.enabled) {
      return (
        INPUT_MESH_TANGENT |
        (this.studio.hasBc ? INPUT_TEX_BC : 0) |
        (this.studio.hasAstc ? INPUT_TEX_ASTC : 0) |
        (this.studio.hasIndirect ? INPUT_GPU_INDIRECT : 0)
      )
    }
    return super.gpuInputFlags
  }
  setProfiling(enabled) {
    this.profilingEnabled = Boolean(enabled)
    this.studio?.setProfiling(this.profilingEnabled)
  }
  getStats() {
    if (this.studio && this.enabled && this.lastStudioAttr === 'on') {
      return {
        backend: 'WebGPU',
        width: this.studio.w || 0,
        height: this.studio.h || 0,
        draws: this.studio.lastDraws,
        drawCalls: this.studio.lastDrawCalls,
        renderScale: this.studio.scale.currentScale,
        ...this.studio.getProfileStats(),
      }
    }
    return super.getStats()
  }
  fail(e) {
    if (this.closed || this.lastStudioAttr === 'fallback') return
    console.warn('Game WebGPU unavailable', e?.message || e)
    this.setPreview(false, 'fallback')
    this.enabled = false
    this.studio?.dispose()
    this.studio = undefined
    this.device?.destroy()
  }
  async initGpu(shaders, onProgress) {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter) return this.fail('No WebGPU adapter')
    const requiredFeatures = [
      'rg11b10ufloat-renderable',
      'texture-compression-bc',
      'texture-compression-astc',
      'indirect-first-instance',
      'timestamp-query',
    ].filter((f) => adapter.features.has(f))
    const device = (this.device = await adapter.requestDevice({ requiredFeatures }))
    if (this.closed) {
      device.destroy()
      return
    }
    device.onuncapturederror = (e) => this.fail(e.error)
    device.lost.then(() => {
      if (!this.closed) this.fail('Device lost')
    })
    onProgress?.(0.06)
    device.pushErrorScope('validation')
    const integratedGpu = isIntegratedWebGpuAdapter(adapter)
    const studio = new Studio(device, this.preview, shaders, { integratedGpu })
    studio.setProfiling(this.profilingEnabled)
    studio.onBgError = (err) => this.fail(err)
    let lastInfo
    try {
      await studio.build((done, total, info) => {
        lastInfo = info
        if (!this.closed) onProgress?.(0.06 + 0.92 * (done / Math.max(1, total)), info)
      })
    } catch (e) {
      if (!this.closed) await device.popErrorScope().catch(() => null)
      throw e
    }
    if (this.closed) return
    const error = await device.popErrorScope()
    if (error) throw error
    if (this.closed || this.lastStudioAttr === 'fallback') return
    this.studio = studio
    this.setPreview(false, 'ready')
    onProgress?.(1, lastInfo)
  }
  uploadAssetBitmap(slot, bitmap) {
    if (this.closed) {
      bitmap.close()
      return
    }
    if (this.studio && this.enabled) {
      try {
        // Stage for lazy 3D WebGPU upload so 2D-only HUD backdrops never allocate 4K WebGPU textures/mipmaps.
        this.studio.stageBitmap(slot, bitmap)
        this.hudLayer.setImage(slot, bitmap)
        return
      } catch (e) {
        this.fail(e)
      }
    }
    super.uploadAssetBitmap(slot, bitmap)
  }
  uploadAssetBitmaps(entries) {
    if (this.closed) {
      for (const { bitmap } of entries) bitmap.close()
      return
    }
    if (this.studio && this.enabled) {
      const batch = { enc: null }
      try {
        for (let i = 0; i < entries.length; i++) {
          const { slot, bitmap } = entries[i]
          this.studio.image(slot, bitmap, batch)
          this.hudLayer.setImage(slot, bitmap)
        }
        if (batch.enc) this.device.queue.submit([batch.enc.finish()])
        return
      } catch (e) {
        this.fail(e)
      }
    }
    super.uploadAssetBitmaps(entries)
  }
  async loadAssetTexture(slot, bytes, mime) {
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }))
    if (
      this.closed ||
      bitmap.width < 1 ||
      bitmap.height < 1 ||
      bitmap.width > MAX_TEXTURE_DIM ||
      bitmap.height > MAX_TEXTURE_DIM
    ) {
      const invalid = !this.closed
      bitmap.close()
      if (invalid) throw Error('Asset image dimensions exceed limit')
      return
    }
    await this.ready
    this.uploadAssetBitmap(slot, bitmap)
  }
  render(frame, width, height, dpr, names) {
    // Fast path: when WebGPU Studio is active, skip initializing/mirroring WebGL2
    // altogether (saves ~2x VRAM, double uploads, hidden 4K backbuffer, and gl.flush).
    if (this.studio && this.enabled && (!frame.scene || frame.scene.uniforms)) {
      const recyclable = []
      const hudUnchanged = Boolean(frame.hudUnchanged)
      const effectiveHudOps = hudUnchanged ? this.hudLayer.currentOps : frame.hudOps
      const hudSpriteIds =
        frame.texOps.length && effectiveHudOps.length ? this.hudLayer.collectSpriteIds(effectiveHudOps) : null
      const updatedTexIds = hudSpriteIds ? new Set() : null
      try {
        for (let i = 0; i < frame.meshOps.length; i++) {
          const m = frame.meshOps[i]
          this.studio.mesh(m)
          if (m.op === MESH_OP_UPLOAD) {
            if (m.vertices.byteLength > 0) recyclable.push(m.vertices)
            if (m.indices && m.indices.byteLength > 0) recyclable.push(m.indices)
          } else if (m.op === MESH_OP_INSTANCES) {
            if (m.instances.byteLength > 0) recyclable.push(m.instances)
          }
        }
        if (frame.texOps.length) {
          this.studio.images(frame.texOps)
          for (let i = 0; i < frame.texOps.length; i++) {
            const op = frame.texOps[i]
            this.studio.unstageBitmap(op.texId)
            updatedTexIds?.add(op.texId)
            if ((op.flags & TEX_COMPRESSED_MASK) !== 0) {
              recyclable.push(op.rgba)
              continue
            }
            const needed = Boolean(hudSpriteIds?.has(op.texId))
            if (this.hudLayer.setRaw(op.texId, op.width, op.height, op.flags, new Uint8Array(op.rgba), needed)) {
              recyclable.push(op.rgba)
            }
          }
        }
      } catch (e) {
        this.fail(e)
        return super.render(frame, width, height, dpr, names)
      }

      if (!frame.scene) {
        if (frame.draws) recyclable.push(frame.draws)
        return recyclable
      }

      const pw = Math.max(1, Math.round(width * dpr))
      const ph = Math.max(1, Math.round(height * dpr))
      let show = false
      try {
        show = this.studio.render(frame.scene, frame.draws, frame.drawsCount, pw, ph)
      } catch (e) {
        this.fail(e)
      }
      if (!show || document.hidden) this.studio?.scale.pause()
      if (!this.studio) {
        this.setPreview(false)
        return super.render(frame, width, height, dpr, names)
      }
      if (show) this.setPreview(true, 'on')
      if (frame.draws) recyclable.push(frame.draws)
      const uBuf = frame.scene.uniforms?.buffer
      if (uBuf instanceof ArrayBuffer && uBuf.byteLength > 0) recyclable.push(uBuf)
      this.hudLayer.render(frame.hudOps, width, height, dpr, names, updatedTexIds, hudUnchanged)
      return recyclable
    }
    if (this.studio) {
      if (!frame.scene?.uniforms) this.setPreview(false, 'off')
      try {
        for (const m of frame.meshOps) this.studio.mesh(m)
        if (frame.texOps.length) this.studio.images(frame.texOps)
      } catch (e) {
        this.fail(e)
      }
    }
    return super.render(frame, width, height, dpr, names)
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
    this.setPreview(show, this.studio ? (show ? 'on' : 'off') : undefined)
    if (!show) super.drawScene(scene, buf, count)
  }
  dispose() {
    window.removeEventListener('keydown', this.toggle)
    this.closed = true
    this.studio?.dispose()
    this.device?.destroy()
    this.preview.remove()
    super.dispose()
  }
}
