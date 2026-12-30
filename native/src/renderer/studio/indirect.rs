//! GPU-driven compute frustum + distance culler and indirect draw manager for `iris.gpu.v1`.
//! Mirrors `src/sandbox/gpu/indirect.js` 1:1.

use anyhow::{Result, ensure};
use std::collections::HashMap;
use wgpu::{self as gpu};

const INV255: f32 = 1.0 / 255.0;
pub(crate) const MAX_INDIRECT_GROUPS_PER_FRAME: usize = 256;
const GROUP_UNIFORM_STRIDE: usize = 256;

const CULL_WGSL: &str = r#"
struct FrameCull {
  planes: array<vec4<f32>, 6>,
  eyeShadow: vec4<f32>,
}

struct GroupCull {
  offsetPass: vec4<f32>,
  tintMul: vec4<f32>,
  counts: vec4<u32>,
  extra: vec4<u32>,
}

struct SourceInst {
  m0: vec4<f32>,
  m1: vec4<f32>,
  m2: vec4<f32>,
  m3: vec4<f32>,
  tint: vec4<f32>,
  info: vec4<u32>,
}

struct GpuDraw {
  m0: vec4<f32>,
  m1: vec4<f32>,
  m2: vec4<f32>,
  m3: vec4<f32>,
  tint: vec4<f32>,
  info: vec4<u32>,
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
"#;

pub(crate) fn extract_frustum_planes(vp: &[f32; 16]) -> [[f32; 4]; 6] {
    let r0 = [vp[0], vp[4], vp[8], vp[12]];
    let r1 = [vp[1], vp[5], vp[9], vp[13]];
    let r2 = [vp[2], vp[6], vp[10], vp[14]];
    let r3 = [vp[3], vp[7], vp[11], vp[15]];
    let raw = [
        [r3[0] + r0[0], r3[1] + r0[1], r3[2] + r0[2], r3[3] + r0[3]],
        [r3[0] - r0[0], r3[1] - r0[1], r3[2] - r0[2], r3[3] - r0[3]],
        [r3[0] + r1[0], r3[1] + r1[1], r3[2] + r1[2], r3[3] + r1[3]],
        [r3[0] - r1[0], r3[1] - r1[1], r3[2] - r1[2], r3[3] - r1[3]],
        r2,
        [r3[0] - r2[0], r3[1] - r2[1], r3[2] - r2[2], r3[3] - r2[3]],
    ];
    let mut out = [[0.0f32; 4]; 6];
    for (dst, p) in out.iter_mut().zip(raw) {
        let len = (p[0] * p[0] + p[1] * p[1] + p[2] * p[2]).sqrt();
        let inv = if len > 0.0 { 1.0 / len } else { 1.0 };
        *dst = [p[0] * inv, p[1] * inv, p[2] * inv, p[3] * inv];
    }
    out
}

pub(crate) struct IndirectGroup {
    pub buffer: gpu::Buffer,
    pub byte_size: u64,
    pub count: u32,
    pub target_mesh_id: u32,
    pub tex_id: u32,
    pub aux_id: u32,
    pub flags: u32,
    bind_group: Option<gpu::BindGroup>,
    bind_gen: u64,
}

#[derive(Clone, Copy)]
pub(crate) struct ActiveIndirect {
    pub group_id: u32,
    pub mesh_id: u32,
    pub mesh_count: u32,
    pub mesh_indexed: bool,
    pub src_count: u32,
    pub material: u32,
    pub aux: u32,
    pub shadow_kind: u8,
    pub lean: bool,
    pub mat_slot: u8,
    pub mirrored: u32,
    pub pass: u32,
    pub offset: [f32; 3],
    pub tint: [f32; 4],
    pub world_base: u32,
    pub shadow_base: u32,
    pub world_indirect_slot: i32,
    pub shadow_indirect_slot: i32,
}

pub(crate) struct IndirectCuller {
    pub groups: HashMap<u32, IndirectGroup>,
    pub total_bytes: u64,
    pipeline: Option<gpu::ComputePipeline>,
    layout: Option<gpu::BindGroupLayout>,
    frame_buf: Option<gpu::Buffer>,
    group_uniform_buf: Option<gpu::Buffer>,
    indirect_buf: Option<gpu::Buffer>,
    frame_data: [f32; 28],
    group_uniform_data: Vec<u32>,
    indirect_init: Vec<u32>,
}

impl IndirectCuller {
    pub fn new() -> Self {
        Self {
            groups: HashMap::new(),
            total_bytes: 0,
            pipeline: None,
            layout: None,
            frame_buf: None,
            group_uniform_buf: None,
            indirect_buf: None,
            frame_data: [0.0; 28],
            group_uniform_data: vec![0u32; (MAX_INDIRECT_GROUPS_PER_FRAME * GROUP_UNIFORM_STRIDE) / 4],
            indirect_init: vec![0u32; MAX_INDIRECT_GROUPS_PER_FRAME * 2 * 5],
        }
    }

    pub fn clear(&mut self) {
        self.groups.clear();
        self.total_bytes = 0;
    }

    pub fn indirect_buffer(&self) -> Option<&gpu::Buffer> {
        self.indirect_buf.as_ref()
    }

    fn ensure_pipeline(&mut self, device: &gpu::Device) {
        if self.pipeline.is_some() {
            return;
        }
        let module = device.create_shader_module(gpu::ShaderModuleDescriptor {
            label: Some("indirect-cull"),
            source: gpu::ShaderSource::Wgsl(CULL_WGSL.into()),
        });
        let layout = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
            label: Some("indirect-cull-layout"),
            entries: &[
                gpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: gpu::ShaderStages::COMPUTE,
                    ty: gpu::BindingType::Buffer {
                        ty: gpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: gpu::BufferSize::new(112),
                    },
                    count: None,
                },
                gpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: gpu::ShaderStages::COMPUTE,
                    ty: gpu::BindingType::Buffer {
                        ty: gpu::BufferBindingType::Uniform,
                        has_dynamic_offset: true,
                        min_binding_size: gpu::BufferSize::new(64),
                    },
                    count: None,
                },
                gpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: gpu::ShaderStages::COMPUTE,
                    ty: gpu::BindingType::Buffer {
                        ty: gpu::BufferBindingType::Storage { read_only: true },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                gpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: gpu::ShaderStages::COMPUTE,
                    ty: gpu::BindingType::Buffer {
                        ty: gpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                gpu::BindGroupLayoutEntry {
                    binding: 4,
                    visibility: gpu::ShaderStages::COMPUTE,
                    ty: gpu::BindingType::Buffer {
                        ty: gpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let pipe_layout = device.create_pipeline_layout(&gpu::PipelineLayoutDescriptor {
            label: Some("indirect-cull-pipe-layout"),
            bind_group_layouts: &[&layout],
            push_constant_ranges: &[],
        });
        let pipeline = device.create_compute_pipeline(&gpu::ComputePipelineDescriptor {
            label: Some("indirect-cull"),
            layout: Some(&pipe_layout),
            module: &module,
            entry_point: Some("main"),
            compilation_options: Default::default(),
            cache: None,
        });
        let frame_buf = device.create_buffer(&gpu::BufferDescriptor {
            label: Some("indirect-frame"),
            size: 112,
            usage: gpu::BufferUsages::UNIFORM | gpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let group_uniform_buf = device.create_buffer(&gpu::BufferDescriptor {
            label: Some("indirect-groups"),
            size: (MAX_INDIRECT_GROUPS_PER_FRAME * GROUP_UNIFORM_STRIDE) as u64,
            usage: gpu::BufferUsages::UNIFORM | gpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let indirect_buf = device.create_buffer(&gpu::BufferDescriptor {
            label: Some("indirect-args"),
            size: (MAX_INDIRECT_GROUPS_PER_FRAME * 2 * 20) as u64,
            usage: gpu::BufferUsages::INDIRECT
                | gpu::BufferUsages::STORAGE
                | gpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        self.layout = Some(layout);
        self.pipeline = Some(pipeline);
        self.frame_buf = Some(frame_buf);
        self.group_uniform_buf = Some(group_uniform_buf);
        self.indirect_buf = Some(indirect_buf);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upload(
        &mut self,
        device: &gpu::Device,
        queue: &gpu::Queue,
        group_id: u32,
        tex_id: u32,
        aux_id: u32,
        target_mesh_id: u32,
        flags: u32,
        raw_instances: &[u8],
        resident: &mut u64,
        max_resident: u64,
    ) -> Result<()> {
        ensure!(raw_instances.len() % 80 == 0, "Invalid instance buffer");
        let count = (raw_instances.len() / 80) as u32;
        if count == 0 {
            if let Some(old) = self.groups.remove(&group_id) {
                self.total_bytes = self.total_bytes.saturating_sub(old.byte_size);
                *resident = resident.saturating_sub(old.byte_size);
            }
            return Ok(());
        }
        let byte_size = u64::from(count) * 96;
        let old_bytes = self.groups.get(&group_id).map_or(0, |g| g.byte_size);
        let next_resident = resident.saturating_sub(old_bytes) + byte_size;
        ensure!(next_resident <= max_resident, "Mesh budget exceeded");

        let mut packed = vec![0u32; count as usize * 24];
        for (i, chunk) in raw_instances.chunks_exact(80).enumerate() {
            let di = i * 24;
            let w = |off: usize| u32::from_le_bytes(chunk[off..off + 4].try_into().unwrap());
            for m in 0..16 {
                packed[di + m] = w(16 + m * 4);
            }
            let tint = w(8);
            packed[di + 16] = ((tint & 255) as f32 * INV255).to_bits();
            packed[di + 17] = (((tint >> 8) & 255) as f32 * INV255).to_bits();
            packed[di + 18] = (((tint >> 16) & 255) as f32 * INV255).to_bits();
            packed[di + 19] = (((tint >> 24) & 255) as f32 * INV255).to_bits();
            packed[di + 20] = target_mesh_id;
            packed[di + 21] = tex_id;
            packed[di + 22] = w(0); // cull radius bits
            packed[di + 23] = w(4); // maxDist bits
        }

        if let Some(old) = self.groups.get_mut(&group_id)
            && old.buffer.size() >= byte_size
            && old.buffer.size() <= (byte_size * 2).max(65536)
        {
            queue.write_buffer(&old.buffer, 0, bytemuck::cast_slice(&packed));
            old.count = count;
            old.target_mesh_id = target_mesh_id;
            old.tex_id = tex_id;
            old.aux_id = aux_id;
            old.flags = flags;
            return Ok(());
        }

        let buffer = device.create_buffer(&gpu::BufferDescriptor {
            label: Some("indirect-instances"),
            size: byte_size,
            usage: gpu::BufferUsages::STORAGE | gpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        queue.write_buffer(&buffer, 0, bytemuck::cast_slice(&packed));
        self.total_bytes = self.total_bytes.saturating_sub(old_bytes) + byte_size;
        *resident = next_resident;
        self.groups.insert(
            group_id,
            IndirectGroup {
                buffer,
                byte_size,
                count,
                target_mesh_id,
                tex_id,
                aux_id,
                flags,
                bind_group: None,
                bind_gen: u64::MAX,
            },
        );
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn dispatch(
        &mut self,
        device: &gpu::Device,
        queue: &gpu::Queue,
        encoder: &mut gpu::CommandEncoder,
        vp: &[f32; 16],
        camera_pos: [f32; 3],
        shadow_max_dist: f32,
        draw_buffer: &gpu::Buffer,
        draw_buf_gen: u64,
        active: &mut [ActiveIndirect],
    ) {
        if active.is_empty() {
            return;
        }
        self.ensure_pipeline(device);
        let planes = extract_frustum_planes(vp);
        for (i, p) in planes.iter().enumerate() {
            self.frame_data[i * 4..i * 4 + 4].copy_from_slice(p);
        }
        self.frame_data[24] = camera_pos[0];
        self.frame_data[25] = camera_pos[1];
        self.frame_data[26] = camera_pos[2];
        self.frame_data[27] = shadow_max_dist;
        queue.write_buffer(
            self.frame_buf.as_ref().unwrap(),
            0,
            bytemuck::cast_slice(&self.frame_data),
        );

        let mut indirect_slots = 0usize;
        for (i, a) in active.iter_mut().enumerate() {
            let w_slot = indirect_slots as u32;
            indirect_slots += 1;
            a.world_indirect_slot = w_slot as i32;
            let wi = w_slot as usize * 5;
            if a.mesh_indexed {
                self.indirect_init[wi] = a.mesh_count;
                self.indirect_init[wi + 1] = 0;
                self.indirect_init[wi + 2] = 0;
                self.indirect_init[wi + 3] = 0;
                self.indirect_init[wi + 4] = a.world_base;
            } else {
                self.indirect_init[wi] = a.mesh_count;
                self.indirect_init[wi + 1] = 0;
                self.indirect_init[wi + 2] = 0;
                self.indirect_init[wi + 3] = a.world_base;
                self.indirect_init[wi + 4] = 0;
            }

            let s_slot = if a.shadow_kind > 0 {
                let s = indirect_slots as u32;
                indirect_slots += 1;
                a.shadow_indirect_slot = s as i32;
                let si = s as usize * 5;
                if a.mesh_indexed {
                    self.indirect_init[si] = a.mesh_count;
                    self.indirect_init[si + 1] = 0;
                    self.indirect_init[si + 2] = 0;
                    self.indirect_init[si + 3] = 0;
                    self.indirect_init[si + 4] = a.shadow_base;
                } else {
                    self.indirect_init[si] = a.mesh_count;
                    self.indirect_init[si + 1] = 0;
                    self.indirect_init[si + 2] = 0;
                    self.indirect_init[si + 3] = a.shadow_base;
                    self.indirect_init[si + 4] = 0;
                }
                s
            } else {
                a.shadow_indirect_slot = -1;
                u32::MAX
            };

            let base = (i * GROUP_UNIFORM_STRIDE) / 4;
            let u = &mut self.group_uniform_data;
            u[base] = a.offset[0].to_bits();
            u[base + 1] = a.offset[1].to_bits();
            u[base + 2] = a.offset[2].to_bits();
            u[base + 3] = a.pass;
            u[base + 4] = a.tint[0].to_bits();
            u[base + 5] = a.tint[1].to_bits();
            u[base + 6] = a.tint[2].to_bits();
            u[base + 7] = a.tint[3].to_bits();
            u[base + 8] = a.src_count;
            u[base + 9] = a.world_base;
            u[base + 10] = w_slot;
            u[base + 11] = a.shadow_base;
            u[base + 12] = s_slot;
            u[base + 13] = a.material;
            u[base + 14] = a.mirrored;
            u[base + 15] = a.mesh_id;
        }

        let indirect_buf = self.indirect_buf.as_ref().unwrap();
        let group_uniform_buf = self.group_uniform_buf.as_ref().unwrap();
        let frame_buf = self.frame_buf.as_ref().unwrap();
        let layout = self.layout.as_ref().unwrap();
        let pipeline = self.pipeline.as_ref().unwrap();

        queue.write_buffer(
            indirect_buf,
            0,
            bytemuck::cast_slice(&self.indirect_init[..indirect_slots * 5]),
        );
        queue.write_buffer(
            group_uniform_buf,
            0,
            bytemuck::cast_slice(
                &self.group_uniform_data[..(active.len() * GROUP_UNIFORM_STRIDE) / 4],
            ),
        );

        let mut pass = encoder.begin_compute_pass(&gpu::ComputePassDescriptor {
            label: Some("indirect-cull"),
            timestamp_writes: None,
        });
        pass.set_pipeline(pipeline);
        for (i, a) in active.iter().enumerate() {
            let Some(g) = self.groups.get_mut(&a.group_id) else {
                continue;
            };
            if g.bind_group.is_none() || g.bind_gen != draw_buf_gen {
                g.bind_group = Some(device.create_bind_group(&gpu::BindGroupDescriptor {
                    label: None,
                    layout,
                    entries: &[
                        gpu::BindGroupEntry {
                            binding: 0,
                            resource: frame_buf.as_entire_binding(),
                        },
                        gpu::BindGroupEntry {
                            binding: 1,
                            resource: gpu::BindingResource::Buffer(gpu::BufferBinding {
                                buffer: group_uniform_buf,
                                offset: 0,
                                size: gpu::BufferSize::new(64),
                            }),
                        },
                        gpu::BindGroupEntry {
                            binding: 2,
                            resource: g.buffer.as_entire_binding(),
                        },
                        gpu::BindGroupEntry {
                            binding: 3,
                            resource: draw_buffer.as_entire_binding(),
                        },
                        gpu::BindGroupEntry {
                            binding: 4,
                            resource: indirect_buf.as_entire_binding(),
                        },
                    ],
                }));
                g.bind_gen = draw_buf_gen;
            }
            pass.set_bind_group(
                0,
                g.bind_group.as_ref().unwrap(),
                &[(i * GROUP_UNIFORM_STRIDE) as u32],
            );
            pass.dispatch_workgroups(g.count.div_ceil(64), 1, 1);
        }
    }
}
