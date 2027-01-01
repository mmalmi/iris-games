// Fixed WebGPU pass graph for iris.gpu.v1. Games supply WGSL and draw flags, never host code.
import {
  DEFAULT_GPU_LIGHTS,
  DEFAULT_GPU_UNIFORMS,
  DRAW_ALPHA_CUTOUT,
  DRAW_ALT_SOLID,
  DRAW_INDIRECT_GROUP,
  DRAW_LEAN,
  DRAW_MATERIAL_SHIFT,
  MAX_DRAWS,
  MAX_GPU_LIGHTS,
  MAX_GPU_PALETTE,
  MAX_GPU_UNIFORMS,
  MESH_ALPHA_CUTOUT,
  MESH_MATERIAL_SHIFT,
  MESH_OP_INSTANCES,
  MESH_SHADER_TAG_SHIFT,
  MESH_SKINNED,
  MESH_TANGENT,
  SCENE_GPU_TIER_SHIFT,
  SCENE_RES_SHIFT,
  SKINNED_TANGENT_VERTEX_BYTES,
  SKINNED_VERTEX_BYTES,
  TANGENT_VERTEX_BYTES,
  TEX_ASTC_4X4,
  TEX_BC3,
  TEX_BC7,
  TEX_COMPRESSED_MASK,
  TEX_INDEXED,
  TEX_MIPMAP,
  VERTEX_BYTES,
  vertexStride,
} from '../abi.ts'
import { Bc7Compressor } from './bc7.js'
import { IndirectCuller, MAX_INDIRECT_GROUPS_PER_FRAME } from './indirect.js'
import { RES_MODE_NATIVE, RenderScale } from './scale.ts'

// A lean material may be a separate reduced module. Prefer the same module. For the
// alternate solid entry, a unique full implementation can also stand in across modules:
// the ordinary world fragment may interpret the same vertex data as a different material.
function materialFallback(specs, spec) {
  if (!spec.lean) return -1
  const matches = (s) =>
    !s.lean && s.stage === spec.stage && s.fragment === spec.fragment &&
    Boolean(s.tangent) === Boolean(spec.tangent) && (s.vertex || 'vertex') === (spec.vertex || 'vertex')
  const same = specs.findIndex((s) => matches(s) && s.wgsl === spec.wgsl)
  if (same >= 0 || spec.stage !== 'solid' || spec.fragment !== 'altSolidFragment') return same
  const full = specs.findIndex(matches)
  return full === specs.findLastIndex(matches) ? full : -1
}

const hdr = 'rgba16float'
const depthFormat = 'depth24plus'
const format = 'rgba8unorm'
const INV255 = 1 / 255
const MAX_ELEMENTS = 64 * 1024 * 1024
const MAX_GPU_DRAWS = 262144
const MAX_FIELDS = 32
const HALTON_X = [0, 0.5, 0.25, 0.75, 0.125, 0.625, 0.375, 0.875]
const HALTON_Y = [0, 1 / 3, 2 / 3, 1 / 9, 4 / 9, 7 / 9, 2 / 9, 5 / 9]

function invertMat4(out, m) {
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3]
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7]
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11]
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15]
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10
  const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30
  const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32
  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06
  if (!det || !Number.isFinite(det)) {
    out.fill(0)
    out[0] = out[5] = out[10] = out[15] = 1
    return
  }
  det = 1 / det
  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det
}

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
  lamp: false,
  skinned: false,
  lean: false,
  tangent: false,
  matSlot: 0,
})

const GPU_PASS_NAMES = [
  'shadow',
  'localShadow',
  'lampShadow',
  'mirror',
  'prepass',
  'clouds',
  'world',
  'radiance',
  'gi',
  'resolve',
  'bloom',
  'lens',
]
const GPU_PASS_COUNT = GPU_PASS_NAMES.length

export class Studio {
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
    this.targets = []
    this.w = 0
    this.h = 0
    this.dispW = 0
    this.dispH = 0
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
    const rawUniformBytes = shaders.uniformBytes ?? DEFAULT_GPU_UNIFORMS
    this.uniformBytes =
      Number.isInteger(rawUniformBytes) &&
      rawUniformBytes >= 16 &&
      rawUniformBytes <= MAX_GPU_UNIFORMS &&
      rawUniformBytes % 16 === 0
        ? rawUniformBytes
        : DEFAULT_GPU_UNIFORMS
    const maxUniform = device.limits?.maxUniformBufferBindingSize ?? 65536
    if (80 + this.uniformBytes > maxUniform) {
      throw Error('Uniform buffer exceeds device limit')
    }
    const rawLightsBytes = shaders.lightsBytes ?? DEFAULT_GPU_LIGHTS
    this.lightsBytes =
      Number.isInteger(rawLightsBytes) &&
      rawLightsBytes >= 16 &&
      rawLightsBytes <= MAX_GPU_LIGHTS &&
      rawLightsBytes % 16 === 0
        ? rawLightsBytes
        : DEFAULT_GPU_LIGHTS
    this.sceneBuffer = this.buffer(80 + this.uniformBytes, GPUBufferUsage.UNIFORM)
    this.drawCap = 1024
    this.gpuDrawCap = 1024
    this.drawBuffer = this.buffer(this.gpuDrawCap * 96, GPUBufferUsage.STORAGE)
    if (shaders.skinning) {
      const initPalette = new Float32Array(16)
      initPalette[0] = initPalette[5] = initPalette[10] = initPalette[15] = 1
      this.paletteBuffer = this.buffer(MAX_GPU_PALETTE, GPUBufferUsage.STORAGE)
      device.queue.writeBuffer(this.paletteBuffer, 0, initPalette.buffer, 0, 64)
    }
    if (shaders.lights) {
      this.lightsScratch = new Uint8Array(this.lightsBytes)
      this.lightsF32 = new Float32Array(this.lightsScratch.buffer, this.lightsScratch.byteOffset, Math.min(this.lightsBytes >>> 2, 32))
      this.lastLightsLen = 0
      this.lightsBuffer = this.buffer(this.lightsBytes, GPUBufferUsage.STORAGE, this.lightsScratch.buffer, this.lightsBytes)
    }
    const mobile = matchMedia('(pointer: coarse)').matches
    this.mobile = mobile
    this.tierBootLow = Boolean(shaders.tierVariants)
    this.textureBudget = (mobile ? 256 : 512) * 1024 * 1024
    this.geometryBudget = (mobile ? 256 : 512) * 1024 * 1024
    this.scale = RenderScale.forDisplay(mobile)
    // Each lamp that casts shadows has a quarter of one map, or all of it if there is only one.
    this.lamps = shaders.lampShadow ? (shaders.lamps ?? 1) : 0
    this.compactShadows = null
    this.shadow = null
    this.lampShadow = null
    this.spotLamp = null
    this.ensureShadowTargets(mobile)
    this.lensColorAtt = colorTarget(null)
    this.lensPassDesc = { colorAttachments: [this.lensColorAtt] }
    this.globals = new Float32Array(20 + this.uniformBytes / 4)
    this.params = new Uint8Array(this.globals.buffer, 80)
    this.lastUniformLen = 0
    this.shadowClear = false
    this.spotClear = false
    this.lampClear = false
    this.mirrorClear = false
    if (shaders.temporal) {
      this.temporalData = new Float32Array(52)
      this.prevVp = new Float32Array(16)
      this.invVp = new Float32Array(16)
      this.prevEye = new Float32Array(3)
      this.temporalBuffer = this.buffer(208, GPUBufferUsage.UNIFORM)
      this.histIdx = 0
      this.histValid = false
      this.frameNum = 0
    }
    this.draws = new ArrayBuffer(this.drawCap * 96)
    this.drawF = new Float32Array(this.draws)
    this.drawU = new Uint32Array(this.draws)
    // Reusable scratch pools to keep render() allocation-free.
    this.pool = Array.from({ length: this.drawCap }, makeItem)
    this.worldList = []
    this.altWorldList = []
    this.worldCutoutList = []
    this.fieldList = []
    this.skyList = []
    this.mirrorList = []
    this.mirrorSkyList = []
    this.mistList = []
    this.overlayList = []
    this.shadowList = []
    this.cutoutList = []
    this.spotList = []
    this.lampList = []
    this.lastDraws = 0
    this.lastDrawCalls = 0
    this.emptyClearColor = -1
    this.inFlight = 0
    this.lastSubmitAt = 0
    this.backpressureMax = 2
    this.backpressureFailOpenMs = 250
    this.onQueueSpace = null
    this.depth = null
    this.spot = null
    this.lampDepth = []
    this.cutout = null
    this.prepass = null
    this.solid = null
    this.altSolid = null
    this.solidCutout = null
    this.solidCutoutLean = null
    this.field = null
    this.mirrorSolid = null
    this.skyPipe = null
    this.mirrorSkyPipe = null
    this.mist = null
    this.mistLean = null
    this.skinDepth = null
    this.skinSpot = null
    this.skinLampDepth = []
    this.skinCutout = null
    this.skinPrepass = null
    this.skinSolid = null
    this.skinAltSolid = null
    this.skinSolidCutout = null
    this.skinMirror = null
    this.skinMist = null
    this.copy = null
    this.copyLight = null
    this.tentLight = null
    this.bright = null
    this.giPipe = null
    this.cloudPipe = null
    this.cloudLayout = null
    this.cloudView = null
    this.cloudPassDesc = null
    this.cloudGroup = null
    this.resolve = null
    this.lens = null
    this.disposed = false
    this.lazyPipes = new Map()
    this.tierDescs = new Map()
    this.tierPipes = new Map()
    this.tierQueue = []
    this.tierCompiling = false
    this.tierCompilingTier = -1
    this.activeTier = -1 // Count dwell from the first draw, even when it starts at the highest tier.
    this.activeTierSince = 0
    this.stagedBitmaps = new Map()
    this.warmup = Promise.resolve()
    this.onBgError = null
    this.matSpecs = Array.isArray(shaders.materials) ? shaders.materials : []
    this.matPipes = this.matSpecs.map((spec) => ({ base: null, skin: null, fallback: materialFallback(this.matSpecs, spec) }))
    this.hasTierVariants = Boolean(shaders.tierVariants || this.matSpecs.some((m) => m.tierVariants))
    this.hasBc = device.features.has('texture-compression-bc')
    this.hasAstc = device.features.has('texture-compression-astc')
    this.hasIndirect = device.features.has('indirect-first-instance')
    this.bc7 = this.hasBc ? new Bc7Compressor(device) : null
    this.indirect = this.hasIndirect ? new IndirectCuller(device) : null
    this.indirectActive = []
    this.indirectWorld = []
    this.indirectAltWorld = []
    this.indirectCutout = []
    this.indirectMist = []
    this.indirectShadow = []
    this.indirectShadowCutout = []
    this.indirectSpot = []
    this.indirectLamp = []
    this.pipelinesCompiled = 0
    this.pipelineCompileMs = 0
    this.maxPipelineCompileMs = 0
    this.lastPipelines = []
    this.profilingEnabled = false
    this.gpuFrameMs = 0
    this.passMs = Object.fromEntries(GPU_PASS_NAMES.map((name) => [name, 0]))
    this.tsUsedMask = 0
    this.tsQuerySet = null
    this.tsResolveBuf = null
    this.tsReadBufs = []
    this.tsReadPending = [false, false]
    this.tsReadIdx = 0
    if (device.features.has('timestamp-query')) {
      try {
        this.tsQuerySet = device.createQuerySet({ type: 'timestamp', count: GPU_PASS_COUNT * 2 })
        this.tsResolveBuf = device.createBuffer({
          size: GPU_PASS_COUNT * 16,
          usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
        })
        for (let i = 0; i < 2; i++) {
          this.tsReadBufs.push(
            device.createBuffer({
              size: GPU_PASS_COUNT * 16,
              usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
            }),
          )
        }
      } catch {
        this.tsQuerySet = null
      }
    }
  }

  setProfiling(enabled) {
    this.profilingEnabled = Boolean(enabled)
  }

  passDescWithTs(baseDesc, passIndex) {
    if (!this.profilingEnabled || !this.tsQuerySet) return baseDesc
    this.tsUsedMask |= 1 << passIndex
    return {
      ...baseDesc,
      timestampWrites: {
        querySet: this.tsQuerySet,
        beginningOfPassWriteIndex: passIndex * 2,
        endOfPassWriteIndex: passIndex * 2 + 1,
      },
    }
  }

  finishTimestamps(encoder) {
    if (!this.profilingEnabled || !this.tsQuerySet || !this.tsUsedMask) return
    const idx = this.tsReadIdx
    if (this.tsReadPending[idx]) return
    const readBuf = this.tsReadBufs[idx]
    if (!readBuf || readBuf.mapState !== 'unmapped') return
    const mask = this.tsUsedMask
    encoder.resolveQuerySet(this.tsQuerySet, 0, GPU_PASS_COUNT * 2, this.tsResolveBuf, 0)
    encoder.copyBufferToBuffer(this.tsResolveBuf, 0, readBuf, 0, GPU_PASS_COUNT * 16)
    this.tsReadIdx = idx ^ 1
    this.tsReadPending[idx] = true
    return { readBuf, idx, mask }
  }

  readBackTimestamps(pending) {
    if (!pending) return
    const { readBuf, idx, mask } = pending
    readBuf
      .mapAsync(GPUMapMode.READ)
      .then(() => {
        if (this.disposed) {
          readBuf.unmap()
          return
        }
        const raw = new BigInt64Array(readBuf.getMappedRange())
        // On TBDR GPUs (Apple Silicon Metal), vertex stages of later passes overlap with
        // fragment work of earlier passes, so raw `end - start` double-counts waiting time.
        // Compute non-overlapping incremental pass durations from the submission timeline
        // and use total wall span `(maxEnd - minStart)` as `gpuFrameMs`.
        const active = []
        let maxEnd = 0
        for (let p = 0; p < GPU_PASS_COUNT; p++) {
          if ((mask & (1 << p)) !== 0) {
            const start = Number(raw[p * 2])
            const end = Number(raw[p * 2 + 1])
            if (start > 0 && end >= start && end - start < 2e9) {
              active.push({ p, start, end })
              if (end > maxEnd) maxEnd = end
            }
          }
        }
        const cur = active.filter((x) => maxEnd - x.end < 5e8)
        let curMask = 0
        let minStart = Infinity
        for (let i = 0; i < cur.length; i++) {
          curMask |= 1 << cur[i].p
          if (cur[i].start < minStart) minStart = cur[i].start
        }
        let prevEnd = minStart
        for (let i = 0; i < cur.length; i++) {
          const { p, start, end } = cur[i]
          const effStart = start > prevEnd ? start : prevEnd
          const ms = end > effStart ? (end - effStart) / 1e6 : 0
          if (end > prevEnd) prevEnd = end
          const name = GPU_PASS_NAMES[p]
          const prev = this.passMs[name]
          this.passMs[name] = prev > 0 ? prev * 0.8 + ms * 0.2 : ms
        }
        for (let p = 0; p < GPU_PASS_COUNT; p++) {
          if ((curMask & (1 << p)) === 0) {
            this.passMs[GPU_PASS_NAMES[p]] *= 0.8
          }
        }
        if (cur.length > 0 && maxEnd > minStart) {
          const total = (maxEnd - minStart) / 1e6
          if (total > 0 && total < 2000) {
            this.gpuFrameMs = this.gpuFrameMs > 0 ? this.gpuFrameMs * 0.8 + total * 0.2 : total
          }
        }
        readBuf.unmap()
      })
      .catch(() => {})
      .finally(() => {
        this.tsReadPending[idx] = false
      })
  }

  recordCompile(label, ms) {
    this.pipelinesCompiled++
    this.pipelineCompileMs += ms
    if (ms > this.maxPipelineCompileMs) this.maxPipelineCompileMs = ms
    if (this.lastPipelines.length >= 16) this.lastPipelines.shift()
    this.lastPipelines.push({ label, ms: Math.round(ms * 10) / 10 })
  }

  getProfileStats() {
    const passes = {}
    for (let i = 0; i < GPU_PASS_COUNT; i++) {
      const name = GPU_PASS_NAMES[i]
      passes[name] = Math.round(this.passMs[name] * 100) / 100
    }
    return {
      gpuFrameMs: Math.round(this.gpuFrameMs * 100) / 100,
      passes,
      pipelinesCompiled: this.pipelinesCompiled,
      pipelineCompileMs: Math.round(this.pipelineCompileMs * 10) / 10,
      maxPipelineCompileMs: Math.round(this.maxPipelineCompileMs * 10) / 10,
      lastPipelines: this.lastPipelines.slice(),
      vramMeshBytes: this.meshBytes + (this.indirect?.totalBytes ?? 0),
      vramTexBytes: this.imageBytes,
      compressedTextures: this.hasBc && this.hasAstc ? 'bc+astc' : this.hasBc ? 'bc' : this.hasAstc ? 'astc' : 'none',
      indirectSupported: this.hasIndirect,
      indirectGroups: this.indirect?.groups.size ?? 0,
      timestampsSupported: Boolean(this.tsQuerySet),
      tierBootLow: this.tierBootLow,
      activeTier: this.activeTier,
      tierCompiling: Boolean(this.tierCompiling),
    }
  }

  dispose() {
    this.disposed = true
    this.stagedBitmaps.clear()
    this.bc7?.dispose()
    this.indirect?.dispose()
    this.tierPipes.clear()
    this.tierQueue.length = 0
    this.tsQuerySet?.destroy()
    this.tsResolveBuf?.destroy()
    for (const b of this.tsReadBufs) b.destroy()
    this.tsReadBufs.length = 0
  }

  tierPipe(name, tier, fallback, used = true, allowCompile = true) {
    if (!fallback || (tier >= 3 && !this.tierBootLow) || !this.hasTierVariants || this.disposed) return fallback
    const key = `${name}:${tier}`
    const cached = this.tierPipes.get(key)
    if (cached) {
      if (cached.pipe) return cached.pipe
      if (used && allowCompile && !cached.queued && !cached.pending && !cached.failed) {
        cached.queued = true
        this.tierQueue.push({ name, tier, entry: cached })
        this.drainTierQueue()
      }
      return fallback
    }
    if (!used || !allowCompile) return fallback
    if (!this.tierDescs.has(name)) return fallback
    const entry = { pipe: null, queued: true, pending: false, failed: false }
    this.tierPipes.set(key, entry)
    this.tierQueue.push({ name, tier, entry })
    this.drainTierQueue()
    return fallback
  }

  drainTierQueue() {
    if (this.disposed) return
    const maxConc = 2
    if (this.tierCompilingTier !== this.activeTier) this.tierCompilingCount = 0
    // Never block the current tier (especially Low) behind a stale compile from an abandoned tier.
    if ((this.tierCompilingCount || 0) >= maxConc && this.tierCompilingTier === this.activeTier) return
    while (this.tierQueue.length && (this.tierCompilingCount || 0) < maxConc) {
      const next = this.tierQueue.shift()
      next.entry.queued = false
      // Skip stale tier compilations if the active tier moved on (e.g. Auto dropping High -> Low).
      if (next.tier !== this.activeTier || next.entry.pipe || next.entry.pending || next.entry.failed) continue
      const base = this.tierDescs.get(next.name)
      if (!base) continue
      this.tierCompiling = true
      this.tierCompilingTier = next.tier
      this.tierCompilingCount = (this.tierCompilingCount || 0) + 1
      next.entry.pending = true
      const desc =
        next.tier >= 3
          ? base
          : {
              ...base,
              fragment: {
                ...base.fragment,
                constants: { ...(base.fragment.constants || {}), MAX_TIER: next.tier },
              },
            }
      const t0 = performance.now()
      const compile = (attempt) =>
        this.createPipe(desc).then(
          (pipeline) => {
            this.recordCompile(`${next.name}:T${next.tier}`, performance.now() - t0)
            if (!this.disposed) next.entry.pipe = pipeline
          },
          (err) => {
            if (
              !this.disposed &&
              attempt === 0 &&
              /XPC_ERROR_CONNECTION_INTERRUPTED|interrupted connection/i.test(String(err))
            ) {
              return new Promise((r) => setTimeout(r, 150)).then(() => compile(1))
            }
            // Optional MAX_TIER variant failed to compile: warn once and keep using the base
            // pipeline without tearing down WebGPU or retrying this variant in a loop.
            console.warn(
              `Tier pipeline ${next.name}:T${next.tier} compile failed, keeping fallback:`,
              err?.message || err,
            )
            next.entry.failed = true
          },
        )
      compile(0).finally(() => {
        next.entry.pending = false
        if (this.tierCompilingTier === next.tier) {
          this.tierCompilingCount = Math.max(0, (this.tierCompilingCount || 1) - 1)
          if (this.tierCompilingCount === 0) {
            this.tierCompiling = false
            this.tierCompilingTier = -1
          }
        }
        if (!this.disposed && this.tierQueue.length) {
          setTimeout(() => this.drainTierQueue(), 0)
        }
      })
    }
  }

  stageBitmap(slot, bitmap) {
    this.stagedBitmaps.set(slot, bitmap)
  }

  unstageBitmap(slot) {
    this.stagedBitmaps.delete(slot)
  }

  ensureLazy(key) {
    const entry = this.lazyPipes.get(key)
    if (!entry || entry.started || this.disposed) return
    entry.started = true
    const t0 = performance.now()
    entry.promise = this.createPipe(entry.desc).then(
      (pipeline) => {
        this.recordCompile(key, performance.now() - t0)
        if (!this.disposed) entry.assign(pipeline)
        return pipeline
      },
      (err) => {
        if (!this.disposed) this.onBgError?.(err)
        return null
      },
    )
  }

  texture(width, height, fmt, mipLevelCount = 1) {
    return this.device.createTexture({
      size: [width, height],
      format: fmt,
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

  async build(onProgress) {
    const d = this.device
    const {
      world,
      lens,
      skinning,
      auxTexture,
      gbuffer,
      postScene,
      lights,
      lampShadow,
      temporal,
      giHalf,
      cloudHalf,
      skyWgsl,
      cutoutPrepassWgsl,
    } = this.shaders
    const lampEntry = (name, k) => name + (k || '')
    const module = d.createShaderModule({ code: world })
    const post = d.createShaderModule({ code: lens })
    const skyMod = skyWgsl ? d.createShaderModule({ code: skyWgsl }) : module
    const prepassCutMod = cutoutPrepassWgsl ? d.createShaderModule({ code: cutoutPrepassWgsl }) : module
    const staticBuffers = [
      {
        arrayStride: VERTEX_BYTES,
        attributes: ['float32x3', 'float32x3', 'float32x2', 'unorm8x4'].map((fmt, shaderLocation) => ({
          shaderLocation,
          offset: [0, 12, 24, 32][shaderLocation],
          format: fmt,
        })),
      },
    ]
    const skinnedBuffers = [
      {
        arrayStride: SKINNED_VERTEX_BYTES,
        attributes: ['float32x3', 'float32x3', 'float32x2', 'unorm8x4', 'uint8x4', 'unorm8x4'].map(
          (fmt, shaderLocation) => ({
            shaderLocation,
            offset: [0, 12, 24, 32, 36, 40][shaderLocation],
            format: fmt,
          }),
        ),
      },
    ]
    const tangentBuffers = [
      {
        arrayStride: TANGENT_VERTEX_BYTES,
        attributes: ['float32x3', 'float32x3', 'float32x2', 'unorm8x4', 'float32x4'].map(
          (fmt, shaderLocation) => ({
            shaderLocation,
            offset: [0, 12, 24, 32, 36][shaderLocation],
            format: fmt,
          }),
        ),
      },
    ]
    const skinnedTangentBuffers = [
      {
        arrayStride: SKINNED_TANGENT_VERTEX_BYTES,
        attributes: ['float32x3', 'float32x3', 'float32x2', 'unorm8x4', 'uint8x4', 'unorm8x4', 'float32x4'].map(
          (fmt, shaderLocation) => ({
            shaderLocation,
            offset: [0, 12, 24, 32, 36, 40, 44][shaderLocation],
            format: fmt,
          }),
        ),
      },
    ]
    const vertex = { module, buffers: staticBuffers, entryPoint: 'vertex' }
    const skinVertex = { module, buffers: skinnedBuffers, entryPoint: 'skinVertex' }
    const depthStencil = { format: depthFormat, depthCompare: 'less-equal', depthWriteEnabled: true }
    const sunDepth = { ...depthStencil, depthBias: 1, depthBiasSlopeScale: 1.55 }
    const spotDepth = { ...depthStencil, depthBias: 1, depthBiasSlopeScale: 1.4 }
    const vertexStage = GPUShaderStage.VERTEX
    const pixel = GPUShaderStage.FRAGMENT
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
    const shadowEntries = lights
      ? [...sceneEntries, { binding: 8, visibility: vertexStage | pixel, buffer: { type: 'read-only-storage' } }]
      : sceneEntries
    const skinSceneEntries = skinning
      ? [...shadowEntries, { binding: 7, visibility: vertexStage, buffer: { type: 'read-only-storage' } }]
      : shadowEntries
    this.shadowSceneLayout = groupLayout(shadowEntries)
    const shadowLayout = d.createPipelineLayout({ bindGroupLayouts: [this.shadowSceneLayout] })
    const cutoutLayout = d.createPipelineLayout({ bindGroupLayouts: [this.shadowSceneLayout, this.materialLayout] })
    const createPipe =
      typeof d.createRenderPipelineAsync === 'function'
        ? (desc) => d.createRenderPipelineAsync(desc)
        : (desc) => Promise.resolve(d.createRenderPipeline(desc))
    this.createPipe = createPipe
    const worldKb = Math.max(1, (world?.length || 0) / 1024)
    const lensKb = Math.max(1, (lens?.length || 0) / 1024)
    // Scale world vs post pipeline weights by shader module size so large world shaders
    // do not jump straight to ~75% as soon as trivial fullscreen passes finish compiling.
    const worldScale = Math.max(1, Math.min(8, worldKb / 16))
    const lensScale = Math.max(1, Math.min(4, lensKb / 16))
    const coreSpecs = []
    const bgSpecs = []
    let totalWeight = 0
    let doneWeight = 0
    let doneCount = 0
    const queuePipe = (desc, weight, assign) => {
      totalWeight += weight
      coreSpecs.push({ desc, weight, assign })
    }
    const queueBg = (desc, assign, optional = false) => {
      bgSpecs.push({ desc, assign, optional })
    }
    const queueLazy = (key, desc, assign) => {
      this.lazyPipes.set(key, { desc, assign, started: false, promise: null })
    }

    queuePipe(
      {
        layout: shadowLayout,
        vertex: { ...vertex, entryPoint: 'shadow' },
        depthStencil: sunDepth,
      },
      1 + 0.25 * worldScale,
      (p) => {
        this.depth = p
      },
    )
    if (this.shaders.localShadow) {
      queueBg(
        {
          layout: shadowLayout,
          vertex: { ...vertex, entryPoint: 'localShadow' },
          depthStencil: spotDepth,
        },
        (p) => {
          this.spot = p
        },
      )
    }
    for (let k = 0; k < this.lamps; k++) {
      queueBg(
        {
          layout: shadowLayout,
          vertex: { ...vertex, entryPoint: lampEntry('lampShadow', k) },
          depthStencil: spotDepth,
        },
        (p) => {
          this.lampDepth[k] = p
        },
      )
    }
    if (this.shaders.cutoutShadow) {
      queueBg(
        {
          layout: cutoutLayout,
          vertex: { ...vertex, entryPoint: 'cutoutShadow' },
          fragment: { module, entryPoint: 'cutoutFragment', targets: [] },
          depthStencil: sunDepth,
        },
        (p) => {
          this.cutout = p
        },
      )
    }
    // Only games that ask for either pass, and so mark their position `@invariant`, get the prepass.
    const usePrepass =
      this.shaders.cutoutSolid === true && (this.shaders.cutoutPrepass === true || this.shaders.splitSolid === true)
    const useCutoutPrepass = usePrepass && this.shaders.cutoutPrepass === true
    const useCloudHalf = cloudHalf === true && temporal === true && usePrepass
    this.worldSceneLayout = groupLayout([
      ...sceneEntries,
      { binding: 2, texture: { sampleType: 'depth' } },
      { binding: 3, sampler: { type: 'comparison' } },
      { binding: 4, texture: {} },
      { binding: 5, texture: { sampleType: 'depth' } },
      { binding: 6, sampler: {} },
      ...(skinning ? [{ binding: 7, visibility: vertexStage, buffer: { type: 'read-only-storage' } }] : []),
      ...(lights ? [{ binding: 8, visibility: vertexStage | pixel, buffer: { type: 'read-only-storage' } }] : []),
      ...(lampShadow ? [{ binding: 9, texture: { sampleType: 'depth' } }] : []),
      ...(useCloudHalf ? [{ binding: 10, texture: {} }] : []),
    ])
    const prepassLayout = d.createPipelineLayout({ bindGroupLayouts: [this.worldSceneLayout] })
    const layout = d.createPipelineLayout({ bindGroupLayouts: [this.worldSceneLayout, this.materialLayout] })
    const solidTargets = gbuffer ? [{ format: hdr }, { format }] : [{ format: hdr }]
    if (useCloudHalf) {
      this.cloudLayout = groupLayout([
        { binding: 0, visibility: vertexStage | pixel, buffer: {} },
        { binding: 11, visibility: pixel, buffer: {} },
        { binding: 12, visibility: pixel, texture: { sampleType: 'depth' } },
      ])
      queuePipe(
        {
          layout: d.createPipelineLayout({ bindGroupLayouts: [this.cloudLayout] }),
          vertex: { module: skyMod, entryPoint: 'cloudScreen' },
          fragment: { module: skyMod, entryPoint: 'clouds', targets: [{ format: hdr }] },
        },
        1 + 0.5 * worldScale,
        (p) => {
          this.cloudPipe = p
        },
      )
    }
    const solidDepthStencil = usePrepass
      ? { ...depthStencil, depthWriteEnabled: false }
      : depthStencil
    // Some drivers round the same position differently from pipeline to pipeline, `@invariant` or not, and a test for
    // equal depth then leaves black holes. So the prepass lies a hair behind the surfaces that are shaded afterwards.
    const prepassDepth = { ...depthStencil, depthBias: 4, depthBiasSlopeScale: 0.1 }
    const cutoutDepthStencil = useCutoutPrepass ? solidDepthStencil : depthStencil
    this.cutoutPrepass = null
    this.skinCutoutPrepass = null
    this.solidLean = null
    this.altSolidLean = null
    this.skyLean = null
    const solidEntry = this.shaders.splitSolid ? 'solidFragment' : 'fragment'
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
    if (usePrepass) {
      queuePipe(
        {
          layout: prepassLayout,
          vertex,
          depthStencil: prepassDepth,
        },
        0.5,
        (p) => {
          this.prepass = p
        },
      )
    }
    const regTier = (name, desc, enabled = Boolean(this.shaders.tierVariants)) => {
      if (enabled) this.tierDescs.set(name, desc)
      if (enabled && this.tierBootLow && desc?.fragment) {
        return {
          ...desc,
          fragment: {
            ...desc.fragment,
            constants: { ...(desc.fragment.constants || {}), MAX_TIER: 0 },
          },
        }
      }
      return desc
    }
    const assignTier = (name, assign) => (p) => {
      assign(p)
      if (this.tierBootLow && this.tierDescs.has(name)) {
        this.tierPipes.set(`${name}:0`, { pipe: p, queued: false, pending: false, failed: false })
      }
    }
    queuePipe(
      regTier('solid', {
        layout,
        vertex,
        fragment: { module, entryPoint: solidEntry, targets: solidTargets },
        depthStencil: solidDepthStencil,
      }),
      6 + 4.5 * worldScale,
      assignTier('solid', (p) => {
        this.solid = p
      }),
    )
    if (this.shaders.splitSolid) {
      queuePipe(
        regTier('altSolid', {
          layout,
          vertex,
          fragment: { module, entryPoint: 'altSolidFragment', targets: solidTargets },
          depthStencil: solidDepthStencil,
        }),
        4 + 3 * worldScale,
        assignTier('altSolid', (p) => {
          this.altSolid = p
        }),
      )
    }
    if (this.shaders.leanVariants) {
      queueBg(
        regTier('mistLean', {
          layout,
          vertex,
          fragment: { module, entryPoint: 'mistFragment', constants: { LEAN: 1 }, targets: mistTargets },
          depthStencil: { ...depthStencil, depthWriteEnabled: false },
        }),
        assignTier('mistLean', (p) => {
          this.mistLean = p
        }),
        true,
      )
      queueBg(
        {
          layout,
          vertex: { ...vertex, module: skyMod },
          fragment: { module: skyMod, entryPoint: 'skyFragment', constants: { LEAN: 1 }, targets: solidTargets },
          depthStencil,
        },
        (p) => {
          this.skyLean = p
        },
        true,
      )
      if (this.shaders.splitSolid) {
        queueBg(
          regTier('altSolidLean', {
            layout,
            vertex,
            fragment: { module, entryPoint: 'altSolidFragment', constants: { LEAN: 1 }, targets: solidTargets },
            depthStencil: solidDepthStencil,
          }),
          assignTier('altSolidLean', (p) => {
            this.altSolidLean = p
          }),
          true,
        )
      }
      if (this.shaders.cutoutSolid) {
        queueBg(
          regTier('solidCutoutLean', {
            layout,
            vertex,
            fragment: { module, entryPoint: 'cutoutSolidFragment', constants: { LEAN: 1 }, targets: solidTargets },
            depthStencil: cutoutDepthStencil,
          }),
          assignTier('solidCutoutLean', (p) => {
            this.solidCutoutLean = p
          }),
          true,
        )
      }
      queueBg(
        regTier('solidLean', {
          layout,
          vertex,
          fragment: { module, entryPoint: solidEntry, constants: { LEAN: 1 }, targets: solidTargets },
          depthStencil: solidDepthStencil,
        }),
        assignTier('solidLean', (p) => {
          this.solidLean = p
        }),
        true,
      )
    }
    // Named cutouts route straight to the cutout list. Until both passes exist the
    // entire list disappears, so include its shared fallback in the first frame.
    const namedCutouts = this.matSpecs.some((s) => s.stage === 'cutout')
    const queueCutout = (desc, weight, assign) =>
      namedCutouts ? queuePipe(desc, weight, assign) : queueBg(desc, assign)
    if (useCutoutPrepass) {
      queueCutout(
        {
          layout,
          vertex: { ...vertex, module: prepassCutMod },
          fragment: { module: prepassCutMod, entryPoint: 'cutoutPrepassFragment', targets: [] },
          depthStencil: prepassDepth,
        },
        0.5,
        (p) => {
          this.cutoutPrepass = p
        },
      )
    }
    if (this.shaders.cutoutSolid) {
      queueCutout(
        regTier('solidCutout', {
          layout,
          vertex,
          fragment: { module, entryPoint: 'cutoutSolidFragment', targets: solidTargets },
          depthStencil: cutoutDepthStencil,
        }),
        2 + 1.5 * worldScale,
        assignTier('solidCutout', (p) => {
          this.solidCutout = p
        }),
      )
    }
    if (this.shaders.field) {
      queuePipe(
        {
          layout,
          vertex: { module, entryPoint: 'fieldVertex' },
          fragment: { module, entryPoint: 'fieldFragment', targets: solidTargets },
          depthStencil,
        },
        2 + 1.5 * worldScale,
        (p) => {
          this.field = p
        },
      )
    }
    if (this.shaders.reflection) {
      queueBg(
        {
          layout,
          vertex,
          fragment: { module, entryPoint: 'mirrorFragment', targets: [{ format: this.hdrRgb }] },
          depthStencil,
        },
        (p) => {
          this.mirrorSolid = p
        },
      )
    }
    queuePipe(
      {
        layout,
        vertex: { ...vertex, module: skyMod },
        fragment: { module: skyMod, entryPoint: 'skyFragment', targets: solidTargets },
        depthStencil,
      },
      1 + 0.75 * worldScale,
      (p) => {
        this.skyPipe = p
      },
    )
    const separateMirrorSky = this.shaders.reflection && (this.hdrRgb !== hdr || gbuffer)
    if (separateMirrorSky) {
      queueBg(
        {
          layout,
          vertex: { ...vertex, module: skyMod },
          fragment: { module: skyMod, entryPoint: 'skyFragment', targets: [{ format: this.hdrRgb }] },
          depthStencil,
        },
        (p) => {
          this.mirrorSkyPipe = p
        },
      )
    }
    queuePipe(
      regTier('mist', {
        layout,
        vertex,
        depthStencil: { ...depthStencil, depthWriteEnabled: false },
        fragment: { module, entryPoint: 'mistFragment', targets: mistTargets },
      }),
      2 + 2.5 * worldScale,
      assignTier('mist', (p) => {
        this.mist = p
      }),
    )
    if (skinning) {
      this.skinShadowSceneLayout = groupLayout(skinSceneEntries)
      const skinShadowLayout = d.createPipelineLayout({ bindGroupLayouts: [this.skinShadowSceneLayout] })
      const skinCutoutLayout = d.createPipelineLayout({
        bindGroupLayouts: [this.skinShadowSceneLayout, this.materialLayout],
      })
      queueBg(
        {
          layout: skinShadowLayout,
          vertex: { ...skinVertex, entryPoint: 'skinShadow' },
          depthStencil: sunDepth,
        },
        (p) => {
          this.skinDepth = p
        },
      )
      if (this.shaders.localShadow) {
        queueBg(
          {
            layout: skinShadowLayout,
            vertex: { ...skinVertex, entryPoint: 'skinLocalShadow' },
            depthStencil: spotDepth,
          },
          (p) => {
            this.skinSpot = p
          },
        )
      }
      for (let k = 0; k < this.lamps; k++) {
        queueBg(
          {
            layout: skinShadowLayout,
            vertex: { ...skinVertex, entryPoint: lampEntry('skinLampShadow', k) },
            depthStencil: spotDepth,
          },
          (p) => {
            this.skinLampDepth[k] = p
          },
        )
      }
      if (this.shaders.cutoutShadow) {
        queueLazy(
          'skinCutout',
          {
            layout: skinCutoutLayout,
            vertex: { ...skinVertex, entryPoint: 'skinCutoutShadow' },
            fragment: { module, entryPoint: 'cutoutFragment', targets: [] },
            depthStencil: sunDepth,
          },
          (p) => {
            this.skinCutout = p
          },
        )
      }
      if (usePrepass) {
        queuePipe(
          {
            layout: prepassLayout,
            vertex: skinVertex,
            depthStencil: prepassDepth,
          },
          0.5,
          (p) => {
            this.skinPrepass = p
          },
        )
      }
      queueBg(
        regTier('skinSolid', {
          layout,
          vertex: skinVertex,
          fragment: { module, entryPoint: solidEntry, targets: solidTargets },
          depthStencil: solidDepthStencil,
        }),
        assignTier('skinSolid', (p) => {
          this.skinSolid = p
        }),
      )
      if (this.shaders.splitSolid) {
        queueLazy(
          'skinAltSolid',
          {
            layout,
            vertex: skinVertex,
            fragment: { module, entryPoint: 'altSolidFragment', targets: solidTargets },
            depthStencil: solidDepthStencil,
          },
          (p) => {
            this.skinAltSolid = p
          },
        )
      }
      if (useCutoutPrepass) {
        queueBg(
          {
            layout,
            vertex: { ...skinVertex, module: prepassCutMod },
            fragment: { module: prepassCutMod, entryPoint: 'cutoutPrepassFragment', targets: [] },
            depthStencil: prepassDepth,
          },
          (p) => {
            this.skinCutoutPrepass = p
          },
        )
      }
      if (this.shaders.cutoutSolid) {
        queueBg(
          regTier('skinSolidCutout', {
            layout,
            vertex: skinVertex,
            fragment: { module, entryPoint: 'cutoutSolidFragment', targets: solidTargets },
            depthStencil: cutoutDepthStencil,
          }),
          assignTier('skinSolidCutout', (p) => {
            this.skinSolidCutout = p
          }),
        )
      }
      if (this.shaders.reflection) {
        queueLazy(
          'skinMirror',
          {
            layout,
            vertex: skinVertex,
            fragment: { module, entryPoint: 'mirrorFragment', targets: [{ format: this.hdrRgb }] },
            depthStencil,
          },
          (p) => {
            this.skinMirror = p
          },
        )
      }
      queueLazy(
        'skinMist',
        {
          layout,
          vertex: skinVertex,
          depthStencil: { ...depthStencil, depthWriteEnabled: false },
          fragment: { module, entryPoint: 'mistFragment', targets: mistTargets },
        },
        (p) => {
          this.skinMist = p
        },
      )
    }
    // Optional named per-surface material pipelines (slots 1..=15).
    for (let idx = 0; idx < this.matSpecs.length; idx++) {
      const spec = this.matSpecs[idx]
      const matMod = spec.wgsl ? d.createShaderModule({ code: spec.wgsl }) : module
      const matKb = Math.max(1, ((spec.wgsl || world)?.length || 0) / 1024)
      const matWeight = Math.max(0.5, Math.min(4, matKb / 16))
      const matTargets = spec.stage === 'mist' ? mistTargets : solidTargets
      const matDepth =
        spec.stage === 'mist'
          ? { ...depthStencil, depthWriteEnabled: false }
          : spec.stage === 'cutout'
            ? cutoutDepthStencil
            : solidDepthStencil
      const matConsts = spec.lean ? { LEAN: 1 } : undefined
      const matStaticVert = {
        module: matMod,
        buffers: spec.tangent ? tangentBuffers : staticBuffers,
        entryPoint: spec.vertex || 'vertex',
      }
      const baseDesc = {
        layout,
        vertex: matStaticVert,
        fragment: {
          module: matMod,
          entryPoint: spec.fragment,
          ...(matConsts ? { constants: matConsts } : {}),
          targets: matTargets,
        },
        depthStencil: matDepth,
      }
      const matBootDesc = spec.tierVariants ? regTier(`mat:${idx}`, baseDesc, true) : baseDesc
      const matAssign = spec.tierVariants
        ? assignTier(`mat:${idx}`, (p) => {
            this.matPipes[idx].base = p
          })
        : (p) => {
            this.matPipes[idx].base = p
          }
      if (spec.lean) {
        queueBg(matBootDesc, matAssign, true)
      } else {
        queuePipe(matBootDesc, matWeight, matAssign)
      }
      if (skinning && spec.skinVertex) {
        const skinDesc = {
          layout,
          vertex: {
            module: matMod,
            buffers: spec.tangent ? skinnedTangentBuffers : skinnedBuffers,
            entryPoint: spec.skinVertex,
          },
          fragment: {
            module: matMod,
            entryPoint: spec.fragment,
            ...(matConsts ? { constants: matConsts } : {}),
            targets: matTargets,
          },
          depthStencil: matDepth,
        }
        const skinBootDesc = spec.tierVariants ? regTier(`matSkin:${idx}`, skinDesc, true) : skinDesc
        const skinAssign = spec.tierVariants
          ? assignTier(`matSkin:${idx}`, (p) => {
              this.matPipes[idx].skin = p
            })
          : (p) => {
              this.matPipes[idx].skin = p
            }
        queueBg(skinBootDesc, skinAssign)
      }
    }
    const queueFullscreen = (entryPoint, fmt, weight, assign) =>
      queuePipe(
        {
          layout: 'auto',
          vertex: { module: post, entryPoint: 'screen' },
          fragment: { module: post, entryPoint, targets: [{ format: fmt }] },
        },
        weight,
        assign,
      )
    queueFullscreen('copy', format, 0.5, (p) => {
      this.copy = p
    })
    queueFullscreen('copy', this.hdrRgb, 0.5, (p) => {
      this.copyLight = p
    })
    queueFullscreen('tent', this.hdrRgb, 0.5, (p) => {
      this.tentLight = p
    })
    queueFullscreen('bright', this.hdrRgb, 0.5, (p) => {
      this.bright = p
    })
    if (temporal) {
      const baseResolveEntries = [
        { binding: 0, texture: {} },
        { binding: 1, sampler: {} },
        ...(postScene ? [{ binding: 3, buffer: {} }] : []),
        ...(gbuffer ? [{ binding: 4, texture: {} }, { binding: 5, texture: {} }] : []),
        { binding: 6, texture: {} },
        { binding: 7, texture: { sampleType: 'depth' } },
        { binding: 8, buffer: {} },
      ]
      if (giHalf) {
        this.giLayout = groupLayout(baseResolveEntries)
        queuePipe(
          {
            layout: d.createPipelineLayout({ bindGroupLayouts: [this.giLayout] }),
            vertex: { module: post, entryPoint: 'screen' },
            fragment: { module: post, entryPoint: 'gi', targets: [{ format: hdr }] },
          },
          1.5 * lensScale,
          (p) => {
            this.giPipe = p
          },
        )
        this.resolveLayout = groupLayout([...baseResolveEntries, { binding: 9, texture: {} }])
      } else {
        this.giLayout = null
        this.giPipe = null
        this.resolveLayout = groupLayout(baseResolveEntries)
      }
      queuePipe(
        {
          layout: d.createPipelineLayout({ bindGroupLayouts: [this.resolveLayout] }),
          vertex: { module: post, entryPoint: 'screen' },
          fragment: { module: post, entryPoint: 'resolve', targets: [{ format: hdr }] },
        },
        1.5 * lensScale,
        (p) => {
          this.resolve = p
        },
      )
    } else {
      this.giLayout = null
      this.giPipe = null
      this.resolveLayout = null
      this.resolve = null
    }
    if (postScene || gbuffer) {
      this.lensLayout = groupLayout([
        { binding: 0, texture: {} },
        { binding: 1, sampler: {} },
        { binding: 2, texture: {} },
        ...(postScene ? [{ binding: 3, buffer: {} }] : []),
        ...(gbuffer ? [{ binding: 4, texture: {} }, { binding: 5, texture: {} }] : []),
      ])
      const lensPipelineLayout = d.createPipelineLayout({ bindGroupLayouts: [this.lensLayout] })
      queuePipe(
        {
          layout: lensPipelineLayout,
          vertex: { module: post, entryPoint: 'screen' },
          fragment: { module: post, entryPoint: 'lens', targets: [{ format: this.output }] },
        },
        1.5 * lensScale,
        (p) => {
          this.lens = p
        },
      )
    } else {
      this.lensLayout = null
      queueFullscreen('lens', this.output, 1.5 * lensScale, (p) => {
        this.lens = p
      })
    }

    const totalCount = coreSpecs.length
    onProgress?.(0, totalWeight, { doneCount: 0, totalCount })
    await Promise.all(
      coreSpecs.map(({ desc, weight, assign }) => {
        const t0 = performance.now()
        const label = desc.fragment?.entryPoint || desc.vertex?.entryPoint || 'pipe'
        return createPipe(desc).then((pipeline) => {
          this.recordCompile(label, performance.now() - t0)
          assign(pipeline)
          doneWeight += weight
          doneCount++
          onProgress?.(doneWeight, totalWeight, { doneCount, totalCount })
        })
      }),
    )
    if (!separateMirrorSky) this.mirrorSkyPipe = this.skyPipe
    this.bindShadowGroups()
    const white = this.texture(1, 1, format)
    d.queue.writeTexture(
      { texture: white },
      new Uint8Array([255, 255, 255, 255]),
      {},
      { width: 1, height: 1 },
    )
    this.material(0, white)
    // Warm up secondary surface/skinned pipelines with bounded concurrency right after the core
    // frame-1 pipelines resolve so orbit / startup renders immediately without overwhelming
    // macOS MTLCompilerService XPC workers with 20+ simultaneous compilations.
    // Compile required pipelines (solidCutout, cutoutPrepass, skinSolid, shadow pipes)
    // ahead of optional lean variants so foliage and skinned characters never wait behind lean shaders.
    if (bgSpecs.length && !this.disposed) {
      bgSpecs.sort((a, b) => Number(a.optional) - Number(b.optional))
      let nextBg = 0
      const runBgWorker = async () => {
        while (!this.disposed && nextBg < bgSpecs.length) {
          const { desc, assign, optional } = bgSpecs[nextBg++]
          const t0 = performance.now()
          const label = desc.fragment?.entryPoint || desc.vertex?.entryPoint || 'pipe'
          let attempt = 0
          while (!this.disposed) {
            try {
              const pipeline = await createPipe(desc)
              this.recordCompile(label, performance.now() - t0)
              if (!this.disposed) assign(pipeline)
              break
            } catch (err) {
              if (attempt++ === 0 && /XPC_ERROR_CONNECTION_INTERRUPTED|interrupted connection/i.test(String(err))) {
                await new Promise((r) => setTimeout(r, 150))
                continue
              }
              if (!this.disposed) {
                if (optional) console.warn(`Optional pipeline ${label} skipped, using fallback:`, err?.message || err)
                else this.onBgError?.(err)
              }
              break
            }
          }
        }
      }
      const workers = Math.min(3, bgSpecs.length)
      this.warmup = Promise.all(Array.from({ length: workers }, runBgWorker))
    }
  }

  ensureShadowTargets(compact) {
    const want = Boolean(compact || this.mobile)
    if (this.compactShadows === want && this.shadow) return
    this.compactShadows = want
    this.shadow?.destroy()
    this.lampShadow?.destroy()
    this.spotLamp?.destroy()
    const shadowSize = want ? 1024 : 2048
    this.shadow = this.texture(shadowSize, shadowSize, depthFormat)
    this.shadowView = this.shadow.createView()
    const localSize = this.shaders.localShadow ? shadowSize / 2 : 1
    this.lampShadow = this.texture(localSize, localSize, depthFormat)
    this.lampShadowView = this.lampShadow.createView()
    const spotLampSize = this.lamps > 1 ? (want ? 1024 : 2048) : this.lamps ? 512 : 1
    this.spotLamp = this.texture(spotLampSize, spotLampSize, depthFormat)
    this.spotLampView = this.spotLamp.createView()
    this.shadowPassDesc = { colorAttachments: [], depthStencilAttachment: zTarget(this.shadowView, 'store') }
    this.spotPassDesc = { colorAttachments: [], depthStencilAttachment: zTarget(this.lampShadowView, 'store') }
    this.lampPassDesc = { colorAttachments: [], depthStencilAttachment: zTarget(this.spotLampView, 'store') }
    this.shadowClear = false
    this.spotClear = false
    this.lampClear = false
    if (this.mirrorFullView) this.bindWorldGroups(this.mirrorFullView)
  }

  bindShadowGroups() {
    const baseEntries = [
      [0, { buffer: this.sceneBuffer }],
      [1, { buffer: this.drawBuffer }],
      ...(this.lightsBuffer ? [[8, { buffer: this.lightsBuffer }]] : []),
    ]
    this.depthGroup = this.groupExplicit(this.shadowSceneLayout, baseEntries)
    this.spotGroup = this.shaders.localShadow ? this.depthGroup : null
    this.cutoutGroup = this.shaders.cutoutShadow ? this.depthGroup : null
    if (this.shaders.skinning) {
      this.skinDepthGroup = this.groupExplicit(this.skinShadowSceneLayout, [
        ...baseEntries,
        [7, { buffer: this.paletteBuffer }],
      ])
    }
  }

  bindWorldGroups(mirrorView, cloudView = this.cloudView) {
    const lighting = (view, cloudsView) =>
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
        ...(this.shaders.lampShadow ? [[9, this.spotLampView]] : []),
        ...(this.cloudLayout ? [[10, cloudsView]] : []),
      ])
    this.world = lighting(mirrorView, cloudView)
    this.reflected = lighting(this.assets.get(0).view, this.assets.get(0).view)
  }

  ensureDrawCapacity(cpuNeeded, gpuNeeded = cpuNeeded) {
    if (cpuNeeded > this.drawCap) {
      let next = this.drawCap
      while (next < cpuNeeded && next < MAX_DRAWS) next = Math.min(MAX_DRAWS, next * 2)
      this.drawCap = next
      this.draws = new ArrayBuffer(next * 96)
      this.drawF = new Float32Array(this.draws)
      this.drawU = new Uint32Array(this.draws)
      while (this.pool.length < next) this.pool.push(makeItem())
    }
    if (gpuNeeded > this.gpuDrawCap) {
      let nextGpu = this.gpuDrawCap
      while (nextGpu < gpuNeeded && nextGpu < MAX_GPU_DRAWS) nextGpu = Math.min(MAX_GPU_DRAWS, nextGpu * 2)
      this.gpuDrawCap = nextGpu
      this.drawBuffer.destroy()
      this.drawBuffer = this.buffer(nextGpu * 96, GPUBufferUsage.STORAGE)
      this.indirect?.notifyDrawBufferChanged()
      this.bindShadowGroups()
      if (this.mirrorFullView) this.bindWorldGroups(this.mirrorFullView)
    }
  }

  material(id, tex, mips = tex.mipLevelCount || 1, byteSize = tex.width * tex.height * 4, genMips = true, texFormat = format) {
    const oldAsset = this.assets.get(id)
    if (oldAsset?.texture) {
      this.imageBytes -= oldAsset.byteSize ?? oldAsset.texture.width * oldAsset.texture.height * 4
      oldAsset.texture.destroy()
    }
    this.imageBytes += byteSize
    if (this.imageBytes > this.textureBudget) throw Error('Texture budget exceeded')
    const view = tex.createView()
    const mipSteps = genMips && mips > 1 ? this.chain(tex, this.copy) : null
    let group
    if (this.shaders.auxTexture) {
      this.matPairs.clear()
      const whiteView = id === 0 ? view : this.assets.get(0).view
      group = this.groupExplicit(this.materialLayout, [
        [0, view],
        [1, this.repeat],
        [2, whiteView],
      ])
    } else {
      group = this.groupExplicit(this.materialLayout, [
        [0, view],
        [1, this.repeat],
      ])
    }
    const asset = { texture: tex, view, group, mips, mipSteps, byteSize, format: texFormat }
    this.assets.set(id, asset)
    return asset
  }

  materialGroup(albedoId, auxId, fallbackGroup) {
    if (!this.shaders.auxTexture || !auxId) return this.assets.get(albedoId)?.group ?? fallbackGroup
    const key = ((albedoId & 0x3ff) << 10) | (auxId & 0x3ff)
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
    this.stagedBitmaps.delete(slot)
    const { width: w, height: h } = source
    const compBits = source.rgba ? (source.flags & TEX_COMPRESSED_MASK) : 0
    if (compBits !== 0) {
      let compFmt = null
      if (compBits === TEX_BC7 && this.hasBc) compFmt = 'bc7-rgba-unorm'
      else if (compBits === TEX_BC3 && this.hasBc) compFmt = 'bc3-rgba-unorm'
      else if (compBits === TEX_ASTC_4X4 && this.hasAstc) compFmt = 'astc-4x4-unorm'
      if (!compFmt) return
      const wantsMip = Boolean(source.flags & TEX_MIPMAP)
      const mips = wantsMip ? 1 + Math.floor(Math.log2(Math.max(w, h))) : 1
      const raw = source.rgba instanceof Uint8Array ? source.rgba : new Uint8Array(source.rgba)
      let asset = this.assets.get(slot)
      if (
        !asset ||
        asset.format !== compFmt ||
        asset.mips !== mips ||
        asset.texture.width !== w ||
        asset.texture.height !== h
      ) {
        const tex = this.device.createTexture({
          size: [w, h],
          format: compFmt,
          mipLevelCount: mips,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        })
        asset = this.material(slot, tex, mips, raw.byteLength, false, compFmt)
      }
      let offset = 0
      let mw = w
      let mh = h
      for (let level = 0; level < mips; level++) {
        const bw = Math.ceil(mw / 4)
        const bh = Math.ceil(mh / 4)
        const levelBytes = bw * bh * 16
        this.device.queue.writeTexture(
          { texture: asset.texture, mipLevel: level },
          raw.subarray(offset, offset + levelBytes),
          { bytesPerRow: bw * 16, rowsPerImage: bh },
          [bw * 4, bh * 4],
        )
        offset += levelBytes
        mw = Math.max(1, mw >> 1)
        mh = Math.max(1, mh >> 1)
      }
      return
    }
    // Evicting an unused 2D-only slot with a 1x1 transparent placeholder needs no 3D GPU texture.
    if (
      source.rgba &&
      w === 1 &&
      h === 1 &&
      !this.assets.has(slot) &&
      source.rgba.byteLength >= 4 &&
      new Uint8Array(source.rgba.buffer ?? source.rgba, source.rgba.byteOffset ?? 0, 4).every((b) => b === 0)
    ) {
      return
    }
    const wantsMip = !source.rgba || Boolean(source.flags & 4)
    const mips = wantsMip ? 1 + Math.floor(Math.log2(Math.max(w, h))) : 1
    // Auto-compress host-decoded ImageBitmap material textures (>= 64x64, 4x4-aligned) to BC7 on GPU
    // for 4x VRAM savings with zero extra network bytes.
    if (this.bc7 && !source.rgba && w >= 64 && h >= 64 && (w & 3) === 0 && (h & 3) === 0) {
      const staging = this.texture(w, h, format, mips)
      this.device.queue.copyExternalImageToTexture({ source }, { texture: staging }, [w, h])
      const mipSteps = mips > 1 ? this.chain(staging, this.copy) : null
      const dst = this.device.createTexture({
        size: [w, h],
        format: 'bc7-rgba-unorm',
        mipLevelCount: mips,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      const enc = this.device.createCommandEncoder()
      if (mipSteps) this.downsample(enc, mipSteps)
      const compBytes = this.bc7.encodeMipChain(enc, staging, dst, mips)
      this.device.queue.submit([enc.finish()])
      staging.destroy()
      this.material(slot, dst, mips, compBytes, false, 'bc7-rgba-unorm')
      return
    }
    let asset = this.assets.get(slot)
    if (!asset || asset.format !== format || asset.mips !== mips || asset.texture.width !== w || asset.texture.height !== h) {
      const tex = this.texture(w, h, format, mips)
      const mipBytes = mips > 1 ? Math.ceil((w * h * 4 * 4) / 3) : w * h * 4
      asset = this.material(slot, tex, mips, mipBytes)
    }
    if (source.rgba) {
      let uploadBytes = source.rgba
      if ((source.flags & TEX_INDEXED) !== 0) {
        const src = source.rgba instanceof Uint8Array ? source.rgba : new Uint8Array(source.rgba)
        const count = w * h
        const expanded = new Uint8Array(count * 4)
        for (let i = 0; i < count; i++) {
          const palOff = src[1024 + i] << 2
          const dstOff = i << 2
          expanded[dstOff] = src[palOff]
          expanded[dstOff + 1] = src[palOff + 1]
          expanded[dstOff + 2] = src[palOff + 2]
          expanded[dstOff + 3] = src[palOff + 3]
        }
        uploadBytes = expanded
      }
      this.device.queue.writeTexture({ texture: asset.texture }, uploadBytes, { bytesPerRow: 4 * w }, [w, h])
    } else {
      this.device.queue.copyExternalImageToTexture({ source }, { texture: asset.texture }, [w, h])
    }
    if (asset.mipSteps) {
      if (batchEncoder) {
        batchEncoder.enc ??= this.device.createCommandEncoder()
        this.downsample(batchEncoder.enc, asset.mipSteps)
      } else {
        const encoder = this.device.createCommandEncoder()
        this.downsample(encoder, asset.mipSteps)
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
    if (m.op === MESH_OP_INSTANCES) {
      this.indirect?.upload(m, this.geometryBudget, this.meshBytes)
      return
    }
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
    const stride = vertexStride(m.flags)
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
      const indBytes = this.indirect?.totalBytes ?? 0
      let nextV = vFit ? old.v.size : vLen > old.v.size ? Math.min(Math.max(vLen, old.v.size * 2), vLen * 2) : vLen
      let nextI = iFit
        ? (old.i?.size ?? 0)
        : iLen === 0
          ? 0
          : old.i && iLen > old.i.size
            ? Math.min(Math.max(iLen, old.i.size * 2), iLen * 2)
            : iLen
      if (this.meshBytes + indBytes - oldBytes + nextV + nextI > this.geometryBudget) {
        nextV = vFit ? old.v.size : vLen
        nextI = iFit ? (old.i?.size ?? 0) : iLen
      }
      const totalBytes = this.meshBytes - oldBytes + nextV + nextI
      if (totalBytes + indBytes > this.geometryBudget) throw Error('Geometry budget exceeded')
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
    const indBytes = this.indirect?.totalBytes ?? 0
    if (this.meshBytes + indBytes + vLen + iLen > this.geometryBudget) throw Error('Geometry budget exceeded')
    this.meshBytes += vLen + iLen
    const v = this.buffer(vLen, GPUBufferUsage.VERTEX, m.vertices, vLen)
    const i = iLen ? this.buffer(iLen, GPUBufferUsage.INDEX, m.indices, iLen) : null
    this.meshes.set(m.meshId, { v, i, material: m.texId, count, flags: m.flags })
  }

  chain(tex, pipeline) {
    const slices = Array.from({ length: tex.mipLevelCount }, (_, baseMipLevel) =>
      tex.createView({ baseMipLevel, mipLevelCount: 1 }),
    )
    return slices
      .slice(1)
      .map((out, i) => [pipeline, { colorAttachments: [colorTarget(out)] }, this.group(pipeline, 0, slices[i], this.smooth)])
  }

  downsample(encoder, steps) {
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]
      this.screenPass(encoder, s[0], s[1], s[2])
    }
  }

  screenPass(encoder, pipeline, passDesc, group) {
    const pass = encoder.beginRenderPass(passDesc)
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, group)
    pass.draw(3)
    pass.end()
  }

  resize(w, h, dispW = w, dispH = h) {
    if (dispW !== this.dispW || dispH !== this.dispH) {
      this.dispW = this.canvas.width = dispW
      this.dispH = this.canvas.height = dispH
      this.emptyClearColor = -1
    }
    if (w === this.w && h === this.h) return
    this.w = w
    this.h = h
    for (const tex of this.targets) tex.destroy()
    const halfW = Math.max(1, w >> 1)
    const halfH = Math.max(1, h >> 1)
    const mirW = this.shaders.reflection ? Math.max(1, w >> 2) : 1
    const mirH = this.shaders.reflection ? Math.max(1, h >> 2) : 1
    const mips = Math.min(6, 1 + Math.floor(Math.log2(Math.max(halfW, halfH))))
    const mirMips = Math.min(4, 1 + Math.floor(Math.log2(Math.max(mirW, mirH))))
    const color = this.texture(w, h, hdr)
    const z = this.texture(w, h, depthFormat)
    const mirror = this.texture(mirW, mirH, this.hdrRgb, mirMips)
    const mirrorZ = this.texture(mirW, mirH, depthFormat)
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
      this.radMip0PassDesc = { colorAttachments: [colorTarget(this.radianceMip0)] }
    } else {
      this.gbuf = null
      this.radianceMip0 = null
      this.radianceSteps = null
      this.radianceGroup = null
      this.radMip0PassDesc = null
    }
    this.targets = targets
    this.mirrorPassDesc = {
      colorAttachments: [colorTarget(this.mirror)],
      depthStencilAttachment: zTarget(this.mirrorZ, 'discard'),
    }
    this.prepassDesc = this.prepass
      ? {
          colorAttachments: [],
          depthStencilAttachment: zTarget(this.z, 'store'),
        }
      : null
    this.worldPassDesc = {
      colorAttachments: this.gbuf ? [colorTarget(this.color), gbufTarget(this.gbuf)] : [colorTarget(this.color)],
      depthStencilAttachment: this.prepass
        ? {
            view: this.z,
            depthLoadOp: 'load',
            depthStoreOp: this.shaders.temporal ? 'store' : 'discard',
          }
        : zTarget(this.z, this.shaders.temporal ? 'store' : 'discard'),
    }
    this.brightPassDesc = { colorAttachments: [colorTarget(this.glow)] }
    this.reflSteps = this.chain(mirror, this.copyLight)
    this.blurSteps = this.chain(glow, this.tentLight)
    const glowFull = glow.createView()
    const makeFinalGroup = (srcView) =>
      this.lensLayout
        ? this.groupExplicit(this.lensLayout, [
            [0, srcView],
            [1, this.smooth],
            [2, glowFull],
            ...(this.shaders.postScene ? [[3, { buffer: this.sceneBuffer }]] : []),
            ...(this.shaders.gbuffer ? [[4, this.gbuf], [5, radianceFull]] : []),
          ])
        : this.group(this.lens, 0, srcView, this.smooth, glowFull)
    if (this.shaders.temporal) {
      const h0 = this.texture(w, h, hdr)
      const h1 = this.texture(w, h, hdr)
      targets.push(h0, h1)
      const v0 = h0.createView()
      const v1 = h1.createView()
      this.resolvePassDescs = [{ colorAttachments: [colorTarget(v0)] }, { colorAttachments: [colorTarget(v1)] }]
      const baseEntries = (prevView) => [
        [0, this.color],
        [1, this.smooth],
        ...(this.shaders.postScene ? [[3, { buffer: this.sceneBuffer }]] : []),
        ...(this.shaders.gbuffer ? [[4, this.gbuf], [5, radianceFull]] : []),
        [6, prevView],
        [7, this.z],
        [8, { buffer: this.temporalBuffer }],
      ]
      if (this.giPipe) {
        const giTex = this.texture(halfW, halfH, hdr)
        targets.push(giTex)
        const giView = giTex.createView()
        this.giPassDesc = { colorAttachments: [colorTarget(giView)] }
        this.giGroups = [
          this.groupExplicit(this.giLayout, baseEntries(v1)),
          this.groupExplicit(this.giLayout, baseEntries(v0)),
        ]
        this.resolveGroups = [
          this.groupExplicit(this.resolveLayout, [...baseEntries(v1), [9, giView]]),
          this.groupExplicit(this.resolveLayout, [...baseEntries(v0), [9, giView]]),
        ]
      } else {
        this.giPassDesc = null
        this.giGroups = null
        this.resolveGroups = [
          this.groupExplicit(this.resolveLayout, baseEntries(v1)),
          this.groupExplicit(this.resolveLayout, baseEntries(v0)),
        ]
      }
      this.lightGroups = [
        this.group(this.bright, 0, v0, this.smooth),
        this.group(this.bright, 0, v1, this.smooth),
      ]
      this.finalGroups = [makeFinalGroup(v0), makeFinalGroup(v1)]
      this.histIdx = 0
      this.histValid = false
    } else {
      this.giPassDesc = null
      this.giGroups = null
      this.resolvePassDescs = null
      this.resolveGroups = null
      this.lightGroup = this.group(this.bright, 0, this.color, this.smooth)
      this.finalGroup = makeFinalGroup(this.color)
    }
    if (this.cloudLayout) {
      const cloudTex = this.texture(halfW, halfH, hdr)
      targets.push(cloudTex)
      this.cloudView = cloudTex.createView()
      this.cloudPassDesc = { colorAttachments: [colorTarget(this.cloudView)] }
      this.cloudGroup = this.groupExplicit(this.cloudLayout, [
        [0, { buffer: this.sceneBuffer }],
        [11, { buffer: this.temporalBuffer }],
        [12, this.z],
      ])
    } else {
      this.cloudView = null
      this.cloudPassDesc = null
      this.cloudGroup = null
    }
    this.mirrorFullView = mirror.createView()
    this.bindWorldGroups(this.mirrorFullView, this.cloudView)
    this.mirrorClear = false
  }

  batch(
    pass,
    pipeline,
    group,
    items,
    textured,
    fallbackGroup,
    skinPipeline = null,
    skinGroup = group,
    lazySkinKey = null,
    leanPipeline = null,
    matResolved = null,
  ) {
    const n = items.length
    if (!n) return
    const isField = pipeline !== null && pipeline === this.field
    let activePipe = null
    let activeGroup = null
    let lastMatKey = -1
    let lastMesh = null
    for (let i = 0; i < n; ) {
      const first = items[i]
      const { mesh, material, aux, k, skinned, lean, tangent, matSlot } = first
      const named = matSlot > 0 && matResolved ? matResolved[matSlot - 1] : null
      const namedMatches = Boolean(named && named.tangent === tangent)
      const pipe = namedMatches
        ? skinned
          ? named.skin || (!tangent ? skinPipeline : null)
          : named.base || (!tangent ? pipeline : null)
        : tangent
          ? null
          : skinned
            ? skinPipeline
            : lean && leanPipeline
              ? leanPipeline
              : pipeline
      const grp = skinned ? skinGroup : group
      const matKey = ((material & 0x3ff) << 10) | (aux & 0x3ff)
      let end = i + 1
      if (isField) {
        while (
          end < n &&
          (!textured || (((items[end].material & 0x3ff) << 10) | (items[end].aux & 0x3ff)) === matKey) &&
          items[end].k === k + (end - i)
        ) {
          end++
        }
        if (!pipe) {
          i = end
          continue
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
        pass.draw(3, end - i, 0, k)
        this.lastDrawCalls++
        i = end
        continue
      }
      while (
        end < n &&
        items[end].mesh === mesh &&
        items[end].skinned === skinned &&
        items[end].tangent === tangent &&
        items[end].matSlot === matSlot &&
        (!leanPipeline || matSlot > 0 || items[end].lean === lean) &&
        (!textured || (((items[end].material & 0x3ff) << 10) | (items[end].aux & 0x3ff)) === matKey) &&
        items[end].k === k + (end - i)
      ) {
        end++
      }
      if (!pipe) {
        if (skinned && lazySkinKey) this.ensureLazy(lazySkinKey)
        i = end
        continue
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

  drawIndirectList(pass, pipeline, group, list, textured, fallbackGroup, leanPipeline = null, matResolved = null, isShadow = false) {
    if (!list.length || !this.indirect) return
    const indirectBuf = this.indirect.indirectBuf
    let activePipe = null
    let activeGroup = null
    let lastMatKey = -1
    let lastMesh = null
    for (let i = 0; i < list.length; i++) {
      const a = list[i]
      const slot = isShadow ? a.shadowIndirectSlot : a.worldIndirectSlot
      if (slot < 0) continue
      const named = a.matSlot > 0 && matResolved ? matResolved[a.matSlot - 1] : null
      const tangent = (a.mesh.flags & MESH_TANGENT) !== 0
      const namedMatches = Boolean(named && named.tangent === tangent)
      const pipe = namedMatches
        ? named.base || (!tangent ? pipeline : null)
        : tangent
          ? null
          : a.lean && leanPipeline
            ? leanPipeline
            : pipeline
      if (!pipe) continue
      if (pipe !== activePipe) {
        pass.setPipeline(pipe)
        activePipe = pipe
      }
      if (group !== activeGroup) {
        pass.setBindGroup(0, group)
        activeGroup = group
      }
      if (textured) {
        const matKey = ((a.material & 0x3ff) << 10) | (a.aux & 0x3ff)
        if (matKey !== lastMatKey) {
          pass.setBindGroup(1, this.materialGroup(a.material, a.aux, fallbackGroup))
          lastMatKey = matKey
        }
      }
      if (a.mesh !== lastMesh) {
        pass.setVertexBuffer(0, a.mesh.v)
        if (a.mesh.i) pass.setIndexBuffer(a.mesh.i, 'uint32')
        lastMesh = a.mesh
      }
      if (a.mesh.i) pass.drawIndexedIndirect(indirectBuf, slot * 20)
      else pass.drawIndirect(indirectBuf, slot * 20)
      this.lastDrawCalls++
    }
  }

  packList(list, u, f, slot) {
    const drawF = this.drawF
    const drawU = this.drawU
    const shadows = this.shadowList
    const cutouts = this.cutoutList
    const spotShadows = this.spotList
    const lampShadows = this.lampList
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
      if (item.lamp) lampShadows.push(item)
    }
    return slot
  }

  clear(scene, w, h) {
    const maxDim = Math.max(1, this.device.limits?.maxTextureDimension2D || 8192)
    const capW = Math.min(maxDim, Math.max(1, w | 0))
    const capH = Math.min(maxDim, Math.max(1, h | 0))
    const resMode = ((scene.flags || 0) >>> SCENE_RES_SHIFT) & 3
    const dispPixels = this.mobile ? 2560 * 1440 : 3840 * 2160
    const dispFit = resMode === RES_MODE_NATIVE ? 1 : Math.min(1, Math.sqrt(dispPixels / Math.max(1, capW * capH)))
    const dispW = Math.min(maxDim, Math.max(1, Math.round(capW * dispFit)))
    const dispH = Math.min(maxDim, Math.max(1, Math.round(capH * dispFit)))
    const resized = dispW !== this.dispW || dispH !== this.dispH
    if (resized) {
      this.dispW = this.canvas.width = dispW
      this.dispH = this.canvas.height = dispH
    }
    if (this.lastDraws > 0) {
      for (let k = 0; k < this.lastDraws; k++) this.pool[k].mesh = null
    }
    const sh = scene.skyHorizon >>> 0
    const alpha = ((sh >>> 24) & 0xff) * INV255
    this.scale.pause()
    this.lastDraws = 0
    this.lastDrawCalls = 0
    // Keep the presented WebGPU swapchain buffer intact while consecutive 0-draw frames
    // (such as full-screen opaque menus) keep the same size and clear color.
    if (!resized && this.emptyClearColor === sh) return
    this.emptyClearColor = sh
    const encoder = this.device.createCommandEncoder()
    encoder
      .beginRenderPass({
        colorAttachments: [
          {
            view: this.ctx.getCurrentTexture().createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: {
              r: (sh & 0xff) * INV255,
              g: ((sh >>> 8) & 0xff) * INV255,
              b: ((sh >>> 16) & 0xff) * INV255,
              a: alpha || 1,
            },
          },
        ],
      })
      .end()
    this.device.queue.submit([encoder.finish()])
  }

  render(scene, buffer, count, w, h) {
    if (!scene.uniforms || count > MAX_DRAWS) return false
    if (!count) {
      this.clear(scene, w, h)
      return true
    }
    if (!buffer) return false
    this.ensureDrawCapacity(count)
    const u = new Uint32Array(buffer, 0, count * 20)
    const f = new Float32Array(buffer, 0, count * 20)
    const world = this.worldList
    const altWorld = this.altWorldList
    const worldCutout = this.worldCutoutList
    const fields = this.fieldList
    const sky = this.skyList
    const mirror = this.mirrorList
    const mirrorSky = this.mirrorSkyList
    const mist = this.mistList
    const overlays = this.overlayList
    const shadows = this.shadowList
    const cutouts = this.cutoutList
    const spotShadows = this.spotList
    const lampShadows = this.lampList
    world.length =
      altWorld.length =
      worldCutout.length =
      fields.length =
      sky.length =
      mirror.length =
      mirrorSky.length =
      mist.length =
      overlays.length =
      shadows.length =
      cutouts.length =
      spotShadows.length =
      lampShadows.length =
        0
    const pool = this.pool
    let stagedSlots = null
    let elements = 0
    let worldUnsorted = false
    let altWorldUnsorted = false
    let worldCutoutUnsorted = false
    let mirrorUnsorted = false
    const indActive = this.indirectActive
    const indWorld = this.indirectWorld
    const indAltWorld = this.indirectAltWorld
    const indCutout = this.indirectCutout
    const indMist = this.indirectMist
    const indShadow = this.indirectShadow
    const indShadowCutout = this.indirectShadowCutout
    const indSpot = this.indirectSpot
    const indLamp = this.indirectLamp
    indActive.length =
      indWorld.length =
      indAltWorld.length =
      indCutout.length =
      indMist.length =
      indShadow.length =
      indShadowCutout.length =
      indSpot.length =
      indLamp.length =
        0
    let indirectDrawSlots = 0
    for (let k = 0; k < count; k++) {
      const index = k * 20
      const id = u[index]
      const flags = u[index + 1]
      if ((flags & DRAW_INDIRECT_GROUP) !== 0) {
        const existingMesh = this.meshes.get(id)
        if (existingMesh && (existingMesh.flags & MESH_SKINNED) !== 0) {
          // Never misclassify a skinned draw as an indirect group.
        } else {
        if (!this.indirect || indActive.length >= MAX_INDIRECT_GROUPS_PER_FRAME) continue
        const group = this.indirect.groups.get(id)
        if (!group || group.count === 0) continue
        const mesh = this.meshes.get(group.targetMeshId)
        if (!mesh || (mesh.flags & MESH_SKINNED) !== 0) continue
        const gFlags = group.flags | (flags & ~DRAW_INDIRECT_GROUP)
        const rawTex = u[index + 3]
        const material = (rawTex & 0xffff) || group.texId || mesh.material
        const aux = this.shaders.auxTexture ? ((rawTex >>> 16) & 0xffff) || group.auxId : 0
        if (this.stagedBitmaps.size > 0) {
          if (this.stagedBitmaps.has(material)) (stagedSlots ??= new Set()).add(material)
          if (aux && this.stagedBitmaps.has(aux)) (stagedSlots ??= new Set()).add(aux)
        }
        const meshCutout = (mesh.flags & MESH_ALPHA_CUTOUT) !== 0
        const drawCutout = (gFlags & DRAW_ALPHA_CUTOUT) !== 0
        let shadowKind = 0
        if (gFlags & 4096) {
          shadowKind = this.shaders.cutoutShadow && (drawCutout || meshCutout) && this.cutout ? 2 : 1
        }
        const hasSpotShadow = !!(this.spot && (gFlags & 8192))
        const hasLampShadow = !!(
          this.lampDepth[0] && (this.shaders.lampCull ? gFlags & 32768 : gFlags & 4096)
        )
        const needsShadow = shadowKind > 0 || hasSpotShadow || hasLampShadow
        const tint = u[index + 2]
        const rawMatSlot = ((mesh.flags >>> MESH_MATERIAL_SHIFT) & 0xf) || ((gFlags >>> DRAW_MATERIAL_SHIFT) & 0xf)
        const matSlot = rawMatSlot > 0 && rawMatSlot <= this.matSpecs.length ? rawMatSlot : 0
        const entry = {
          group,
          mesh,
          material,
          aux,
          shadowKind,
          needsShadow,
          lean: (gFlags & DRAW_LEAN) !== 0,
          matSlot,
          mirrored: gFlags & 512 ? 1 : 0,
          pass: ((mesh.flags >>> MESH_SHADER_TAG_SHIFT) << 16) >>> 0,
          offsetX: f[index + 16],
          offsetY: f[index + 17],
          offsetZ: f[index + 18],
          tintR: (tint & 255) * INV255,
          tintG: ((tint >>> 8) & 255) * INV255,
          tintB: ((tint >>> 16) & 255) * INV255,
          tintA: ((tint >>> 24) & 255) * INV255,
          worldBase: 0,
          shadowBase: 0,
          worldIndirectSlot: -1,
          shadowIndirectSlot: -1,
        }
        const needSlots = group.count * (needsShadow ? 2 : 1)
        if (count + indirectDrawSlots + needSlots > MAX_GPU_DRAWS) continue
        indActive.push(entry)
        indirectDrawSlots += needSlots
        const matStage = matSlot > 0 ? this.matSpecs[matSlot - 1]?.stage : undefined
        if (matStage === 'mist') indMist.push(entry)
        else if (matStage === 'cutout' || (this.shaders.cutoutSolid && (drawCutout || meshCutout))) indCutout.push(entry)
        else if (matStage === 'solid') indWorld.push(entry)
        else if (this.altSolid && (gFlags & DRAW_ALT_SOLID)) indAltWorld.push(entry)
        else indWorld.push(entry)
        if (shadowKind === 1) indShadow.push(entry)
        else if (shadowKind === 2) indShadowCutout.push(entry)
        if (hasSpotShadow) indSpot.push(entry)
        if (hasLampShadow) indLamp.push(entry)
        continue
        }
      }
      const mesh = this.meshes.get(id)
      if (!mesh) continue
      if (flags & 1024) continue
      const skinned = (mesh.flags & MESH_SKINNED) !== 0
      if (skinned && !this.shaders.skinning) return false
      elements += mesh.count * (1 + ((flags >>> 12) & 1) + ((flags >>> 13) & 1))
      if (elements > MAX_ELEMENTS) return false
      const mirrored = flags & 512
      if (mirrored && !this.shaders.reflection) return false
      const overlay = flags & 8
      const alpha = !(flags & 2048) && (flags & 1 || mesh.flags & 2)
      const pass = overlay ? 2 : alpha ? 1 : 0
      const rawTex = u[index + 3]
      const material = (rawTex & 0xffff) || mesh.material
      const aux = this.shaders.auxTexture ? (rawTex >>> 16) & 0xffff : 0
      if (this.stagedBitmaps.size > 0) {
        if (this.stagedBitmaps.has(material)) (stagedSlots ??= new Set()).add(material)
        if (aux && this.stagedBitmaps.has(aux)) (stagedSlots ??= new Set()).add(aux)
      }
      const meshCutout = (mesh.flags & MESH_ALPHA_CUTOUT) !== 0
      const drawCutout = (flags & DRAW_ALPHA_CUTOUT) !== 0
      let shadowKind = 0
      if (flags & 4096) {
        if (this.shaders.cutoutShadow && (drawCutout || meshCutout)) {
          const ready = skinned ? Boolean(this.skinCutout) : Boolean(this.cutout)
          if (ready) {
            shadowKind = 2
          } else {
            if (skinned) this.ensureLazy('skinCutout')
            // Solid meshes fading/veiled in mist fall back to plain depth shadows while cutout compiles.
            shadowKind = meshCutout ? 2 : 1
          }
        } else {
          shadowKind = 1
        }
      }
      const shadowOrder = shadowKind === 1 ? 0 : shadowKind === 2 ? 1 : 2
      // Keep identical (skinned, material, aux, meshId) draws contiguous, with
      // solid shadow casters first and cutout casters second for instanced shadow passes.
      // Shift by 18 bits (0x40000) so id == MAX_MESHES (32768) * 4 = 0x20000 never collides with aux.
      const lean = !skinned && (flags & DRAW_LEAN) !== 0
      const tangent = (mesh.flags & MESH_TANGENT) !== 0
      const rawMatSlot =
        ((mesh.flags >>> MESH_MATERIAL_SHIFT) & 0xf) || (!skinned ? (flags >>> DRAW_MATERIAL_SHIFT) & 0xf : 0)
      const matSlot = rawMatSlot > 0 && rawMatSlot <= this.matSpecs.length ? rawMatSlot : 0
      const matKey = ((material & 0x3ff) << 10) | (aux & 0x3ff)
      const key =
        (tangent ? 0x100000000000 : 0) +
        matSlot * 0x10000000000 +
        (skinned ? 0x8000000000 : lean ? 0x4000000000 : 0) +
        matKey * 0x40000 +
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
      item.pass = (pass | ((mesh.flags >>> MESH_SHADER_TAG_SHIFT) << 16)) >>> 0
      item.boneBase = skinned ? (flags >>> 16) & 0xffff : 0
      item.shadowKind = shadowKind
      item.spot = (flags & 8192) !== 0
      item.lamp = (flags & 32768) !== 0
      item.skinned = skinned
      item.lean = lean
      item.tangent = tangent
      item.matSlot = matSlot
      if (overlay) overlays.push(item)
      else if (matSlot > 0 && !mirrored && !(flags & 256) && !(flags & 16384)) {
        const stage = this.matSpecs[matSlot - 1].stage
        if (stage === 'mist') {
          mist.push(item)
        } else if (stage === 'cutout') {
          if (worldCutout.length && worldCutout[worldCutout.length - 1].key > key) worldCutoutUnsorted = true
          worldCutout.push(item)
        } else {
          if (world.length && world[world.length - 1].key > key) worldUnsorted = true
          world.push(item)
        }
      } else if (alpha) mist.push(item)
      else if (mirrored) {
        if (flags & 256) mirrorSky.push(item)
        else {
          if (mirror.length && mirror[mirror.length - 1].key > key) mirrorUnsorted = true
          mirror.push(item)
        }
      } else if (flags & 256) sky.push(item)
      else if (flags & 16384) {
        if (!this.field || fields.length >= MAX_FIELDS) return false
        fields.push(item)
      } else if (this.shaders.cutoutSolid && (drawCutout || meshCutout)) {
        const cutoutReady = skinned ? Boolean(this.skinSolidCutout) : Boolean(this.solidCutout)
        if (cutoutReady || meshCutout) {
          if (worldCutout.length && worldCutout[worldCutout.length - 1].key > key) worldCutoutUnsorted = true
          worldCutout.push(item)
        } else {
          // Opaque meshes routed to cutout for mist/fade fall back to plain solid while cutout warms up
          // so explorer, animals, trunks and props never vanish for a frame.
          if (world.length && world[world.length - 1].key > key) worldUnsorted = true
          world.push(item)
        }
      } else if (this.altSolid && (flags & DRAW_ALT_SOLID) !== 0) {
        if (altWorld.length && altWorld[altWorld.length - 1].key > key) altWorldUnsorted = true
        altWorld.push(item)
      } else {
        if (world.length && world[world.length - 1].key > key) worldUnsorted = true
        world.push(item)
      }
    }
    if (stagedSlots) {
      const stagedBatch = { enc: null }
      for (const id of stagedSlots) {
        const bm = this.stagedBitmaps.get(id)
        if (bm) this.image(id, bm, stagedBatch)
      }
      if (stagedBatch.enc) this.device.queue.submit([stagedBatch.enc.finish()])
    }
    if (worldUnsorted) world.sort(byKey)
    if (altWorldUnsorted) altWorld.sort(byKey)
    if (worldCutoutUnsorted) worldCutout.sort(byKey)
    if (mirrorUnsorted) mirror.sort(byKey)

    if (indirectDrawSlots > 0) {
      this.ensureDrawCapacity(count, count + indirectDrawSlots)
    }
    let slot = 0
    slot = this.packList(world, u, f, slot)
    slot = this.packList(altWorld, u, f, slot)
    slot = this.packList(worldCutout, u, f, slot)
    slot = this.packList(mirror, u, f, slot)
    slot = this.packList(fields, u, f, slot)
    slot = this.packList(sky, u, f, slot)
    slot = this.packList(mirrorSky, u, f, slot)
    slot = this.packList(mist, u, f, slot)
    slot = this.packList(overlays, u, f, slot)
    let indSlot = slot
    for (let i = 0; i < indActive.length; i++) {
      const a = indActive[i]
      a.worldBase = indSlot
      indSlot += a.group.count
      if (a.needsShadow) {
        a.shadowBase = indSlot
        indSlot += a.group.count
      }
    }
    for (let k = count; k < this.lastDraws; k++) pool[k].mesh = null

    const maxDim = Math.max(1, this.device.limits?.maxTextureDimension2D || 8192)
    const capW = Math.min(maxDim, Math.max(1, w))
    const capH = Math.min(maxDim, Math.max(1, h))
    const tierCode = ((scene.flags || 0) >>> SCENE_GPU_TIER_SHIFT) & 3
    const tier = tierCode === 1 ? 0 : tierCode === 2 ? 1 : tierCode === 3 ? 2 : 3
    const nowTier = performance.now()
    if (tier !== this.activeTier || (!this.tierBootLow && count < 20)) {
      this.activeTier = tier
      this.activeTierSince = nowTier
    }
    const tierDwellMs = nowTier - this.activeTierSince
    this.ensureShadowTargets(tier === 0)
    const resMode = ((scene.flags || 0) >>> SCENE_RES_SHIFT) & 3
    const preferQualityFirst = tier > 0 && count >= 20 && tierDwellMs < 5500
    // Pause adaptive downscaling while higher-tier shaders compile so driver compile hitches
    // on DX12/Vulkan never blur the 3D render target down to soft/crisis floors.
    if (this.tierCompiling) this.scale.pause()
    this.scale.updateSize(nowTier, capW, capH, resMode, preferQualityFirst)
    // Present at crisp display resolution (native when Native mode is selected, up to 4K desktop /
    // 1440p mobile otherwise) so lens CAS upscales in one pass without browser bilinear stretch.
    const dispPixels = this.mobile ? 2560 * 1440 : 3840 * 2160
    const dispFit = resMode === RES_MODE_NATIVE ? 1 : Math.min(1, Math.sqrt(dispPixels / Math.max(1, capW * capH)))
    const dispW = Math.min(maxDim, Math.max(this.scale.outW, Math.round(capW * dispFit)))
    const dispH = Math.min(maxDim, Math.max(this.scale.outH, Math.round(capH * dispFit)))
    this.resize(this.scale.outW, this.scale.outH, dispW, dispH)
    this.globals.set(scene.viewProj)
    if (this.shaders.temporal) {
      const ph = this.frameNum & 7
      const jx = ((HALTON_X[ph] - 0.5) * 2) / this.w
      const jy = ((HALTON_Y[ph] - 0.5) * 2) / this.h
      const vp = scene.viewProj
      for (let col = 0; col < 4; col++) {
        const c = col * 4
        const cw = vp[c + 3]
        this.globals[c] = vp[c] + jx * cw
        this.globals[c + 1] = vp[c + 1] + jy * cw
      }
      const ex = scene.cameraPos[0], ey = scene.cameraPos[1], ez = scene.cameraPos[2]
      const dx = ex - this.prevEye[0], dy = ey - this.prevEye[1], dz = ez - this.prevEye[2]
      const histReady = this.histValid
      const valid = histReady && dx * dx + dy * dy + dz * dz < 100
      this.temporalData.set(vp, 0)
      this.temporalData.set(valid ? this.prevVp : vp, 16)
      invertMat4(this.invVp, vp)
      this.temporalData.set(this.invVp, 32)
      this.temporalData[48] = jx
      this.temporalData[49] = jy
      this.temporalData[50] = valid ? 1 : histReady ? 0 : -1
      this.temporalData[51] = this.frameNum & 1023
      this.device.queue.writeBuffer(this.temporalBuffer, 0, this.temporalData.buffer, 0, 208)
      this.prevVp.set(vp)
      this.prevEye[0] = ex
      this.prevEye[1] = ey
      this.prevEye[2] = ez
      this.histValid = true
      this.frameNum = (this.frameNum + 1) & 0x3fffffff
    }
    this.globals.set(scene.cameraPos, 16)
    this.globals[19] = this.w
    const totalLen = scene.uniforms.byteLength
    const uCap = this.uniformBytes
    const uLen = Math.min(totalLen, uCap)
    const prevLen = this.lastUniformLen
    this.params.set(scene.uniforms.subarray(0, uLen))
    if (uLen < prevLen) this.params.fill(0, uLen, prevLen)
    this.lastUniformLen = uLen
    this.device.queue.writeBuffer(this.sceneBuffer, 0, this.globals.buffer, 0, 80 + Math.max(uLen, prevLen))
    if (this.lightsBuffer) {
      const lCap = this.lightsBytes
      const lLen = totalLen > uCap ? Math.min(totalLen - uCap, lCap) : 0
      const prevLights = this.lastLightsLen
      if (lLen > 0 || prevLights > 0) {
        if (lLen > 0) this.lightsScratch.set(scene.uniforms.subarray(uCap, uCap + lLen))
        if (lLen < prevLights) this.lightsScratch.fill(0, lLen, prevLights)
        const writeLights = Math.min(lCap, (Math.max(lLen, prevLights) + 3) & ~3)
        this.lastLightsLen = lLen
        this.device.queue.writeBuffer(this.lightsBuffer, 0, this.lightsScratch.buffer, 0, writeLights)
      }
    }
    const paletteOffset = uCap + (this.lightsBuffer ? this.lightsBytes : 0)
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
    this.emptyClearColor = -1
    this.tsUsedMask = 0
    const encoder = this.device.createCommandEncoder()
    if (indActive.length) {
      this.indirect.dispatch(encoder, scene.viewProj, scene.cameraPos, 240, this.drawBuffer, indActive)
    }
    const fallbackGroup = this.assets.get(0).group
    if (shadows.length || cutouts.length || indShadow.length || indShadowCutout.length || !this.shadowClear) {
      const pass = encoder.beginRenderPass(this.passDescWithTs(this.shadowPassDesc, 0))
      this.batch(pass, this.depth, this.depthGroup, shadows, false, fallbackGroup, this.skinDepth, this.skinDepthGroup)
      if (indShadow.length) {
        this.drawIndirectList(pass, this.depth, this.depthGroup, indShadow, false, fallbackGroup, null, null, true)
      }
      if ((cutouts.length || indShadowCutout.length) && this.cutout) {
        this.batch(
          pass,
          this.cutout,
          this.cutoutGroup,
          cutouts,
          true,
          fallbackGroup,
          this.skinCutout,
          this.skinDepthGroup,
          'skinCutout',
        )
        if (indShadowCutout.length) {
          this.drawIndirectList(pass, this.cutout, this.cutoutGroup, indShadowCutout, true, fallbackGroup, null, null, true)
        }
      }
      pass.end()
      this.shadowClear = shadows.length === 0 && cutouts.length === 0 && indShadow.length === 0 && indShadowCutout.length === 0
    }
    if (this.spot && (spotShadows.length || indSpot.length || !this.spotClear)) {
      // Re-render every non-empty frame: shaders project `localShadow` from live
      // `scene.cameraPos` and uniforms, so skipping frames desyncs depth from sampling.
      const pass = encoder.beginRenderPass(this.passDescWithTs(this.spotPassDesc, 1))
      this.batch(pass, this.spot, this.spotGroup, spotShadows, false, fallbackGroup, this.skinSpot, this.skinDepthGroup)
      if (indSpot.length) {
        this.drawIndirectList(pass, this.spot, this.spotGroup, indSpot, false, fallbackGroup, null, null, true)
      }
      pass.end()
      this.spotClear = spotShadows.length === 0 && indSpot.length === 0
    } else if (this.shaders.localShadow && !this.spotClear && this.spotPassDesc) {
      // Clear uninitialized 0.0 depth to 1.0 while bgSpecs compiles `this.spot`.
      encoder.beginRenderPass(this.passDescWithTs(this.spotPassDesc, 1)).end()
      this.spotClear = true
    }
    if (this.lampDepth[0]) {
      const lampItems = this.shaders.lampCull ? lampShadows : shadows
      let activeLamps = this.lamps
      if (this.lightsF32) {
        activeLamps = 0
        for (let k = 0; k < this.lamps; k++) {
          if (this.lightsF32[k * 8 + 3] > 0) activeLamps = k + 1
          else break
        }
      }
      const hasLampWork = activeLamps > 0 && (lampItems.length > 0 || indLamp.length > 0)
      if (hasLampWork || !this.lampClear) {
        const pass = encoder.beginRenderPass(this.passDescWithTs(this.lampPassDesc, 2))
        for (let k = 0; k < activeLamps; k++) {
          if (!this.lampDepth[k]) continue
          if (this.lamps > 1) {
            const size = this.spotLamp.width / 2
            const x = (k & 1) * size
            const y = (k >> 1) * size
            pass.setViewport(x, y, size, size, 0, 1)
            pass.setScissorRect(x, y, size, size)
          }
          this.batch(
            pass,
            this.lampDepth[k],
            this.depthGroup,
            lampItems,
            false,
            fallbackGroup,
            this.skinLampDepth[k],
            this.skinDepthGroup,
          )
          if (indLamp.length) {
            this.drawIndirectList(pass, this.lampDepth[k], this.depthGroup, indLamp, false, fallbackGroup, null, null, true)
          }
        }
        pass.end()
        this.lampClear = !hasLampWork
      }
    } else if (this.lamps > 0 && !this.lampClear && this.lampPassDesc) {
      // Clear uninitialized 0.0 depth to 1.0 while bgSpecs compiles `this.lampDepth`.
      encoder.beginRenderPass(this.passDescWithTs(this.lampPassDesc, 2)).end()
      this.lampClear = true
    }
    if (this.mirrorSolid) {
      const hasMirror = mirror.length > 0 || mirrorSky.length > 0
      if (hasMirror || !this.mirrorClear) {
        const pass = encoder.beginRenderPass(this.passDescWithTs(this.mirrorPassDesc, 3))
        this.batch(
          pass,
          this.mirrorSolid,
          this.reflected,
          mirror,
          true,
          fallbackGroup,
          this.skinMirror,
          this.reflected,
          'skinMirror',
        )
        if (this.mirrorSkyPipe) {
          this.batch(pass, this.mirrorSkyPipe, this.reflected, mirrorSky, true, fallbackGroup)
        }
        pass.end()
        this.downsample(encoder, this.reflSteps)
        this.mirrorClear = !hasMirror
      }
    }
    const cutoutReady = !this.shaders.cutoutPrepass || Boolean(this.cutoutPrepass && this.solidCutout)
    if (this.prepass && this.prepassDesc) {
      const zPass = encoder.beginRenderPass(this.passDescWithTs(this.prepassDesc, 4))
      zPass.setViewport(0, 0, this.w, this.h, 0.02, 1)
      const skinPre = this.skinSolid ? this.skinPrepass : null
      this.batch(zPass, this.prepass, this.world, world, false, fallbackGroup, skinPre, this.world)
      if (altWorld.length) {
        const altSkinPre = this.skinAltSolid ? this.skinPrepass : null
        this.batch(zPass, this.prepass, this.world, altWorld, false, fallbackGroup, altSkinPre, this.world)
      }
      if (this.cutoutPrepass && this.solidCutout && (worldCutout.length || indCutout.length)) {
        const cutSkinPre = this.skinSolidCutout ? this.skinCutoutPrepass : null
        this.batch(zPass, this.cutoutPrepass, this.world, worldCutout, true, fallbackGroup, cutSkinPre, this.world)
        if (indCutout.length) {
          this.drawIndirectList(zPass, this.cutoutPrepass, this.world, indCutout, true, fallbackGroup)
        }
      }
      if (indWorld.length) {
        this.drawIndirectList(zPass, this.prepass, this.world, indWorld, false, fallbackGroup)
      }
      if (indAltWorld.length) {
        this.drawIndirectList(zPass, this.prepass, this.world, indAltWorld, false, fallbackGroup)
      }
      if (overlays.length) {
        zPass.setViewport(0, 0, this.w, this.h, 0, 0.02)
        this.batch(zPass, this.prepass, this.world, overlays, false, fallbackGroup, skinPre, this.world)
      }
      zPass.end()
    }
    if (this.cloudPipe && this.cloudPassDesc && this.cloudGroup && sky.length > 0) {
      this.screenPass(encoder, this.cloudPipe, this.passDescWithTs(this.cloudPassDesc, 5), this.cloudGroup)
    }
    // Compile Low (tier 0) variants immediately so weak/integrated GPUs recover fast.
    // On `tierBootLow` fast boot, upgrade drawn pipelines (including Orbit/sparse scenes) after a
    // short dwell so brief transient frames never burn compiles while capable GPUs reach full
    // quality quickly instead of sitting on MAX_TIER=0.
    const upgradeDwellMs = this.tierBootLow ? 600 : 2200
    const allowTierCompile =
      tier === 0 || (tierDwellMs >= upgradeDwellMs && (this.tierBootLow || count >= 20))
    // Solid/skinned uber-shaders only gain materially on Low/Med; on High they match Ultra closely
    // while costing tens of seconds of cold Vulkan compiler register allocation.
    // On `tierBootLow` devices (integrated/mobile), allow upgrading to High/Ultra if actually held.
    const allowSolidTier = allowTierCompile && (tier <= 1 || this.tierBootLow)
    let hasWorldStd = false, hasWorldLean = false, hasWorldSkin = false
    let usedMatMask = 0
    for (let i = 0; i < world.length; i++) {
      const it = world[i]
      if (it.matSlot) usedMatMask |= 1 << (it.matSlot - 1)
      else if (it.skinned) hasWorldSkin = true
      else if (it.lean) hasWorldLean = true
      else hasWorldStd = true
    }
    for (let i = 0; i < overlays.length; i++) {
      const it = overlays[i]
      if (it.matSlot) usedMatMask |= 1 << (it.matSlot - 1)
      else if (it.skinned) hasWorldSkin = true
      else if (it.lean) hasWorldLean = true
      else hasWorldStd = true
    }
    let hasAltStd = false, hasAltLean = false
    for (let i = 0; i < altWorld.length; i++) {
      if (altWorld[i].lean) hasAltLean = true
      else hasAltStd = true
    }
    let hasCutStd = false, hasCutLean = false, hasCutSkin = false
    for (let i = 0; i < worldCutout.length; i++) {
      const it = worldCutout[i]
      if (it.matSlot) usedMatMask |= 1 << (it.matSlot - 1)
      else if (it.skinned) hasCutSkin = true
      else if (it.lean) hasCutLean = true
      else hasCutStd = true
    }
    let hasMistStd = false, hasMistLean = false
    for (let i = 0; i < mist.length; i++) {
      const it = mist[i]
      if (it.matSlot) usedMatMask |= 1 << (it.matSlot - 1)
      else if (!it.skinned && it.lean) hasMistLean = true
      else hasMistStd = true
    }
    for (let i = 0; i < indWorld.length; i++) {
      const it = indWorld[i]
      if (it.matSlot) usedMatMask |= 1 << (it.matSlot - 1)
      else if (it.lean) hasWorldLean = true
      else hasWorldStd = true
    }
    for (let i = 0; i < indAltWorld.length; i++) {
      const it = indAltWorld[i]
      if (it.matSlot) usedMatMask |= 1 << (it.matSlot - 1)
      else if (it.lean) hasAltLean = true
      else hasAltStd = true
    }
    for (let i = 0; i < indCutout.length; i++) {
      const it = indCutout[i]
      if (it.matSlot) usedMatMask |= 1 << (it.matSlot - 1)
      else if (it.lean) hasCutLean = true
      else hasCutStd = true
    }
    for (let i = 0; i < indMist.length; i++) {
      const it = indMist[i]
      if (it.matSlot) usedMatMask |= 1 << (it.matSlot - 1)
      else if (it.lean) hasMistLean = true
      else hasMistStd = true
    }
    // Queue active per-surface material shaders FIRST (terrain -> ocean -> foliage -> solidLean)
    // ahead of slot-0 fallback uber-shaders so Low/Med tier switching lands immediately.
    const matResolved = this.matPipes.length
      ? this.matPipes.map((mp, idx) => {
          const inUse = (usedMatMask & (1 << idx)) !== 0
          let base = mp.base ? this.tierPipe(`mat:${idx}`, tier, mp.base, inUse, allowTierCompile) : null
          if (!base && mp.fallback >= 0) {
            const full = this.matPipes[mp.fallback].base
            if (full) base = this.tierPipe(`mat:${mp.fallback}`, tier, full, inUse, allowTierCompile)
          }
          return {
            base,
            skin: mp.skin ? this.tierPipe(`matSkin:${idx}`, tier, mp.skin, inUse, allowTierCompile) : null,
            tangent: Boolean(this.matSpecs[idx]?.tangent),
          }
        })
      : null
    const altSolidLeanPipe = this.tierPipe('altSolidLean', tier, this.altSolidLean, hasAltLean, allowTierCompile)
    const altSolidPipe = this.tierPipe('altSolid', tier, this.altSolid, hasAltStd, allowTierCompile)
    const mistLeanPipe = this.tierPipe('mistLean', tier, this.mistLean, hasMistLean, allowTierCompile)
    const mistPipe = this.tierPipe('mist', tier, this.mist, hasMistStd, allowTierCompile)
    const solidCutoutPipe = this.tierPipe('solidCutout', tier, this.solidCutout, hasCutStd, allowTierCompile)
    const solidCutoutLeanPipe = this.tierPipe('solidCutoutLean', tier, this.solidCutoutLean, hasCutLean, allowTierCompile)
    const solidPipe = this.tierPipe('solid', tier, this.solid, hasWorldStd, allowSolidTier)
    const solidLeanPipe = this.tierPipe('solidLean', tier, this.solidLean, hasWorldLean, allowSolidTier)
    const skinSolidPipe = this.tierPipe('skinSolid', tier, this.skinSolid, hasWorldSkin, allowSolidTier)
    const skinSolidCutoutPipe = this.tierPipe('skinSolidCutout', tier, this.skinSolidCutout, hasCutSkin, allowSolidTier)
    const pass = encoder.beginRenderPass(this.passDescWithTs(this.worldPassDesc, 6))
    // Reserve [0, 0.02] depth for the first-person overlay so it stays in the same
    // render pass without flushing and reloading full-resolution HDR color.
    pass.setViewport(0, 0, this.w, this.h, 0.02, 1)
    if (this.prepass && (worldCutout.length || indCutout.length) && (this.solidCutout || matResolved) && cutoutReady) {
      const skinCut = !this.shaders.cutoutPrepass || this.skinCutoutPrepass ? skinSolidCutoutPipe : null
      this.batch(
        pass,
        solidCutoutPipe || solidPipe,
        this.world,
        worldCutout,
        true,
        fallbackGroup,
        skinCut,
        this.world,
        null,
        solidCutoutLeanPipe,
        matResolved,
      )
      if (indCutout.length) {
        this.drawIndirectList(pass, solidCutoutPipe || solidPipe, this.world, indCutout, true, fallbackGroup, solidCutoutLeanPipe, matResolved)
      }
    }
    this.batch(
      pass,
      solidPipe,
      this.world,
      world,
      true,
      fallbackGroup,
      skinSolidPipe,
      this.world,
      null,
      solidLeanPipe,
      matResolved,
    )
    if (indWorld.length) {
      this.drawIndirectList(pass, solidPipe, this.world, indWorld, true, fallbackGroup, solidLeanPipe, matResolved)
    }
    if ((altWorld.length || indAltWorld.length) && this.altSolid) {
      this.batch(pass, altSolidPipe, this.world, altWorld, true, fallbackGroup, this.skinAltSolid, this.world, 'skinAltSolid', altSolidLeanPipe)
      if (indAltWorld.length) {
        this.drawIndirectList(pass, altSolidPipe, this.world, indAltWorld, true, fallbackGroup, altSolidLeanPipe, matResolved)
      }
    }
    if (!this.prepass && (worldCutout.length || indCutout.length)) {
      this.batch(
        pass,
        solidCutoutPipe || solidPipe,
        this.world,
        worldCutout,
        true,
        fallbackGroup,
        skinSolidCutoutPipe || skinSolidPipe,
        this.world,
        null,
        solidCutoutLeanPipe,
        matResolved,
      )
      if (indCutout.length) {
        this.drawIndirectList(pass, solidCutoutPipe || solidPipe, this.world, indCutout, true, fallbackGroup, solidCutoutLeanPipe, matResolved)
      }
    }
    this.batch(pass, this.field, this.world, fields, true, fallbackGroup)
    this.batch(pass, this.skyPipe, this.world, sky, true, fallbackGroup, null, this.world, null, this.skyLean)
    this.batch(
      pass,
      mistPipe,
      this.world,
      mist,
      true,
      fallbackGroup,
      this.skinMist,
      this.world,
      'skinMist',
      mistLeanPipe,
      matResolved,
    )
    if (indMist.length) {
      this.drawIndirectList(pass, mistPipe, this.world, indMist, true, fallbackGroup, mistLeanPipe, matResolved)
    }
    if (overlays.length) {
      pass.setViewport(0, 0, this.w, this.h, 0, 0.02)
      this.batch(
        pass,
        solidPipe,
        this.world,
        overlays,
        true,
        fallbackGroup,
        skinSolidPipe,
        this.world,
        'skinSolid',
        solidLeanPipe,
        matResolved,
      )
    }
    pass.end()
    if (this.radMip0PassDesc) {
      this.screenPass(encoder, this.tentLight, this.passDescWithTs(this.radMip0PassDesc, 7), this.radianceGroup)
      this.downsample(encoder, this.radianceSteps)
    }
    if (this.resolve) {
      const cur = this.histIdx
      if (this.giPipe) {
        this.screenPass(encoder, this.giPipe, this.passDescWithTs(this.giPassDesc, 8), this.giGroups[cur])
      }
      this.screenPass(encoder, this.resolve, this.passDescWithTs(this.resolvePassDescs[cur], 9), this.resolveGroups[cur])
      this.screenPass(encoder, this.bright, this.passDescWithTs(this.brightPassDesc, 10), this.lightGroups[cur])
      this.downsample(encoder, this.blurSteps)
      this.lensColorAtt.view = this.ctx.getCurrentTexture().createView()
      this.screenPass(encoder, this.lens, this.passDescWithTs(this.lensPassDesc, 11), this.finalGroups[cur])
      this.histIdx = cur ^ 1
    } else {
      this.screenPass(encoder, this.bright, this.passDescWithTs(this.brightPassDesc, 10), this.lightGroup)
      this.downsample(encoder, this.blurSteps)
      this.lensColorAtt.view = this.ctx.getCurrentTexture().createView()
      this.screenPass(encoder, this.lens, this.passDescWithTs(this.lensPassDesc, 11), this.finalGroup)
    }
    const tsPending = this.finishTimestamps(encoder)
    this.device.queue.submit([encoder.finish()])
    this.readBackTimestamps(tsPending)
    const onDone = this.device.queue.onSubmittedWorkDone
    if (typeof onDone === 'function') {
      this.inFlight++
      this.lastSubmitAt = performance.now()
      const finish = () => {
        const wasBusy = this.inFlight >= this.backpressureMax
        this.inFlight = Math.max(0, this.inFlight - 1)
        if (wasBusy && this.inFlight < this.backpressureMax && !this.disposed) {
          this.onQueueSpace?.()
        }
      }
      Promise.resolve(onDone.call(this.device.queue)).then(finish, finish)
    }
    return true
  }
  get isBackpressured() {
    if (this.inFlight < this.backpressureMax) return false
    return performance.now() - this.lastSubmitAt < this.backpressureFailOpenMs
  }
}
