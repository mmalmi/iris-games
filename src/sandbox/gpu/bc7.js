// Real-time GPU BC7 (Mode 6 + Mode 5 with channel rotation) block compressor for WebGPU.
// Compresses mipmapped RGBA8 textures to bc7-rgba-unorm directly on the GPU
// (4x VRAM reduction, zero extra network download bytes, ~0.3-0.6 ms for 2048x2048).

const BC7_WGSL = /* wgsl */ `
struct Params {
  srcW: u32,
  srcH: u32,
  blocksX: u32,
  blocksY: u32,
  rowStrideU32: u32,
  _p0: u32,
  _p1: u32,
  _p2: u32,
}

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> outBlocks: array<vec4<u32>>;
@group(0) @binding(2) var<uniform> params: Params;

const W4 = array<u32, 16>(0u, 4u, 9u, 13u, 17u, 21u, 26u, 30u, 34u, 38u, 43u, 47u, 51u, 55u, 60u, 64u);
const W2 = array<u32, 4>(0u, 21u, 43u, 64u);

fn putBits(words: ptr<function, array<u32, 4>>, bit: ptr<function, u32>, val: u32, count: u32) {
  let b = *bit;
  let w = b >> 5u;
  let off = b & 31u;
  (*words)[w] |= (val << off);
  if (off + count > 32u) {
    (*words)[w + 1u] |= (val >> (32u - off));
  }
  *bit = b + count;
}

fn interp8(e0: vec4<u32>, e1: vec4<u32>, w: u32) -> vec4<f32> {
  let iw = 64u - w;
  let r = (iw * e0.x + w * e1.x + 32u) >> 6u;
  let g = (iw * e0.y + w * e1.y + 32u) >> 6u;
  let b = (iw * e0.z + w * e1.z + 32u) >> 6u;
  let a = (iw * e0.w + w * e1.w + 32u) >> 6u;
  return vec4<f32>(f32(r), f32(g), f32(b), f32(a));
}

fn expand7(v: u32) -> u32 {
  return (v << 1u) | (v >> 6u);
}

fn quantPbit(e: vec4<f32>) -> vec4<u32> {
  // Exact nearest even (P=0) vs exact nearest odd (P=1) per channel.
  let e0 = clamp(round(e * 0.5) * 2.0, vec4<f32>(0.0), vec4<f32>(254.0));
  let e1 = clamp(round((e - vec4<f32>(1.0)) * 0.5) * 2.0 + vec4<f32>(1.0), vec4<f32>(1.0), vec4<f32>(255.0));
  let d0 = e0 - e;
  let d1 = e1 - e;
  if (dot(d1, d1) < dot(d0, d0)) {
    return vec4<u32>(e1);
  }
  return vec4<u32>(e0);
}

fn rotatePixel(c: vec4<f32>, rot: u32) -> vec4<f32> {
  if (rot == 1u) { return vec4<f32>(c.w, c.y, c.z, c.x); }
  if (rot == 2u) { return vec4<f32>(c.x, c.w, c.z, c.y); }
  if (rot == 3u) { return vec4<f32>(c.x, c.y, c.w, c.z); }
  return c;
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.blocksX || gid.y >= params.blocksY) {
    return;
  }
  var px: array<vec4<f32>, 16>;
  var lo = vec4<f32>(255.0);
  var hi = vec4<f32>(0.0);
  var mean = vec4<f32>(0.0);
  let bx = gid.x * 4u;
  let by = gid.y * 4u;
  let maxX = i32(params.srcW) - 1;
  let maxY = i32(params.srcH) - 1;
  for (var y = 0u; y < 4u; y++) {
    let sy = min(i32(by + y), maxY);
    for (var x = 0u; x < 4u; x++) {
      let sx = min(i32(bx + x), maxX);
      let c = clamp(textureLoad(srcTex, vec2<i32>(sx, sy), 0), vec4<f32>(0.0), vec4<f32>(1.0)) * 255.0;
      let idx = y * 4u + x;
      px[idx] = c;
      lo = min(lo, c);
      hi = max(hi, c);
      mean += c;
    }
  }
  mean *= (1.0 / 16.0);

  // ---- Mode 6: 1 subset, 7-bit RGBA + unique P-bits (8-bit endpoints), 4-bit weights ----
  var axis4 = hi - lo;
  let len4 = dot(axis4, axis4);
  if (len4 > 1e-4) {
    axis4 = normalize(axis4);
    for (var iter = 0u; iter < 3u; iter++) {
      var acc = vec4<f32>(0.0);
      for (var i = 0u; i < 16u; i++) {
        let d = px[i] - mean;
        acc += d * dot(d, axis4);
      }
      let l = dot(acc, acc);
      if (l > 1e-4) {
        axis4 = acc * inverseSqrt(l);
      }
    }
  }
  var e0f = lo;
  var e1f = hi;
  if (len4 > 1e-4) {
    var tMin = 1e9;
    var tMax = -1e9;
    for (var i = 0u; i < 16u; i++) {
      let t = dot(px[i] - mean, axis4);
      tMin = min(tMin, t);
      tMax = max(tMax, t);
    }
    e0f = clamp(mean + axis4 * tMin, vec4<f32>(0.0), vec4<f32>(255.0));
    e1f = clamp(mean + axis4 * tMax, vec4<f32>(0.0), vec4<f32>(255.0));
  }
  var q0 = quantPbit(e0f);
  var q1 = quantPbit(e1f);
  var idx6: array<u32, 16>;
  var err6 = 0.0;
  {
    let q0f = vec4<f32>(q0);
    let q1f = vec4<f32>(q1);
    let dir4 = q1f - q0f;
    let denom4 = max(dot(dir4, dir4), 1e-4);
    for (var i = 0u; i < 16u; i++) {
      let t = clamp(dot(px[i] - q0f, dir4) / denom4, 0.0, 1.0);
      let est = u32(round(t * 15.0));
      var bestIdx = est;
      var bestErr = 1e18;
      let loI = select(0u, est - 1u, est > 0u);
      let hiI = min(est + 1u, 15u);
      for (var k = loI; k <= hiI; k++) {
        let d = interp8(q0, q1, W4[k]) - px[i];
        let e = dot(d, d);
        if (e < bestErr) {
          bestErr = e;
          bestIdx = k;
        }
      }
      idx6[i] = bestIdx;
      err6 += bestErr;
    }
  }

  // 1-step least-squares endpoint refinement for Mode 6 (monotonic: kept only if strictly better).
  if (err6 > 16.0) {
    var aa = 0.0;
    var bb = 0.0;
    var ab = 0.0;
    var rhs0 = vec4<f32>(0.0);
    var rhs1 = vec4<f32>(0.0);
    for (var i = 0u; i < 16u; i++) {
      let w = f32(W4[idx6[i]]) * (1.0 / 64.0);
      let u = 1.0 - w;
      aa += u * u;
      bb += w * w;
      ab += u * w;
      rhs0 += px[i] * u;
      rhs1 += px[i] * w;
    }
    let det = aa * bb - ab * ab;
    if (det > 1e-4) {
      let invDet = 1.0 / det;
      let ref0 = clamp((rhs0 * bb - rhs1 * ab) * invDet, vec4<f32>(0.0), vec4<f32>(255.0));
      let ref1 = clamp((rhs1 * aa - rhs0 * ab) * invDet, vec4<f32>(0.0), vec4<f32>(255.0));
      let rq0 = quantPbit(ref0);
      let rq1 = quantPbit(ref1);
      let rq0f = vec4<f32>(rq0);
      let rq1f = vec4<f32>(rq1);
      let rdir = rq1f - rq0f;
      let rden = max(dot(rdir, rdir), 1e-4);
      var ridx: array<u32, 16>;
      var rerr = 0.0;
      for (var i = 0u; i < 16u; i++) {
        let t = clamp(dot(px[i] - rq0f, rdir) / rden, 0.0, 1.0);
        let est = u32(round(t * 15.0));
        var bestIdx = est;
        var bestErr = 1e18;
        let loI = select(0u, est - 1u, est > 0u);
        let hiI = min(est + 1u, 15u);
        for (var k = loI; k <= hiI; k++) {
          let d = interp8(rq0, rq1, W4[k]) - px[i];
          let e = dot(d, d);
          if (e < bestErr) {
            bestErr = e;
            bestIdx = k;
          }
        }
        ridx[i] = bestIdx;
        rerr += bestErr;
      }
      if (rerr < err6) {
        q0 = rq0;
        q1 = rq1;
        idx6 = ridx;
        err6 = rerr;
      }
    }
  }

  // ---- Mode 5 fallback (rot = 0 for independent alpha, rot = 3 for independent blue/roughness) ----
  var useMode5 = false;
  var bestErr = err6;
  var m5rot = 0u;
  var m5c0 = vec3<u32>(0u);
  var m5c1 = vec3<u32>(0u);
  var m5a0 = 0u;
  var m5a1 = 0u;
  var cIdx5: array<u32, 16>;
  var aIdx5: array<u32, 16>;
  let span = hi - lo;
  if (bestErr > 128.0 && (span.w > 6.0 || span.z > 6.0)) {
    for (var tryIdx = 0u; tryIdx < 2u; tryIdx++) {
      let rot = select(3u, 0u, tryIdx == 0u);
      if (rot == 0u && span.w <= 6.0) { continue; }
      if (rot == 3u && span.z <= 6.0) { continue; }
      let rLo = rotatePixel(lo, rot);
      let rHi = rotatePixel(hi, rot);
      let rMean = rotatePixel(mean, rot);
      var axis3 = rHi.xyz - rLo.xyz;
      let len3 = dot(axis3, axis3);
      if (len3 > 1e-4) {
        axis3 = normalize(axis3);
        for (var iter = 0u; iter < 3u; iter++) {
          var acc = vec3<f32>(0.0);
          for (var i = 0u; i < 16u; i++) {
            let d = rotatePixel(px[i], rot).xyz - rMean.xyz;
            acc += d * dot(d, axis3);
          }
          let l = dot(acc, acc);
          if (l > 1e-4) {
            axis3 = acc * inverseSqrt(l);
          }
        }
      }
      var c0f = rLo.xyz;
      var c1f = rHi.xyz;
      if (len3 > 1e-4) {
        var mn = 1e9;
        var mx = -1e9;
        for (var i = 0u; i < 16u; i++) {
          let t = dot(rotatePixel(px[i], rot).xyz - rMean.xyz, axis3);
          mn = min(mn, t);
          mx = max(mx, t);
        }
        c0f = clamp(rMean.xyz + axis3 * mn, vec3<f32>(0.0), vec3<f32>(255.0));
        c1f = clamp(rMean.xyz + axis3 * mx, vec3<f32>(0.0), vec3<f32>(255.0));
      }
      let tc0 = vec3<u32>(clamp(round(c0f * (127.0 / 255.0)), vec3<f32>(0.0), vec3<f32>(127.0)));
      let tc1 = vec3<u32>(clamp(round(c1f * (127.0 / 255.0)), vec3<f32>(0.0), vec3<f32>(127.0)));
      let ec0 = vec3<u32>(expand7(tc0.x), expand7(tc0.y), expand7(tc0.z));
      let ec1 = vec3<u32>(expand7(tc1.x), expand7(tc1.y), expand7(tc1.z));
      let ta0 = u32(clamp(round(rLo.w), 0.0, 255.0));
      let ta1 = u32(clamp(round(rHi.w), 0.0, 255.0));

      var tcIdx: array<u32, 16>;
      var taIdx: array<u32, 16>;
      var err5 = 0.0;
      for (var i = 0u; i < 16u; i++) {
        let rp = rotatePixel(px[i], rot);
        var bestC = 0u;
        var bestCe = 1e18;
        for (var k = 0u; k < 4u; k++) {
          let iw = 64u - W2[k];
          let w = W2[k];
          let rc = vec3<f32>(
            f32((iw * ec0.x + w * ec1.x + 32u) >> 6u),
            f32((iw * ec0.y + w * ec1.y + 32u) >> 6u),
            f32((iw * ec0.z + w * ec1.z + 32u) >> 6u),
          );
          let d = rc - rp.xyz;
          let e = dot(d, d);
          if (e < bestCe) {
            bestCe = e;
            bestC = k;
          }
        }
        tcIdx[i] = bestC;
        var bestA = 0u;
        var bestAe = 1e18;
        for (var k = 0u; k < 4u; k++) {
          let iw = 64u - W2[k];
          let w = W2[k];
          let ra = f32((iw * ta0 + w * ta1 + 32u) >> 6u);
          let da = ra - rp.w;
          let e = da * da;
          if (e < bestAe) {
            bestAe = e;
            bestA = k;
          }
        }
        taIdx[i] = bestA;
        err5 += bestCe + bestAe;
      }
      if (err5 < bestErr) {
        bestErr = err5;
        useMode5 = true;
        m5rot = rot;
        m5c0 = tc0;
        m5c1 = tc1;
        m5a0 = ta0;
        m5a1 = ta1;
        cIdx5 = tcIdx;
        aIdx5 = taIdx;
      }
    }
  }

  var words = array<u32, 4>(0u, 0u, 0u, 0u);
  var bit = 0u;
  if (useMode5) {
    if (cIdx5[0] >= 2u) {
      let tmp = m5c0;
      m5c0 = m5c1;
      m5c1 = tmp;
      for (var i = 0u; i < 16u; i++) {
        cIdx5[i] = 3u - cIdx5[i];
      }
    }
    if (aIdx5[0] >= 2u) {
      let tmp = m5a0;
      m5a0 = m5a1;
      m5a1 = tmp;
      for (var i = 0u; i < 16u; i++) {
        aIdx5[i] = 3u - aIdx5[i];
      }
    }
    putBits(&words, &bit, 32u, 6u); // Mode 5 (0b100000)
    putBits(&words, &bit, m5rot, 2u);
    putBits(&words, &bit, m5c0.x, 7u);
    putBits(&words, &bit, m5c1.x, 7u);
    putBits(&words, &bit, m5c0.y, 7u);
    putBits(&words, &bit, m5c1.y, 7u);
    putBits(&words, &bit, m5c0.z, 7u);
    putBits(&words, &bit, m5c1.z, 7u);
    putBits(&words, &bit, m5a0, 8u);
    putBits(&words, &bit, m5a1, 8u);
    putBits(&words, &bit, cIdx5[0], 1u);
    for (var i = 1u; i < 16u; i++) {
      putBits(&words, &bit, cIdx5[i], 2u);
    }
    putBits(&words, &bit, aIdx5[0], 1u);
    for (var i = 1u; i < 16u; i++) {
      putBits(&words, &bit, aIdx5[i], 2u);
    }
  } else {
    if (idx6[0] >= 8u) {
      let tmp = q0;
      q0 = q1;
      q1 = tmp;
      for (var i = 0u; i < 16u; i++) {
        idx6[i] = 15u - idx6[i];
      }
    }
    putBits(&words, &bit, 64u, 7u); // Mode 6 (0b1000000)
    putBits(&words, &bit, q0.x >> 1u, 7u);
    putBits(&words, &bit, q1.x >> 1u, 7u);
    putBits(&words, &bit, q0.y >> 1u, 7u);
    putBits(&words, &bit, q1.y >> 1u, 7u);
    putBits(&words, &bit, q0.z >> 1u, 7u);
    putBits(&words, &bit, q1.z >> 1u, 7u);
    putBits(&words, &bit, q0.w >> 1u, 7u);
    putBits(&words, &bit, q1.w >> 1u, 7u);
    putBits(&words, &bit, q0.x & 1u, 1u);
    putBits(&words, &bit, q1.x & 1u, 1u);
    putBits(&words, &bit, idx6[0], 3u);
    for (var i = 1u; i < 16u; i++) {
      putBits(&words, &bit, idx6[i], 4u);
    }
  }

  let rowBlocks = params.rowStrideU32 >> 2u;
  outBlocks[gid.y * rowBlocks + gid.x] = vec4<u32>(words[0], words[1], words[2], words[3]);
}
`

const MAX_MIPS = 16
const PARAMS_STRIDE = 256

export class Bc7Compressor {
  constructor(device) {
    this.device = device
    this.pipeline = null
    this.layout = null
    this.paramsBuf = null
    this.stagingBuf = null
    this.stagingCap = 0
    this.paramsArray = new Uint32Array((MAX_MIPS * PARAMS_STRIDE) >> 2)
  }

  ensurePipeline() {
    if (this.pipeline) return
    const module = this.device.createShaderModule({ label: 'bc7-compress', code: BC7_WGSL })
    this.layout = this.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true } },
      ],
    })
    this.pipeline = this.device.createComputePipeline({
      label: 'bc7-compress',
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      compute: { module, entryPoint: 'main' },
    })
    this.paramsBuf = this.device.createBuffer({
      size: MAX_MIPS * PARAMS_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
  }

  /**
   * Encodes every mip level of an RGBA8 `srcTex` into `dstTex` (`bc7-rgba-unorm`)
   * inside the caller's `encoder` (single submit). Returns exact compressed byte footprint.
   */
  encodeMipChain(encoder, srcTex, dstTex, mips) {
    this.ensurePipeline()
    const count = Math.min(mips, MAX_MIPS)
    let totalBytes = 0
    let totalBufBytes = 0
    const levels = []
    let mw = srcTex.width
    let mh = srcTex.height
    for (let level = 0; level < count; level++) {
      const blocksX = Math.ceil(mw / 4)
      const blocksY = Math.ceil(mh / 4)
      // copyBufferToTexture requires bytesPerRow to be a multiple of 256 bytes (16 BC7 blocks).
      const bytesPerRow = Math.ceil((blocksX * 16) / 256) * 256
      const bufBytes = bytesPerRow * blocksY
      const bufOffset = totalBufBytes
      totalBufBytes += bufBytes
      totalBytes += blocksX * blocksY * 16
      levels.push({ level, mw, mh, blocksX, blocksY, bytesPerRow, bufBytes, bufOffset })
      const pBase = (level * PARAMS_STRIDE) >> 2
      this.paramsArray[pBase + 0] = mw
      this.paramsArray[pBase + 1] = mh
      this.paramsArray[pBase + 2] = blocksX
      this.paramsArray[pBase + 3] = blocksY
      this.paramsArray[pBase + 4] = bytesPerRow >> 2
      mw = Math.max(1, mw >> 1)
      mh = Math.max(1, mh >> 1)
    }

    if (totalBufBytes > this.stagingCap) {
      this.stagingBuf?.destroy()
      this.stagingCap = Math.max(65536, totalBufBytes)
      this.stagingBuf = this.device.createBuffer({
        size: this.stagingCap,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      })
    }

    this.device.queue.writeBuffer(this.paramsBuf, 0, this.paramsArray, 0, (count * PARAMS_STRIDE) >> 2)

    const pass = encoder.beginComputePass({ label: 'bc7-compress' })
    pass.setPipeline(this.pipeline)
    for (let i = 0; i < levels.length; i++) {
      const lv = levels[i]
      const view = srcTex.createView({ baseMipLevel: lv.level, mipLevelCount: 1 })
      const bg = this.device.createBindGroup({
        layout: this.layout,
        entries: [
          { binding: 0, resource: view },
          { binding: 1, resource: { buffer: this.stagingBuf, offset: lv.bufOffset, size: lv.bufBytes } },
          { binding: 2, resource: { buffer: this.paramsBuf, offset: 0, size: 32 } },
        ],
      })
      pass.setBindGroup(0, bg, [i * PARAMS_STRIDE])
      pass.dispatchWorkgroups(Math.ceil(lv.blocksX / 8), Math.ceil(lv.blocksY / 8), 1)
    }
    pass.end()

    for (let i = 0; i < levels.length; i++) {
      const lv = levels[i]
      encoder.copyBufferToTexture(
        { buffer: this.stagingBuf, offset: lv.bufOffset, bytesPerRow: lv.bytesPerRow, rowsPerImage: lv.blocksY },
        { texture: dstTex, mipLevel: lv.level },
        [lv.blocksX * 4, lv.blocksY * 4, 1],
      )
    }
    return totalBytes
  }

  dispose() {
    this.paramsBuf?.destroy()
    this.stagingBuf?.destroy()
    this.paramsBuf = null
    this.stagingBuf = null
    this.stagingCap = 0
    this.pipeline = null
    this.layout = null
  }
}
