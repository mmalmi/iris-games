// WebGPU game renderer adapter. Composes Studio (WebGPU) + HudLayer (2D HUD)
// without duplicating meshes, textures, or framebuffers into WebGL2 while WebGPU is active.
import { SandboxRenderer as Original } from '../renderer.ts'
import {
  DEFAULT_GPU_LIGHTS,
  DEFAULT_GPU_UNIFORMS,
  INPUT_GPU_INDIRECT,
  INPUT_MESH_TANGENT,
  INPUT_TEX_ASTC,
  INPUT_TEX_BC,
  MAX_TEXTURE_DIM,
  TEX_COMPRESSED_MASK,
} from '../abi.ts'
import { Kept, WAITS_MS, mayReopen } from './kept.js'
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

const NO_ADAPTER = 'No WebGPU adapter'
const wait = (ms) => new Promise((done) => setTimeout(done, ms))
const shown = () =>
  document.hidden
    ? new Promise((done) => {
        const look = () => {
          if (document.hidden) return
          document.removeEventListener('visibilitychange', look)
          done()
        }
        document.addEventListener('visibilitychange', look)
      })
    : undefined
// A shader that is wrong stays wrong. Anything else may be over in a moment: an interrupted compiler, a full memory.
const tooMuch = (e) => /budget exceeded/.test(e?.message)
const hopeless = (e) =>
  e === NO_ADAPTER ||
  tooMuch(e) ||
  e?.reason === 'validation' ||
  (typeof GPUValidationError !== 'undefined' && e instanceof GPUValidationError)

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
    this.shaders = shaders
    // What to send again when the device is lost, and whether the simple renderer has yet to hear of it.
    this.kept = new Kept()
    this.untold = false
    this.losses = []
    this.reopening = false
    this.profilingEnabled = false
    this.lastShow = false
    this.lastStudioAttr = 'waiting'
    this.toggle = (e) => {
      if (e.key === 'F8' && !e.repeat) this.enabled = !this.enabled
    }
    window.addEventListener('keydown', this.toggle)
    this.ready = this.open(onProgress, 2)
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
    // The new device after a loss can do the same, so the game need not notice.
    if (this.reopening) return this.lastFlags
    if (this.studio && this.enabled) {
      return (this.lastFlags =
        INPUT_MESH_TANGENT |
        (this.studio.hasBc ? INPUT_TEX_BC : 0) |
        (this.studio.hasAstc ? INPUT_TEX_ASTC : 0) |
        (this.studio.hasIndirect ? INPUT_GPU_INDIRECT : 0))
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
        keptBytes: this.kept?.bytes ?? 0,
        ...this.studio.getProfileStats(),
      }
    }
    return super.getStats()
  }
  // The device has gone, or refused something. What the game sent is kept, so a new device can go on from here.
  fail(e) {
    if (this.closed || this.reopening || this.lastStudioAttr === 'fallback') return
    const running = this.studio
    this.closeGpu()
    if (!running || tooMuch(e) || !mayReopen(this.losses, performance.now())) return this.giveUp(e)
    console.warn('Game graphics lost, opening them again:', e?.message || e)
    this.lastStudioAttr = this.preview.dataset.studio = 'reopening'
    this.reopening = true
    this.open(undefined, WAITS_MS.length).finally(() => (this.reopening = false))
  }
  closeGpu() {
    this.studio?.dispose()
    this.studio = undefined
    const device = this.device
    this.device = undefined
    device?.destroy()
  }
  giveUp(e) {
    if (this.closed || this.lastStudioAttr === 'fallback') return
    console.warn('Game WebGPU unavailable', e?.message || e)
    this.setPreview(false, 'fallback')
    this.enabled = false
    this.closeGpu()
  }
  async open(onProgress, tries) {
    for (let i = 0; ; i++) {
      try {
        if (this.reopening) {
          await wait(WAITS_MS[i])
          await shown()
        }
        if (this.closed) return
        return await this.initGpu(onProgress)
      } catch (e) {
        if (this.closed) return
        this.closeGpu()
        // A graphics process that has just crashed may have no adapter for a while; at the start it means there is none.
        if (i + 1 >= tries || (hopeless(e) && !(this.reopening && e === NO_ADAPTER))) return this.giveUp(e)
        console.warn('Game graphics did not open, trying again:', e?.message || e)
        if (!this.reopening) await wait(WAITS_MS[i])
      }
    }
  }
  async initGpu(onProgress) {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' })
    if (!adapter) throw NO_ADAPTER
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
    // Until the studio stands, whoever opens it hears of a failure and tries again.
    let early
    const failed = (e) => {
      if (this.device !== device) return
      if (this.studio) this.fail(e)
      else early ??= e
    }
    device.onuncapturederror = (e) => failed(e.error)
    device.lost.then((info) => failed(`Device lost: ${info?.message || info?.reason || 'no reason given'}`))
    onProgress?.(0.06)
    device.pushErrorScope('validation')
    const integratedGpu = isIntegratedWebGpuAdapter(adapter)
    const studio = new Studio(device, this.preview, this.shaders, { integratedGpu })
    studio.setProfiling(this.profilingEnabled)
    studio.onBgError = failed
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
    if (early) throw early
    if (this.closed || this.lastStudioAttr === 'fallback') return
    for (const op of this.kept.meshOps()) studio.mesh(op)
    studio.images(this.kept.pictureOps())
    if (this.reopening) for (const [slot, bitmap] of this.hudLayer.bitmaps()) studio.stageBitmap(slot, bitmap)
    this.studio = studio
    // After a loss the last picture stays until there is a new one.
    this.setPreview(this.lastShow, 'ready')
    onProgress?.(1, lastInfo)
  }
  uploadAssetBitmap(slot, bitmap) {
    if (this.closed) {
      bitmap.close()
      return
    }
    if (!this.enabled || !(this.studio || this.reopening)) return super.uploadAssetBitmap(slot, bitmap)
    // Stage for lazy 3D WebGPU upload so 2D-only HUD backdrops never allocate 4K WebGPU textures/mipmaps.
    this.studio?.stageBitmap(slot, bitmap)
    this.hold(slot, bitmap)
  }
  uploadAssetBitmaps(entries) {
    if (this.closed) {
      for (const { bitmap } of entries) bitmap.close()
      return
    }
    if (!this.enabled || !(this.studio || this.reopening)) return super.uploadAssetBitmaps(entries)
    for (const { slot, bitmap } of entries) this.hold(slot, bitmap)
    const batch = { enc: null }
    try {
      for (const { slot, bitmap } of entries) this.studio?.image(slot, bitmap, batch)
      if (batch.enc) this.device.queue.submit([batch.enc.finish()])
    } catch (e) {
      this.fail(e)
    }
  }
  // The page keeps the decoded pictures of the game's files, for the HUD and for a new device.
  hold(slot, bitmap) {
    this.hudLayer.setImage(slot, bitmap)
    this.kept.dropPicture(slot)
    this.untold = true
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
    const spare = []
    if (this.kept) {
      for (let i = 0; i < frame.meshOps.length; i++) this.kept.mesh(frame.meshOps[i], spare)
      for (let i = 0; i < frame.texOps.length; i++) this.kept.picture(frame.texOps[i], spare)
    }
    const live = this.enabled && (this.studio || this.reopening)
    if (!live || (frame.scene && !frame.scene.uniforms)) {
      if (this.studio && !frame.scene?.uniforms) this.setPreview(false, 'off')
      this.send(frame)
      return this.plain(frame, width, height, dpr, names, spare)
    }

    // Fast path: when WebGPU Studio is active, skip initializing/mirroring WebGL2
    // altogether (saves ~2x VRAM, double uploads, hidden 4K backbuffer, and gl.flush).
    this.untold = true
    const hudUnchanged = Boolean(frame.hudUnchanged)
    const effectiveHudOps = hudUnchanged ? this.hudLayer.currentOps : frame.hudOps
    const hudSpriteIds =
      frame.texOps.length && effectiveHudOps.length ? this.hudLayer.collectSpriteIds(effectiveHudOps) : null
    const updatedTexIds = hudSpriteIds ? new Set() : null
    this.send(frame)
    for (let i = 0; i < frame.texOps.length; i++) {
      const op = frame.texOps[i]
      this.studio?.unstageBitmap(op.texId)
      updatedTexIds?.add(op.texId)
      if ((op.flags & TEX_COMPRESSED_MASK) !== 0) continue
      const needed = Boolean(hudSpriteIds?.has(op.texId))
      this.hudLayer.setRaw(op.texId, op.width, op.height, op.flags, new Uint8Array(op.rgba), needed)
    }
    if (frame.scene && this.studio) {
      const pw = Math.max(1, Math.round(width * dpr))
      const ph = Math.max(1, Math.round(height * dpr))
      let show = false
      try {
        show = this.studio.render(frame.scene, frame.draws, frame.drawsCount, pw, ph)
      } catch (e) {
        this.fail(e)
      }
      if (!show || document.hidden) this.studio?.scale.pause()
      if (show) this.setPreview(true, 'on')
    }
    if (!this.enabled) return this.plain(frame, width, height, dpr, names, spare)
    if (frame.draws) spare.push(frame.draws)
    if (frame.scene) {
      const uBuf = frame.scene.uniforms?.buffer
      if (uBuf instanceof ArrayBuffer && uBuf.byteLength > 0) spare.push(uBuf)
      this.hudLayer.render(frame.hudOps, width, height, dpr, names, updatedTexIds, hudUnchanged)
    }
    return spare
  }
  send(frame) {
    if (!this.studio) return
    try {
      for (let i = 0; i < frame.meshOps.length; i++) this.studio.mesh(frame.meshOps[i])
      if (frame.texOps.length) this.studio.images(frame.texOps)
    } catch (e) {
      this.fail(e)
    }
  }
  // The simple renderer. First it hears of all that was sent while the other one drew.
  plain(frame, width, height, dpr, names, spare) {
    if (this.kept && this.untold) {
      for (const [slot, bitmap] of [...this.hudLayer.bitmaps()]) super.uploadAssetBitmap(slot, bitmap)
      frame = { ...frame, meshOps: this.kept.meshOps(), texOps: this.kept.pictureOps() }
      this.untold = false
    }
    const read = super.render(frame, width, height, dpr, names)
    // What is kept must not go back to the worker.
    if (this.studio || this.reopening) return spare
    this.kept = null
    return spare.concat(read)
  }
  palette(scene) {
    const { skinning, lights, uniformBytes = DEFAULT_GPU_UNIFORMS, lightsBytes = DEFAULT_GPU_LIGHTS } = this.shaders
    const at = uniformBytes + (lights ? lightsBytes : 0)
    const sent = scene.uniforms
    if (!skinning || !sent || sent.byteLength < at + 64) return
    return new Float32Array(sent.buffer, sent.byteOffset + at, ((sent.byteLength - at) >> 6) << 4)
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
    this.closeGpu()
    this.preview.remove()
    super.dispose()
  }
}
