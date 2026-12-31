//! Pipeline builders, bind-group layouts, and render-target pyramids for native Studio.
use super::super::DEPTH;
use crate::runtime::lighting::{GameShaders, MaterialStage};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use wgpu as gpu;

pub(super) const HDR: gpu::TextureFormat = gpu::TextureFormat::Rgba16Float;
pub(super) const GBUF: gpu::TextureFormat = gpu::TextureFormat::Rgba8Unorm;

const STATIC_VBUF: [gpu::VertexBufferLayout<'static>; 1] = [gpu::VertexBufferLayout {
    array_stride: 36,
    step_mode: gpu::VertexStepMode::Vertex,
    attributes: &gpu::vertex_attr_array![
        0 => Float32x3,
        1 => Float32x3,
        2 => Float32x2,
        3 => Unorm8x4
    ],
}];

const SKIN_VBUF: [gpu::VertexBufferLayout<'static>; 1] = [gpu::VertexBufferLayout {
    array_stride: 44,
    step_mode: gpu::VertexStepMode::Vertex,
    attributes: &gpu::vertex_attr_array![
        0 => Float32x3,
        1 => Float32x3,
        2 => Float32x2,
        3 => Unorm8x4,
        4 => Uint8x4,
        5 => Unorm8x4
    ],
}];

const TANGENT_VBUF: [gpu::VertexBufferLayout<'static>; 1] = [gpu::VertexBufferLayout {
    array_stride: 52,
    step_mode: gpu::VertexStepMode::Vertex,
    attributes: &gpu::vertex_attr_array![
        0 => Float32x3,
        1 => Float32x3,
        2 => Float32x2,
        3 => Unorm8x4,
        4 => Float32x4
    ],
}];

const SKIN_TANGENT_VBUF: [gpu::VertexBufferLayout<'static>; 1] = [gpu::VertexBufferLayout {
    array_stride: 60,
    step_mode: gpu::VertexStepMode::Vertex,
    attributes: &gpu::vertex_attr_array![
        0 => Float32x3,
        1 => Float32x3,
        2 => Float32x2,
        3 => Unorm8x4,
        4 => Uint8x4,
        5 => Unorm8x4,
        6 => Float32x4
    ],
}];

pub(super) struct MaterialPipelinePair {
    pub base: gpu::RenderPipeline,
    pub skin: Option<gpu::RenderPipeline>,
    pub tangent: bool,
}

struct TierMaterialSpec {
    module: Option<gpu::ShaderModule>,
    stage: MaterialStage,
    vertex: String,
    skin_vertex: Option<String>,
    fragment: String,
    lean: bool,
    tangent: bool,
}

fn depth_state(write: bool, constant: i32, slope: f32) -> gpu::DepthStencilState {
    gpu::DepthStencilState {
        format: DEPTH,
        depth_write_enabled: write,
        depth_compare: gpu::CompareFunction::LessEqual,
        stencil: Default::default(),
        bias: gpu::DepthBiasState {
            constant,
            slope_scale: slope,
            clamp: 0.0,
        },
    }
}

pub(super) struct Targets {
    pub w: u32,
    pub h: u32,
    pub _textures: Vec<gpu::Texture>,
    pub color: gpu::TextureView,
    pub gbuf: Option<gpu::TextureView>,
    pub z: gpu::TextureView,
    pub mirror: gpu::TextureView,
    pub mirror_full: gpu::TextureView,
    pub mirror_z: gpu::TextureView,
    pub glow: gpu::TextureView,
    pub radiance_mip0: Option<gpu::TextureView>,
    pub cloud_view: Option<gpu::TextureView>,
    pub cloud_group: Option<gpu::BindGroup>,
    pub gi_view: Option<gpu::TextureView>,
    pub hist: Option<[gpu::TextureView; 2]>,
    pub refl_steps: Vec<(gpu::TextureView, gpu::BindGroup)>,
    pub blur_steps: Vec<(gpu::TextureView, gpu::BindGroup)>,
    pub radiance_steps: Vec<(gpu::TextureView, gpu::BindGroup)>,
    pub light_groups: [gpu::BindGroup; 2],
    pub radiance_group: Option<gpu::BindGroup>,
    pub gi_groups: Option<[gpu::BindGroup; 2]>,
    pub resolve_groups: Option<[gpu::BindGroup; 2]>,
    pub final_groups: [gpu::BindGroup; 2],
    pub world: gpu::BindGroup,
    pub reflected: gpu::BindGroup,
}

pub(super) struct TierPipelines {
    pub solid: Option<gpu::RenderPipeline>,
    pub solid_lean: Option<gpu::RenderPipeline>,
    pub alt_solid: Option<gpu::RenderPipeline>,
    pub alt_solid_lean: Option<gpu::RenderPipeline>,
    pub solid_cutout: Option<gpu::RenderPipeline>,
    pub solid_cutout_lean: Option<gpu::RenderPipeline>,
    pub mist: Option<gpu::RenderPipeline>,
    pub mist_lean: Option<gpu::RenderPipeline>,
    pub skin_solid: Option<gpu::RenderPipeline>,
    pub skin_solid_cutout: Option<gpu::RenderPipeline>,
    pub materials: Vec<Option<MaterialPipelinePair>>,
}

struct TierBuilder {
    module: gpu::ShaderModule,
    world_layout: gpu::PipelineLayout,
    solid_entry: &'static str,
    tier_variants: bool,
    gbuffer: bool,
    split_solid: bool,
    cutout_solid: bool,
    lean_variants: bool,
    skinning: bool,
    use_prepass: bool,
    use_cutout_prepass: bool,
    materials: Vec<Option<TierMaterialSpec>>,
    device_lost: Arc<AtomicBool>,
    shader_lock: Arc<Mutex<()>>,
}

impl TierBuilder {
    fn build(&self, device: &gpu::Device, tier: u32) -> Option<TierPipelines> {
        let _guard = self.shader_lock.lock().unwrap_or_else(|e| e.into_inner());
        if self.device_lost.load(Ordering::Acquire) {
            return None;
        }
        device.push_error_scope(gpu::ErrorFilter::Internal);
        device.push_error_scope(gpu::ErrorFilter::OutOfMemory);
        device.push_error_scope(gpu::ErrorFilter::Validation);
        let built = self.build_inner(device, tier);
        let val_err = pollster::block_on(device.pop_error_scope());
        let oom_err = pollster::block_on(device.pop_error_scope());
        let int_err = pollster::block_on(device.pop_error_scope());
        if val_err.or(oom_err).or(int_err).is_some() || self.device_lost.load(Ordering::Acquire) {
            return None;
        }
        Some(built)
    }

    fn build_inner(&self, device: &gpu::Device, tier: u32) -> TierPipelines {
        let solid_depth = || {
            if self.use_prepass {
                depth_state(false, 0, 0.0)
            } else {
                depth_state(true, 0, 0.0)
            }
        };
        let cutout_depth = || {
            if self.use_cutout_prepass {
                depth_state(false, 0, 0.0)
            } else {
                depth_state(true, 0, 0.0)
            }
        };
        let hdr_only = [Some(gpu::ColorTargetState {
            format: HDR,
            blend: None,
            write_mask: gpu::ColorWrites::ALL,
        })];
        let hdr_gbuf = [
            hdr_only[0].clone(),
            Some(gpu::ColorTargetState {
                format: GBUF,
                blend: None,
                write_mask: gpu::ColorWrites::ALL,
            }),
        ];
        let solid_targets: &[Option<gpu::ColorTargetState>] = if self.gbuffer {
            &hdr_gbuf
        } else {
            &hdr_only
        };
        let mist_hdr = Some(gpu::ColorTargetState {
            format: HDR,
            blend: Some(gpu::BlendState {
                color: gpu::BlendComponent {
                    src_factor: gpu::BlendFactor::SrcAlpha,
                    dst_factor: gpu::BlendFactor::OneMinusSrcAlpha,
                    operation: gpu::BlendOperation::Add,
                },
                alpha: gpu::BlendComponent {
                    src_factor: gpu::BlendFactor::Zero,
                    dst_factor: gpu::BlendFactor::One,
                    operation: gpu::BlendOperation::Add,
                },
            }),
            write_mask: gpu::ColorWrites::ALL,
        });
        let mist_only = [mist_hdr.clone()];
        let mist_gbuf = [
            mist_hdr,
            Some(gpu::ColorTargetState {
                format: GBUF,
                blend: Some(gpu::BlendState {
                    color: gpu::BlendComponent {
                        src_factor: gpu::BlendFactor::SrcAlpha,
                        dst_factor: gpu::BlendFactor::OneMinusSrcAlpha,
                        operation: gpu::BlendOperation::Add,
                    },
                    alpha: gpu::BlendComponent {
                        src_factor: gpu::BlendFactor::One,
                        dst_factor: gpu::BlendFactor::OneMinusSrcAlpha,
                        operation: gpu::BlendOperation::Add,
                    },
                }),
                write_mask: gpu::ColorWrites::ALL,
            }),
        ];
        let mist_targets: &[Option<gpu::ColorTargetState>] = if self.gbuffer {
            &mist_gbuf
        } else {
            &mist_only
        };
        let tier_val = tier as f64;
        let const_full = [("MAX_TIER", tier_val)];
        let const_lean = [("LEAN", 1.0), ("MAX_TIER", tier_val)];
        let make = |label: &'static str,
                    vs: &'static str,
                    buffers: &'static [gpu::VertexBufferLayout<'static>],
                    fs: &'static str,
                    lean: bool,
                    targets: &[Option<gpu::ColorTargetState>],
                    ds: gpu::DepthStencilState| {
            let constants: &[(&str, f64)] = if lean { &const_lean } else { &const_full };
            device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&self.world_layout),
                vertex: gpu::VertexState {
                    module: &self.module,
                    entry_point: Some(vs),
                    compilation_options: Default::default(),
                    buffers,
                },
                fragment: Some(gpu::FragmentState {
                    module: &self.module,
                    entry_point: Some(fs),
                    compilation_options: gpu::PipelineCompilationOptions {
                        constants,
                        ..Default::default()
                    },
                    targets,
                }),
                primitive: Default::default(),
                depth_stencil: Some(ds),
                multisample: Default::default(),
                multiview: None,
                cache: None,
            })
        };
        TierPipelines {
            solid: self.tier_variants.then(|| {
                make("solidTier", "vertex", &STATIC_VBUF, self.solid_entry, false, solid_targets, solid_depth())
            }),
            solid_lean: (self.tier_variants && self.lean_variants).then(|| {
                make("solidLeanTier", "vertex", &STATIC_VBUF, self.solid_entry, true, solid_targets, solid_depth())
            }),
            alt_solid: (self.tier_variants && self.split_solid).then(|| {
                make("altSolidTier", "vertex", &STATIC_VBUF, "altSolidFragment", false, solid_targets, solid_depth())
            }),
            alt_solid_lean: (self.tier_variants && self.split_solid && self.lean_variants).then(|| {
                make("altSolidLeanTier", "vertex", &STATIC_VBUF, "altSolidFragment", true, solid_targets, solid_depth())
            }),
            solid_cutout: (self.tier_variants && self.cutout_solid).then(|| {
                make("solidCutoutTier", "vertex", &STATIC_VBUF, "cutoutSolidFragment", false, solid_targets, cutout_depth())
            }),
            solid_cutout_lean: (self.tier_variants && self.cutout_solid && self.lean_variants).then(|| {
                make("solidCutoutLeanTier", "vertex", &STATIC_VBUF, "cutoutSolidFragment", true, solid_targets, cutout_depth())
            }),
            mist: self.tier_variants.then(|| {
                make("mistTier", "vertex", &STATIC_VBUF, "mistFragment", false, mist_targets, depth_state(false, 0, 0.0))
            }),
            mist_lean: (self.tier_variants && self.lean_variants).then(|| {
                make("mistLeanTier", "vertex", &STATIC_VBUF, "mistFragment", true, mist_targets, depth_state(false, 0, 0.0))
            }),
            skin_solid: (self.tier_variants && self.skinning).then(|| {
                make("skinSolidTier", "skinVertex", &SKIN_VBUF, self.solid_entry, false, solid_targets, solid_depth())
            }),
            skin_solid_cutout: (self.tier_variants && self.skinning && self.cutout_solid).then(|| {
                make("skinSolidCutoutTier", "skinVertex", &SKIN_VBUF, "cutoutSolidFragment", false, solid_targets, cutout_depth())
            }),
            materials: self
                .materials
                .iter()
                .map(|opt| {
                    let m = opt.as_ref()?;
                    let mat_mod = m.module.as_ref().unwrap_or(&self.module);
                    let targets = match m.stage {
                        MaterialStage::Mist => mist_targets,
                        MaterialStage::Solid | MaterialStage::Cutout => solid_targets,
                    };
                    let ds = match m.stage {
                        MaterialStage::Mist => depth_state(false, 0, 0.0),
                        MaterialStage::Cutout => cutout_depth(),
                        MaterialStage::Solid => solid_depth(),
                    };
                    let constants: &[(&str, f64)] = if m.lean { &const_lean } else { &const_full };
                    let vbuf: &[gpu::VertexBufferLayout<'static>] = if m.tangent {
                        &TANGENT_VBUF
                    } else {
                        &STATIC_VBUF
                    };
                    let base = device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
                        label: Some("matTier"),
                        layout: Some(&self.world_layout),
                        vertex: gpu::VertexState {
                            module: mat_mod,
                            entry_point: Some(&m.vertex),
                            compilation_options: Default::default(),
                            buffers: vbuf,
                        },
                        fragment: Some(gpu::FragmentState {
                            module: mat_mod,
                            entry_point: Some(&m.fragment),
                            compilation_options: gpu::PipelineCompilationOptions {
                                constants,
                                ..Default::default()
                            },
                            targets,
                        }),
                        primitive: Default::default(),
                        depth_stencil: Some(ds.clone()),
                        multisample: Default::default(),
                        multiview: None,
                        cache: None,
                    });
                    let skin = (self.skinning)
                        .then(|| m.skin_vertex.as_deref())
                        .flatten()
                        .map(|sv| {
                            let svbuf: &[gpu::VertexBufferLayout<'static>] = if m.tangent {
                                &SKIN_TANGENT_VBUF
                            } else {
                                &SKIN_VBUF
                            };
                            device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
                                label: Some("matSkinTier"),
                                layout: Some(&self.world_layout),
                                vertex: gpu::VertexState {
                                    module: mat_mod,
                                    entry_point: Some(sv),
                                    compilation_options: Default::default(),
                                    buffers: svbuf,
                                },
                                fragment: Some(gpu::FragmentState {
                                    module: mat_mod,
                                    entry_point: Some(&m.fragment),
                                    compilation_options: gpu::PipelineCompilationOptions {
                                        constants,
                                        ..Default::default()
                                    },
                                    targets,
                                }),
                                primitive: Default::default(),
                                depth_stencil: Some(ds),
                                multisample: Default::default(),
                                multiview: None,
                                cache: None,
                            })
                        });
                    Some(MaterialPipelinePair {
                        base,
                        skin,
                        tangent: m.tangent,
                    })
                })
                .collect(),
        }
    }
}

pub(super) struct StudioPipelines {
    pub material_layout: gpu::BindGroupLayout,
    pub shadow_scene_layout: gpu::BindGroupLayout,
    pub skin_shadow_scene_layout: Option<gpu::BindGroupLayout>,
    pub world_scene_layout: gpu::BindGroupLayout,
    pub cloud_layout: Option<gpu::BindGroupLayout>,
    pub gi_layout: Option<gpu::BindGroupLayout>,
    pub resolve_layout: Option<gpu::BindGroupLayout>,
    pub lens_layout: Option<gpu::BindGroupLayout>,
    pub depth: gpu::RenderPipeline,
    pub spot: Option<gpu::RenderPipeline>,
    pub lamp_depth: Vec<gpu::RenderPipeline>,
    pub cutout: Option<gpu::RenderPipeline>,
    pub prepass: Option<gpu::RenderPipeline>,
    pub cutout_prepass: Option<gpu::RenderPipeline>,
    pub solid: gpu::RenderPipeline,
    pub solid_lean: Option<gpu::RenderPipeline>,
    pub alt_solid: Option<gpu::RenderPipeline>,
    pub alt_solid_lean: Option<gpu::RenderPipeline>,
    pub solid_cutout: Option<gpu::RenderPipeline>,
    pub solid_cutout_lean: Option<gpu::RenderPipeline>,
    pub field: Option<gpu::RenderPipeline>,
    pub mirror_solid: Option<gpu::RenderPipeline>,
    pub sky_pipe: gpu::RenderPipeline,
    pub sky_lean: Option<gpu::RenderPipeline>,
    pub mirror_sky_pipe: Option<gpu::RenderPipeline>,
    pub mist: gpu::RenderPipeline,
    pub mist_lean: Option<gpu::RenderPipeline>,
    pub skin_depth: Option<gpu::RenderPipeline>,
    pub skin_spot: Option<gpu::RenderPipeline>,
    pub skin_lamp_depth: Vec<gpu::RenderPipeline>,
    pub skin_cutout: Option<gpu::RenderPipeline>,
    pub skin_prepass: Option<gpu::RenderPipeline>,
    pub skin_cutout_prepass: Option<gpu::RenderPipeline>,
    pub skin_solid: Option<gpu::RenderPipeline>,
    pub skin_alt_solid: Option<gpu::RenderPipeline>,
    pub skin_solid_cutout: Option<gpu::RenderPipeline>,
    pub skin_mirror: Option<gpu::RenderPipeline>,
    pub skin_mist: Option<gpu::RenderPipeline>,
    pub copy_light: gpu::RenderPipeline,
    pub tent_light: gpu::RenderPipeline,
    pub bright: gpu::RenderPipeline,
    pub cloud_pipe: Option<gpu::RenderPipeline>,
    pub gi_pipe: Option<gpu::RenderPipeline>,
    pub resolve: Option<gpu::RenderPipeline>,
    pub lens: gpu::RenderPipeline,
    pub materials: Vec<MaterialPipelinePair>,
    tier_builder: Option<Arc<TierBuilder>>,
    tier_pipes: Arc<Mutex<[Option<Arc<TierPipelines>>; 3]>>,
    tier_started: [AtomicBool; 3],
}

impl StudioPipelines {
    pub(super) fn tier_pipelines(
        &self,
        device: &gpu::Device,
        tier: usize,
    ) -> Option<Arc<TierPipelines>> {
        if tier >= 3 {
            return None;
        }
        if let Some(tp) = &self.tier_pipes.lock().unwrap()[tier] {
            return Some(Arc::clone(tp));
        }
        let builder = self.tier_builder.as_ref()?;
        if !self.tier_started[tier].swap(true, Ordering::AcqRel) {
            let dev = device.clone();
            let b = Arc::clone(builder);
            let cache = Arc::clone(&self.tier_pipes);
            let _ = std::thread::Builder::new()
                .name(format!("studio-tier-{tier}"))
                .spawn(move || {
                    if let Some(built) = b.build(&dev, tier as u32) {
                        cache.lock().unwrap_or_else(|e| e.into_inner())[tier] =
                            Some(Arc::new(built));
                    }
                });
        }
        None
    }
}

pub(super) fn tex2d(
    device: &gpu::Device,
    width: u32,
    height: u32,
    format: gpu::TextureFormat,
    mips: u32,
) -> gpu::Texture {
    device.create_texture(&gpu::TextureDescriptor {
        label: Some("Studio target"),
        size: gpu::Extent3d {
            width: width.max(1),
            height: height.max(1),
            depth_or_array_layers: 1,
        },
        mip_level_count: mips.max(1),
        sample_count: 1,
        dimension: gpu::TextureDimension::D2,
        format,
        usage: gpu::TextureUsages::RENDER_ATTACHMENT
            | gpu::TextureUsages::TEXTURE_BINDING
            | gpu::TextureUsages::COPY_DST,
        view_formats: &[],
    })
}

pub(super) fn color_att(view: &gpu::TextureView) -> Option<gpu::RenderPassColorAttachment<'_>> {
    Some(gpu::RenderPassColorAttachment {
        view,
        resolve_target: None,
        depth_slice: None,
        ops: gpu::Operations {
            load: gpu::LoadOp::Clear(gpu::Color::BLACK),
            store: gpu::StoreOp::Store,
        },
    })
}

pub(super) fn gbuf_att(view: &gpu::TextureView) -> Option<gpu::RenderPassColorAttachment<'_>> {
    Some(gpu::RenderPassColorAttachment {
        view,
        resolve_target: None,
        depth_slice: None,
        ops: gpu::Operations {
            load: gpu::LoadOp::Clear(gpu::Color {
                r: 0.5,
                g: 0.5,
                b: 1.0,
                a: 0.0,
            }),
            store: gpu::StoreOp::Store,
        },
    })
}

pub(super) fn depth_att(
    view: &gpu::TextureView,
    store: gpu::StoreOp,
) -> gpu::RenderPassDepthStencilAttachment<'_> {
    gpu::RenderPassDepthStencilAttachment {
        view,
        depth_ops: Some(gpu::Operations {
            load: gpu::LoadOp::Clear(1.0),
            store,
        }),
        stencil_ops: None,
    }
}

pub(super) fn mip_chain(
    device: &gpu::Device,
    tex: &gpu::Texture,
    pipeline: &gpu::RenderPipeline,
    smooth: &gpu::Sampler,
) -> Vec<(gpu::TextureView, gpu::BindGroup)> {
    let levels = tex.mip_level_count();
    let views: Vec<gpu::TextureView> = (0..levels)
        .map(|mip| {
            tex.create_view(&gpu::TextureViewDescriptor {
                base_mip_level: mip,
                mip_level_count: Some(1),
                ..Default::default()
            })
        })
        .collect();
    let layout = pipeline.get_bind_group_layout(0);
    let mut out = Vec::with_capacity(levels.saturating_sub(1) as usize);
    for i in 1..views.len() {
        let group = device.create_bind_group(&gpu::BindGroupDescriptor {
            label: None,
            layout: &layout,
            entries: &[
                gpu::BindGroupEntry {
                    binding: 0,
                    resource: gpu::BindingResource::TextureView(&views[i - 1]),
                },
                gpu::BindGroupEntry {
                    binding: 1,
                    resource: gpu::BindingResource::Sampler(smooth),
                },
            ],
        });
        out.push((views[i].clone(), group));
    }
    out
}

fn tex_entry(binding: u32, sample_type: gpu::TextureSampleType) -> gpu::BindGroupLayoutEntry {
    gpu::BindGroupLayoutEntry {
        binding,
        visibility: gpu::ShaderStages::FRAGMENT,
        ty: gpu::BindingType::Texture {
            sample_type,
            view_dimension: gpu::TextureViewDimension::D2,
            multisampled: false,
        },
        count: None,
    }
}

fn sampler_entry(binding: u32, ty: gpu::SamplerBindingType) -> gpu::BindGroupLayoutEntry {
    gpu::BindGroupLayoutEntry {
        binding,
        visibility: gpu::ShaderStages::FRAGMENT,
        ty: gpu::BindingType::Sampler(ty),
        count: None,
    }
}

fn buffer_entry(
    binding: u32,
    visibility: gpu::ShaderStages,
    ty: gpu::BufferBindingType,
) -> gpu::BindGroupLayoutEntry {
    gpu::BindGroupLayoutEntry {
        binding,
        visibility,
        ty: gpu::BindingType::Buffer {
            ty,
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        count: None,
    }
}

impl StudioPipelines {
    #[allow(clippy::too_many_arguments)]
    pub fn build(
        device: &gpu::Device,
        device_lost: Arc<AtomicBool>,
        shader_lock: Arc<Mutex<()>>,
        hdr_rgb: gpu::TextureFormat,
        output: gpu::TextureFormat,
        shaders: &GameShaders,
        pipeline_cache: Option<&gpu::PipelineCache>,
        progress: &crate::renderer::ShaderProgress,
    ) -> Option<Self> {
        let module = device.create_shader_module(gpu::ShaderModuleDescriptor {
            label: Some("iris.gpu.v1 world"),
            source: gpu::ShaderSource::Wgsl(shaders.world.as_str().into()),
        });
        let sky_module_opt = shaders.sky_wgsl.as_deref().map(|src| {
            device.create_shader_module(gpu::ShaderModuleDescriptor {
                label: Some("iris.gpu.v1 sky"),
                source: gpu::ShaderSource::Wgsl(src.into()),
            })
        });
        let sky_module = sky_module_opt.as_ref().unwrap_or(&module);
        let prepass_cut_opt = shaders.cutout_prepass_wgsl.as_deref().map(|src| {
            device.create_shader_module(gpu::ShaderModuleDescriptor {
                label: Some("iris.gpu.v1 cutoutPrepass"),
                source: gpu::ShaderSource::Wgsl(src.into()),
            })
        });
        let prepass_cut_module = prepass_cut_opt.as_ref().unwrap_or(&module);
        let post = device.create_shader_module(gpu::ShaderModuleDescriptor {
            label: Some("iris.gpu.v1 lens"),
            source: gpu::ShaderSource::Wgsl(shaders.lens.as_str().into()),
        });

        let float_tex = gpu::TextureSampleType::Float { filterable: true };
        let ro_storage = gpu::BufferBindingType::Storage { read_only: true };

        let mut mat_entries = vec![
            tex_entry(0, float_tex),
            sampler_entry(1, gpu::SamplerBindingType::Filtering),
        ];
        if shaders.aux_texture {
            mat_entries.push(tex_entry(2, float_tex));
        }
        let material_layout = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
            label: Some("Studio material"),
            entries: &mat_entries,
        });
        let scene_entries = [
            buffer_entry(
                0,
                gpu::ShaderStages::VERTEX_FRAGMENT,
                gpu::BufferBindingType::Uniform,
            ),
            buffer_entry(1, gpu::ShaderStages::VERTEX, ro_storage),
        ];
        let palette_entry = buffer_entry(7, gpu::ShaderStages::VERTEX, ro_storage);
        let lights_entry = buffer_entry(8, gpu::ShaderStages::VERTEX_FRAGMENT, ro_storage);
        let mut shadow_entries = vec![scene_entries[0], scene_entries[1]];
        if shaders.lights {
            shadow_entries.push(lights_entry);
        }
        let shadow_scene_layout =
            device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
                label: Some("Studio shadow scene"),
                entries: &shadow_entries,
            });
        let skin_shadow_scene_layout = shaders.skinning.then(|| {
            let mut entries = shadow_entries.clone();
            entries.push(palette_entry);
            device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
                label: Some("Studio skin shadow scene"),
                entries: &entries,
            })
        });
        let mut world_entries = vec![
            scene_entries[0],
            scene_entries[1],
            tex_entry(2, gpu::TextureSampleType::Depth),
            sampler_entry(3, gpu::SamplerBindingType::Comparison),
            tex_entry(4, float_tex),
            tex_entry(5, gpu::TextureSampleType::Depth),
            sampler_entry(6, gpu::SamplerBindingType::Filtering),
        ];
        if shaders.skinning {
            world_entries.push(palette_entry);
        }
        if shaders.lights {
            world_entries.push(lights_entry);
        }
        // Only games that ask for either pass, and so mark their position `@invariant`, get the prepass.
        let use_prepass = shaders.cutout_solid && (shaders.cutout_prepass || shaders.split_solid);
        let use_cutout_prepass = use_prepass && shaders.cutout_prepass;
        let use_cloud_half = shaders.cloud_half && shaders.temporal && use_prepass;
        if shaders.lamp_shadow {
            world_entries.push(tex_entry(9, gpu::TextureSampleType::Depth));
        }
        if use_cloud_half {
            world_entries.push(tex_entry(10, float_tex));
        }
        let world_scene_layout = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
            label: Some("Studio world scene"),
            entries: &world_entries,
        });

        let pipe_layout = |layouts: &[&gpu::BindGroupLayout]| {
            device.create_pipeline_layout(&gpu::PipelineLayoutDescriptor {
                label: None,
                bind_group_layouts: layouts,
                push_constant_ranges: &[],
            })
        };
        let shadow_layout = pipe_layout(&[&shadow_scene_layout]);
        let cutout_layout = pipe_layout(&[&shadow_scene_layout, &material_layout]);
        let prepass_layout = pipe_layout(&[&world_scene_layout]);
        let world_layout = pipe_layout(&[&world_scene_layout, &material_layout]);
        let (cloud_layout, cloud_pipe_layout) = if use_cloud_half {
            let cl = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
                label: Some("Studio clouds"),
                entries: &[
                    buffer_entry(
                        0,
                        gpu::ShaderStages::VERTEX_FRAGMENT,
                        gpu::BufferBindingType::Uniform,
                    ),
                    buffer_entry(
                        11,
                        gpu::ShaderStages::FRAGMENT,
                        gpu::BufferBindingType::Uniform,
                    ),
                    tex_entry(12, gpu::TextureSampleType::Depth),
                ],
            });
            let cpl = pipe_layout(&[&cl]);
            (Some(cl), Some(cpl))
        } else {
            (None, None)
        };
        let solid_depth = || gpu::DepthStencilState {
            format: DEPTH,
            depth_write_enabled: !use_prepass,
            depth_compare: gpu::CompareFunction::LessEqual,
            stencil: Default::default(),
            bias: gpu::DepthBiasState::default(),
        };
        // Some drivers round the same position differently from pipeline to pipeline, `@invariant` or not, and a test
        // for equal depth then leaves black holes. So the prepass lies a hair behind what is shaded afterwards.
        let prepass_depth = || depth_state(true, 4, 0.1);
        let cutout_depth = || {
            if use_cutout_prepass {
                solid_depth()
            } else {
                depth_state(true, 0, 0.0)
            }
        };
        let solid_entry = if shaders.split_solid {
            "solidFragment"
        } else {
            "fragment"
        };
        let hdr_target_only = [Some(gpu::ColorTargetState {
            format: HDR,
            blend: None,
            write_mask: gpu::ColorWrites::ALL,
        })];
        let hdr_gbuf_targets = [
            hdr_target_only[0].clone(),
            Some(gpu::ColorTargetState {
                format: GBUF,
                blend: None,
                write_mask: gpu::ColorWrites::ALL,
            }),
        ];
        let solid_targets: &[Option<gpu::ColorTargetState>] = if shaders.gbuffer {
            &hdr_gbuf_targets
        } else {
            &hdr_target_only
        };
        let hdr_rgb_target = [Some(gpu::ColorTargetState {
            format: hdr_rgb,
            blend: None,
            write_mask: gpu::ColorWrites::ALL,
        })];
        let mist_hdr = Some(gpu::ColorTargetState {
            format: HDR,
            blend: Some(gpu::BlendState {
                color: gpu::BlendComponent {
                    src_factor: gpu::BlendFactor::SrcAlpha,
                    dst_factor: gpu::BlendFactor::OneMinusSrcAlpha,
                    operation: gpu::BlendOperation::Add,
                },
                alpha: gpu::BlendComponent {
                    src_factor: gpu::BlendFactor::Zero,
                    dst_factor: gpu::BlendFactor::One,
                    operation: gpu::BlendOperation::Add,
                },
            }),
            write_mask: gpu::ColorWrites::ALL,
        });
        let mist_target_only = [mist_hdr.clone()];
        let mist_gbuf_targets = [
            mist_hdr,
            Some(gpu::ColorTargetState {
                format: GBUF,
                blend: Some(gpu::BlendState {
                    color: gpu::BlendComponent {
                        src_factor: gpu::BlendFactor::SrcAlpha,
                        dst_factor: gpu::BlendFactor::OneMinusSrcAlpha,
                        operation: gpu::BlendOperation::Add,
                    },
                    alpha: gpu::BlendComponent {
                        src_factor: gpu::BlendFactor::One,
                        dst_factor: gpu::BlendFactor::OneMinusSrcAlpha,
                        operation: gpu::BlendOperation::Add,
                    },
                }),
                write_mask: gpu::ColorWrites::ALL,
            }),
        ];
        let mist_targets: &[Option<gpu::ColorTargetState>] = if shaders.gbuffer {
            &mist_gbuf_targets
        } else {
            &mist_target_only
        };

        let skin_layouts = skin_shadow_scene_layout.as_ref().map(|skin_sl| {
            (
                pipe_layout(&[skin_sl]),
                pipe_layout(&[skin_sl, &material_layout]),
            )
        });
        let (gi_layout, gi_pipe_layout, resolve_layout, resolve_pipe_layout) = if shaders.temporal {
            let mut entries = vec![
                tex_entry(0, float_tex),
                sampler_entry(1, gpu::SamplerBindingType::Filtering),
            ];
            if shaders.post_scene {
                entries.push(buffer_entry(
                    3,
                    gpu::ShaderStages::FRAGMENT,
                    gpu::BufferBindingType::Uniform,
                ));
            }
            if shaders.gbuffer {
                entries.push(tex_entry(4, float_tex));
                entries.push(tex_entry(5, float_tex));
            }
            entries.push(tex_entry(6, float_tex));
            entries.push(tex_entry(7, gpu::TextureSampleType::Depth));
            entries.push(buffer_entry(
                8,
                gpu::ShaderStages::FRAGMENT,
                gpu::BufferBindingType::Uniform,
            ));
            let (gl, gpl) = if shaders.gi_half {
                let gl = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
                    label: Some("Studio gi"),
                    entries: &entries,
                });
                let gpl = pipe_layout(&[&gl]);
                entries.push(tex_entry(9, float_tex));
                (Some(gl), Some(gpl))
            } else {
                (None, None)
            };
            let layout = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
                label: Some("Studio resolve"),
                entries: &entries,
            });
            let p_layout = pipe_layout(&[&layout]);
            (gl, gpl, Some(layout), Some(p_layout))
        } else {
            (None, None, None, None)
        };
        let (lens_layout, lens_pipe_layout) = if shaders.post_scene || shaders.gbuffer {
            let mut lens_entries = vec![
                tex_entry(0, float_tex),
                sampler_entry(1, gpu::SamplerBindingType::Filtering),
                tex_entry(2, float_tex),
            ];
            if shaders.post_scene {
                lens_entries.push(buffer_entry(
                    3,
                    gpu::ShaderStages::FRAGMENT,
                    gpu::BufferBindingType::Uniform,
                ));
            }
            if shaders.gbuffer {
                lens_entries.push(tex_entry(4, float_tex));
                lens_entries.push(tex_entry(5, float_tex));
            }
            let layout = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
                label: Some("Studio lens"),
                entries: &lens_entries,
            });
            let p_layout = pipe_layout(&[&layout]);
            (Some(layout), Some(p_layout))
        } else {
            (None, None)
        };

        let make_mod_const = |m: &gpu::ShaderModule,
                              label: &'static str,
                              layout: &gpu::PipelineLayout,
                              vs: &'static str,
                              buffers: &'static [gpu::VertexBufferLayout<'static>],
                              fs: Option<&'static str>,
                              fs_constants: &'static [(&'static str, f64)],
                              targets: &[Option<gpu::ColorTargetState>],
                              ds: gpu::DepthStencilState| {
            device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(layout),
                vertex: gpu::VertexState {
                    module: m,
                    entry_point: Some(vs),
                    compilation_options: Default::default(),
                    buffers,
                },
                fragment: fs.map(|entry| gpu::FragmentState {
                    module: m,
                    entry_point: Some(entry),
                    compilation_options: gpu::PipelineCompilationOptions {
                        constants: fs_constants,
                        ..Default::default()
                    },
                    targets,
                }),
                primitive: Default::default(),
                depth_stencil: Some(ds),
                multisample: Default::default(),
                multiview: None,
                cache: pipeline_cache,
            })
        };
        let make_world_const = |label: &'static str,
                                layout: &gpu::PipelineLayout,
                                vs: &'static str,
                                buffers: &'static [gpu::VertexBufferLayout<'static>],
                                fs: Option<&'static str>,
                                fs_constants: &'static [(&'static str, f64)],
                                targets: &[Option<gpu::ColorTargetState>],
                                ds: gpu::DepthStencilState| {
            make_mod_const(&module, label, layout, vs, buffers, fs, fs_constants, targets, ds)
        };
        let make_world = |label: &'static str,
                          layout: &gpu::PipelineLayout,
                          vs: &'static str,
                          buffers: &'static [gpu::VertexBufferLayout<'static>],
                          fs: Option<&'static str>,
                          targets: &[Option<gpu::ColorTargetState>],
                          ds: gpu::DepthStencilState| {
            make_world_const(label, layout, vs, buffers, fs, &[], targets, ds)
        };
        let make_post =
            |entry: &'static str, fmt: gpu::TextureFormat, layout: Option<&gpu::PipelineLayout>| {
                device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
                    label: Some(entry),
                    layout,
                    vertex: gpu::VertexState {
                        module: &post,
                        entry_point: Some("screen"),
                        compilation_options: Default::default(),
                        buffers: &[],
                    },
                    fragment: Some(gpu::FragmentState {
                        module: &post,
                        entry_point: Some(entry),
                        compilation_options: Default::default(),
                        targets: &[Some(gpu::ColorTargetState {
                            format: fmt,
                            blend: None,
                            write_mask: gpu::ColorWrites::ALL,
                        })],
                    }),
                    primitive: Default::default(),
                    depth_stencil: None,
                    multisample: Default::default(),
                    multiview: None,
                    cache: pipeline_cache,
                })
            };

        // Build the full job list (base + per-surface material pipelines) up front so
        // `ShaderProgress` reports every compiled pipeline from `0/N` through `N/N` with no
        // uncounted serial work after 100%, and so heavy material shaders compile in parallel.
        const LAMP_ENTRIES: [&str; 4] = ["lampShadow", "lampShadow1", "lampShadow2", "lampShadow3"];
        const SKIN_LAMP_ENTRIES: [&str; 4] = [
            "skinLampShadow",
            "skinLampShadow1",
            "skinLampShadow2",
            "skinLampShadow3",
        ];
        const N_SLOTS: usize = 43;
        const LEAN_CONST: [(&str, f64); 1] = [("LEAN", 1.0)];
        type BuiltMaterial = (MaterialPipelinePair, Option<TierMaterialSpec>);
        type CoreJobFn<'a> = Box<dyn FnOnce() -> gpu::RenderPipeline + Send + 'a>;
        type MatJobFn<'a> =
            Box<dyn FnOnce(&crate::renderer::ShaderProgress) -> Option<BuiltMaterial> + Send + 'a>;
        enum CompileJob<'a> {
            Core(usize, CoreJobFn<'a>),
            Material(usize, MatJobFn<'a>),
        }
        let has_skin = skin_layouts.is_some();
        let has_tier_variants =
            shaders.tier_variants || shaders.materials.iter().any(|m| m.tier_variants);
        let mut jobs: Vec<CompileJob<'_>> =
            Vec::with_capacity(N_SLOTS + shaders.materials.len());
        let mut core_count = 0usize;
        macro_rules! push_core {
            ($slot:expr, $f:expr $(,)?) => {{
                core_count += 1;
                jobs.push(CompileJob::Core($slot, $f));
            }};
        }
        // Schedule heaviest per-surface material shaders first (LPT) so cold Vulkan/Metal/DX12
        // compilation saturates all worker threads instead of stalling on a serial tail.
        let mut mat_order: Vec<usize> = (0..shaders.materials.len()).collect();
        mat_order.sort_by(|&a, &b| {
            let weight = |idx: usize| {
                let m = &shaders.materials[idx];
                let bytes = m.wgsl.as_deref().map_or(shaders.world.len(), str::len);
                let pipes = 1 + usize::from(has_skin && m.skin_vertex.is_some());
                bytes.saturating_mul(pipes)
            };
            weight(b).cmp(&weight(a))
        });
        let module_ref = &module;
        let world_layout_ref = &world_layout;
        let mut mat_pipe_count = 0usize;
        for mat_idx in mat_order {
            let m = &shaders.materials[mat_idx];
            let has_mat_skin = has_skin && m.skin_vertex.is_some();
            mat_pipe_count += 1 + usize::from(has_mat_skin);
            let mat_targets = match m.stage {
                MaterialStage::Mist => mist_targets,
                MaterialStage::Solid | MaterialStage::Cutout => solid_targets,
            };
            let mat_ds = match m.stage {
                MaterialStage::Mist => depth_state(false, 0, 0.0),
                MaterialStage::Cutout => cutout_depth(),
                MaterialStage::Solid => solid_depth(),
            };
            let mat_consts: &[(&str, f64)] = if m.lean { &LEAN_CONST } else { &[] };
            let vbuf: &[gpu::VertexBufferLayout<'static>] = if m.tangent {
                &TANGENT_VBUF
            } else {
                &STATIC_VBUF
            };
            let vs = m.vertex.as_deref().unwrap_or("vertex");
            let mat_device_lost = Arc::clone(&device_lost);
            jobs.push(CompileJob::Material(
                mat_idx,
                Box::new(move |progress| {
                    let mat_mod_opt = m.wgsl.as_deref().map(|src| {
                        device.create_shader_module(gpu::ShaderModuleDescriptor {
                            label: Some(&m.name),
                            source: gpu::ShaderSource::Wgsl(src.into()),
                        })
                    });
                    if mat_device_lost.load(Ordering::Acquire)
                        || progress.cancelled.load(Ordering::Acquire)
                    {
                        return None;
                    }
                    let mat_mod = mat_mod_opt.as_ref().unwrap_or(module_ref);
                    let base = device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
                        label: Some(&m.name),
                        layout: Some(world_layout_ref),
                        vertex: gpu::VertexState {
                            module: mat_mod,
                            entry_point: Some(vs),
                            compilation_options: Default::default(),
                            buffers: vbuf,
                        },
                        fragment: Some(gpu::FragmentState {
                            module: mat_mod,
                            entry_point: Some(&m.fragment),
                            compilation_options: gpu::PipelineCompilationOptions {
                                constants: mat_consts,
                                ..Default::default()
                            },
                            targets: mat_targets,
                        }),
                        primitive: Default::default(),
                        depth_stencil: Some(mat_ds.clone()),
                        multisample: Default::default(),
                        multiview: None,
                        cache: pipeline_cache,
                    });
                    progress.finish_pipeline();
                    let skin = if has_mat_skin {
                        if mat_device_lost.load(Ordering::Acquire)
                            || progress.cancelled.load(Ordering::Acquire)
                        {
                            return None;
                        }
                        let sv = m.skin_vertex.as_deref().unwrap();
                        let svbuf: &[gpu::VertexBufferLayout<'static>] = if m.tangent {
                            &SKIN_TANGENT_VBUF
                        } else {
                            &SKIN_VBUF
                        };
                        let pipe = device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
                            label: Some(&m.name),
                            layout: Some(world_layout_ref),
                            vertex: gpu::VertexState {
                                module: mat_mod,
                                entry_point: Some(sv),
                                compilation_options: Default::default(),
                                buffers: svbuf,
                            },
                            fragment: Some(gpu::FragmentState {
                                module: mat_mod,
                                entry_point: Some(&m.fragment),
                                compilation_options: gpu::PipelineCompilationOptions {
                                    constants: mat_consts,
                                    ..Default::default()
                                },
                                targets: mat_targets,
                            }),
                            primitive: Default::default(),
                            depth_stencil: Some(mat_ds),
                            multisample: Default::default(),
                            multiview: None,
                            cache: pipeline_cache,
                        });
                        progress.finish_pipeline();
                        Some(pipe)
                    } else {
                        None
                    };
                    let tier_spec = (has_tier_variants && m.tier_variants).then(|| {
                        TierMaterialSpec {
                            module: mat_mod_opt,
                            stage: m.stage,
                            vertex: vs.to_string(),
                            skin_vertex: m.skin_vertex.clone(),
                            fragment: m.fragment.clone(),
                            lean: m.lean,
                            tangent: m.tangent,
                        }
                    });
                    Some((
                        MaterialPipelinePair {
                            base,
                            skin,
                            tangent: m.tangent,
                        },
                        tier_spec,
                    ))
                }),
            ));
        }
        // Heavy world fragment shaders next (LPT scheduling).
        if shaders.lean_variants {
            push_core!(
                37,
                Box::new(|| {
                    make_world_const(
                        "solidLean",
                        &world_layout,
                        "vertex",
                        &STATIC_VBUF,
                        Some(solid_entry),
                        &LEAN_CONST,
                        solid_targets,
                        solid_depth(),
                    )
                }),
            );
            if shaders.split_solid {
                push_core!(
                    38,
                    Box::new(|| {
                        make_world_const(
                            "altSolidLean",
                            &world_layout,
                            "vertex",
                            &STATIC_VBUF,
                            Some("altSolidFragment"),
                            &LEAN_CONST,
                            solid_targets,
                            solid_depth(),
                        )
                    }),
                );
            }
            if shaders.cutout_solid {
                push_core!(
                    40,
                    Box::new(|| {
                        make_world_const(
                            "solidCutoutLean",
                            &world_layout,
                            "vertex",
                            &STATIC_VBUF,
                            Some("cutoutSolidFragment"),
                            &LEAN_CONST,
                            solid_targets,
                            cutout_depth(),
                        )
                    }),
                );
            }
            push_core!(
                39,
                Box::new(|| {
                    make_mod_const(
                        sky_module,
                        "skyLean",
                        &world_layout,
                        "vertex",
                        &STATIC_VBUF,
                        Some("skyFragment"),
                        &LEAN_CONST,
                        solid_targets,
                        depth_state(true, 0, 0.0),
                    )
                }),
            );
            push_core!(
                41,
                Box::new(|| {
                    make_world_const(
                        "mistLean",
                        &world_layout,
                        "vertex",
                        &STATIC_VBUF,
                        Some("mistFragment"),
                        &LEAN_CONST,
                        mist_targets,
                        depth_state(false, 0, 0.0),
                    )
                }),
            );
        }
        if shaders.split_solid {
            push_core!(
                33,
                Box::new(|| {
                    make_world(
                        "altSolid",
                        &world_layout,
                        "vertex",
                        &STATIC_VBUF,
                        Some("altSolidFragment"),
                        solid_targets,
                        solid_depth(),
                    )
                }),
            );
            if skin_layouts.is_some() {
                push_core!(
                    34,
                    Box::new(|| {
                        make_world(
                            "skinAltSolid",
                            &world_layout,
                            "skinVertex",
                            &SKIN_VBUF,
                            Some("altSolidFragment"),
                            solid_targets,
                            solid_depth(),
                        )
                    }),
                );
            }
        }
        if skin_layouts.is_some() {
            push_core!(
                15,
                Box::new(|| {
                    make_world(
                        "skinSolid",
                        &world_layout,
                        "skinVertex",
                        &SKIN_VBUF,
                        Some(solid_entry),
                        solid_targets,
                        solid_depth(),
                    )
                }),
            );
        }
        if use_prepass {
            push_core!(
                31,
                Box::new(|| {
                    make_world(
                        "prepass",
                        &prepass_layout,
                        "vertex",
                        &STATIC_VBUF,
                        None,
                        &[],
                        prepass_depth(),
                    )
                }),
            );
            if skin_layouts.is_some() {
                push_core!(
                    32,
                    Box::new(|| {
                        make_world(
                            "skinPrepass",
                            &prepass_layout,
                            "skinVertex",
                            &SKIN_VBUF,
                            None,
                            &[],
                            prepass_depth(),
                        )
                    }),
                );
            }
        }
        if use_cutout_prepass {
            push_core!(
                35,
                Box::new(|| {
                    make_mod_const(
                        prepass_cut_module,
                        "cutoutPrepass",
                        &world_layout,
                        "vertex",
                        &STATIC_VBUF,
                        Some("cutoutPrepassFragment"),
                        &[],
                        &[],
                        prepass_depth(),
                    )
                }),
            );
            if skin_layouts.is_some() {
                push_core!(
                    36,
                    Box::new(|| {
                        make_mod_const(
                            prepass_cut_module,
                            "skinCutoutPrepass",
                            &world_layout,
                            "skinVertex",
                            &SKIN_VBUF,
                            Some("cutoutPrepassFragment"),
                            &[],
                            &[],
                            prepass_depth(),
                        )
                    }),
                );
            }
        }
        if shaders.cutout_solid {
            push_core!(
                5,
                Box::new(|| {
                    make_world(
                        "solidCutout",
                        &world_layout,
                        "vertex",
                        &STATIC_VBUF,
                        Some("cutoutSolidFragment"),
                        solid_targets,
                        cutout_depth(),
                    )
                }),
            );
            if skin_layouts.is_some() {
                push_core!(
                    16,
                    Box::new(|| {
                        make_world(
                            "skinSolidCutout",
                            &world_layout,
                            "skinVertex",
                            &SKIN_VBUF,
                            Some("cutoutSolidFragment"),
                            solid_targets,
                            cutout_depth(),
                        )
                    }),
                );
            }
        }
        push_core!(
            10,
            Box::new(|| {
                make_world(
                    "mist",
                    &world_layout,
                    "vertex",
                    &STATIC_VBUF,
                    Some("mistFragment"),
                    mist_targets,
                    depth_state(false, 0, 0.0),
                )
            }),
        );
        if skin_layouts.is_some() {
            push_core!(
                18,
                Box::new(|| {
                    make_world(
                        "skinMist",
                        &world_layout,
                        "skinVertex",
                        &SKIN_VBUF,
                        Some("mistFragment"),
                        mist_targets,
                        depth_state(false, 0, 0.0),
                    )
                }),
            );
        }
        if shaders.reflection {
            push_core!(
                7,
                Box::new(|| {
                    make_world(
                        "mirror",
                        &world_layout,
                        "vertex",
                        &STATIC_VBUF,
                        Some("mirrorFragment"),
                        &hdr_rgb_target,
                        depth_state(true, 0, 0.0),
                    )
                }),
            );
            if skin_layouts.is_some() {
                push_core!(
                    17,
                    Box::new(|| {
                        make_world(
                            "skinMirror",
                            &world_layout,
                            "skinVertex",
                            &SKIN_VBUF,
                            Some("mirrorFragment"),
                            &hdr_rgb_target,
                            depth_state(true, 0, 0.0),
                        )
                    }),
                );
            }
        }
        if shaders.field {
            push_core!(
                6,
                Box::new(|| {
                    make_world(
                        "field",
                        &world_layout,
                        "fieldVertex",
                        &[],
                        Some("fieldFragment"),
                        solid_targets,
                        depth_state(true, 0, 0.0),
                    )
                }),
            );
        }
        push_core!(
            8,
            Box::new(|| {
                make_mod_const(
                    sky_module,
                    "sky",
                    &world_layout,
                    "vertex",
                    &STATIC_VBUF,
                    Some("skyFragment"),
                    &[],
                    solid_targets,
                    depth_state(true, 0, 0.0),
                )
            }),
        );
        if shaders.reflection && (hdr_rgb != HDR || shaders.gbuffer) {
            push_core!(
                9,
                Box::new(|| {
                    make_mod_const(
                        sky_module,
                        "mirrorSky",
                        &world_layout,
                        "vertex",
                        &STATIC_VBUF,
                        Some("skyFragment"),
                        &[],
                        &hdr_rgb_target,
                        depth_state(true, 0, 0.0),
                    )
                }),
            );
        }
        if let Some(cpl) = cloud_pipe_layout.as_ref() {
            push_core!(
                42,
                Box::new(move || {
                    device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
                        label: Some("clouds"),
                        layout: Some(cpl),
                        vertex: gpu::VertexState {
                            module: sky_module,
                            entry_point: Some("cloudScreen"),
                            compilation_options: Default::default(),
                            buffers: &[],
                        },
                        fragment: Some(gpu::FragmentState {
                            module: sky_module,
                            entry_point: Some("clouds"),
                            compilation_options: Default::default(),
                            targets: &[Some(gpu::ColorTargetState {
                                format: HDR,
                                blend: None,
                                write_mask: gpu::ColorWrites::ALL,
                            })],
                        }),
                        primitive: Default::default(),
                        depth_stencil: None,
                        multisample: Default::default(),
                        multiview: None,
                        cache: pipeline_cache,
                    })
                }),
            );
        }
        // Post-processing shaders.
        if let Some(gpl) = gi_pipe_layout.as_ref() {
            push_core!(22, Box::new(move || make_post("gi", HDR, Some(gpl))));
        }
        if let Some(rpl) = resolve_pipe_layout.as_ref() {
            push_core!(23, Box::new(move || make_post("resolve", HDR, Some(rpl))));
        }
        push_core!(
            24,
            Box::new(|| make_post("lens", output, lens_pipe_layout.as_ref())),
        );
        // Shadow and lightweight post shaders.
        push_core!(
            0,
            Box::new(|| {
                make_world(
                    "shadow",
                    &shadow_layout,
                    "shadow",
                    &STATIC_VBUF,
                    None,
                    &[],
                    depth_state(true, 1, 1.55),
                )
            }),
        );
        if shaders.local_shadow {
            push_core!(
                1,
                Box::new(|| {
                    make_world(
                        "localShadow",
                        &shadow_layout,
                        "localShadow",
                        &STATIC_VBUF,
                        None,
                        &[],
                        depth_state(true, 1, 1.4),
                    )
                }),
            );
        }
        let lamp_count = if shaders.lamp_shadow {
            shaders.lamps.clamp(1, 4) as usize
        } else {
            0
        };
        let shadow_layout_ref = &shadow_layout;
        for (k, &entry) in LAMP_ENTRIES.iter().enumerate().take(lamp_count) {
            let slot = if k == 0 { 2 } else { 24 + k };
            push_core!(
                slot,
                Box::new(move || {
                    make_world(
                        entry,
                        shadow_layout_ref,
                        entry,
                        &STATIC_VBUF,
                        None,
                        &[],
                        depth_state(true, 1, 1.4),
                    )
                }),
            );
        }
        if shaders.cutout_shadow {
            push_core!(
                3,
                Box::new(|| {
                    make_world(
                        "cutoutShadow",
                        &cutout_layout,
                        "cutoutShadow",
                        &STATIC_VBUF,
                        Some("cutoutFragment"),
                        &[],
                        depth_state(true, 1, 1.55),
                    )
                }),
            );
        }
        if let Some((skin_shadow_layout, skin_cutout_layout)) = skin_layouts.as_ref() {
            push_core!(
                11,
                Box::new(move || {
                    make_world(
                        "skinShadow",
                        skin_shadow_layout,
                        "skinShadow",
                        &SKIN_VBUF,
                        None,
                        &[],
                        depth_state(true, 1, 1.55),
                    )
                }),
            );
            if shaders.local_shadow {
                push_core!(
                    12,
                    Box::new(move || {
                        make_world(
                            "skinLocalShadow",
                            skin_shadow_layout,
                            "skinLocalShadow",
                            &SKIN_VBUF,
                            None,
                            &[],
                            depth_state(true, 1, 1.4),
                        )
                    }),
                );
            }
            for (k, &entry) in SKIN_LAMP_ENTRIES.iter().enumerate().take(lamp_count) {
                let slot = if k == 0 { 13 } else { 27 + k };
                push_core!(
                    slot,
                    Box::new(move || {
                        make_world(
                            entry,
                            skin_shadow_layout,
                            entry,
                            &SKIN_VBUF,
                            None,
                            &[],
                            depth_state(true, 1, 1.4),
                        )
                    }),
                );
            }
            if shaders.cutout_shadow {
                push_core!(
                    14,
                    Box::new(move || {
                        make_world(
                            "skinCutoutShadow",
                            skin_cutout_layout,
                            "skinCutoutShadow",
                            &SKIN_VBUF,
                            Some("cutoutFragment"),
                            &[],
                            depth_state(true, 1, 1.55),
                        )
                    }),
                );
            }
        }
        push_core!(
            19,
            Box::new(|| make_post("copy", hdr_rgb, None))
        );
        push_core!(
            20,
            Box::new(|| make_post("tent", hdr_rgb, None))
        );
        push_core!(
            21,
            Box::new(|| make_post("bright", hdr_rgb, None))
        );

        progress.begin(1 + core_count + mat_pipe_count);
        if device_lost.load(Ordering::Acquire) || progress.cancelled.load(Ordering::Acquire) {
            return None;
        }
        // Probe `solid` first: populates the Vulkan PipelineCache before remaining pipelines
        // run, and fails fast (~3 s instead of ~25 s) on mobile drivers (e.g. PowerVR)
        // that reject monolithic world shaders with VK_ERROR_UNKNOWN.
        let solid = make_world(
            "solid",
            &world_layout,
            "vertex",
            &STATIC_VBUF,
            Some(solid_entry),
            solid_targets,
            solid_depth(),
        );
        if device_lost.load(Ordering::Acquire) || progress.cancelled.load(Ordering::Acquire) {
            return None;
        }
        progress.finish_pipeline();

        let workers = std::thread::available_parallelism()
            .map_or(2, |n| n.get())
            .clamp(1, 8)
            .min(jobs.len().max(1));
        let queue = std::sync::Mutex::new(std::collections::VecDeque::from(jobs));
        let results: std::sync::Mutex<Vec<Option<gpu::RenderPipeline>>> =
            std::sync::Mutex::new((0..N_SLOTS).map(|_| None).collect());
        let mat_results: std::sync::Mutex<Vec<Option<BuiltMaterial>>> =
            std::sync::Mutex::new((0..shaders.materials.len()).map(|_| None).collect());
        let run_worker = || loop {
            if device_lost.load(Ordering::Acquire) || progress.cancelled.load(Ordering::Acquire) {
                break;
            }
            let next = queue.lock().unwrap().pop_front();
            let Some(job) = next else { break };
            match job {
                CompileJob::Core(slot, f) => {
                    let pipe = f();
                    results.lock().unwrap()[slot] = Some(pipe);
                    progress.finish_pipeline();
                }
                CompileJob::Material(mat_idx, f) => {
                    if let Some(built) = f(progress) {
                        mat_results.lock().unwrap()[mat_idx] = Some(built);
                    }
                }
            }
        };
        if workers <= 1 {
            run_worker();
        } else {
            std::thread::scope(|s| {
                for _ in 0..workers {
                    s.spawn(run_worker);
                }
            });
        }
        drop(queue);
        if device_lost.load(Ordering::Acquire) || progress.cancelled.load(Ordering::Acquire) {
            return None;
        }
        let mut slots = results.into_inner().unwrap();
        let mut take = |idx: usize| slots[idx].take();

        let mut lamp_depth = Vec::with_capacity(lamp_count);
        for k in 0..lamp_count {
            let slot = if k == 0 { 2 } else { 24 + k };
            lamp_depth.push(take(slot)?);
        }
        let mut skin_lamp_depth = Vec::new();
        if skin_layouts.is_some() {
            skin_lamp_depth.reserve(lamp_count);
            for k in 0..lamp_count {
                let slot = if k == 0 { 13 } else { 27 + k };
                skin_lamp_depth.push(take(slot)?);
            }
        }
        let mut mat_pipelines = Vec::with_capacity(shaders.materials.len());
        let mut tier_mats = Vec::with_capacity(if has_tier_variants {
            shaders.materials.len()
        } else {
            0
        });
        for item in mat_results.into_inner().unwrap() {
            let (pair, tier_spec) = item?;
            mat_pipelines.push(pair);
            if has_tier_variants {
                tier_mats.push(tier_spec);
            }
        }
        Some(Self {
            material_layout,
            shadow_scene_layout,
            skin_shadow_scene_layout,
            world_scene_layout,
            cloud_layout,
            gi_layout,
            resolve_layout,
            lens_layout,
            depth: take(0)?,
            spot: take(1),
            lamp_depth,
            cutout: take(3),
            prepass: take(31),
            cutout_prepass: take(35),
            solid,
            solid_lean: take(37),
            alt_solid: take(33),
            alt_solid_lean: take(38),
            solid_cutout: take(5),
            solid_cutout_lean: take(40),
            field: take(6),
            mirror_solid: take(7),
            sky_pipe: take(8)?,
            sky_lean: take(39),
            mirror_sky_pipe: take(9),
            mist: take(10)?,
            mist_lean: take(41),
            skin_depth: take(11),
            skin_spot: take(12),
            skin_lamp_depth,
            skin_cutout: take(14),
            skin_prepass: take(32),
            skin_cutout_prepass: take(36),
            skin_solid: take(15),
            skin_alt_solid: take(34),
            skin_solid_cutout: take(16),
            skin_mirror: take(17),
            skin_mist: take(18),
            copy_light: take(19)?,
            tent_light: take(20)?,
            bright: take(21)?,
            cloud_pipe: take(42),
            gi_pipe: take(22),
            resolve: take(23),
            lens: take(24)?,
            materials: mat_pipelines,
            tier_builder: has_tier_variants.then(|| {
                Arc::new(TierBuilder {
                    module,
                    world_layout,
                    solid_entry,
                    tier_variants: shaders.tier_variants,
                    gbuffer: shaders.gbuffer,
                    split_solid: shaders.split_solid,
                    cutout_solid: shaders.cutout_solid,
                    lean_variants: shaders.lean_variants,
                    skinning: skin_layouts.is_some(),
                    use_prepass,
                    use_cutout_prepass,
                    materials: tier_mats,
                    device_lost,
                    shader_lock,
                })
            }),
            tier_pipes: Arc::new(Mutex::new([None, None, None])),
            tier_started: [AtomicBool::new(false), AtomicBool::new(false), AtomicBool::new(false)],
        })
    }
}
