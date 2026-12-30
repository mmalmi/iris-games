//! Real-time GPU BC7 (Mode 6 + Mode 5 with channel rotation) block compressor for native wgpu.
//! Mirrors `src/sandbox/gpu/bc7.js` 1:1 for 4x VRAM reduction on mipmapped RGBA8 assets.

use wgpu::{self as gpu};

const MAX_MIPS: usize = 16;
const PARAMS_STRIDE: usize = 256;

const BC7_WGSL: &str = r#"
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

  // 1-step least-squares endpoint refinement for Mode 6 (kept only if strictly better).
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
    putBits(&words, &bit, 32u, 6u);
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
    putBits(&words, &bit, 64u, 7u);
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
"#;

pub(super) struct Bc7Compressor {
    pipeline: Option<gpu::ComputePipeline>,
    layout: Option<gpu::BindGroupLayout>,
    params_buf: Option<gpu::Buffer>,
    staging_buf: Option<gpu::Buffer>,
    staging_cap: u64,
    params_data: Vec<u32>,
}

impl Bc7Compressor {
    pub fn new() -> Self {
        Self {
            pipeline: None,
            layout: None,
            params_buf: None,
            staging_buf: None,
            staging_cap: 0,
            params_data: vec![0u32; (MAX_MIPS * PARAMS_STRIDE) / 4],
        }
    }

    fn ensure_pipeline(&mut self, device: &gpu::Device) {
        if self.pipeline.is_some() {
            return;
        }
        let module = device.create_shader_module(gpu::ShaderModuleDescriptor {
            label: Some("bc7-compress"),
            source: gpu::ShaderSource::Wgsl(BC7_WGSL.into()),
        });
        let layout = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
            label: Some("bc7-compress-layout"),
            entries: &[
                gpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: gpu::ShaderStages::COMPUTE,
                    ty: gpu::BindingType::Texture {
                        sample_type: gpu::TextureSampleType::Float { filterable: false },
                        view_dimension: gpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                gpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: gpu::ShaderStages::COMPUTE,
                    ty: gpu::BindingType::Buffer {
                        ty: gpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                gpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: gpu::ShaderStages::COMPUTE,
                    ty: gpu::BindingType::Buffer {
                        ty: gpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: gpu::BufferSize::new(32),
                    },
                    count: None,
                },
            ],
        });
        let pipe_layout = device.create_pipeline_layout(&gpu::PipelineLayoutDescriptor {
            label: Some("bc7-compress-pipe-layout"),
            bind_group_layouts: &[&layout],
            push_constant_ranges: &[],
        });
        let pipeline = device.create_compute_pipeline(&gpu::ComputePipelineDescriptor {
            label: Some("bc7-compress"),
            layout: Some(&pipe_layout),
            module: &module,
            entry_point: Some("main"),
            compilation_options: Default::default(),
            cache: None,
        });
        let params_buf = device.create_buffer(&gpu::BufferDescriptor {
            label: Some("bc7-params"),
            size: (MAX_MIPS * PARAMS_STRIDE) as u64,
            usage: gpu::BufferUsages::UNIFORM | gpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        self.layout = Some(layout);
        self.pipeline = Some(pipeline);
        self.params_buf = Some(params_buf);
    }

    /// Compresses every mip level of an RGBA8 `src_tex` into `dst_tex` (`Bc7RgbaUnorm`)
    /// in a single command encoder submission.
    pub fn encode_mip_chain(
        &mut self,
        device: &gpu::Device,
        queue: &gpu::Queue,
        src_tex: &gpu::Texture,
        dst_tex: &gpu::Texture,
        mips: u32,
    ) {
        self.ensure_pipeline(device);
        let count = (mips as usize).min(MAX_MIPS);
        struct Level {
            level: u32,
            blocks_x: u32,
            blocks_y: u32,
            bytes_per_row: u32,
            buf_bytes: u64,
            buf_offset: u64,
        }
        let mut levels = Vec::with_capacity(count);
        let mut total_buf_bytes = 0u64;
        let mut mw = src_tex.width();
        let mut mh = src_tex.height();
        for level in 0..count {
            let blocks_x = mw.div_ceil(4);
            let blocks_y = mh.div_ceil(4);
            let bytes_per_row = (blocks_x * 16).div_ceil(256) * 256;
            let buf_bytes = u64::from(bytes_per_row) * u64::from(blocks_y);
            let buf_offset = total_buf_bytes;
            total_buf_bytes += buf_bytes;
            let base = (level * PARAMS_STRIDE) / 4;
            self.params_data[base] = mw;
            self.params_data[base + 1] = mh;
            self.params_data[base + 2] = blocks_x;
            self.params_data[base + 3] = blocks_y;
            self.params_data[base + 4] = bytes_per_row / 4;
            levels.push(Level {
                level: level as u32,
                blocks_x,
                blocks_y,
                bytes_per_row,
                buf_bytes,
                buf_offset,
            });
            mw = (mw >> 1).max(1);
            mh = (mh >> 1).max(1);
        }

        if total_buf_bytes > self.staging_cap {
            self.staging_cap = total_buf_bytes.max(65536);
            self.staging_buf = Some(device.create_buffer(&gpu::BufferDescriptor {
                label: Some("bc7-staging"),
                size: self.staging_cap,
                usage: gpu::BufferUsages::STORAGE | gpu::BufferUsages::COPY_SRC,
                mapped_at_creation: false,
            }));
        }

        let params_buf = self.params_buf.as_ref().unwrap();
        let staging_buf = self.staging_buf.as_ref().unwrap();
        let layout = self.layout.as_ref().unwrap();
        let pipeline = self.pipeline.as_ref().unwrap();
        queue.write_buffer(
            params_buf,
            0,
            bytemuck::cast_slice(&self.params_data[..(count * PARAMS_STRIDE) / 4]),
        );

        let mut encoder = device.create_command_encoder(&gpu::CommandEncoderDescriptor {
            label: Some("bc7-compress"),
        });
        {
            let mut pass = encoder.begin_compute_pass(&gpu::ComputePassDescriptor {
                label: Some("bc7-compress"),
                timestamp_writes: None,
            });
            pass.set_pipeline(pipeline);
            for (i, lv) in levels.iter().enumerate() {
                let view = src_tex.create_view(&gpu::TextureViewDescriptor {
                    base_mip_level: lv.level,
                    mip_level_count: Some(1),
                    ..Default::default()
                });
                let bg = device.create_bind_group(&gpu::BindGroupDescriptor {
                    label: None,
                    layout,
                    entries: &[
                        gpu::BindGroupEntry {
                            binding: 0,
                            resource: gpu::BindingResource::TextureView(&view),
                        },
                        gpu::BindGroupEntry {
                            binding: 1,
                            resource: gpu::BindingResource::Buffer(gpu::BufferBinding {
                                buffer: staging_buf,
                                offset: lv.buf_offset,
                                size: gpu::BufferSize::new(lv.buf_bytes),
                            }),
                        },
                        gpu::BindGroupEntry {
                            binding: 2,
                            resource: gpu::BindingResource::Buffer(gpu::BufferBinding {
                                buffer: params_buf,
                                offset: 0,
                                size: gpu::BufferSize::new(32),
                            }),
                        },
                    ],
                });
                pass.set_bind_group(0, &bg, &[(i * PARAMS_STRIDE) as u32]);
                pass.dispatch_workgroups(lv.blocks_x.div_ceil(8), lv.blocks_y.div_ceil(8), 1);
            }
        }
        for lv in &levels {
            encoder.copy_buffer_to_texture(
                gpu::TexelCopyBufferInfo {
                    buffer: staging_buf,
                    layout: gpu::TexelCopyBufferLayout {
                        offset: lv.buf_offset,
                        bytes_per_row: Some(lv.bytes_per_row),
                        rows_per_image: Some(lv.blocks_y),
                    },
                },
                gpu::TexelCopyTextureInfo {
                    texture: dst_tex,
                    mip_level: lv.level,
                    origin: gpu::Origin3d::ZERO,
                    aspect: gpu::TextureAspect::All,
                },
                gpu::Extent3d {
                    width: lv.blocks_x * 4,
                    height: lv.blocks_y * 4,
                    depth_or_array_layers: 1,
                },
            );
        }
        queue.submit([encoder.finish()]);
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    const W4: [u32; 16] = [
        0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64,
    ];
    const W2: [u32; 4] = [0, 21, 43, 64];

    fn get_bits(words: &[u32; 4], bit: &mut u32, count: u32) -> u32 {
        let b = *bit;
        let w = (b >> 5) as usize;
        let off = b & 31;
        let mask = (1u32 << count) - 1;
        let mut val = (words[w] >> off) & mask;
        if off + count > 32 {
            val |= (words[w + 1] << (32 - off)) & mask;
        }
        *bit = b + count;
        val
    }

    fn decode_bc7_block(block: &[u8; 16]) -> [[u8; 4]; 16] {
        let words = [
            u32::from_le_bytes(block[0..4].try_into().unwrap()),
            u32::from_le_bytes(block[4..8].try_into().unwrap()),
            u32::from_le_bytes(block[8..12].try_into().unwrap()),
            u32::from_le_bytes(block[12..16].try_into().unwrap()),
        ];
        let mode = words[0].trailing_zeros();
        let mut bit = mode + 1;
        let mut out = [[0u8; 4]; 16];
        match mode {
            6 => {
                let r0 = get_bits(&words, &mut bit, 7);
                let r1 = get_bits(&words, &mut bit, 7);
                let g0 = get_bits(&words, &mut bit, 7);
                let g1 = get_bits(&words, &mut bit, 7);
                let b0 = get_bits(&words, &mut bit, 7);
                let b1 = get_bits(&words, &mut bit, 7);
                let a0 = get_bits(&words, &mut bit, 7);
                let a1 = get_bits(&words, &mut bit, 7);
                let p0 = get_bits(&words, &mut bit, 1);
                let p1 = get_bits(&words, &mut bit, 1);
                let e0 = [(r0 << 1) | p0, (g0 << 1) | p0, (b0 << 1) | p0, (a0 << 1) | p0];
                let e1 = [(r1 << 1) | p1, (g1 << 1) | p1, (b1 << 1) | p1, (a1 << 1) | p1];
                for (i, px) in out.iter_mut().enumerate() {
                    let idx = get_bits(&words, &mut bit, if i == 0 { 3 } else { 4 }) as usize;
                    let w = W4[idx];
                    let iw = 64 - w;
                    for c in 0..4 {
                        px[c] = ((iw * e0[c] + w * e1[c] + 32) >> 6) as u8;
                    }
                }
                assert_eq!(bit, 128);
            }
            5 => {
                let rot = get_bits(&words, &mut bit, 2);
                let exp7 = |v: u32| (v << 1) | (v >> 6);
                let r0 = exp7(get_bits(&words, &mut bit, 7));
                let r1 = exp7(get_bits(&words, &mut bit, 7));
                let g0 = exp7(get_bits(&words, &mut bit, 7));
                let g1 = exp7(get_bits(&words, &mut bit, 7));
                let b0 = exp7(get_bits(&words, &mut bit, 7));
                let b1 = exp7(get_bits(&words, &mut bit, 7));
                let a0 = get_bits(&words, &mut bit, 8);
                let a1 = get_bits(&words, &mut bit, 8);
                let c0 = [r0, g0, b0];
                let c1 = [r1, g1, b1];
                let mut c_idx = [0usize; 16];
                for (i, slot) in c_idx.iter_mut().enumerate() {
                    *slot = get_bits(&words, &mut bit, if i == 0 { 1 } else { 2 }) as usize;
                }
                let mut a_idx = [0usize; 16];
                for (i, slot) in a_idx.iter_mut().enumerate() {
                    *slot = get_bits(&words, &mut bit, if i == 0 { 1 } else { 2 }) as usize;
                }
                assert_eq!(bit, 128);
                for i in 0..16 {
                    let cw = W2[c_idx[i]];
                    let ciw = 64 - cw;
                    let aw = W2[a_idx[i]];
                    let aiw = 64 - aw;
                    let mut p = [
                        ((ciw * c0[0] + cw * c1[0] + 32) >> 6) as u8,
                        ((ciw * c0[1] + cw * c1[1] + 32) >> 6) as u8,
                        ((ciw * c0[2] + cw * c1[2] + 32) >> 6) as u8,
                        ((aiw * a0 + aw * a1 + 32) >> 6) as u8,
                    ];
                    match rot {
                        1 => p.swap(0, 3),
                        2 => p.swap(1, 3),
                        3 => p.swap(2, 3),
                        _ => {}
                    }
                    out[i] = p;
                }
            }
            other => panic!("Unexpected BC7 mode {other}"),
        }
        out
    }

    #[test]
    fn gpu_bc7_compressor_achieves_high_psnr_on_gradients_cutouts_and_aux_maps() {
        let instance = gpu::Instance::default();
        let adapter = pollster::block_on(instance.request_adapter(&gpu::RequestAdapterOptions {
            power_preference: gpu::PowerPreference::HighPerformance,
            ..Default::default()
        }))
        .expect("Metal adapter");
        if !adapter
            .features()
            .contains(gpu::Features::TEXTURE_COMPRESSION_BC)
        {
            return;
        }
        let (device, queue) = pollster::block_on(adapter.request_device(&gpu::DeviceDescriptor {
            required_features: gpu::Features::TEXTURE_COMPRESSION_BC,
            ..Default::default()
        }))
        .expect("device");

        let (w, h) = (64u32, 64u32);
        let mut rgba = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let idx = ((y * w + x) * 4) as usize;
                if y < 24 {
                    // Top band: smooth color gradient (exercises Mode 6 + least-squares refinement)
                    rgba[idx] = ((x * 255) / (w - 1)) as u8;
                    rgba[idx + 1] = ((y * 255) / 23) as u8;
                    rgba[idx + 2] = (128 + ((x as i32 - y as i32) * 2).clamp(-120, 120)) as u8;
                    rgba[idx + 3] = 255;
                } else if y < 44 {
                    // Middle band: foliage cutout (varied green RGB + sharp 0/255 alpha edge -> Mode 5 rot=0)
                    rgba[idx] = (40 + (x % 16) * 4) as u8;
                    rgba[idx + 1] = (110 + (y % 8) * 10) as u8;
                    rgba[idx + 2] = 32;
                    rgba[idx + 3] = if (x + y) % 3 == 0 { 0 } else { 255 };
                } else {
                    // Bottom band: aux normal + uncorrelated roughness in B (Mode 5 rot=3)
                    rgba[idx] = (100 + (x % 8) * 6) as u8;
                    rgba[idx + 1] = (120 + (y % 8) * 5) as u8;
                    rgba[idx + 2] = if (x & 2) == 0 { 30 } else { 220 };
                    rgba[idx + 3] = 240;
                }
            }
        }

        let src_tex = device.create_texture(&gpu::TextureDescriptor {
            label: Some("bc7-test-src"),
            size: gpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: gpu::TextureDimension::D2,
            format: gpu::TextureFormat::Rgba8Unorm,
            usage: gpu::TextureUsages::TEXTURE_BINDING | gpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        queue.write_texture(
            src_tex.as_image_copy(),
            &rgba,
            gpu::TexelCopyBufferLayout {
                bytes_per_row: Some(w * 4),
                ..Default::default()
            },
            src_tex.size(),
        );
        let dst_tex = device.create_texture(&gpu::TextureDescriptor {
            label: Some("bc7-test-dst"),
            size: src_tex.size(),
            mip_level_count: 1,
            sample_count: 1,
            dimension: gpu::TextureDimension::D2,
            format: gpu::TextureFormat::Bc7RgbaUnorm,
            usage: gpu::TextureUsages::TEXTURE_BINDING
                | gpu::TextureUsages::COPY_DST
                | gpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        });

        let mut comp = Bc7Compressor::new();
        comp.encode_mip_chain(&device, &queue, &src_tex, &dst_tex, 1);

        let blocks_x = w / 4;
        let blocks_y = h / 4;
        let bpr = (blocks_x * 16).div_ceil(256) * 256;
        let readback = device.create_buffer(&gpu::BufferDescriptor {
            label: Some("bc7-readback"),
            size: u64::from(bpr * blocks_y),
            usage: gpu::BufferUsages::COPY_DST | gpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut enc = device.create_command_encoder(&Default::default());
        enc.copy_texture_to_buffer(
            dst_tex.as_image_copy(),
            gpu::TexelCopyBufferInfo {
                buffer: &readback,
                layout: gpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(bpr),
                    rows_per_image: Some(blocks_y),
                },
            },
            dst_tex.size(),
        );
        queue.submit([enc.finish()]);
        let slice = readback.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(gpu::MapMode::Read, move |r| {
            let _ = tx.send(r);
        });
        let _ = device.poll(gpu::PollType::Wait);
        rx.recv().unwrap().unwrap();
        let data = slice.get_mapped_range();

        let mut mse = 0.0f64;
        let mut count = 0usize;
        let mut mode5_blocks = 0usize;
        let mut mode6_blocks = 0usize;
        for by in 0..blocks_y {
            for bx in 0..blocks_x {
                let off = (by * bpr + bx * 16) as usize;
                let block: [u8; 16] = data[off..off + 16].try_into().unwrap();
                let mode = u32::from_le_bytes(block[0..4].try_into().unwrap()).trailing_zeros();
                if mode == 5 {
                    mode5_blocks += 1;
                } else if mode == 6 {
                    mode6_blocks += 1;
                }
                let decoded = decode_bc7_block(&block);
                for py in 0..4 {
                    for px in 0..4 {
                        let sx = bx * 4 + px;
                        let sy = by * 4 + py;
                        let src_i = ((sy * w + sx) * 4) as usize;
                        let dec = decoded[(py * 4 + px) as usize];
                        for c in 0..4 {
                            let d = f64::from(dec[c]) - f64::from(rgba[src_i + c]);
                            mse += d * d;
                            count += 1;
                        }
                    }
                }
            }
        }
        mse /= count as f64;
        let psnr = if mse <= 1e-9 {
            99.0
        } else {
            10.0 * (255.0 * 255.0 / mse).log10()
        };
        assert!(mode6_blocks > 0 && mode5_blocks > 0, "expected both Mode 6 and Mode 5 blocks (m6={mode6_blocks}, m5={mode5_blocks})");
        assert!(psnr >= 38.0, "BC7 PSNR too low: {psnr:.2} dB (mse={mse:.2})");
    }
}
