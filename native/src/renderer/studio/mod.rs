//! Native `iris.gpu.v1` custom WGSL pass graph, mirroring `src/sandbox/gpu/studio.js`.
//! Shares GPU meshes and textures directly with `Graphics` (zero duplicate VRAM).
pub(super) mod indirect;
mod pipelines;
mod scale;

use self::{
    indirect::{ActiveIndirect, IndirectCuller, MAX_INDIRECT_GROUPS_PER_FRAME},
    pipelines::{
        GBUF, HDR, MaterialPipelinePair, StudioPipelines, Targets, color_att, depth_att, gbuf_att,
        mip_chain, tex2d,
    },
    scale::{RenderScale, ResolutionMode},
};
use super::{DEPTH, Geometry, Image, MAX_DRAWS, MAX_ELEMENTS, MAX_TEXTURES};
use crate::frame::Frame;
use crate::runtime::lighting::{
    DEFAULT_GPU_LIGHTS, DEFAULT_GPU_UNIFORMS, GameShaders, MAX_GPU_LIGHTS, MAX_GPU_PALETTE,
    MAX_GPU_UNIFORMS, MaterialStage,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use wgpu::{self as gpu};

static NEXT_DRAW_BUF_GEN: AtomicU64 = AtomicU64::new(1);

pub(super) struct CachedPipelines {
    shaders: GameShaders,
    hdr_rgb: gpu::TextureFormat,
    output: gpu::TextureFormat,
    pipes: Arc<StudioPipelines>,
}

impl CachedPipelines {
    fn matches(
        &self,
        shaders: &GameShaders,
        hdr_rgb: gpu::TextureFormat,
        output: gpu::TextureFormat,
    ) -> bool {
        self.hdr_rgb == hdr_rgb && self.output == output && self.shaders == *shaders
    }
}

const MAX_PIPELINE_CACHE_BYTES: u64 = 64 * 1024 * 1024;

const MAX_FIELDS: usize = 32;
const MAX_GPU_DRAWS: usize = 262_144;
const DRAW_ALPHA_CUTOUT: u32 = 1 << 4;
const DRAW_ALT_SOLID: u32 = 1 << 6;
const DRAW_LEAN: u32 = 1 << 7;
const DRAW_MATERIAL_SHIFT: u32 = 16;
const DRAW_INDIRECT_GROUP: u32 = 1 << 30;
const MESH_ALPHA_CUTOUT: u32 = 1 << 0;
const MESH_SKINNED: u32 = 1 << 5;
const MESH_TANGENT: u32 = 1 << 6;
const MESH_MATERIAL_SHIFT: u32 = 8;
const MESH_SHADER_TAG_SHIFT: u32 = 16;
const INV255: f32 = 1.0 / 255.0;
const HALTON_X: [f32; 8] = [0.0, 0.5, 0.25, 0.75, 0.125, 0.625, 0.375, 0.875];
const HALTON_Y: [f32; 8] = [
    0.0,
    1.0 / 3.0,
    2.0 / 3.0,
    1.0 / 9.0,
    4.0 / 9.0,
    7.0 / 9.0,
    2.0 / 9.0,
    5.0 / 9.0,
];

fn invert_mat4(m: &[f32; 16]) -> [f32; 16] {
    let [
        a00,
        a01,
        a02,
        a03,
        a10,
        a11,
        a12,
        a13,
        a20,
        a21,
        a22,
        a23,
        a30,
        a31,
        a32,
        a33,
    ] = *m;
    let b00 = a00 * a11 - a01 * a10;
    let b01 = a00 * a12 - a02 * a10;
    let b02 = a00 * a13 - a03 * a10;
    let b03 = a01 * a12 - a02 * a11;
    let b04 = a01 * a13 - a03 * a11;
    let b05 = a02 * a13 - a03 * a12;
    let b06 = a20 * a31 - a21 * a30;
    let b07 = a20 * a32 - a22 * a30;
    let b08 = a20 * a33 - a23 * a30;
    let b09 = a21 * a32 - a22 * a31;
    let b10 = a21 * a33 - a23 * a31;
    let b11 = a22 * a33 - a23 * a32;
    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
    if det == 0.0 || !det.is_finite() {
        return [
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ];
    }
    let inv = 1.0 / det;
    [
        (a11 * b11 - a12 * b10 + a13 * b09) * inv,
        (a02 * b10 - a01 * b11 - a03 * b09) * inv,
        (a31 * b05 - a32 * b04 + a33 * b03) * inv,
        (a22 * b04 - a21 * b05 - a23 * b03) * inv,
        (a12 * b08 - a10 * b11 - a13 * b07) * inv,
        (a00 * b11 - a02 * b08 + a03 * b07) * inv,
        (a32 * b02 - a30 * b05 - a33 * b01) * inv,
        (a20 * b05 - a22 * b02 + a23 * b01) * inv,
        (a10 * b10 - a11 * b08 + a13 * b06) * inv,
        (a01 * b08 - a00 * b10 - a03 * b06) * inv,
        (a30 * b04 - a31 * b02 + a33 * b00) * inv,
        (a21 * b02 - a20 * b04 - a23 * b00) * inv,
        (a11 * b07 - a10 * b09 - a12 * b06) * inv,
        (a00 * b09 - a01 * b07 + a02 * b06) * inv,
        (a31 * b01 - a30 * b03 - a32 * b00) * inv,
        (a20 * b03 - a21 * b01 + a22 * b00) * inv,
    ]
}

#[derive(Clone, Copy)]
struct Item {
    id: u32,
    material: u32,
    aux: u32,
    src: usize,
    k: u32,
    key: u64,
    mirrored: u32,
    pass: u32,
    bone_base: u32,
    shadow_kind: u8,
    spot: bool,
    lamp: bool,
    skinned: bool,
    lean: bool,
    tangent: bool,
    mat_slot: u8,
}

/// Fast-path O(1) material bind-group table for single-texture draws (slots 0..1024),
/// falling back to a `HashMap` only when `aux_texture` pairs (`aux != 0`) are used.
struct MaterialTable {
    single: Box<[Option<gpu::BindGroup>; MAX_TEXTURES]>,
    pairs: HashMap<(u32, u32), gpu::BindGroup>,
}

impl MaterialTable {
    fn new() -> Self {
        Self {
            single: Box::new(std::array::from_fn(|_| None)),
            pairs: HashMap::new(),
        }
    }

    fn clear(&mut self) {
        for slot in &mut self.single[..] {
            *slot = None;
        }
        self.pairs.clear();
    }

    #[allow(clippy::too_many_arguments)]
    fn ensure(
        &mut self,
        device: &gpu::Device,
        material_layout: &gpu::BindGroupLayout,
        repeat: &gpu::Sampler,
        aux_texture: bool,
        textures: &[Option<Image>; MAX_TEXTURES],
        albedo_id: u32,
        aux_id: u32,
    ) {
        let aux_eff = if aux_texture { aux_id } else { 0 };
        let slot = if (albedo_id as usize) < MAX_TEXTURES {
            albedo_id as usize
        } else {
            0
        };
        if aux_eff == 0 {
            if self.single[slot].is_some() {
                return;
            }
            let white = textures[0].as_ref().unwrap();
            let albedo = textures[slot].as_ref().unwrap_or(white);
            let group = if aux_texture {
                device.create_bind_group(&gpu::BindGroupDescriptor {
                    label: None,
                    layout: material_layout,
                    entries: &[
                        gpu::BindGroupEntry {
                            binding: 0,
                            resource: gpu::BindingResource::TextureView(&albedo.view),
                        },
                        gpu::BindGroupEntry {
                            binding: 1,
                            resource: gpu::BindingResource::Sampler(repeat),
                        },
                        gpu::BindGroupEntry {
                            binding: 2,
                            resource: gpu::BindingResource::TextureView(&white.view),
                        },
                    ],
                })
            } else {
                device.create_bind_group(&gpu::BindGroupDescriptor {
                    label: None,
                    layout: material_layout,
                    entries: &[
                        gpu::BindGroupEntry {
                            binding: 0,
                            resource: gpu::BindingResource::TextureView(&albedo.view),
                        },
                        gpu::BindGroupEntry {
                            binding: 1,
                            resource: gpu::BindingResource::Sampler(repeat),
                        },
                    ],
                })
            };
            self.single[slot] = Some(group);
            return;
        }
        let key = (albedo_id, aux_eff);
        if self.pairs.contains_key(&key) {
            return;
        }
        let white = textures[0].as_ref().unwrap();
        let albedo = textures
            .get(albedo_id as usize)
            .and_then(Option::as_ref)
            .unwrap_or(white);
        let aux = textures
            .get(aux_eff as usize)
            .and_then(Option::as_ref)
            .unwrap_or(white);
        let group = device.create_bind_group(&gpu::BindGroupDescriptor {
            label: None,
            layout: material_layout,
            entries: &[
                gpu::BindGroupEntry {
                    binding: 0,
                    resource: gpu::BindingResource::TextureView(&albedo.view),
                },
                gpu::BindGroupEntry {
                    binding: 1,
                    resource: gpu::BindingResource::Sampler(repeat),
                },
                gpu::BindGroupEntry {
                    binding: 2,
                    resource: gpu::BindingResource::TextureView(&aux.view),
                },
            ],
        });
        self.pairs.insert(key, group);
    }

    #[inline]
    fn get<'a>(
        &'a self,
        material: u32,
        aux: u32,
        aux_enabled: bool,
        fallback: &'a gpu::BindGroup,
    ) -> &'a gpu::BindGroup {
        let aux_eff = if aux_enabled { aux } else { 0 };
        if aux_eff == 0 {
            self.single
                .get(material as usize)
                .and_then(Option::as_ref)
                .unwrap_or(fallback)
        } else {
            self.pairs.get(&(material, aux_eff)).unwrap_or(fallback)
        }
    }
}

struct PassContext<'a> {
    meshes: &'a [Option<Geometry>],
    materials: &'a MaterialTable,
    aux_enabled: bool,
    fallback_mat: &'a gpu::BindGroup,
}

impl<'a> PassContext<'a> {
    #[allow(clippy::too_many_arguments)]
    fn batch(
        &self,
        pass: &mut gpu::RenderPass<'a>,
        pipeline: &'a gpu::RenderPipeline,
        group: &'a gpu::BindGroup,
        skin_pipeline: Option<&'a gpu::RenderPipeline>,
        skin_group: Option<&'a gpu::BindGroup>,
        items: &[Item],
        textured: bool,
        is_field: bool,
    ) {
        self.batch_lean(
            pass,
            pipeline,
            None,
            group,
            skin_pipeline,
            skin_group,
            items,
            textured,
            is_field,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn batch_lean(
        &self,
        pass: &mut gpu::RenderPass<'a>,
        pipeline: &'a gpu::RenderPipeline,
        lean_pipeline: Option<&'a gpu::RenderPipeline>,
        group: &'a gpu::BindGroup,
        skin_pipeline: Option<&'a gpu::RenderPipeline>,
        skin_group: Option<&'a gpu::BindGroup>,
        items: &[Item],
        textured: bool,
        is_field: bool,
    ) {
        self.batch_materials(
            pass,
            pipeline,
            lean_pipeline,
            group,
            skin_pipeline,
            skin_group,
            items,
            textured,
            is_field,
            &[],
            None,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn batch_materials(
        &self,
        pass: &mut gpu::RenderPass<'a>,
        pipeline: &'a gpu::RenderPipeline,
        lean_pipeline: Option<&'a gpu::RenderPipeline>,
        group: &'a gpu::BindGroup,
        skin_pipeline: Option<&'a gpu::RenderPipeline>,
        skin_group: Option<&'a gpu::BindGroup>,
        items: &[Item],
        textured: bool,
        is_field: bool,
        mat_pipes: &'a [MaterialPipelinePair],
        tier_mats: Option<&'a [Option<MaterialPipelinePair>]>,
    ) {
        let n = items.len();
        if n == 0 {
            return;
        }
        // mode key: (kind, mat_slot), kind: 0 = none, 1 = base, 2 = skin, 3 = lean, 4 = named base, 5 = named skin
        let mut active_mode: (u8, u8) = (0, 0);
        let mut last_mat: Option<(u32, u32)> = None;
        let mut last_mesh = u32::MAX;
        let mut i = 0;
        while i < n {
            let first = items[i];
            let mat_key = (first.material, if self.aux_enabled { first.aux } else { 0 });
            let mut end = i + 1;
            if is_field {
                while end < n
                    && (!textured
                        || (
                            items[end].material,
                            if self.aux_enabled { items[end].aux } else { 0 },
                        ) == mat_key)
                    && items[end].k == first.k + (end - i) as u32
                {
                    end += 1;
                }
                if active_mode != (1, 0) {
                    pass.set_pipeline(pipeline);
                    pass.set_bind_group(0, group, &[]);
                    active_mode = (1, 0);
                }
                if textured && last_mat != Some(mat_key) {
                    pass.set_bind_group(
                        1,
                        self.materials.get(
                            first.material,
                            first.aux,
                            self.aux_enabled,
                            self.fallback_mat,
                        ),
                        &[],
                    );
                    last_mat = Some(mat_key);
                }
                pass.draw(0..3, first.k..first.k + (end - i) as u32);
                i = end;
                continue;
            }
            let mat_idx = (first.mat_slot as usize).checked_sub(1);
            let named_pair = mat_idx.and_then(|idx| {
                tier_mats
                    .and_then(|tm| tm.get(idx))
                    .and_then(Option::as_ref)
                    .or_else(|| mat_pipes.get(idx))
            });
            let (mode, chosen_pipe, chosen_group) =
                if let Some(pair) = named_pair.filter(|p| p.tangent == first.tangent) {
                    if first.skinned {
                        if let Some(sp) = pair.skin.as_ref() {
                            ((5u8, first.mat_slot), sp, skin_group.unwrap_or(group))
                        } else if !first.tangent
                            && let Some(sp) = skin_pipeline
                        {
                            ((2u8, 0u8), sp, skin_group.unwrap_or(group))
                        } else {
                            i = end;
                            continue;
                        }
                    } else {
                        ((4u8, first.mat_slot), &pair.base, group)
                    }
                } else if first.tangent {
                    i = end;
                    continue;
                } else if first.skinned {
                    if let Some(sp) = skin_pipeline {
                        ((2u8, 0u8), sp, skin_group.unwrap_or(group))
                    } else {
                        i = end;
                        continue;
                    }
                } else if first.lean && lean_pipeline.is_some() {
                    ((3u8, 0u8), lean_pipeline.unwrap(), group)
                } else {
                    ((1u8, 0u8), pipeline, group)
                };
            while end < n
                && items[end].id == first.id
                && items[end].skinned == first.skinned
                && items[end].tangent == first.tangent
                && items[end].mat_slot == first.mat_slot
                && (lean_pipeline.is_none() || first.mat_slot > 0 || items[end].lean == first.lean)
                && (!textured
                    || (
                        items[end].material,
                        if self.aux_enabled { items[end].aux } else { 0 },
                    ) == mat_key)
                && items[end].k == first.k + (end - i) as u32
            {
                end += 1;
            }
            if active_mode != mode {
                pass.set_pipeline(chosen_pipe);
                pass.set_bind_group(0, chosen_group, &[]);
                active_mode = mode;
            }
            if textured && last_mat != Some(mat_key) {
                pass.set_bind_group(
                    1,
                    self.materials.get(
                        first.material,
                        first.aux,
                        self.aux_enabled,
                        self.fallback_mat,
                    ),
                    &[],
                );
                last_mat = Some(mat_key);
            }
            let mesh = self.meshes[first.id as usize].as_ref().unwrap();
            if first.id != last_mesh {
                pass.set_vertex_buffer(0, mesh.vertices.slice(..));
                if let Some(index) = &mesh.indices {
                    pass.set_index_buffer(index.slice(..), gpu::IndexFormat::Uint32);
                }
                last_mesh = first.id;
            }
            let instances = first.k..first.k + (end - i) as u32;
            if mesh.indices.is_some() {
                pass.draw_indexed(0..mesh.count, 0, instances);
            } else {
                pass.draw(0..mesh.count, instances);
            }
            i = end;
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_indirect_list(
        &self,
        pass: &mut gpu::RenderPass<'a>,
        pipeline: &'a gpu::RenderPipeline,
        lean_pipeline: Option<&'a gpu::RenderPipeline>,
        group: &'a gpu::BindGroup,
        indirect_buf: &'a gpu::Buffer,
        active: &[ActiveIndirect],
        indices: &[usize],
        textured: bool,
        mat_pipes: &'a [MaterialPipelinePair],
        tier_mats: Option<&'a [Option<MaterialPipelinePair>]>,
        is_shadow: bool,
    ) {
        if indices.is_empty() {
            return;
        }
        let mut active_mode: (u8, u8) = (0, 0);
        let mut last_mat: Option<(u32, u32)> = None;
        let mut last_mesh = u32::MAX;
        for &idx in indices {
            let a = &active[idx];
            let slot = if is_shadow {
                a.shadow_indirect_slot
            } else {
                a.world_indirect_slot
            };
            if slot < 0 {
                continue;
            }
            let Some(mesh) = self.meshes.get(a.mesh_id as usize).and_then(Option::as_ref) else {
                continue;
            };
            let tangent = mesh.flags & MESH_TANGENT != 0;
            let mat_idx = (a.mat_slot as usize).checked_sub(1);
            let named_pair = mat_idx.and_then(|mi| {
                tier_mats
                    .and_then(|tm| tm.get(mi))
                    .and_then(Option::as_ref)
                    .or_else(|| mat_pipes.get(mi))
            });
            let (mode, chosen_pipe) =
                if let Some(pair) = named_pair.filter(|p| p.tangent == tangent) {
                    ((4u8, a.mat_slot), &pair.base)
                } else if tangent {
                    continue;
                } else if a.lean && lean_pipeline.is_some() {
                    ((3u8, 0u8), lean_pipeline.unwrap())
                } else {
                    ((1u8, 0u8), pipeline)
                };
            if active_mode != mode {
                pass.set_pipeline(chosen_pipe);
                pass.set_bind_group(0, group, &[]);
                active_mode = mode;
            }
            if textured {
                let mat_key = (a.material, if self.aux_enabled { a.aux } else { 0 });
                if last_mat != Some(mat_key) {
                    pass.set_bind_group(
                        1,
                        self.materials.get(
                            a.material,
                            a.aux,
                            self.aux_enabled,
                            self.fallback_mat,
                        ),
                        &[],
                    );
                    last_mat = Some(mat_key);
                }
            }
            if a.mesh_id != last_mesh {
                pass.set_vertex_buffer(0, mesh.vertices.slice(..));
                if let Some(index) = &mesh.indices {
                    pass.set_index_buffer(index.slice(..), gpu::IndexFormat::Uint32);
                }
                last_mesh = a.mesh_id;
            }
            let offset = (slot as u64) * 20;
            if mesh.indices.is_some() {
                pass.draw_indexed_indirect(indirect_buf, offset);
            } else {
                pass.draw_indirect(indirect_buf, offset);
            }
        }
    }
}

struct PendingPipelineCache {
    cache: gpu::PipelineCache,
    path: PathBuf,
    initial_len: usize,
}

pub(super) struct Studio {
    shaders: GameShaders,
    uniform_bytes: usize,
    lights_bytes: usize,
    hdr_rgb: gpu::TextureFormat,
    scale: RenderScale,
    smooth: gpu::Sampler,
    iso_repeat: gpu::Sampler,
    repeat: gpu::Sampler,
    pcf: gpu::Sampler,
    scene_buffer: gpu::Buffer,
    draw_cap: usize,
    gpu_draw_cap: usize,
    draw_buf_gen: u64,
    draw_buffer: gpu::Buffer,
    palette_buffer: Option<gpu::Buffer>,
    lights_buffer: Option<gpu::Buffer>,
    temporal_buffer: Option<gpu::Buffer>,
    _shadow: gpu::Texture,
    shadow_view: gpu::TextureView,
    _lamp_shadow: gpu::Texture,
    lamp_shadow_view: gpu::TextureView,
    _spot_lamp: gpu::Texture,
    spot_lamp_view: gpu::TextureView,
    spot_lamp_size: u32,
    lamps: usize,
    pipes: Arc<StudioPipelines>,
    depth_group: gpu::BindGroup,
    skin_depth_group: Option<gpu::BindGroup>,
    targets: Option<Targets>,
    materials: MaterialTable,
    globals: Vec<u8>,
    last_uniform_len: usize,
    lights_scratch: Vec<u8>,
    last_lights_len: usize,
    draws_raw: Vec<u32>,
    shadow_clear: bool,
    spot_clear: bool,
    lamp_clear: bool,
    mirror_clear: bool,
    prev_vp: [f32; 16],
    prev_eye: [f32; 3],
    hist_idx: usize,
    hist_valid: bool,
    frame_num: u32,
    world_list: Vec<Item>,
    alt_world_list: Vec<Item>,
    world_cutout_list: Vec<Item>,
    field_list: Vec<Item>,
    sky_list: Vec<Item>,
    mirror_list: Vec<Item>,
    mirror_sky_list: Vec<Item>,
    mist_list: Vec<Item>,
    overlay_list: Vec<Item>,
    shadow_list: Vec<Item>,
    cutout_list: Vec<Item>,
    spot_list: Vec<Item>,
    lamp_list: Vec<Item>,
    indirect_active: Vec<ActiveIndirect>,
    indirect_world: Vec<usize>,
    indirect_alt_world: Vec<usize>,
    indirect_cutout: Vec<usize>,
    indirect_mist: Vec<usize>,
    indirect_shadow: Vec<usize>,
    indirect_shadow_cutout: Vec<usize>,
    indirect_spot: Vec<usize>,
    indirect_lamp: Vec<usize>,
}

impl Studio {
    #[allow(clippy::too_many_arguments, dead_code)]
    pub fn new(
        device: &gpu::Device,
        queue: &gpu::Queue,
        device_lost: &AtomicBool,
        adapter_info: &gpu::AdapterInfo,
        cache_dir: Option<&Path>,
        hdr_rgb: gpu::TextureFormat,
        output: gpu::TextureFormat,
        shaders: GameShaders,
        progress: &super::ShaderProgress,
    ) -> Option<Self> {
        Self::new_with_cache(
            device,
            queue,
            device_lost,
            adapter_info,
            cache_dir,
            hdr_rgb,
            output,
            shaders,
            progress,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn new_with_cache(
        device: &gpu::Device,
        queue: &gpu::Queue,
        device_lost: &AtomicBool,
        adapter_info: &gpu::AdapterInfo,
        cache_dir: Option<&Path>,
        hdr_rgb: gpu::TextureFormat,
        output: gpu::TextureFormat,
        shaders: GameShaders,
        progress: &super::ShaderProgress,
        cache: Option<&Mutex<Option<CachedPipelines>>>,
    ) -> Option<Self> {
        Self::new_with_lock(
            device,
            queue,
            Arc::new(AtomicBool::new(device_lost.load(Ordering::Acquire))),
            Arc::new(Mutex::new(())),
            adapter_info,
            cache_dir,
            hdr_rgb,
            output,
            shaders,
            progress,
            cache,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn new_with_lock(
        device: &gpu::Device,
        queue: &gpu::Queue,
        device_lost: Arc<AtomicBool>,
        shader_lock: Arc<Mutex<()>>,
        adapter_info: &gpu::AdapterInfo,
        cache_dir: Option<&Path>,
        hdr_rgb: gpu::TextureFormat,
        output: gpu::TextureFormat,
        shaders: GameShaders,
        progress: &super::ShaderProgress,
        cache: Option<&Mutex<Option<CachedPipelines>>>,
    ) -> Option<Self> {
        if device.limits().max_storage_buffers_per_shader_stage < 2
            || device_lost.load(Ordering::Acquire)
        {
            return None;
        }
        // Naga's GLSL backend does not support WGSL `textureLoad` on depth textures,
        // which panics inside wgpu if attempted on OpenGL/GLES fallback adapters.
        if adapter_info.backend == gpu::Backend::Gl && shaders.temporal {
            return None;
        }
        // Software adapters (Windows WARP, Linux lavapipe/llvmpipe) compile and execute
        // the full lighting pipeline on the CPU. Large games can spend minutes here
        // before presenting a single frame.
        if adapter_info.device_type == gpu::DeviceType::Cpu {
            return None;
        }
        let skip_path = studio_skip_path(cache_dir, adapter_info, &shaders);
        if skip_path.as_ref().is_some_and(|p| p.is_file()) {
            return None;
        }
        let uniform_bytes = if shaders.uniform_bytes >= 16
            && shaders.uniform_bytes <= MAX_GPU_UNIFORMS
            && shaders.uniform_bytes.is_multiple_of(16)
        {
            shaders.uniform_bytes
        } else {
            DEFAULT_GPU_UNIFORMS
        };
        if 80 + uniform_bytes > device.limits().max_uniform_buffer_binding_size as usize {
            return None;
        }
        let reused_pipes = cache.and_then(|slot| {
            let guard = slot.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .as_ref()
                .filter(|entry| entry.matches(&shaders, hdr_rgb, output))
                .map(|entry| Arc::clone(&entry.pipes))
        });
        let was_reused = reused_pipes.is_some();
        device.push_error_scope(gpu::ErrorFilter::Internal);
        device.push_error_scope(gpu::ErrorFilter::OutOfMemory);
        device.push_error_scope(gpu::ErrorFilter::Validation);
        let built = Self::build(
            device,
            queue,
            device_lost.clone(),
            shader_lock,
            adapter_info,
            cache_dir,
            hdr_rgb,
            output,
            shaders,
            uniform_bytes,
            reused_pipes,
            progress,
        );
        let val_err = pollster::block_on(device.pop_error_scope());
        let oom_err = pollster::block_on(device.pop_error_scope());
        let int_err = pollster::block_on(device.pop_error_scope());
        if let Some(e) = val_err.or(oom_err).or(int_err) {
            eprintln!("Native iris.gpu.v1 shader setup failed: {e}");
            if let Some(path) = skip_path {
                let _ = persist_pipeline_cache(&path, b"1");
            }
            return None;
        }
        if device_lost.load(Ordering::Acquire) {
            eprintln!("Native iris.gpu.v1 shader setup lost the GPU device; falling back");
            if let Some(path) = skip_path {
                let _ = persist_pipeline_cache(&path, b"1");
            }
            return None;
        }
        let (studio, pending_cache) = built?;
        if let Some(pending) = pending_cache {
            std::thread::Builder::new()
                .name("iris-vk-cache-save".into())
                .spawn(move || {
                    if let Some(data) = pending.cache.get_data()
                        && !data.is_empty()
                        && data.len() as u64 <= MAX_PIPELINE_CACHE_BYTES
                        && data.len() != pending.initial_len
                    {
                        let _ = persist_pipeline_cache(&pending.path, &data);
                    }
                })
                .ok();
        }
        if let Some(slot) = cache
            && !was_reused
        {
            let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(CachedPipelines {
                shaders: studio.shaders.clone(),
                hdr_rgb,
                output,
                pipes: Arc::clone(&studio.pipes),
            });
        }
        Some(studio)
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(super) fn pipes_ptr(&self) -> usize {
        Arc::as_ptr(&self.pipes) as usize
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(super) fn material_skin_flags(&self) -> Vec<bool> {
        self.pipes
            .materials
            .iter()
            .map(|m| m.skin.is_some())
            .collect()
    }

    #[cfg(all(test, target_os = "macos"))]
    pub(super) fn tier_material_skin_flags(
        &self,
        device: &gpu::Device,
        tier: usize,
    ) -> Option<Vec<Option<bool>>> {
        self.pipes.tier_pipelines(device, tier).map(|tp| {
            tp.materials
                .iter()
                .map(|opt| opt.as_ref().map(|m| m.skin.is_some()))
                .collect()
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn build(
        device: &gpu::Device,
        queue: &gpu::Queue,
        device_lost: Arc<AtomicBool>,
        shader_lock: Arc<Mutex<()>>,
        adapter_info: &gpu::AdapterInfo,
        cache_dir: Option<&Path>,
        hdr_rgb: gpu::TextureFormat,
        output: gpu::TextureFormat,
        shaders: GameShaders,
        uniform_bytes: usize,
        reused_pipes: Option<Arc<StudioPipelines>>,
        progress: &super::ShaderProgress,
    ) -> Option<(Self, Option<PendingPipelineCache>)> {
        let smooth = device.create_sampler(&gpu::SamplerDescriptor {
            mag_filter: gpu::FilterMode::Linear,
            min_filter: gpu::FilterMode::Linear,
            mipmap_filter: gpu::FilterMode::Linear,
            ..Default::default()
        });
        let iso_repeat = device.create_sampler(&gpu::SamplerDescriptor {
            address_mode_u: gpu::AddressMode::Repeat,
            address_mode_v: gpu::AddressMode::Repeat,
            mag_filter: gpu::FilterMode::Linear,
            min_filter: gpu::FilterMode::Linear,
            mipmap_filter: gpu::FilterMode::Linear,
            ..Default::default()
        });
        let repeat = device.create_sampler(&gpu::SamplerDescriptor {
            address_mode_u: gpu::AddressMode::Repeat,
            address_mode_v: gpu::AddressMode::Repeat,
            mag_filter: gpu::FilterMode::Linear,
            min_filter: gpu::FilterMode::Linear,
            mipmap_filter: gpu::FilterMode::Linear,
            anisotropy_clamp: 4,
            ..Default::default()
        });
        let pcf = device.create_sampler(&gpu::SamplerDescriptor {
            mag_filter: gpu::FilterMode::Linear,
            min_filter: gpu::FilterMode::Linear,
            compare: Some(gpu::CompareFunction::LessEqual),
            ..Default::default()
        });
        let make_buf = |size: u64, usage: gpu::BufferUsages| {
            device.create_buffer(&gpu::BufferDescriptor {
                label: None,
                size,
                usage: usage | gpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            })
        };
        let lights_bytes = if shaders.lights_bytes >= 16
            && shaders.lights_bytes <= MAX_GPU_LIGHTS
            && shaders.lights_bytes.is_multiple_of(16)
        {
            shaders.lights_bytes
        } else {
            DEFAULT_GPU_LIGHTS
        };
        let scene_buffer = make_buf((80 + uniform_bytes) as u64, gpu::BufferUsages::UNIFORM);
        let draw_cap = 1024;
        let draw_buffer = make_buf((draw_cap * 96) as u64, gpu::BufferUsages::STORAGE);
        let palette_buffer = shaders.skinning.then(|| {
            let buf = make_buf(MAX_GPU_PALETTE as u64, gpu::BufferUsages::STORAGE);
            let mut id = [0f32; 16];
            id[0] = 1.0;
            id[5] = 1.0;
            id[10] = 1.0;
            id[15] = 1.0;
            queue.write_buffer(&buf, 0, bytemuck::cast_slice(&id));
            buf
        });
        let lights_buffer = shaders
            .lights
            .then(|| make_buf(lights_bytes as u64, gpu::BufferUsages::STORAGE));
        let temporal_buffer = shaders
            .temporal
            .then(|| make_buf(208, gpu::BufferUsages::UNIFORM));
        let low_power_gpu =
            cfg!(target_os = "android") || matches!(adapter_info.device_type, gpu::DeviceType::Cpu);
        let shadow_size = if low_power_gpu { 1024 } else { 2048 };
        let shadow = tex2d(device, shadow_size, shadow_size, DEPTH, 1);
        let shadow_view = shadow.create_view(&Default::default());
        let local_size = if shaders.local_shadow {
            shadow_size / 2
        } else {
            1
        };
        let lamp_shadow = tex2d(device, local_size, local_size, DEPTH, 1);
        let lamp_shadow_view = lamp_shadow.create_view(&Default::default());
        let lamps = if shaders.lamp_shadow {
            shaders.lamps.clamp(1, 4) as usize
        } else {
            0
        };
        let spot_lamp_size = if lamps > 1 {
            if low_power_gpu { 1024 } else { 2048 }
        } else if lamps == 1 {
            512
        } else {
            1
        };
        let spot_lamp = tex2d(device, spot_lamp_size, spot_lamp_size, DEPTH, 1);
        let spot_lamp_view = spot_lamp.create_view(&Default::default());

        let (pipes, pending_cache) = if let Some(cached) = reused_pipes {
            progress.begin(1);
            progress.finish_pipeline();
            (cached, None)
        } else {
            let (pipeline_cache, cache_path, initial_cache_len) =
                open_pipeline_cache(device, adapter_info, cache_dir);
            let built = StudioPipelines::build(
                device,
                device_lost,
                shader_lock,
                hdr_rgb,
                output,
                &shaders,
                pipeline_cache.as_ref(),
                progress,
            )?;
            let pending = pipeline_cache.zip(cache_path).map(|(cache, path)| {
                PendingPipelineCache {
                    cache,
                    path,
                    initial_len: initial_cache_len,
                }
            });
            (Arc::new(built), pending)
        };
        let depth_group = Self::make_depth_group(
            device,
            &pipes.shadow_scene_layout,
            &scene_buffer,
            &draw_buffer,
            lights_buffer.as_ref(),
        );
        let skin_depth_group = pipes
            .skin_shadow_scene_layout
            .as_ref()
            .zip(palette_buffer.as_ref())
            .map(|(layout, pal)| {
                Self::make_skin_depth_group(
                    device,
                    layout,
                    &scene_buffer,
                    &draw_buffer,
                    pal,
                    lights_buffer.as_ref(),
                )
            });

        let lights_cap = if shaders.lights { lights_bytes } else { 0 };
        Some((
            Self {
            shaders,
            uniform_bytes,
            lights_bytes,
            hdr_rgb,
            scale: RenderScale::for_adapter(adapter_info.device_type),
            smooth,
            iso_repeat,
            repeat,
            pcf,
            scene_buffer,
            draw_cap,
            gpu_draw_cap: draw_cap,
            draw_buf_gen: NEXT_DRAW_BUF_GEN.fetch_add(1, Ordering::Relaxed),
            draw_buffer,
            palette_buffer,
            lights_buffer,
            temporal_buffer,
            _shadow: shadow,
            shadow_view,
            _lamp_shadow: lamp_shadow,
            lamp_shadow_view,
            _spot_lamp: spot_lamp,
            spot_lamp_view,
            spot_lamp_size,
            lamps,
            pipes,
            depth_group,
            skin_depth_group,
            targets: None,
            materials: MaterialTable::new(),
            globals: vec![0u8; 80 + uniform_bytes],
            last_uniform_len: 0,
            lights_scratch: vec![0u8; lights_cap],
            last_lights_len: 0,
            draws_raw: vec![0u32; draw_cap * 24],
            shadow_clear: false,
            spot_clear: false,
            lamp_clear: false,
            mirror_clear: false,
            prev_vp: [0.0; 16],
            prev_eye: [0.0; 3],
            hist_idx: 0,
            hist_valid: false,
            frame_num: 0,
            world_list: Vec::new(),
            alt_world_list: Vec::new(),
            world_cutout_list: Vec::new(),
            field_list: Vec::new(),
            sky_list: Vec::new(),
            mirror_list: Vec::new(),
            mirror_sky_list: Vec::new(),
            mist_list: Vec::new(),
            overlay_list: Vec::new(),
            shadow_list: Vec::new(),
            cutout_list: Vec::new(),
            spot_list: Vec::new(),
            lamp_list: Vec::new(),
            indirect_active: Vec::new(),
            indirect_world: Vec::new(),
            indirect_alt_world: Vec::new(),
            indirect_cutout: Vec::new(),
            indirect_mist: Vec::new(),
            indirect_shadow: Vec::new(),
            indirect_shadow_cutout: Vec::new(),
            indirect_spot: Vec::new(),
            indirect_lamp: Vec::new(),
        }, pending_cache))
    }

    pub fn invalidate_materials(&mut self) {
        self.materials.clear();
    }

    fn make_depth_group(
        device: &gpu::Device,
        layout: &gpu::BindGroupLayout,
        scene: &gpu::Buffer,
        draws: &gpu::Buffer,
        lights: Option<&gpu::Buffer>,
    ) -> gpu::BindGroup {
        let mut entries = vec![
            gpu::BindGroupEntry {
                binding: 0,
                resource: scene.as_entire_binding(),
            },
            gpu::BindGroupEntry {
                binding: 1,
                resource: draws.as_entire_binding(),
            },
        ];
        if let Some(l) = lights {
            entries.push(gpu::BindGroupEntry {
                binding: 8,
                resource: l.as_entire_binding(),
            });
        }
        device.create_bind_group(&gpu::BindGroupDescriptor {
            label: None,
            layout,
            entries: &entries,
        })
    }

    fn make_skin_depth_group(
        device: &gpu::Device,
        layout: &gpu::BindGroupLayout,
        scene: &gpu::Buffer,
        draws: &gpu::Buffer,
        palette: &gpu::Buffer,
        lights: Option<&gpu::Buffer>,
    ) -> gpu::BindGroup {
        let mut entries = vec![
            gpu::BindGroupEntry {
                binding: 0,
                resource: scene.as_entire_binding(),
            },
            gpu::BindGroupEntry {
                binding: 1,
                resource: draws.as_entire_binding(),
            },
            gpu::BindGroupEntry {
                binding: 7,
                resource: palette.as_entire_binding(),
            },
        ];
        if let Some(l) = lights {
            entries.push(gpu::BindGroupEntry {
                binding: 8,
                resource: l.as_entire_binding(),
            });
        }
        device.create_bind_group(&gpu::BindGroupDescriptor {
            label: None,
            layout,
            entries: &entries,
        })
    }

    fn make_world_group(
        &self,
        device: &gpu::Device,
        mirror_view: &gpu::TextureView,
        cloud_view: Option<&gpu::TextureView>,
    ) -> gpu::BindGroup {
        let mut entries = vec![
            gpu::BindGroupEntry {
                binding: 0,
                resource: self.scene_buffer.as_entire_binding(),
            },
            gpu::BindGroupEntry {
                binding: 1,
                resource: self.draw_buffer.as_entire_binding(),
            },
            gpu::BindGroupEntry {
                binding: 2,
                resource: gpu::BindingResource::TextureView(&self.shadow_view),
            },
            gpu::BindGroupEntry {
                binding: 3,
                resource: gpu::BindingResource::Sampler(&self.pcf),
            },
            gpu::BindGroupEntry {
                binding: 4,
                resource: gpu::BindingResource::TextureView(mirror_view),
            },
            gpu::BindGroupEntry {
                binding: 5,
                resource: gpu::BindingResource::TextureView(&self.lamp_shadow_view),
            },
            gpu::BindGroupEntry {
                binding: 6,
                resource: gpu::BindingResource::Sampler(&self.iso_repeat),
            },
        ];
        if let Some(pal) = &self.palette_buffer {
            entries.push(gpu::BindGroupEntry {
                binding: 7,
                resource: pal.as_entire_binding(),
            });
        }
        if let Some(lights) = &self.lights_buffer {
            entries.push(gpu::BindGroupEntry {
                binding: 8,
                resource: lights.as_entire_binding(),
            });
        }
        if self.shaders.lamp_shadow {
            entries.push(gpu::BindGroupEntry {
                binding: 9,
                resource: gpu::BindingResource::TextureView(&self.spot_lamp_view),
            });
        }
        if let Some(cv) = cloud_view {
            entries.push(gpu::BindGroupEntry {
                binding: 10,
                resource: gpu::BindingResource::TextureView(cv),
            });
        }
        device.create_bind_group(&gpu::BindGroupDescriptor {
            label: None,
            layout: &self.pipes.world_scene_layout,
            entries: &entries,
        })
    }

    fn ensure_draw_capacity(
        &mut self,
        device: &gpu::Device,
        white_view: &gpu::TextureView,
        cpu_needed: usize,
        gpu_needed: usize,
    ) {
        if cpu_needed > self.draw_cap {
            let mut next = self.draw_cap;
            while next < cpu_needed && next < MAX_DRAWS {
                next = (next * 2).min(MAX_DRAWS);
            }
            self.draw_cap = next;
            self.draws_raw.resize(next * 24, 0);
        }
        if gpu_needed <= self.gpu_draw_cap {
            return;
        }
        let mut next_gpu = self.gpu_draw_cap;
        while next_gpu < gpu_needed && next_gpu < MAX_GPU_DRAWS {
            next_gpu = (next_gpu * 2).min(MAX_GPU_DRAWS);
        }
        self.gpu_draw_cap = next_gpu;
        self.draw_buf_gen = NEXT_DRAW_BUF_GEN.fetch_add(1, Ordering::Relaxed);
        self.draw_buffer = device.create_buffer(&gpu::BufferDescriptor {
            label: None,
            size: (next_gpu * 96) as u64,
            usage: gpu::BufferUsages::STORAGE | gpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        self.depth_group = Self::make_depth_group(
            device,
            &self.pipes.shadow_scene_layout,
            &self.scene_buffer,
            &self.draw_buffer,
            self.lights_buffer.as_ref(),
        );
        self.skin_depth_group = self
            .pipes
            .skin_shadow_scene_layout
            .as_ref()
            .zip(self.palette_buffer.as_ref())
            .map(|(layout, pal)| {
                Self::make_skin_depth_group(
                    device,
                    layout,
                    &self.scene_buffer,
                    &self.draw_buffer,
                    pal,
                    self.lights_buffer.as_ref(),
                )
            });
        if let Some(ref targets) = self.targets {
            let mirror_full = targets.mirror_full.clone();
            let cloud_view = targets.cloud_view.clone();
            let world = self.make_world_group(device, &mirror_full, cloud_view.as_ref());
            let reflected = self.make_world_group(
                device,
                white_view,
                cloud_view.is_some().then_some(white_view),
            );
            if let Some(t) = self.targets.as_mut() {
                t.world = world;
                t.reflected = reflected;
            }
        }
    }

    fn ensure_targets(
        &mut self,
        device: &gpu::Device,
        white_view: &gpu::TextureView,
        w: u32,
        h: u32,
    ) {
        if self.targets.as_ref().is_some_and(|t| t.w == w && t.h == h) {
            return;
        }
        let half_w = (w >> 1).max(1);
        let half_h = (h >> 1).max(1);
        let mir_w = if self.pipes.mirror_solid.is_some() {
            (w >> 2).max(1)
        } else {
            1
        };
        let mir_h = if self.pipes.mirror_solid.is_some() {
            (h >> 2).max(1)
        } else {
            1
        };
        let mips = (1 + (half_w.max(half_h)).ilog2()).min(6);
        let mir_mips = (1 + (mir_w.max(mir_h)).ilog2()).min(4);
        let color_tex = tex2d(device, w, h, HDR, 1);
        let z_tex = tex2d(device, w, h, DEPTH, 1);
        let mirror_tex = tex2d(device, mir_w, mir_h, self.hdr_rgb, mir_mips);
        let mirror_z_tex = tex2d(device, mir_w, mir_h, DEPTH, 1);
        let glow_tex = tex2d(device, half_w, half_h, self.hdr_rgb, mips);
        let color = color_tex.create_view(&Default::default());
        let z = z_tex.create_view(&Default::default());
        let mirror = mirror_tex.create_view(&gpu::TextureViewDescriptor {
            mip_level_count: Some(1),
            ..Default::default()
        });
        let mirror_full = mirror_tex.create_view(&Default::default());
        let mirror_z = mirror_z_tex.create_view(&Default::default());
        let glow = glow_tex.create_view(&gpu::TextureViewDescriptor {
            mip_level_count: Some(1),
            ..Default::default()
        });
        let glow_full = glow_tex.create_view(&Default::default());
        let refl_steps = mip_chain(device, &mirror_tex, &self.pipes.copy_light, &self.smooth);
        let blur_steps = mip_chain(device, &glow_tex, &self.pipes.tent_light, &self.smooth);
        let mut textures = vec![color_tex, z_tex, mirror_tex, mirror_z_tex, glow_tex];
        let (gbuf, radiance_mip0, radiance_full, radiance_steps, radiance_group) =
            if self.shaders.gbuffer {
                let rad_mips = (1 + (half_w.max(half_h)).ilog2()).min(4);
                let gbuf_tex = tex2d(device, w, h, GBUF, 1);
                let radiance_tex = tex2d(device, half_w, half_h, self.hdr_rgb, rad_mips);
                let gbuf_view = gbuf_tex.create_view(&Default::default());
                let rad_mip0 = radiance_tex.create_view(&gpu::TextureViewDescriptor {
                    mip_level_count: Some(1),
                    ..Default::default()
                });
                let rad_full = radiance_tex.create_view(&Default::default());
                let rad_steps =
                    mip_chain(device, &radiance_tex, &self.pipes.tent_light, &self.smooth);
                let rad_group = device.create_bind_group(&gpu::BindGroupDescriptor {
                    label: None,
                    layout: &self.pipes.tent_light.get_bind_group_layout(0),
                    entries: &[
                        gpu::BindGroupEntry {
                            binding: 0,
                            resource: gpu::BindingResource::TextureView(&color),
                        },
                        gpu::BindGroupEntry {
                            binding: 1,
                            resource: gpu::BindingResource::Sampler(&self.smooth),
                        },
                    ],
                });
                textures.push(gbuf_tex);
                textures.push(radiance_tex);
                (
                    Some(gbuf_view),
                    Some(rad_mip0),
                    Some(rad_full),
                    rad_steps,
                    Some(rad_group),
                )
            } else {
                (None, None, None, Vec::new(), None)
            };
        let make_light_group = |src: &gpu::TextureView| {
            device.create_bind_group(&gpu::BindGroupDescriptor {
                label: None,
                layout: &self.pipes.bright.get_bind_group_layout(0),
                entries: &[
                    gpu::BindGroupEntry {
                        binding: 0,
                        resource: gpu::BindingResource::TextureView(src),
                    },
                    gpu::BindGroupEntry {
                        binding: 1,
                        resource: gpu::BindingResource::Sampler(&self.smooth),
                    },
                ],
            })
        };
        let make_final_group = |src: &gpu::TextureView| {
            if let Some(layout) = &self.pipes.lens_layout {
                let mut entries = vec![
                    gpu::BindGroupEntry {
                        binding: 0,
                        resource: gpu::BindingResource::TextureView(src),
                    },
                    gpu::BindGroupEntry {
                        binding: 1,
                        resource: gpu::BindingResource::Sampler(&self.smooth),
                    },
                    gpu::BindGroupEntry {
                        binding: 2,
                        resource: gpu::BindingResource::TextureView(&glow_full),
                    },
                ];
                if self.shaders.post_scene {
                    entries.push(gpu::BindGroupEntry {
                        binding: 3,
                        resource: self.scene_buffer.as_entire_binding(),
                    });
                }
                if let (Some(gb), Some(rf)) = (&gbuf, &radiance_full) {
                    entries.push(gpu::BindGroupEntry {
                        binding: 4,
                        resource: gpu::BindingResource::TextureView(gb),
                    });
                    entries.push(gpu::BindGroupEntry {
                        binding: 5,
                        resource: gpu::BindingResource::TextureView(rf),
                    });
                }
                device.create_bind_group(&gpu::BindGroupDescriptor {
                    label: None,
                    layout,
                    entries: &entries,
                })
            } else {
                device.create_bind_group(&gpu::BindGroupDescriptor {
                    label: None,
                    layout: &self.pipes.lens.get_bind_group_layout(0),
                    entries: &[
                        gpu::BindGroupEntry {
                            binding: 0,
                            resource: gpu::BindingResource::TextureView(src),
                        },
                        gpu::BindGroupEntry {
                            binding: 1,
                            resource: gpu::BindingResource::Sampler(&self.smooth),
                        },
                        gpu::BindGroupEntry {
                            binding: 2,
                            resource: gpu::BindingResource::TextureView(&glow_full),
                        },
                    ],
                })
            }
        };
        let (gi_view, gi_groups, hist, resolve_groups, light_groups, final_groups) =
            if let (Some(res_layout), Some(tbuf)) =
                (&self.pipes.resolve_layout, &self.temporal_buffer)
            {
                let h0_tex = tex2d(device, w, h, HDR, 1);
                let h1_tex = tex2d(device, w, h, HDR, 1);
                let h0 = h0_tex.create_view(&Default::default());
                let h1 = h1_tex.create_view(&Default::default());
                textures.push(h0_tex);
                textures.push(h1_tex);
                let make_group =
                    |layout: &gpu::BindGroupLayout,
                     prev: &gpu::TextureView,
                     gi_opt: Option<&gpu::TextureView>| {
                        let mut entries = vec![
                            gpu::BindGroupEntry {
                                binding: 0,
                                resource: gpu::BindingResource::TextureView(&color),
                            },
                            gpu::BindGroupEntry {
                                binding: 1,
                                resource: gpu::BindingResource::Sampler(&self.smooth),
                            },
                        ];
                        if self.shaders.post_scene {
                            entries.push(gpu::BindGroupEntry {
                                binding: 3,
                                resource: self.scene_buffer.as_entire_binding(),
                            });
                        }
                        if let (Some(gb), Some(rf)) = (&gbuf, &radiance_full) {
                            entries.push(gpu::BindGroupEntry {
                                binding: 4,
                                resource: gpu::BindingResource::TextureView(gb),
                            });
                            entries.push(gpu::BindGroupEntry {
                                binding: 5,
                                resource: gpu::BindingResource::TextureView(rf),
                            });
                        }
                        entries.push(gpu::BindGroupEntry {
                            binding: 6,
                            resource: gpu::BindingResource::TextureView(prev),
                        });
                        entries.push(gpu::BindGroupEntry {
                            binding: 7,
                            resource: gpu::BindingResource::TextureView(&z),
                        });
                        entries.push(gpu::BindGroupEntry {
                            binding: 8,
                            resource: tbuf.as_entire_binding(),
                        });
                        if let Some(gv) = gi_opt {
                            entries.push(gpu::BindGroupEntry {
                                binding: 9,
                                resource: gpu::BindingResource::TextureView(gv),
                            });
                        }
                        device.create_bind_group(&gpu::BindGroupDescriptor {
                            label: None,
                            layout,
                            entries: &entries,
                        })
                    };
                let (gv, gg, rg) = if let Some(gi_layout) = &self.pipes.gi_layout {
                    let gi_tex = tex2d(device, half_w, half_h, HDR, 1);
                    let gv = gi_tex.create_view(&Default::default());
                    textures.push(gi_tex);
                    let gg = [
                        make_group(gi_layout, &h1, None),
                        make_group(gi_layout, &h0, None),
                    ];
                    let rg = [
                        make_group(res_layout, &h1, Some(&gv)),
                        make_group(res_layout, &h0, Some(&gv)),
                    ];
                    (Some(gv), Some(gg), rg)
                } else {
                    let rg = [
                        make_group(res_layout, &h1, None),
                        make_group(res_layout, &h0, None),
                    ];
                    (None, None, rg)
                };
                let lg = [make_light_group(&h0), make_light_group(&h1)];
                let fg = [make_final_group(&h0), make_final_group(&h1)];
                self.hist_idx = 0;
                self.hist_valid = false;
                (gv, gg, Some([h0, h1]), Some(rg), lg, fg)
            } else {
                (
                    None,
                    None,
                    None,
                    None,
                    [make_light_group(&color), make_light_group(&color)],
                    [make_final_group(&color), make_final_group(&color)],
                )
            };
        let (cloud_view, cloud_group) = if let (Some(cl), Some(tbuf)) =
            (&self.pipes.cloud_layout, &self.temporal_buffer)
        {
            let cloud_tex = tex2d(device, half_w, half_h, HDR, 1);
            let cv = cloud_tex.create_view(&Default::default());
            let cg = device.create_bind_group(&gpu::BindGroupDescriptor {
                label: None,
                layout: cl,
                entries: &[
                    gpu::BindGroupEntry {
                        binding: 0,
                        resource: self.scene_buffer.as_entire_binding(),
                    },
                    gpu::BindGroupEntry {
                        binding: 11,
                        resource: tbuf.as_entire_binding(),
                    },
                    gpu::BindGroupEntry {
                        binding: 12,
                        resource: gpu::BindingResource::TextureView(&z),
                    },
                ],
            });
            textures.push(cloud_tex);
            (Some(cv), Some(cg))
        } else {
            (None, None)
        };
        let world = self.make_world_group(device, &mirror_full, cloud_view.as_ref());
        let reflected = self.make_world_group(
            device,
            white_view,
            cloud_view.is_some().then_some(white_view),
        );
        self.targets = Some(Targets {
            w,
            h,
            _textures: textures,
            color,
            gbuf,
            z,
            mirror,
            mirror_full,
            mirror_z,
            glow,
            radiance_mip0,
            cloud_view,
            cloud_group,
            gi_view,
            hist,
            refl_steps,
            blur_steps,
            radiance_steps,
            light_groups,
            radiance_group,
            gi_groups,
            resolve_groups,
            final_groups,
            world,
            reflected,
        });
        self.mirror_clear = false;
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render_scene<'a>(
        &'a mut self,
        device: &gpu::Device,
        queue: &gpu::Queue,
        encoder: &mut gpu::CommandEncoder,
        surface_w: u32,
        surface_h: u32,
        frame: &Frame,
        meshes: &[Option<Geometry>],
        textures: &[Option<Image>; MAX_TEXTURES],
        mut indirect: Option<&mut IndirectCuller>,
    ) -> Option<(&'a gpu::RenderPipeline, &'a gpu::BindGroup)> {
        if frame.scene[19] & 256 == 0 || frame.draws.is_empty() || frame.draws.len() > MAX_DRAWS {
            self.scale.pause();
            return None;
        }
        let white = textures[0].as_ref().unwrap();
        self.ensure_draw_capacity(device, &white.view, frame.draws.len(), frame.draws.len());

        self.world_list.clear();
        self.alt_world_list.clear();
        self.world_cutout_list.clear();
        self.field_list.clear();
        self.sky_list.clear();
        self.mirror_list.clear();
        self.mirror_sky_list.clear();
        self.mist_list.clear();
        self.overlay_list.clear();
        self.shadow_list.clear();
        self.cutout_list.clear();
        self.spot_list.clear();
        self.lamp_list.clear();
        self.indirect_active.clear();
        self.indirect_world.clear();
        self.indirect_alt_world.clear();
        self.indirect_cutout.clear();
        self.indirect_mist.clear();
        self.indirect_shadow.clear();
        self.indirect_shadow_cutout.clear();
        self.indirect_spot.clear();
        self.indirect_lamp.clear();

        let mut elements = 0u64;
        let mut indirect_draw_slots = 0usize;
        let mut world_unsorted = false;
        let mut alt_world_unsorted = false;
        let mut world_cutout_unsorted = false;
        let mut mirror_unsorted = false;
        for (src, d) in frame.draws.iter().enumerate() {
            let id = d[0];
            let flags = d[1];
            if flags & DRAW_INDIRECT_GROUP != 0
                && !meshes
                    .get(id as usize)
                    .and_then(Option::as_ref)
                    .is_some_and(|m| m.flags & MESH_SKINNED != 0)
            {
                let Some(ind) = indirect.as_deref() else {
                    continue;
                };
                if self.indirect_active.len() >= MAX_INDIRECT_GROUPS_PER_FRAME {
                    continue;
                }
                let Some(group) = ind.groups.get(&id) else {
                    continue;
                };
                if group.count == 0 {
                    continue;
                }
                let Some(mesh) = meshes
                    .get(group.target_mesh_id as usize)
                    .and_then(Option::as_ref)
                else {
                    continue;
                };
                if mesh.flags & MESH_SKINNED != 0 {
                    continue;
                }
                let g_flags = group.flags | (flags & !DRAW_INDIRECT_GROUP);
                let raw_tex = d[3];
                let material = if raw_tex & 0xffff != 0 {
                    raw_tex & 0xffff
                } else if group.tex_id != 0 {
                    group.tex_id
                } else {
                    mesh.texture
                };
                let aux = if self.shaders.aux_texture {
                    let ov = raw_tex >> 16;
                    if ov != 0 { ov } else { group.aux_id }
                } else {
                    0
                };
                let mesh_cutout = mesh.flags & MESH_ALPHA_CUTOUT != 0;
                let draw_cutout = g_flags & DRAW_ALPHA_CUTOUT != 0;
                let shadow_kind = if g_flags & 4096 != 0 {
                    if self.pipes.cutout.is_some() && (draw_cutout || mesh_cutout) {
                        2
                    } else {
                        1
                    }
                } else {
                    0
                };
                let has_spot_shadow = self.pipes.spot.is_some() && g_flags & 8192 != 0;
                let has_lamp_shadow = !self.pipes.lamp_depth.is_empty()
                    && if self.shaders.lamp_cull {
                        g_flags & 32768 != 0
                    } else {
                        g_flags & 4096 != 0
                    };
                let needs_shadow = shadow_kind > 0 || has_spot_shadow || has_lamp_shadow;
                let need_slots = group.count as usize * if needs_shadow { 2 } else { 1 };
                if frame.draws.len() + indirect_draw_slots + need_slots > MAX_GPU_DRAWS {
                    continue;
                }
                let raw_mat_slot = ((mesh.flags >> MESH_MATERIAL_SHIFT) & 0xf)
                    | if ((mesh.flags >> MESH_MATERIAL_SHIFT) & 0xf) == 0 {
                        (g_flags >> DRAW_MATERIAL_SHIFT) & 0xf
                    } else {
                        0
                    };
                let mat_slot =
                    if raw_mat_slot > 0 && (raw_mat_slot as usize) <= self.shaders.materials.len() {
                        raw_mat_slot as u8
                    } else {
                        0
                    };
                let tint = d[2];
                let idx = self.indirect_active.len();
                self.indirect_active.push(ActiveIndirect {
                    group_id: id,
                    mesh_id: group.target_mesh_id,
                    mesh_count: mesh.count,
                    mesh_indexed: mesh.indices.is_some(),
                    src_count: group.count,
                    material,
                    aux,
                    needs_shadow,
                    lean: g_flags & DRAW_LEAN != 0,
                    mat_slot,
                    mirrored: u32::from(g_flags & 512 != 0),
                    pass: (mesh.flags >> MESH_SHADER_TAG_SHIFT) << 16,
                    offset: [
                        f32::from_bits(d[16]),
                        f32::from_bits(d[17]),
                        f32::from_bits(d[18]),
                    ],
                    tint: [
                        (tint & 255) as f32 * INV255,
                        ((tint >> 8) & 255) as f32 * INV255,
                        ((tint >> 16) & 255) as f32 * INV255,
                        ((tint >> 24) & 255) as f32 * INV255,
                    ],
                    world_base: 0,
                    shadow_base: 0,
                    world_indirect_slot: -1,
                    shadow_indirect_slot: -1,
                });
                indirect_draw_slots += need_slots;
                let mat_stage = mat_slot
                    .checked_sub(1)
                    .and_then(|i| self.shaders.materials.get(i as usize))
                    .map(|m| m.stage);
                match mat_stage {
                    Some(MaterialStage::Mist) => self.indirect_mist.push(idx),
                    Some(MaterialStage::Cutout) => self.indirect_cutout.push(idx),
                    Some(MaterialStage::Solid) => self.indirect_world.push(idx),
                    None => {
                        if self.pipes.solid_cutout.is_some() && (draw_cutout || mesh_cutout) {
                            self.indirect_cutout.push(idx);
                        } else if self.pipes.alt_solid.is_some() && g_flags & DRAW_ALT_SOLID != 0 {
                            self.indirect_alt_world.push(idx);
                        } else {
                            self.indirect_world.push(idx);
                        }
                    }
                }
                if shadow_kind == 1 {
                    self.indirect_shadow.push(idx);
                } else if shadow_kind == 2 {
                    self.indirect_shadow_cutout.push(idx);
                }
                if has_spot_shadow {
                    self.indirect_spot.push(idx);
                }
                if has_lamp_shadow {
                    self.indirect_lamp.push(idx);
                }
                continue;
            }
            let Some(mesh) = meshes.get(id as usize).and_then(Option::as_ref) else {
                continue;
            };
            if flags & 1024 != 0 {
                continue;
            }
            let skinned = mesh.flags & MESH_SKINNED != 0;
            if skinned && !self.shaders.skinning {
                return None;
            }
            elements +=
                u64::from(mesh.count) * u64::from(1 + ((flags >> 12) & 1) + ((flags >> 13) & 1));
            if elements > MAX_ELEMENTS {
                return None;
            }
            let mirrored = flags & 512 != 0;
            if mirrored && self.pipes.mirror_solid.is_none() {
                return None;
            }
            let overlay = flags & 8 != 0;
            let alpha = flags & 2048 == 0 && (flags & 1 != 0 || mesh.flags & 2 != 0);
            let pass = if overlay {
                2
            } else if alpha {
                1
            } else {
                0
            };
            let raw_tex = d[3];
            let material = if raw_tex & 0xffff != 0 {
                raw_tex & 0xffff
            } else {
                mesh.texture
            };
            let aux = if self.shaders.aux_texture {
                raw_tex >> 16
            } else {
                0
            };
            let shadow_kind = if flags & 4096 != 0 {
                if self.pipes.cutout.is_some()
                    && (flags & DRAW_ALPHA_CUTOUT != 0 || mesh.flags & MESH_ALPHA_CUTOUT != 0)
                {
                    2
                } else {
                    1
                }
            } else {
                0
            };
            let shadow_order: u64 = match shadow_kind {
                1 => 0,
                2 => 1,
                _ => 2,
            };
            // Shift material/aux by 18 bits so id == MAX_MESHES (32768) << 2 = 0x20000 never collides with aux.
            let lean = !skinned && (flags & DRAW_LEAN != 0);
            let tangent = mesh.flags & MESH_TANGENT != 0;
            let raw_mat_slot = ((mesh.flags >> MESH_MATERIAL_SHIFT) & 0xf)
                | if !skinned && ((mesh.flags >> MESH_MATERIAL_SHIFT) & 0xf) == 0 {
                    (flags >> DRAW_MATERIAL_SHIFT) & 0xf
                } else {
                    0
                };
            let mat_slot = if raw_mat_slot > 0 && (raw_mat_slot as usize) <= self.shaders.materials.len() {
                raw_mat_slot as u8
            } else {
                0
            };
            let mat_key = ((material & 0x3ff) << 10) | (aux & 0x3ff);
            let key = (u64::from(tangent) << 44)
                | (u64::from(mat_slot) << 40)
                | (u64::from(skinned) << 39)
                | (u64::from(lean) << 38)
                | (u64::from(mat_key) << 18)
                | (u64::from(id) << 2)
                | shadow_order;
            let item = Item {
                id,
                material,
                aux,
                src,
                k: 0,
                key,
                mirrored: u32::from(mirrored),
                pass: pass | ((mesh.flags >> MESH_SHADER_TAG_SHIFT) << 16),
                bone_base: if skinned { flags >> 16 } else { 0 },
                shadow_kind,
                spot: flags & 8192 != 0,
                lamp: flags & 32768 != 0,
                skinned,
                lean,
                tangent,
                mat_slot,
            };
            if overlay {
                self.overlay_list.push(item);
            } else if mat_slot > 0 && !mirrored && flags & 256 == 0 && flags & 16384 == 0 {
                match self.shaders.materials[(mat_slot - 1) as usize].stage {
                    MaterialStage::Mist => self.mist_list.push(item),
                    MaterialStage::Cutout => {
                        if self
                            .world_cutout_list
                            .last()
                            .is_some_and(|prev| prev.key > key)
                        {
                            world_cutout_unsorted = true;
                        }
                        self.world_cutout_list.push(item);
                    }
                    MaterialStage::Solid => {
                        if self.world_list.last().is_some_and(|prev| prev.key > key) {
                            world_unsorted = true;
                        }
                        self.world_list.push(item);
                    }
                }
            } else if alpha {
                self.mist_list.push(item);
            } else if mirrored {
                if flags & 256 != 0 {
                    self.mirror_sky_list.push(item);
                } else {
                    if self.mirror_list.last().is_some_and(|prev| prev.key > key) {
                        mirror_unsorted = true;
                    }
                    self.mirror_list.push(item);
                }
            } else if flags & 256 != 0 {
                self.sky_list.push(item);
            } else if flags & 16384 != 0 {
                if self.pipes.field.is_none() || self.field_list.len() >= MAX_FIELDS {
                    return None;
                }
                self.field_list.push(item);
            } else if self.pipes.solid_cutout.is_some()
                && (flags & DRAW_ALPHA_CUTOUT != 0 || mesh.flags & MESH_ALPHA_CUTOUT != 0)
            {
                if self
                    .world_cutout_list
                    .last()
                    .is_some_and(|prev| prev.key > key)
                {
                    world_cutout_unsorted = true;
                }
                self.world_cutout_list.push(item);
            } else if self.pipes.alt_solid.is_some() && flags & DRAW_ALT_SOLID != 0 {
                if self
                    .alt_world_list
                    .last()
                    .is_some_and(|prev| prev.key > key)
                {
                    alt_world_unsorted = true;
                }
                self.alt_world_list.push(item);
            } else {
                if self.world_list.last().is_some_and(|prev| prev.key > key) {
                    world_unsorted = true;
                }
                self.world_list.push(item);
            }
        }
        if world_unsorted {
            self.world_list.sort_by_key(|it| it.key);
        }
        if alt_world_unsorted {
            self.alt_world_list.sort_by_key(|it| it.key);
        }
        if world_cutout_unsorted {
            self.world_cutout_list.sort_by_key(|it| it.key);
        }
        if mirror_unsorted {
            self.mirror_list.sort_by_key(|it| it.key);
        }

        // Pre-populate material bind groups (O(1) array fast path for single-texture slots, skipping repeats).
        let mut prev_pair = (u32::MAX, u32::MAX);
        for list in [
            &self.world_list,
            &self.alt_world_list,
            &self.world_cutout_list,
            &self.mirror_list,
            &self.field_list,
            &self.sky_list,
            &self.mirror_sky_list,
            &self.mist_list,
            &self.overlay_list,
        ] {
            for item in list {
                let pair = (item.material, item.aux);
                if pair != prev_pair {
                    prev_pair = pair;
                    self.materials.ensure(
                        device,
                        &self.pipes.material_layout,
                        &self.repeat,
                        self.shaders.aux_texture,
                        textures,
                        item.material,
                        item.aux,
                    );
                }
            }
        }
        for a in &self.indirect_active {
            let pair = (a.material, a.aux);
            if pair != prev_pair {
                prev_pair = pair;
                self.materials.ensure(
                    device,
                    &self.pipes.material_layout,
                    &self.repeat,
                    self.shaders.aux_texture,
                    textures,
                    a.material,
                    a.aux,
                );
            }
        }
        self.materials.ensure(
            device,
            &self.pipes.material_layout,
            &self.repeat,
            self.shaders.aux_texture,
            textures,
            0,
            0,
        );

        if indirect_draw_slots > 0 {
            self.ensure_draw_capacity(
                device,
                &white.view,
                frame.draws.len(),
                frame.draws.len() + indirect_draw_slots,
            );
        }

        let mut slot = 0u32;
        let draws_raw = &mut self.draws_raw;
        let shadow_list = &mut self.shadow_list;
        let cutout_list = &mut self.cutout_list;
        let spot_list = &mut self.spot_list;
        let lamp_list = &mut self.lamp_list;
        let mut pack = |list: &mut Vec<Item>| {
            for item in list.iter_mut() {
                let d = &frame.draws[item.src];
                let dst = slot as usize * 24;
                draws_raw[dst..dst + 16].copy_from_slice(&d[4..20]);
                let tint = d[2];
                draws_raw[dst + 16] = ((tint & 255) as f32 * INV255).to_bits();
                draws_raw[dst + 17] = (((tint >> 8) & 255) as f32 * INV255).to_bits();
                draws_raw[dst + 18] = (((tint >> 16) & 255) as f32 * INV255).to_bits();
                draws_raw[dst + 19] = (((tint >> 24) & 255) as f32 * INV255).to_bits();
                draws_raw[dst + 20] = item.id;
                draws_raw[dst + 21] = item.material;
                draws_raw[dst + 22] = item.mirrored | (item.bone_base << 1);
                draws_raw[dst + 23] = item.pass;
                item.k = slot;
                slot += 1;
                if item.shadow_kind == 1 {
                    shadow_list.push(*item);
                } else if item.shadow_kind == 2 {
                    cutout_list.push(*item);
                }
                if item.spot {
                    spot_list.push(*item);
                }
                if item.lamp {
                    lamp_list.push(*item);
                }
            }
        };
        pack(&mut self.world_list);
        pack(&mut self.alt_world_list);
        pack(&mut self.world_cutout_list);
        pack(&mut self.mirror_list);
        pack(&mut self.field_list);
        pack(&mut self.sky_list);
        pack(&mut self.mirror_sky_list);
        pack(&mut self.mist_list);
        pack(&mut self.overlay_list);
        let mut ind_slot = slot;
        for a in &mut self.indirect_active {
            a.world_base = ind_slot;
            ind_slot += a.src_count;
            if a.needs_shadow {
                a.shadow_base = ind_slot;
                ind_slot += a.src_count;
            }
        }

        let max_dim = device.limits().max_texture_dimension_2d.max(1);
        let cap_w = surface_w.clamp(1, max_dim);
        let cap_h = surface_h.clamp(1, max_dim);
        let res_mode = ResolutionMode::from_scene_flags(frame.scene[19]);
        let (width, height) = self.scale.update_mode(cap_w, cap_h, res_mode);
        self.ensure_targets(device, &white.view, width, height);
        // Header: mat4x4f viewProj (64 B) + vec4f(camera.xyz, width) (16 B) + game uniforms.
        let mut vp = [0f32; 16];
        for i in 0..16 {
            vp[i] = f32::from_bits(frame.scene[i]);
        }
        let mut world_vp = vp;
        if let Some(tbuf) = &self.temporal_buffer {
            let ph = (self.frame_num & 7) as usize;
            let jx = ((HALTON_X[ph] - 0.5) * 2.0) / width as f32;
            let jy = ((HALTON_Y[ph] - 0.5) * 2.0) / height as f32;
            for col in 0..4 {
                let c = col * 4;
                let cw = vp[c + 3];
                world_vp[c] = vp[c] + jx * cw;
                world_vp[c + 1] = vp[c + 1] + jy * cw;
            }
            let eye = [
                f32::from_bits(frame.scene[16]),
                f32::from_bits(frame.scene[17]),
                f32::from_bits(frame.scene[18]),
            ];
            let dx = eye[0] - self.prev_eye[0];
            let dy = eye[1] - self.prev_eye[1];
            let dz = eye[2] - self.prev_eye[2];
            let hist_ready = self.hist_valid;
            let valid = hist_ready && (dx * dx + dy * dy + dz * dz) < 100.0;
            let mut tdata = [0f32; 52];
            tdata[..16].copy_from_slice(&vp);
            tdata[16..32].copy_from_slice(if valid { &self.prev_vp } else { &vp });
            tdata[32..48].copy_from_slice(&invert_mat4(&vp));
            tdata[48] = jx;
            tdata[49] = jy;
            tdata[50] = if valid {
                1.0
            } else if hist_ready {
                0.0
            } else {
                -1.0
            };
            tdata[51] = (self.frame_num & 1023) as f32;
            queue.write_buffer(tbuf, 0, bytemuck::cast_slice(&tdata));
            self.prev_vp = vp;
            self.prev_eye = eye;
            self.hist_valid = true;
            self.frame_num = self.frame_num.wrapping_add(1) & 0x3fff_ffff;
        }
        self.globals[..64].copy_from_slice(bytemuck::cast_slice(&world_vp));
        self.globals[64..76].copy_from_slice(bytemuck::cast_slice(&frame.scene[16..19]));
        self.globals[76..80].copy_from_slice(&(width as f32).to_le_bytes());
        let u_cap = self.uniform_bytes;
        let u_len = frame.uniforms.len().min(u_cap);
        self.globals[80..80 + u_len].copy_from_slice(&frame.uniforms[..u_len]);
        if u_len < self.last_uniform_len {
            self.globals[80 + u_len..80 + self.last_uniform_len].fill(0);
        }
        let write_u_len = 80 + u_len.max(self.last_uniform_len);
        self.last_uniform_len = u_len;
        queue.write_buffer(&self.scene_buffer, 0, &self.globals[..write_u_len]);
        if let Some(lights) = &self.lights_buffer {
            let l_cap = self.lights_bytes;
            let l_len = frame.uniforms.len().saturating_sub(u_cap).min(l_cap);
            let prev_l = self.last_lights_len;
            if l_len > 0 || prev_l > 0 {
                if l_len > 0 {
                    self.lights_scratch[..l_len]
                        .copy_from_slice(&frame.uniforms[u_cap..u_cap + l_len]);
                }
                if l_len < prev_l {
                    self.lights_scratch[l_len..prev_l].fill(0);
                }
                let write_l_len = l_len.max(prev_l).next_multiple_of(4).min(l_cap);
                self.last_lights_len = l_len;
                queue.write_buffer(lights, 0, &self.lights_scratch[..write_l_len]);
            }
        }
        let palette_offset = u_cap
            + if self.lights_buffer.is_some() {
                self.lights_bytes
            } else {
                0
            };
        if let Some(pal) = &self.palette_buffer
            && frame.uniforms.len() > palette_offset
        {
            let p_len = (frame.uniforms.len() - palette_offset).min(MAX_GPU_PALETTE);
            queue.write_buffer(
                pal,
                0,
                &frame.uniforms[palette_offset..palette_offset + p_len],
            );
        }
        if slot > 0 {
            queue.write_buffer(
                &self.draw_buffer,
                0,
                bytemuck::cast_slice(&self.draws_raw[..slot as usize * 24]),
            );
        }
        if !self.indirect_active.is_empty()
            && let Some(ind) = indirect.as_deref_mut()
        {
            let cam = [
                f32::from_bits(frame.scene[16]),
                f32::from_bits(frame.scene[17]),
                f32::from_bits(frame.scene[18]),
            ];
            ind.dispatch(
                device,
                queue,
                encoder,
                &vp,
                cam,
                240.0,
                &self.draw_buffer,
                self.draw_buf_gen,
                &mut self.indirect_active,
            );
        }
        let indirect_buf = indirect.as_deref().and_then(IndirectCuller::indirect_buffer);

        let targets = self.targets.as_ref().unwrap();
        let ctx = PassContext {
            meshes,
            materials: &self.materials,
            aux_enabled: self.shaders.aux_texture,
            fallback_mat: self.materials.single[0].as_ref().unwrap(),
        };

        let screen = |encoder: &mut gpu::CommandEncoder,
                      pipeline: &gpu::RenderPipeline,
                      view: &gpu::TextureView,
                      group: &gpu::BindGroup| {
            let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                label: None,
                color_attachments: &[color_att(view)],
                depth_stencil_attachment: None,
                ..Default::default()
            });
            pass.set_pipeline(pipeline);
            pass.set_bind_group(0, group, &[]);
            pass.draw(0..3, 0..1);
        };

        if !self.shadow_list.is_empty()
            || !self.cutout_list.is_empty()
            || !self.indirect_shadow.is_empty()
            || !self.indirect_shadow_cutout.is_empty()
            || !self.shadow_clear
        {
            let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                label: Some("Studio shadow"),
                color_attachments: &[],
                depth_stencil_attachment: Some(depth_att(&self.shadow_view, gpu::StoreOp::Store)),
                ..Default::default()
            });
            ctx.batch(
                &mut pass,
                &self.pipes.depth,
                &self.depth_group,
                self.pipes.skin_depth.as_ref(),
                self.skin_depth_group.as_ref(),
                &self.shadow_list,
                false,
                false,
            );
            if let Some(ibuf) = indirect_buf
                && !self.indirect_shadow.is_empty()
            {
                ctx.draw_indirect_list(
                    &mut pass,
                    &self.pipes.depth,
                    None,
                    &self.depth_group,
                    ibuf,
                    &self.indirect_active,
                    &self.indirect_shadow,
                    false,
                    &[],
                    None,
                    true,
                );
            }
            if let Some(cutout) = &self.pipes.cutout
                && (!self.cutout_list.is_empty() || !self.indirect_shadow_cutout.is_empty())
            {
                ctx.batch(
                    &mut pass,
                    cutout,
                    &self.depth_group,
                    self.pipes.skin_cutout.as_ref(),
                    self.skin_depth_group.as_ref(),
                    &self.cutout_list,
                    true,
                    false,
                );
                if let Some(ibuf) = indirect_buf
                    && !self.indirect_shadow_cutout.is_empty()
                {
                    ctx.draw_indirect_list(
                        &mut pass,
                        cutout,
                        None,
                        &self.depth_group,
                        ibuf,
                        &self.indirect_active,
                        &self.indirect_shadow_cutout,
                        true,
                        &[],
                        None,
                        true,
                    );
                }
            }
            self.shadow_clear = self.shadow_list.is_empty()
                && self.cutout_list.is_empty()
                && self.indirect_shadow.is_empty()
                && self.indirect_shadow_cutout.is_empty();
        }
        if let Some(spot) = &self.pipes.spot
            && (!self.spot_list.is_empty() || !self.indirect_spot.is_empty() || !self.spot_clear)
        {
            // Re-render every non-empty frame: shaders project `localShadow` from live
            // camera position and uniforms, so skipping frames desyncs depth from sampling.
            let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                label: Some("Studio spot"),
                color_attachments: &[],
                depth_stencil_attachment: Some(depth_att(
                    &self.lamp_shadow_view,
                    gpu::StoreOp::Store,
                )),
                ..Default::default()
            });
            ctx.batch(
                &mut pass,
                spot,
                &self.depth_group,
                self.pipes.skin_spot.as_ref(),
                self.skin_depth_group.as_ref(),
                &self.spot_list,
                false,
                false,
            );
            if let Some(ibuf) = indirect_buf
                && !self.indirect_spot.is_empty()
            {
                ctx.draw_indirect_list(
                    &mut pass,
                    spot,
                    None,
                    &self.depth_group,
                    ibuf,
                    &self.indirect_active,
                    &self.indirect_spot,
                    false,
                    &[],
                    None,
                    true,
                );
            }
            self.spot_clear = self.spot_list.is_empty() && self.indirect_spot.is_empty();
        }
        if !self.pipes.lamp_depth.is_empty() {
            let lamp_items = if self.shaders.lamp_cull {
                &self.lamp_list
            } else {
                &self.shadow_list
            };
            let active_lamps = if self.lights_buffer.is_some() {
                let mut n = 0usize;
                for k in 0..self.lamps {
                    let off = k * 32 + 12;
                    if off + 4 <= self.lights_scratch.len()
                        && f32::from_le_bytes(self.lights_scratch[off..off + 4].try_into().unwrap())
                            > 0.0
                    {
                        n = k + 1;
                    } else {
                        break;
                    }
                }
                n
            } else {
                self.lamps
            };
            let has_lamp_work =
                active_lamps > 0 && (!lamp_items.is_empty() || !self.indirect_lamp.is_empty());
            if has_lamp_work || !self.lamp_clear {
                let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                    label: Some("Studio lamp shadow"),
                    color_attachments: &[],
                    depth_stencil_attachment: Some(depth_att(
                        &self.spot_lamp_view,
                        gpu::StoreOp::Store,
                    )),
                    ..Default::default()
                });
                let quad = self.spot_lamp_size / 2;
                for k in 0..active_lamps {
                    if self.lamps > 1 {
                        let x = (k as u32 & 1) * quad;
                        let y = (k as u32 >> 1) * quad;
                        pass.set_viewport(x as f32, y as f32, quad as f32, quad as f32, 0.0, 1.0);
                        pass.set_scissor_rect(x, y, quad, quad);
                    }
                    ctx.batch(
                        &mut pass,
                        &self.pipes.lamp_depth[k],
                        &self.depth_group,
                        self.pipes.skin_lamp_depth.get(k),
                        self.skin_depth_group.as_ref(),
                        lamp_items,
                        false,
                        false,
                    );
                    if let Some(ibuf) = indirect_buf
                        && !self.indirect_lamp.is_empty()
                    {
                        ctx.draw_indirect_list(
                            &mut pass,
                            &self.pipes.lamp_depth[k],
                            None,
                            &self.depth_group,
                            ibuf,
                            &self.indirect_active,
                            &self.indirect_lamp,
                            false,
                            &[],
                            None,
                            true,
                        );
                    }
                }
                self.lamp_clear = !has_lamp_work;
            }
        }
        if let Some(mirror_solid) = &self.pipes.mirror_solid {
            let has_mirror = !self.mirror_list.is_empty() || !self.mirror_sky_list.is_empty();
            if has_mirror || !self.mirror_clear {
                {
                    let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                        label: Some("Studio mirror"),
                        color_attachments: &[color_att(&targets.mirror)],
                        depth_stencil_attachment: Some(depth_att(
                            &targets.mirror_z,
                            gpu::StoreOp::Discard,
                        )),
                        ..Default::default()
                    });
                    ctx.batch(
                        &mut pass,
                        mirror_solid,
                        &targets.reflected,
                        self.pipes.skin_mirror.as_ref(),
                        Some(&targets.reflected),
                        &self.mirror_list,
                        true,
                        false,
                    );
                    let m_sky = self
                        .pipes
                        .mirror_sky_pipe
                        .as_ref()
                        .unwrap_or(&self.pipes.sky_pipe);
                    ctx.batch(
                        &mut pass,
                        m_sky,
                        &targets.reflected,
                        None,
                        None,
                        &self.mirror_sky_list,
                        true,
                        false,
                    );
                }
                for (view, grp) in &targets.refl_steps {
                    screen(encoder, &self.pipes.copy_light, view, grp);
                }
                self.mirror_clear = !has_mirror;
            }
        }
        fn load_depth_with(
            view: &gpu::TextureView,
            store: gpu::StoreOp,
        ) -> gpu::RenderPassDepthStencilAttachment<'_> {
            gpu::RenderPassDepthStencilAttachment {
                view,
                depth_ops: Some(gpu::Operations {
                    load: gpu::LoadOp::Load,
                    store,
                }),
                stencil_ops: None,
            }
        }
        let has_prepass = self.pipes.prepass.is_some();
        if let Some(prepass) = &self.pipes.prepass {
            let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                label: Some("Studio z-prepass"),
                color_attachments: &[],
                depth_stencil_attachment: Some(depth_att(&targets.z, gpu::StoreOp::Store)),
                ..Default::default()
            });
            pass.set_viewport(0.0, 0.0, width as f32, height as f32, 0.02, 1.0);
            ctx.batch(
                &mut pass,
                prepass,
                &targets.world,
                self.pipes.skin_prepass.as_ref(),
                Some(&targets.world),
                &self.world_list,
                false,
                false,
            );
            if !self.alt_world_list.is_empty() {
                ctx.batch(
                    &mut pass,
                    prepass,
                    &targets.world,
                    self.pipes.skin_prepass.as_ref(),
                    Some(&targets.world),
                    &self.alt_world_list,
                    false,
                    false,
                );
            }
            if let Some(cutout_prepass) = &self.pipes.cutout_prepass
                && (!self.world_cutout_list.is_empty() || !self.indirect_cutout.is_empty())
            {
                ctx.batch(
                    &mut pass,
                    cutout_prepass,
                    &targets.world,
                    self.pipes.skin_cutout_prepass.as_ref(),
                    Some(&targets.world),
                    &self.world_cutout_list,
                    true,
                    false,
                );
                if let Some(ibuf) = indirect_buf
                    && !self.indirect_cutout.is_empty()
                {
                    ctx.draw_indirect_list(
                        &mut pass,
                        cutout_prepass,
                        None,
                        &targets.world,
                        ibuf,
                        &self.indirect_active,
                        &self.indirect_cutout,
                        true,
                        &[],
                        None,
                        false,
                    );
                }
            }
            if let Some(ibuf) = indirect_buf {
                if !self.indirect_world.is_empty() {
                    ctx.draw_indirect_list(
                        &mut pass,
                        prepass,
                        None,
                        &targets.world,
                        ibuf,
                        &self.indirect_active,
                        &self.indirect_world,
                        false,
                        &[],
                        None,
                        false,
                    );
                }
                if !self.indirect_alt_world.is_empty() {
                    ctx.draw_indirect_list(
                        &mut pass,
                        prepass,
                        None,
                        &targets.world,
                        ibuf,
                        &self.indirect_active,
                        &self.indirect_alt_world,
                        false,
                        &[],
                        None,
                        false,
                    );
                }
            }
            if !self.overlay_list.is_empty() {
                pass.set_viewport(0.0, 0.0, width as f32, height as f32, 0.0, 0.02);
                ctx.batch(
                    &mut pass,
                    prepass,
                    &targets.world,
                    self.pipes.skin_prepass.as_ref(),
                    Some(&targets.world),
                    &self.overlay_list,
                    false,
                    false,
                );
            }
        }
        if !self.sky_list.is_empty()
            && let (Some(cloud_pipe), Some(cloud_view), Some(cloud_group)) = (
                &self.pipes.cloud_pipe,
                &targets.cloud_view,
                &targets.cloud_group,
            )
        {
            screen(encoder, cloud_pipe, cloud_view, cloud_group);
        }
        {
            let color_attachments = [
                color_att(&targets.color),
                targets.gbuf.as_ref().and_then(gbuf_att),
            ];
            let att_slice = if targets.gbuf.is_some() {
                &color_attachments[..2]
            } else {
                &color_attachments[..1]
            };
            let z_store = if self.shaders.temporal {
                gpu::StoreOp::Store
            } else {
                gpu::StoreOp::Discard
            };
            let z_att = if has_prepass {
                load_depth_with(&targets.z, z_store)
            } else {
                depth_att(&targets.z, z_store)
            };
            let tier_code = (frame.scene[19] >> 12) & 3;
            let tier_idx = match tier_code {
                1 => 0,
                2 => 1,
                3 => 2,
                _ => 3,
            };
            let tier_pipes = self.pipes.tier_pipelines(device, tier_idx);
            let tp = tier_pipes.as_deref();
            let solid_pipe = tp
                .and_then(|t| t.solid.as_ref())
                .unwrap_or(&self.pipes.solid);
            let solid_lean_pipe = tp
                .and_then(|t| t.solid_lean.as_ref())
                .or(self.pipes.solid_lean.as_ref());
            let skin_solid_pipe = tp
                .and_then(|t| t.skin_solid.as_ref())
                .or(self.pipes.skin_solid.as_ref());
            let alt_solid_pipe = tp
                .and_then(|t| t.alt_solid.as_ref())
                .or(self.pipes.alt_solid.as_ref());
            let alt_solid_lean_pipe = tp
                .and_then(|t| t.alt_solid_lean.as_ref())
                .or(self.pipes.alt_solid_lean.as_ref());
            let solid_cutout_pipe = tp
                .and_then(|t| t.solid_cutout.as_ref())
                .or(self.pipes.solid_cutout.as_ref());
            let solid_cutout_lean_pipe = tp
                .and_then(|t| t.solid_cutout_lean.as_ref())
                .or(self.pipes.solid_cutout_lean.as_ref());
            let skin_solid_cutout_pipe = tp
                .and_then(|t| t.skin_solid_cutout.as_ref())
                .or(self.pipes.skin_solid_cutout.as_ref());
            let mist_pipe = tp
                .and_then(|t| t.mist.as_ref())
                .unwrap_or(&self.pipes.mist);
            let mist_lean_pipe = tp
                .and_then(|t| t.mist_lean.as_ref())
                .or(self.pipes.mist_lean.as_ref());
            let tier_mats = tp.map(|t| t.materials.as_slice());
            let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                label: Some("Studio world"),
                color_attachments: att_slice,
                depth_stencil_attachment: Some(z_att),
                ..Default::default()
            });
            pass.set_viewport(0.0, 0.0, width as f32, height as f32, 0.02, 1.0);
            if has_prepass
                && (!self.world_cutout_list.is_empty() || !self.indirect_cutout.is_empty())
                && (solid_cutout_pipe.is_some() || !self.pipes.materials.is_empty())
            {
                ctx.batch_materials(
                    &mut pass,
                    solid_cutout_pipe.unwrap_or(solid_pipe),
                    solid_cutout_lean_pipe,
                    &targets.world,
                    skin_solid_cutout_pipe.or(skin_solid_pipe),
                    Some(&targets.world),
                    &self.world_cutout_list,
                    true,
                    false,
                    &self.pipes.materials,
                    tier_mats,
                );
                if let Some(ibuf) = indirect_buf
                    && !self.indirect_cutout.is_empty()
                {
                    ctx.draw_indirect_list(
                        &mut pass,
                        solid_cutout_pipe.unwrap_or(solid_pipe),
                        solid_cutout_lean_pipe,
                        &targets.world,
                        ibuf,
                        &self.indirect_active,
                        &self.indirect_cutout,
                        true,
                        &self.pipes.materials,
                        tier_mats,
                        false,
                    );
                }
            }
            ctx.batch_materials(
                &mut pass,
                solid_pipe,
                solid_lean_pipe,
                &targets.world,
                skin_solid_pipe,
                Some(&targets.world),
                &self.world_list,
                true,
                false,
                &self.pipes.materials,
                tier_mats,
            );
            if let Some(ibuf) = indirect_buf
                && !self.indirect_world.is_empty()
            {
                ctx.draw_indirect_list(
                    &mut pass,
                    solid_pipe,
                    solid_lean_pipe,
                    &targets.world,
                    ibuf,
                    &self.indirect_active,
                    &self.indirect_world,
                    true,
                    &self.pipes.materials,
                    tier_mats,
                    false,
                );
            }
            if let Some(alt_solid) = alt_solid_pipe
                && (!self.alt_world_list.is_empty() || !self.indirect_alt_world.is_empty())
            {
                ctx.batch_lean(
                    &mut pass,
                    alt_solid,
                    alt_solid_lean_pipe,
                    &targets.world,
                    self.pipes.skin_alt_solid.as_ref(),
                    Some(&targets.world),
                    &self.alt_world_list,
                    true,
                    false,
                );
                if let Some(ibuf) = indirect_buf
                    && !self.indirect_alt_world.is_empty()
                {
                    ctx.draw_indirect_list(
                        &mut pass,
                        alt_solid,
                        alt_solid_lean_pipe,
                        &targets.world,
                        ibuf,
                        &self.indirect_active,
                        &self.indirect_alt_world,
                        true,
                        &self.pipes.materials,
                        tier_mats,
                        false,
                    );
                }
            }
            if !has_prepass
                && (!self.world_cutout_list.is_empty() || !self.indirect_cutout.is_empty())
                && (solid_cutout_pipe.is_some() || !self.pipes.materials.is_empty())
            {
                ctx.batch_materials(
                    &mut pass,
                    solid_cutout_pipe.unwrap_or(solid_pipe),
                    solid_cutout_lean_pipe,
                    &targets.world,
                    skin_solid_cutout_pipe.or(skin_solid_pipe),
                    Some(&targets.world),
                    &self.world_cutout_list,
                    true,
                    false,
                    &self.pipes.materials,
                    tier_mats,
                );
                if let Some(ibuf) = indirect_buf
                    && !self.indirect_cutout.is_empty()
                {
                    ctx.draw_indirect_list(
                        &mut pass,
                        solid_cutout_pipe.unwrap_or(solid_pipe),
                        solid_cutout_lean_pipe,
                        &targets.world,
                        ibuf,
                        &self.indirect_active,
                        &self.indirect_cutout,
                        true,
                        &self.pipes.materials,
                        tier_mats,
                        false,
                    );
                }
            }
            if let Some(field) = &self.pipes.field {
                ctx.batch(
                    &mut pass,
                    field,
                    &targets.world,
                    None,
                    None,
                    &self.field_list,
                    true,
                    true,
                );
            }
            ctx.batch_lean(
                &mut pass,
                &self.pipes.sky_pipe,
                self.pipes.sky_lean.as_ref(),
                &targets.world,
                None,
                None,
                &self.sky_list,
                true,
                false,
            );
            ctx.batch_materials(
                &mut pass,
                mist_pipe,
                mist_lean_pipe,
                &targets.world,
                self.pipes.skin_mist.as_ref(),
                Some(&targets.world),
                &self.mist_list,
                true,
                false,
                &self.pipes.materials,
                tier_mats,
            );
            if let Some(ibuf) = indirect_buf
                && !self.indirect_mist.is_empty()
            {
                ctx.draw_indirect_list(
                    &mut pass,
                    mist_pipe,
                    mist_lean_pipe,
                    &targets.world,
                    ibuf,
                    &self.indirect_active,
                    &self.indirect_mist,
                    true,
                    &self.pipes.materials,
                    tier_mats,
                    false,
                );
            }
            if !self.overlay_list.is_empty() {
                pass.set_viewport(0.0, 0.0, width as f32, height as f32, 0.0, 0.02);
                ctx.batch_materials(
                    &mut pass,
                    solid_pipe,
                    solid_lean_pipe,
                    &targets.world,
                    skin_solid_pipe,
                    Some(&targets.world),
                    &self.overlay_list,
                    true,
                    false,
                    &self.pipes.materials,
                    tier_mats,
                );
            }
        }
        if let (Some(rad_mip0), Some(rad_group)) = (&targets.radiance_mip0, &targets.radiance_group)
        {
            screen(encoder, &self.pipes.tent_light, rad_mip0, rad_group);
            for (view, grp) in &targets.radiance_steps {
                screen(encoder, &self.pipes.tent_light, view, grp);
            }
        }
        let cur = if let (Some(resolve_pipe), Some(hist), Some(resolve_groups)) =
            (&self.pipes.resolve, &targets.hist, &targets.resolve_groups)
        {
            let idx = self.hist_idx;
            if let (Some(gi_pipe), Some(gi_view), Some(gi_groups)) =
                (&self.pipes.gi_pipe, &targets.gi_view, &targets.gi_groups)
            {
                screen(encoder, gi_pipe, gi_view, &gi_groups[idx]);
            }
            screen(encoder, resolve_pipe, &hist[idx], &resolve_groups[idx]);
            self.hist_idx = idx ^ 1;
            idx
        } else {
            0
        };
        screen(
            encoder,
            &self.pipes.bright,
            &targets.glow,
            &targets.light_groups[cur],
        );
        for (view, grp) in &targets.blur_steps {
            screen(encoder, &self.pipes.tent_light, view, grp);
        }
        Some((&self.pipes.lens, &targets.final_groups[cur]))
    }
}

fn open_pipeline_cache(
    device: &gpu::Device,
    adapter_info: &gpu::AdapterInfo,
    cache_dir: Option<&Path>,
) -> (Option<gpu::PipelineCache>, Option<PathBuf>, usize) {
    if !device.features().contains(gpu::Features::PIPELINE_CACHE) {
        return (None, None, 0);
    }
    let path = cache_dir
        .zip(gpu::util::pipeline_cache_key(adapter_info))
        .map(|(dir, key)| dir.join(key));
    let data = path.as_ref().and_then(|p| {
        let meta = std::fs::metadata(p).ok()?;
        if meta.len() > MAX_PIPELINE_CACHE_BYTES {
            let _ = std::fs::remove_file(p);
            return None;
        }
        std::fs::read(p).ok()
    });
    let initial_len = data.as_ref().map_or(0, Vec::len);
    // SAFETY: `fallback: true` instructs wgpu/Vulkan to validate driver UUID/headers and
    // safely discard stale or corrupt cache blobs, and `path` lives in the app's private cache.
    let cache = unsafe {
        device.create_pipeline_cache(&gpu::PipelineCacheDescriptor {
            label: Some("Studio pipeline cache"),
            data: data.as_deref(),
            fallback: true,
        })
    };
    (Some(cache), path, initial_len)
}

fn persist_pipeline_cache(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let Some(dir) = path.parent() else {
        return Ok(());
    };
    std::fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tmp
            .as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600));
    }
    tmp.write_all(data)?;
    #[cfg(windows)]
    {
        let mut temp_path = tmp.into_temp_path();
        const ERROR_ACCESS_DENIED: i32 = 5;
        const ERROR_SHARING_VIOLATION: i32 = 32;
        for attempt in 0..6 {
            match temp_path.persist(path) {
                Ok(()) => return Ok(()),
                Err(err)
                    if attempt < 5
                        && matches!(
                            err.error.raw_os_error(),
                            Some(ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION)
                        ) =>
                {
                    temp_path = err.path;
                    std::thread::sleep(std::time::Duration::from_millis(5 * (attempt + 1)));
                }
                Err(err) => return Err(err.error),
            }
        }
        unreachable!()
    }
    #[cfg(not(windows))]
    {
        let temp_path = tmp.into_temp_path();
        temp_path.persist(path).map_err(|e| e.error)?;
        Ok(())
    }
}

fn studio_skip_path(
    cache_dir: Option<&Path>,
    adapter_info: &gpu::AdapterInfo,
    shaders: &GameShaders,
) -> Option<PathBuf> {
    use sha2::{Digest, Sha256};
    let dir = cache_dir?;
    let mut h = Sha256::new();
    h.update(b"iris-studio-skip-v1");
    h.update(adapter_info.name.as_bytes());
    h.update(adapter_info.vendor.to_le_bytes());
    h.update(adapter_info.device.to_le_bytes());
    h.update(adapter_info.driver.as_bytes());
    h.update(adapter_info.driver_info.as_bytes());
    h.update((shaders.world.len() as u64).to_le_bytes());
    h.update(shaders.world.as_bytes());
    h.update((shaders.lens.len() as u64).to_le_bytes());
    h.update(shaders.lens.as_bytes());
    if let Some(sky) = &shaders.sky_wgsl {
        h.update((sky.len() as u64).to_le_bytes());
        h.update(sky.as_bytes());
    }
    if let Some(cp) = &shaders.cutout_prepass_wgsl {
        h.update((cp.len() as u64).to_le_bytes());
        h.update(cp.as_bytes());
    }
    for m in &shaders.materials {
        h.update(m.name.as_bytes());
        if let Some(src) = &m.wgsl {
            h.update((src.len() as u64).to_le_bytes());
            h.update(src.as_bytes());
        }
    }
    let key = hex::encode(&h.finalize()[..16]);
    Some(dir.join(format!("studio-skip-{key}.flag")))
}
