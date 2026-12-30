// GPU-driven compute frustum + distance culler and indirect draw manager for iris.gpu.v1.
// Games upload persistent instance arrays once via MESH_OP_INSTANCES and submit a single
// 80-byte DrawCmd (DRAW_INDIRECT_GROUP) per group per frame (including floating-origin offset).
// The GPU culls all instances in parallel, compacts visible 96-byte Draw structs directly into
// Studio's shared drawBuffer, and drives pass.drawIndexedIndirect / pass.drawIndirect.

const INV255 = 1 / 255
export const MAX_INDIRECT_GROUPS_PER_FRAME = 256
const GROUP_UNIFORM_STRIDE = 256

const CULL_WGSL = /* wgsl */ `
struct FrameCull {
  planes: array<vec4<f32>, 6>,
  eyeShadow: vec4<f32>, // xyz = cameraPos, w = shadowMaxDist
}

struct GroupCull {
  offsetPass: vec4<f32>, // xyz = origin delta, w = pass | (shaderTag << 16) (bitcast u32)
  tintMul: vec4<f32>,
  counts: vec4<u32>,     // x = srcCount, y = worldBase, z = worldIndirectSlot, w = shadowBase
  extra: vec4<u32>,      // x = shadowIndirectSlot (0xffffffff if none), y = texOverride, z = mirroredFlags, w = meshId
}

struct SourceInst {
  m0: vec4<f32>,
  m1: vec4<f32>,
  m2: vec4<f32>,
  m3: vec4<f32>,
  tint: vec4<f32>,
  info: vec4<u32>, // x = meshId, y = material, z = radiusBits, w = maxDistBits
}

struct GpuDraw {
  m0: vec4<f32>,
  m1: vec4<f32>,
  m2: vec4<f32>,
  m3: vec4<f32>,
  tint: vec4<f32>,
  info: vec4<u32>, // x = meshId, y = material, z = mirrored | (boneBase<<1), w = pass | (shaderTag << 16)
}

@group(0) @binding(0) var<uniform> frame: FrameCull;
@group(0) @binding(1) var<uniform> grp: GroupCull;
@group(0) @binding(2) var<storage, read> src: array<SourceInst>;
@group(0) @binding(3) var<storage, read_write> draws: array<GpuDraw>;
@group(0) @binding(4) var<storage, read_write> indirect: array<atomic<u32>>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= grp.counts.x) {
    return;
  }
  let inst = src[idx];
  let worldPos = inst.m3.xyz + grp.offsetPass.xyz;
  let radius = max(0.0, bitcast<f32>(inst.info.z));
  let maxDist = bitcast<f32>(inst.info.w);
  let delta = worldPos - frame.eyeShadow.xyz;
  let distSq = dot(delta, delta);

  var visible = true;
  if (maxDist > 0.0) {
    let lim = maxDist + radius;
    if (distSq > lim * lim) {
      visible = false;
    }
  }
  if (visible) {
    for (var p = 0u; p < 6u; p++) {
      let pl = frame.planes[p];
      if (dot(pl.xyz, worldPos) + pl.w < -radius) {
        visible = false;
        break;
      }
    }
  }

  let matId = select(inst.info.y, grp.extra.y, grp.extra.y != 0u);
  let outDraw = GpuDraw(
    inst.m0,
    inst.m1,
    inst.m2,
    vec4<f32>(worldPos, inst.m3.w),
    inst.tint * grp.tintMul,
    vec4<u32>(grp.extra.w, matId, grp.extra.z, bitcast<u32>(grp.offsetPass.w)),
  );

  if (visible) {
    let local = atomicAdd(&indirect[grp.counts.z * 5u + 1u], 1u);
    draws[grp.counts.y + local] = outDraw;
  }

  let shadowSlot = grp.extra.x;
  if (shadowSlot != 0xffffffffu) {
    let sLim = select(frame.eyeShadow.w, min(frame.eyeShadow.w, maxDist), maxDist > 0.0) + radius;
    if (distSq <= sLim * sLim) {
      let local = atomicAdd(&indirect[shadowSlot * 5u + 1u], 1u);
      draws[grp.counts.w + local] = outDraw;
    }
  }
}
`

// Extract 6 normalized camera frustum planes from column-major viewProj (WebGPU z in [0, 1]).
export function extractFrustumPlanes(vp, out, offset = 0) {
  // Row vectors of column-major matrix vp: row r = (vp[r], vp[4+r], vp[8+r], vp[12+r]).
  const r0x = vp[0], r0y = vp[4], r0z = vp[8], r0w = vp[12]
  const r1x = vp[1], r1y = vp[5], r1z = vp[9], r1w = vp[13]
  const r2x = vp[2], r2y = vp[6], r2z = vp[10], r2w = vp[14]
  const r3x = vp[3], r3y = vp[7], r3z = vp[11], r3w = vp[15]
  const raw = [
    [r3x + r0x, r3y + r0y, r3z + r0z, r3w + r0w], // left:   x >= -w
    [r3x - r0x, r3y - r0y, r3z - r0z, r3w - r0w], // right:  x <=  w
    [r3x + r1x, r3y + r1y, r3z + r1z, r3w + r1w], // bottom: y >= -w
    [r3x - r1x, r3y - r1y, r3z - r1z, r3w - r1w], // top:    y <=  w
    [r2x,       r2y,       r2z,       r2w],       // near:   z >=  0
    [r3x - r2x, r3y - r2y, r3z - r2z, r3w - r2w], // far:    z <=  w
  ]
  for (let i = 0; i < 6; i++) {
    const p = raw[i]
    const len = Math.hypot(p[0], p[1], p[2]) || 1
    const inv = 1 / len
    out[offset + i * 4 + 0] = p[0] * inv
    out[offset + i * 4 + 1] = p[1] * inv
    out[offset + i * 4 + 2] = p[2] * inv
    out[offset + i * 4 + 3] = p[3] * inv
  }
}

export class IndirectCuller {
  constructor(device) {
    this.device = device
    this.groups = new Map()
    this.totalBytes = 0
    this.pipeline = null
    this.layout = null
    this.frameBuf = null
    this.groupUniformBuf = null
    this.indirectBuf = null
    this.indirectCap = 0
    this.frameData = new Float32Array(28) // 6 * 4 + 4
    this.groupUniformData = new ArrayBuffer(MAX_INDIRECT_GROUPS_PER_FRAME * GROUP_UNIFORM_STRIDE)
    this.groupF = new Float32Array(this.groupUniformData)
    this.groupU = new Uint32Array(this.groupUniformData)
    this.indirectInit = new Uint32Array(MAX_INDIRECT_GROUPS_PER_FRAME * 2 * 5)
    this.drawBufGen = 0
  }

  ensurePipeline() {
    if (this.pipeline) return
    const module = this.device.createShaderModule({ label: 'indirect-cull', code: CULL_WGSL })
    this.layout = this.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    this.pipeline = this.device.createComputePipeline({
      label: 'indirect-cull',
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      compute: { module, entryPoint: 'main' },
    })
    this.frameBuf = this.device.createBuffer({
      size: 112,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    this.groupUniformBuf = this.device.createBuffer({
      size: MAX_INDIRECT_GROUPS_PER_FRAME * GROUP_UNIFORM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    this.indirectCap = MAX_INDIRECT_GROUPS_PER_FRAME * 2
    this.indirectBuf = this.device.createBuffer({
      size: this.indirectCap * 20,
      usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
  }

  notifyDrawBufferChanged() {
    this.drawBufGen++
  }

  upload(op, maxBudget, currentMeshBytes) {
    const old = this.groups.get(op.groupId)
    if (op.instanceCount === 0) {
      if (old) {
        this.totalBytes -= old.byteSize
        old.buffer.destroy()
        this.groups.delete(op.groupId)
      }
      return 0
    }
    const count = op.instanceCount
    const byteSize = count * 96
    const oldBytes = old ? old.byteSize : 0
    if (currentMeshBytes + this.totalBytes - oldBytes + byteSize > maxBudget) {
      throw Error('Geometry budget exceeded')
    }
    const packed = new ArrayBuffer(byteSize)
    const pf = new Float32Array(packed)
    const pu = new Uint32Array(packed)
    const srcU = new Uint32Array(op.instances, 0, count * 20)
    const srcF = new Float32Array(op.instances, 0, count * 20)
    for (let i = 0; i < count; i++) {
      const si = i * 20
      const di = i * 24
      for (let m = 0; m < 16; m++) pf[di + m] = srcF[si + 4 + m]
      const tint = srcU[si + 2]
      pf[di + 16] = (tint & 255) * INV255
      pf[di + 17] = ((tint >>> 8) & 255) * INV255
      pf[di + 18] = ((tint >>> 16) & 255) * INV255
      pf[di + 19] = ((tint >>> 24) & 255) * INV255
      pu[di + 20] = op.targetMeshId
      pu[di + 21] = op.texId
      pu[di + 22] = srcU[si + 0] // cull radius f32 bits
      pu[di + 23] = srcU[si + 1] // maxDist f32 bits
    }
    if (old && old.buffer.size >= byteSize && old.buffer.size <= Math.max(65536, byteSize * 2)) {
      this.device.queue.writeBuffer(old.buffer, 0, packed, 0, byteSize)
      old.count = count
      old.targetMeshId = op.targetMeshId
      old.texId = op.texId
      old.auxId = op.auxId
      old.flags = op.flags
      return 0
    }
    const delta = byteSize - oldBytes
    old?.buffer.destroy()
    const buffer = this.device.createBuffer({
      size: byteSize,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
    this.device.queue.writeBuffer(buffer, 0, packed, 0, byteSize)
    this.totalBytes += delta
    this.groups.set(op.groupId, {
      buffer,
      byteSize,
      count,
      targetMeshId: op.targetMeshId,
      texId: op.texId,
      auxId: op.auxId,
      flags: op.flags,
      bindGroup: null,
      bindGen: -1,
    })
    return delta
  }

  /**
   * Encodes GPU frustum/distance culling for `active` indirect group entries into `encoder`.
   * Writes visible 96-byte Draw structs into `drawBuffer` starting at each entry's `worldBase`
   * (and optional `shadowBase`), populating `this.indirectBuf` for drawIndexedIndirect/drawIndirect.
   */
  dispatch(encoder, viewProj, cameraPos, shadowMaxDist, drawBuffer, active) {
    if (!active.length) return
    this.ensurePipeline()
    extractFrustumPlanes(viewProj, this.frameData, 0)
    this.frameData[24] = cameraPos[0]
    this.frameData[25] = cameraPos[1]
    this.frameData[26] = cameraPos[2]
    this.frameData[27] = shadowMaxDist
    this.device.queue.writeBuffer(this.frameBuf, 0, this.frameData)

    const u = this.groupU
    const f = this.groupF
    const ind = this.indirectInit
    let indirectSlots = 0
    for (let i = 0; i < active.length; i++) {
      const a = active[i]
      const g = a.group
      const mesh = a.mesh
      const wSlot = indirectSlots++
      a.worldIndirectSlot = wSlot
      const wi = wSlot * 5
      if (mesh.i) {
        ind[wi + 0] = mesh.count
        ind[wi + 1] = 0
        ind[wi + 2] = 0
        ind[wi + 3] = 0
        ind[wi + 4] = a.worldBase
      } else {
        ind[wi + 0] = mesh.count
        ind[wi + 1] = 0
        ind[wi + 2] = 0
        ind[wi + 3] = a.worldBase
        ind[wi + 4] = 0
      }

      let sSlot = 0xffffffff
      if (a.needsShadow) {
        sSlot = indirectSlots++
        a.shadowIndirectSlot = sSlot
        const si = sSlot * 5
        if (mesh.i) {
          ind[si + 0] = mesh.count
          ind[si + 1] = 0
          ind[si + 2] = 0
          ind[si + 3] = 0
          ind[si + 4] = a.shadowBase
        } else {
          ind[si + 0] = mesh.count
          ind[si + 1] = 0
          ind[si + 2] = 0
          ind[si + 3] = a.shadowBase
          ind[si + 4] = 0
        }
      } else {
        a.shadowIndirectSlot = -1
      }

      const base = (i * GROUP_UNIFORM_STRIDE) >> 2
      f[base + 0] = a.offsetX
      f[base + 1] = a.offsetY
      f[base + 2] = a.offsetZ
      u[base + 3] = a.pass
      f[base + 4] = a.tintR
      f[base + 5] = a.tintG
      f[base + 6] = a.tintB
      f[base + 7] = a.tintA
      u[base + 8] = g.count
      u[base + 9] = a.worldBase
      u[base + 10] = wSlot
      u[base + 11] = a.shadowBase
      u[base + 12] = sSlot
      u[base + 13] = a.material
      u[base + 14] = a.mirrored
      u[base + 15] = g.targetMeshId
    }

    this.device.queue.writeBuffer(this.indirectBuf, 0, ind, 0, indirectSlots * 5)
    this.device.queue.writeBuffer(this.groupUniformBuf, 0, this.groupUniformData, 0, active.length * GROUP_UNIFORM_STRIDE)

    const pass = encoder.beginComputePass({ label: 'indirect-cull' })
    pass.setPipeline(this.pipeline)
    for (let i = 0; i < active.length; i++) {
      const a = active[i]
      const g = a.group
      if (!g.bindGroup || g.bindGen !== this.drawBufGen) {
        g.bindGroup = this.device.createBindGroup({
          layout: this.layout,
          entries: [
            { binding: 0, resource: { buffer: this.frameBuf } },
            { binding: 1, resource: { buffer: this.groupUniformBuf, offset: 0, size: 64 } },
            { binding: 2, resource: { buffer: g.buffer } },
            { binding: 3, resource: { buffer: drawBuffer } },
            { binding: 4, resource: { buffer: this.indirectBuf } },
          ],
        })
        g.bindGen = this.drawBufGen
      }
      pass.setBindGroup(0, g.bindGroup, [i * GROUP_UNIFORM_STRIDE])
      pass.dispatchWorkgroups(Math.ceil(g.count / 64), 1, 1)
    }
    pass.end()
  }

  dispose() {
    for (const g of this.groups.values()) g.buffer.destroy()
    this.groups.clear()
    this.totalBytes = 0
    this.frameBuf?.destroy()
    this.groupUniformBuf?.destroy()
    this.indirectBuf?.destroy()
    this.frameBuf = null
    this.groupUniformBuf = null
    this.indirectBuf = null
    this.pipeline = null
    this.layout = null
  }
}
