//! Native `iris.gpu.v1` custom WGSL pass graph, mirroring `src/sandbox/gpu/render.js`.
//! Shares GPU meshes and textures directly with `Graphics` (zero duplicate VRAM).
use super::{DEPTH, Geometry, Image, MAX_DRAWS, MAX_ELEMENTS, MAX_TEXTURES};
use crate::frame::Frame;
use crate::runtime::lighting::GameShaders;
use std::collections::HashMap;
use wgpu::{self as gpu, util::DeviceExt};

const HDR: gpu::TextureFormat = gpu::TextureFormat::Rgba16Float;
const GBUF: gpu::TextureFormat = gpu::TextureFormat::Rgba8Unorm;
const MAX_UNIFORMS: usize = 4096;
const MAX_LIGHTS: usize = 1024;
const MAX_PALETTE: usize = 65536;
const DRAW_ALPHA_CUTOUT: u32 = 1 << 4;
const MESH_ALPHA_CUTOUT: u32 = 1 << 0;
const MESH_SKINNED: u32 = 1 << 5;
const INV255: f32 = 1.0 / 255.0;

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
    skinned: bool,
}

struct Targets {
    w: u32,
    h: u32,
    _textures: Vec<gpu::Texture>,
    color: gpu::TextureView,
    gbuf: Option<gpu::TextureView>,
    z: gpu::TextureView,
    mirror: gpu::TextureView,
    mirror_full: gpu::TextureView,
    mirror_z: gpu::TextureView,
    glow: gpu::TextureView,
    radiance_mip0: Option<gpu::TextureView>,
    refl_steps: Vec<(gpu::TextureView, gpu::BindGroup)>,
    blur_steps: Vec<(gpu::TextureView, gpu::BindGroup)>,
    radiance_steps: Vec<(gpu::TextureView, gpu::BindGroup)>,
    light_group: gpu::BindGroup,
    radiance_group: Option<gpu::BindGroup>,
    final_group: gpu::BindGroup,
    world: gpu::BindGroup,
    reflected: gpu::BindGroup,
}

pub(super) struct Studio {
    shaders: GameShaders,
    hdr_rgb: gpu::TextureFormat,
    smooth: gpu::Sampler,
    iso_repeat: gpu::Sampler,
    repeat: gpu::Sampler,
    pcf: gpu::Sampler,
    scene_buffer: gpu::Buffer,
    draw_cap: usize,
    draw_buffer: gpu::Buffer,
    palette_buffer: Option<gpu::Buffer>,
    lights_buffer: Option<gpu::Buffer>,
    _shadow: gpu::Texture,
    shadow_view: gpu::TextureView,
    _lamp_shadow: gpu::Texture,
    lamp_shadow_view: gpu::TextureView,
    material_layout: gpu::BindGroupLayout,
    shadow_scene_layout: gpu::BindGroupLayout,
    skin_shadow_scene_layout: Option<gpu::BindGroupLayout>,
    world_scene_layout: gpu::BindGroupLayout,
    lens_layout: Option<gpu::BindGroupLayout>,
    depth: gpu::RenderPipeline,
    spot: Option<gpu::RenderPipeline>,
    cutout: Option<gpu::RenderPipeline>,
    solid: gpu::RenderPipeline,
    field: Option<gpu::RenderPipeline>,
    mirror_solid: Option<gpu::RenderPipeline>,
    sky_pipe: gpu::RenderPipeline,
    mirror_sky_pipe: Option<gpu::RenderPipeline>,
    mist: gpu::RenderPipeline,
    skin_depth: Option<gpu::RenderPipeline>,
    skin_spot: Option<gpu::RenderPipeline>,
    skin_cutout: Option<gpu::RenderPipeline>,
    skin_solid: Option<gpu::RenderPipeline>,
    skin_mirror: Option<gpu::RenderPipeline>,
    skin_mist: Option<gpu::RenderPipeline>,
    copy_light: gpu::RenderPipeline,
    tent_light: gpu::RenderPipeline,
    bright: gpu::RenderPipeline,
    lens: gpu::RenderPipeline,
    depth_group: gpu::BindGroup,
    skin_depth_group: Option<gpu::BindGroup>,
    targets: Option<Targets>,
    mat_groups: HashMap<(u32, u32), gpu::BindGroup>,
    globals: Vec<u8>,
    last_uniform_len: usize,
    lights_scratch: Vec<u8>,
    last_lights_len: usize,
    draws_raw: Vec<u32>,
    shadow_clear: bool,
    spot_clear: bool,
    mirror_clear: bool,
    world_list: Vec<Item>,
    field_list: Vec<Item>,
    sky_list: Vec<Item>,
    mirror_list: Vec<Item>,
    mirror_sky_list: Vec<Item>,
    mist_list: Vec<Item>,
    overlay_list: Vec<Item>,
    shadow_list: Vec<Item>,
    cutout_list: Vec<Item>,
    spot_list: Vec<Item>,
}

fn tex2d(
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

fn color_att(view: &gpu::TextureView) -> Option<gpu::RenderPassColorAttachment<'_>> {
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

fn gbuf_att(view: &gpu::TextureView) -> Option<gpu::RenderPassColorAttachment<'_>> {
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

fn depth_att(view: &gpu::TextureView, store: gpu::StoreOp) -> gpu::RenderPassDepthStencilAttachment<'_> {
    gpu::RenderPassDepthStencilAttachment {
        view,
        depth_ops: Some(gpu::Operations {
            load: gpu::LoadOp::Clear(1.0),
            store,
        }),
        stencil_ops: None,
    }
}

fn mip_chain(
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

fn ensure_material_group(
    device: &gpu::Device,
    material_layout: &gpu::BindGroupLayout,
    repeat: &gpu::Sampler,
    aux_texture: bool,
    mat_groups: &mut HashMap<(u32, u32), gpu::BindGroup>,
    textures: &[Option<Image>; MAX_TEXTURES],
    albedo_id: u32,
    aux_id: u32,
) {
    let key = (albedo_id, if aux_texture { aux_id } else { 0 });
    if mat_groups.contains_key(&key) {
        return;
    }
    let white = textures[0].as_ref().unwrap();
    let albedo = textures
        .get(albedo_id as usize)
        .and_then(Option::as_ref)
        .unwrap_or(white);
    let mut entries = vec![
        gpu::BindGroupEntry {
            binding: 0,
            resource: gpu::BindingResource::TextureView(&albedo.view),
        },
        gpu::BindGroupEntry {
            binding: 1,
            resource: gpu::BindingResource::Sampler(repeat),
        },
    ];
    if aux_texture {
        let aux = textures
            .get(aux_id as usize)
            .and_then(Option::as_ref)
            .unwrap_or(white);
        entries.push(gpu::BindGroupEntry {
            binding: 2,
            resource: gpu::BindingResource::TextureView(&aux.view),
        });
    }
    let group = device.create_bind_group(&gpu::BindGroupDescriptor {
        label: None,
        layout: material_layout,
        entries: &entries,
    });
    mat_groups.insert(key, group);
}

impl Studio {
    pub fn new(
        device: &gpu::Device,
        hdr_rgb: gpu::TextureFormat,
        output: gpu::TextureFormat,
        shaders: GameShaders,
    ) -> Option<Self> {
        if device.limits().max_storage_buffers_per_shader_stage < 2 {
            return None;
        }
        device.push_error_scope(gpu::ErrorFilter::Validation);
        let result = Self::build(device, hdr_rgb, output, shaders);
        let err = pollster::block_on(device.pop_error_scope());
        if let Some(e) = err {
            eprintln!("Native iris.gpu.v1 shader validation failed: {e}");
            return None;
        }
        Some(result)
    }

    fn build(
        device: &gpu::Device,
        hdr_rgb: gpu::TextureFormat,
        output: gpu::TextureFormat,
        shaders: GameShaders,
    ) -> Self {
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
        let scene_buffer = make_buf((80 + MAX_UNIFORMS) as u64, gpu::BufferUsages::UNIFORM);
        let draw_cap = 1024;
        let draw_buffer = make_buf((draw_cap * 96) as u64, gpu::BufferUsages::STORAGE);
        let palette_buffer = shaders.skinning.then(|| {
            let mut init = vec![0u8; MAX_PALETTE];
            let mut id = [0f32; 16];
            id[0] = 1.0;
            id[5] = 1.0;
            id[10] = 1.0;
            id[15] = 1.0;
            init[..64].copy_from_slice(bytemuck::cast_slice(&id));
            device.create_buffer_init(&gpu::util::BufferInitDescriptor {
                label: Some("Studio palette"),
                contents: &init,
                usage: gpu::BufferUsages::STORAGE | gpu::BufferUsages::COPY_DST,
            })
        });
        let lights_buffer = shaders.lights.then(|| {
            let init = [0u8; MAX_LIGHTS];
            device.create_buffer_init(&gpu::util::BufferInitDescriptor {
                label: Some("Studio lights"),
                contents: &init,
                usage: gpu::BufferUsages::STORAGE | gpu::BufferUsages::COPY_DST,
            })
        });
        let shadow_size = if cfg!(target_os = "android") { 1024 } else { 2048 };
        let shadow = tex2d(device, shadow_size, shadow_size, DEPTH, 1);
        let shadow_view = shadow.create_view(&Default::default());
        let local_size = if shaders.local_shadow { shadow_size / 2 } else { 1 };
        let lamp_shadow = tex2d(device, local_size, local_size, DEPTH, 1);
        let lamp_shadow_view = lamp_shadow.create_view(&Default::default());

        let module = device.create_shader_module(gpu::ShaderModuleDescriptor {
            label: Some("iris.gpu.v1 world"),
            source: gpu::ShaderSource::Wgsl(shaders.world.as_str().into()),
        });
        let post = device.create_shader_module(gpu::ShaderModuleDescriptor {
            label: Some("iris.gpu.v1 lens"),
            source: gpu::ShaderSource::Wgsl(shaders.lens.as_str().into()),
        });

        let mut mat_entries = vec![
            gpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: gpu::ShaderStages::FRAGMENT,
                ty: gpu::BindingType::Texture {
                    sample_type: gpu::TextureSampleType::Float { filterable: true },
                    view_dimension: gpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            gpu::BindGroupLayoutEntry {
                binding: 1,
                visibility: gpu::ShaderStages::FRAGMENT,
                ty: gpu::BindingType::Sampler(gpu::SamplerBindingType::Filtering),
                count: None,
            },
        ];
        if shaders.aux_texture {
            mat_entries.push(gpu::BindGroupLayoutEntry {
                binding: 2,
                visibility: gpu::ShaderStages::FRAGMENT,
                ty: gpu::BindingType::Texture {
                    sample_type: gpu::TextureSampleType::Float { filterable: true },
                    view_dimension: gpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            });
        }
        let material_layout = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
            label: Some("Studio material"),
            entries: &mat_entries,
        });
        let scene_entries = [
            gpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: gpu::ShaderStages::VERTEX_FRAGMENT,
                ty: gpu::BindingType::Buffer {
                    ty: gpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            },
            gpu::BindGroupLayoutEntry {
                binding: 1,
                visibility: gpu::ShaderStages::VERTEX,
                ty: gpu::BindingType::Buffer {
                    ty: gpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            },
        ];
        let palette_entry = gpu::BindGroupLayoutEntry {
            binding: 7,
            visibility: gpu::ShaderStages::VERTEX,
            ty: gpu::BindingType::Buffer {
                ty: gpu::BufferBindingType::Storage { read_only: true },
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        };
        let shadow_scene_layout = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
            label: Some("Studio shadow scene"),
            entries: &scene_entries,
        });
        let skin_shadow_scene_layout = shaders.skinning.then(|| {
            let entries = [scene_entries[0], scene_entries[1], palette_entry];
            device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
                label: Some("Studio skin shadow scene"),
                entries: &entries,
            })
        });
        let mut world_entries = vec![
            scene_entries[0],
            scene_entries[1],
            gpu::BindGroupLayoutEntry {
                binding: 2,
                visibility: gpu::ShaderStages::FRAGMENT,
                ty: gpu::BindingType::Texture {
                    sample_type: gpu::TextureSampleType::Depth,
                    view_dimension: gpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            gpu::BindGroupLayoutEntry {
                binding: 3,
                visibility: gpu::ShaderStages::FRAGMENT,
                ty: gpu::BindingType::Sampler(gpu::SamplerBindingType::Comparison),
                count: None,
            },
            gpu::BindGroupLayoutEntry {
                binding: 4,
                visibility: gpu::ShaderStages::FRAGMENT,
                ty: gpu::BindingType::Texture {
                    sample_type: gpu::TextureSampleType::Float { filterable: true },
                    view_dimension: gpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            gpu::BindGroupLayoutEntry {
                binding: 5,
                visibility: gpu::ShaderStages::FRAGMENT,
                ty: gpu::BindingType::Texture {
                    sample_type: gpu::TextureSampleType::Depth,
                    view_dimension: gpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            gpu::BindGroupLayoutEntry {
                binding: 6,
                visibility: gpu::ShaderStages::FRAGMENT,
                ty: gpu::BindingType::Sampler(gpu::SamplerBindingType::Filtering),
                count: None,
            },
        ];
        if shaders.skinning {
            world_entries.push(palette_entry);
        }
        if shaders.lights {
            world_entries.push(gpu::BindGroupLayoutEntry {
                binding: 8,
                visibility: gpu::ShaderStages::FRAGMENT,
                ty: gpu::BindingType::Buffer {
                    ty: gpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            });
        }
        let world_scene_layout = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
            label: Some("Studio world scene"),
            entries: &world_entries,
        });

        let shadow_layout = device.create_pipeline_layout(&gpu::PipelineLayoutDescriptor {
            label: None,
            bind_group_layouts: &[&shadow_scene_layout],
            push_constant_ranges: &[],
        });
        let cutout_layout = device.create_pipeline_layout(&gpu::PipelineLayoutDescriptor {
            label: None,
            bind_group_layouts: &[&shadow_scene_layout, &material_layout],
            push_constant_ranges: &[],
        });
        let world_layout = device.create_pipeline_layout(&gpu::PipelineLayoutDescriptor {
            label: None,
            bind_group_layouts: &[&world_scene_layout, &material_layout],
            push_constant_ranges: &[],
        });

        let static_vbuf = [gpu::VertexBufferLayout {
            array_stride: 36,
            step_mode: gpu::VertexStepMode::Vertex,
            attributes: &gpu::vertex_attr_array![
                0 => Float32x3,
                1 => Float32x3,
                2 => Float32x2,
                3 => Unorm8x4
            ],
        }];
        let skin_vbuf = [gpu::VertexBufferLayout {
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
        let depth_state = |write: bool, constant: i32, slope: f32| gpu::DepthStencilState {
            format: DEPTH,
            depth_write_enabled: write,
            depth_compare: gpu::CompareFunction::LessEqual,
            stencil: Default::default(),
            bias: gpu::DepthBiasState {
                constant,
                slope_scale: slope,
                clamp: 0.0,
            },
        };
        let make_pipe = |label: &str,
                         layout: &gpu::PipelineLayout,
                         vs: &str,
                         buffers: &[gpu::VertexBufferLayout],
                         fs: Option<&str>,
                         targets: &[Option<gpu::ColorTargetState>],
                         ds: gpu::DepthStencilState| {
            device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(layout),
                vertex: gpu::VertexState {
                    module: &module,
                    entry_point: Some(vs),
                    compilation_options: Default::default(),
                    buffers,
                },
                fragment: fs.map(|entry| gpu::FragmentState {
                    module: &module,
                    entry_point: Some(entry),
                    compilation_options: Default::default(),
                    targets,
                }),
                primitive: Default::default(),
                depth_stencil: Some(ds),
                multisample: Default::default(),
                multiview: None,
                cache: None,
            })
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

        let depth = make_pipe("shadow", &shadow_layout, "shadow", &static_vbuf, None, &[], depth_state(true, 1, 1.55));
        let spot = shaders.local_shadow.then(|| {
            make_pipe("localShadow", &shadow_layout, "localShadow", &static_vbuf, None, &[], depth_state(true, 1, 1.4))
        });
        let cutout = shaders.cutout_shadow.then(|| {
            make_pipe("cutoutShadow", &cutout_layout, "cutoutShadow", &static_vbuf, Some("cutoutFragment"), &[], depth_state(true, 1, 1.55))
        });
        let solid = make_pipe("solid", &world_layout, "vertex", &static_vbuf, Some("fragment"), solid_targets, depth_state(true, 0, 0.0));
        let field = shaders.field.then(|| {
            make_pipe("field", &world_layout, "fieldVertex", &[], Some("fieldFragment"), solid_targets, depth_state(true, 0, 0.0))
        });
        let mirror_solid = shaders.reflection.then(|| {
            make_pipe("mirror", &world_layout, "vertex", &static_vbuf, Some("mirrorFragment"), &hdr_rgb_target, depth_state(true, 0, 0.0))
        });
        let sky_pipe = make_pipe("sky", &world_layout, "vertex", &static_vbuf, Some("skyFragment"), solid_targets, depth_state(true, 0, 0.0));
        let mirror_sky_pipe = (shaders.reflection && (hdr_rgb != HDR || shaders.gbuffer)).then(|| {
            make_pipe("mirrorSky", &world_layout, "vertex", &static_vbuf, Some("skyFragment"), &hdr_rgb_target, depth_state(true, 0, 0.0))
        });
        let mist = make_pipe("mist", &world_layout, "vertex", &static_vbuf, Some("mistFragment"), mist_targets, depth_state(false, 0, 0.0));

        let (skin_depth, skin_spot, skin_cutout, skin_solid, skin_mirror, skin_mist) =
            if let Some(skin_sl) = &skin_shadow_scene_layout {
                let skin_shadow_layout = device.create_pipeline_layout(&gpu::PipelineLayoutDescriptor {
                    label: None,
                    bind_group_layouts: &[skin_sl],
                    push_constant_ranges: &[],
                });
                let skin_cutout_layout = device.create_pipeline_layout(&gpu::PipelineLayoutDescriptor {
                    label: None,
                    bind_group_layouts: &[skin_sl, &material_layout],
                    push_constant_ranges: &[],
                });
                (
                    Some(make_pipe("skinShadow", &skin_shadow_layout, "skinShadow", &skin_vbuf, None, &[], depth_state(true, 1, 1.55))),
                    shaders.local_shadow.then(|| make_pipe("skinLocalShadow", &skin_shadow_layout, "skinLocalShadow", &skin_vbuf, None, &[], depth_state(true, 1, 1.4))),
                    shaders.cutout_shadow.then(|| make_pipe("skinCutoutShadow", &skin_cutout_layout, "skinCutoutShadow", &skin_vbuf, Some("cutoutFragment"), &[], depth_state(true, 1, 1.55))),
                    Some(make_pipe("skinSolid", &world_layout, "skinVertex", &skin_vbuf, Some("fragment"), solid_targets, depth_state(true, 0, 0.0))),
                    shaders.reflection.then(|| make_pipe("skinMirror", &world_layout, "skinVertex", &skin_vbuf, Some("mirrorFragment"), &hdr_rgb_target, depth_state(true, 0, 0.0))),
                    Some(make_pipe("skinMist", &world_layout, "skinVertex", &skin_vbuf, Some("mistFragment"), mist_targets, depth_state(false, 0, 0.0))),
                )
            } else {
                (None, None, None, None, None, None)
            };

        let fullscreen = |entry: &str, fmt: gpu::TextureFormat| {
            device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
                label: Some(entry),
                layout: None,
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
                cache: None,
            })
        };
        let copy_light = fullscreen("copy", hdr_rgb);
        let tent_light = fullscreen("tent", hdr_rgb);
        let bright = fullscreen("bright", hdr_rgb);
        let (lens_layout, lens) = if shaders.post_scene || shaders.gbuffer {
            let tex_entry = |binding| gpu::BindGroupLayoutEntry {
                binding,
                visibility: gpu::ShaderStages::FRAGMENT,
                ty: gpu::BindingType::Texture {
                    sample_type: gpu::TextureSampleType::Float { filterable: true },
                    view_dimension: gpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            };
            let mut lens_entries = vec![
                tex_entry(0),
                gpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: gpu::ShaderStages::FRAGMENT,
                    ty: gpu::BindingType::Sampler(gpu::SamplerBindingType::Filtering),
                    count: None,
                },
                tex_entry(2),
            ];
            if shaders.post_scene {
                lens_entries.push(gpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: gpu::ShaderStages::FRAGMENT,
                    ty: gpu::BindingType::Buffer {
                        ty: gpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                });
            }
            if shaders.gbuffer {
                lens_entries.push(tex_entry(4));
                lens_entries.push(tex_entry(5));
            }
            let layout = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
                label: Some("Studio lens"),
                entries: &lens_entries,
            });
            let pipe_layout = device.create_pipeline_layout(&gpu::PipelineLayoutDescriptor {
                label: Some("Studio lens layout"),
                bind_group_layouts: &[&layout],
                push_constant_ranges: &[],
            });
            let pipe = device.create_render_pipeline(&gpu::RenderPipelineDescriptor {
                label: Some("lens"),
                layout: Some(&pipe_layout),
                vertex: gpu::VertexState {
                    module: &post,
                    entry_point: Some("screen"),
                    compilation_options: Default::default(),
                    buffers: &[],
                },
                fragment: Some(gpu::FragmentState {
                    module: &post,
                    entry_point: Some("lens"),
                    compilation_options: Default::default(),
                    targets: &[Some(gpu::ColorTargetState {
                        format: output,
                        blend: None,
                        write_mask: gpu::ColorWrites::ALL,
                    })],
                }),
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                multiview: None,
                cache: None,
            });
            (Some(layout), pipe)
        } else {
            (None, fullscreen("lens", output))
        };

        let depth_group = Self::make_depth_group(device, &shadow_scene_layout, &scene_buffer, &draw_buffer);
        let skin_depth_group = skin_shadow_scene_layout.as_ref().zip(palette_buffer.as_ref()).map(
            |(layout, pal)| Self::make_skin_depth_group(device, layout, &scene_buffer, &draw_buffer, pal),
        );

        let lights_cap = if shaders.lights { MAX_LIGHTS } else { 0 };
        Self {
            shaders,
            hdr_rgb,
            smooth,
            iso_repeat,
            repeat,
            pcf,
            scene_buffer,
            draw_cap,
            draw_buffer,
            palette_buffer,
            lights_buffer,
            _shadow: shadow,
            shadow_view,
            _lamp_shadow: lamp_shadow,
            lamp_shadow_view,
            material_layout,
            shadow_scene_layout,
            skin_shadow_scene_layout,
            world_scene_layout,
            lens_layout,
            depth,
            spot,
            cutout,
            solid,
            field,
            mirror_solid,
            sky_pipe,
            mirror_sky_pipe,
            mist,
            skin_depth,
            skin_spot,
            skin_cutout,
            skin_solid,
            skin_mirror,
            skin_mist,
            copy_light,
            tent_light,
            bright,
            lens,
            depth_group,
            skin_depth_group,
            targets: None,
            mat_groups: HashMap::new(),
            globals: vec![0u8; 80 + MAX_UNIFORMS],
            last_uniform_len: 0,
            lights_scratch: vec![0u8; lights_cap],
            last_lights_len: 0,
            draws_raw: vec![0u32; draw_cap * 24],
            shadow_clear: false,
            spot_clear: false,
            mirror_clear: false,
            world_list: Vec::new(),
            field_list: Vec::new(),
            sky_list: Vec::new(),
            mirror_list: Vec::new(),
            mirror_sky_list: Vec::new(),
            mist_list: Vec::new(),
            overlay_list: Vec::new(),
            shadow_list: Vec::new(),
            cutout_list: Vec::new(),
            spot_list: Vec::new(),
        }
    }

    pub fn invalidate_materials(&mut self) {
        self.mat_groups.clear();
    }

    fn make_depth_group(
        device: &gpu::Device,
        layout: &gpu::BindGroupLayout,
        scene: &gpu::Buffer,
        draws: &gpu::Buffer,
    ) -> gpu::BindGroup {
        device.create_bind_group(&gpu::BindGroupDescriptor {
            label: None,
            layout,
            entries: &[
                gpu::BindGroupEntry { binding: 0, resource: scene.as_entire_binding() },
                gpu::BindGroupEntry { binding: 1, resource: draws.as_entire_binding() },
            ],
        })
    }

    fn make_skin_depth_group(
        device: &gpu::Device,
        layout: &gpu::BindGroupLayout,
        scene: &gpu::Buffer,
        draws: &gpu::Buffer,
        palette: &gpu::Buffer,
    ) -> gpu::BindGroup {
        device.create_bind_group(&gpu::BindGroupDescriptor {
            label: None,
            layout,
            entries: &[
                gpu::BindGroupEntry { binding: 0, resource: scene.as_entire_binding() },
                gpu::BindGroupEntry { binding: 1, resource: draws.as_entire_binding() },
                gpu::BindGroupEntry { binding: 7, resource: palette.as_entire_binding() },
            ],
        })
    }

    fn make_world_group(
        &self,
        device: &gpu::Device,
        mirror_view: &gpu::TextureView,
    ) -> gpu::BindGroup {
        let mut entries = vec![
            gpu::BindGroupEntry { binding: 0, resource: self.scene_buffer.as_entire_binding() },
            gpu::BindGroupEntry { binding: 1, resource: self.draw_buffer.as_entire_binding() },
            gpu::BindGroupEntry { binding: 2, resource: gpu::BindingResource::TextureView(&self.shadow_view) },
            gpu::BindGroupEntry { binding: 3, resource: gpu::BindingResource::Sampler(&self.pcf) },
            gpu::BindGroupEntry { binding: 4, resource: gpu::BindingResource::TextureView(mirror_view) },
            gpu::BindGroupEntry { binding: 5, resource: gpu::BindingResource::TextureView(&self.lamp_shadow_view) },
            gpu::BindGroupEntry { binding: 6, resource: gpu::BindingResource::Sampler(&self.iso_repeat) },
        ];
        if let Some(pal) = &self.palette_buffer {
            entries.push(gpu::BindGroupEntry { binding: 7, resource: pal.as_entire_binding() });
        }
        if let Some(lights) = &self.lights_buffer {
            entries.push(gpu::BindGroupEntry { binding: 8, resource: lights.as_entire_binding() });
        }
        device.create_bind_group(&gpu::BindGroupDescriptor {
            label: None,
            layout: &self.world_scene_layout,
            entries: &entries,
        })
    }

    fn ensure_draw_capacity(&mut self, device: &gpu::Device, white_view: &gpu::TextureView, needed: usize) {
        if needed <= self.draw_cap {
            return;
        }
        let mut next = self.draw_cap;
        while next < needed && next < MAX_DRAWS {
            next = (next * 2).min(MAX_DRAWS);
        }
        self.draw_cap = next;
        self.draw_buffer = device.create_buffer(&gpu::BufferDescriptor {
            label: None,
            size: (next * 96) as u64,
            usage: gpu::BufferUsages::STORAGE | gpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        self.draws_raw.resize(next * 24, 0);
        self.depth_group = Self::make_depth_group(device, &self.shadow_scene_layout, &self.scene_buffer, &self.draw_buffer);
        self.skin_depth_group = self.skin_shadow_scene_layout.as_ref().zip(self.palette_buffer.as_ref()).map(
            |(layout, pal)| Self::make_skin_depth_group(device, layout, &self.scene_buffer, &self.draw_buffer, pal),
        );
        if let Some(ref targets) = self.targets {
            let mirror_full = targets.mirror_full.clone();
            let world = self.make_world_group(device, &mirror_full);
            let reflected = self.make_world_group(device, white_view);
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
        let mir_w = if self.mirror_solid.is_some() { (w >> 2).max(1) } else { 1 };
        let mir_h = if self.mirror_solid.is_some() { (h >> 2).max(1) } else { 1 };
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
        let refl_steps = mip_chain(device, &mirror_tex, &self.copy_light, &self.smooth);
        let blur_steps = mip_chain(device, &glow_tex, &self.tent_light, &self.smooth);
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
                let rad_steps = mip_chain(device, &radiance_tex, &self.tent_light, &self.smooth);
                let rad_group = device.create_bind_group(&gpu::BindGroupDescriptor {
                    label: None,
                    layout: &self.tent_light.get_bind_group_layout(0),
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
                (Some(gbuf_view), Some(rad_mip0), Some(rad_full), rad_steps, Some(rad_group))
            } else {
                (None, None, None, Vec::new(), None)
            };
        let light_group = device.create_bind_group(&gpu::BindGroupDescriptor {
            label: None,
            layout: &self.bright.get_bind_group_layout(0),
            entries: &[
                gpu::BindGroupEntry { binding: 0, resource: gpu::BindingResource::TextureView(&color) },
                gpu::BindGroupEntry { binding: 1, resource: gpu::BindingResource::Sampler(&self.smooth) },
            ],
        });
        let final_group = if let Some(layout) = &self.lens_layout {
            let mut entries = vec![
                gpu::BindGroupEntry { binding: 0, resource: gpu::BindingResource::TextureView(&color) },
                gpu::BindGroupEntry { binding: 1, resource: gpu::BindingResource::Sampler(&self.smooth) },
                gpu::BindGroupEntry { binding: 2, resource: gpu::BindingResource::TextureView(&glow_full) },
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
                layout: &self.lens.get_bind_group_layout(0),
                entries: &[
                    gpu::BindGroupEntry { binding: 0, resource: gpu::BindingResource::TextureView(&color) },
                    gpu::BindGroupEntry { binding: 1, resource: gpu::BindingResource::Sampler(&self.smooth) },
                    gpu::BindGroupEntry { binding: 2, resource: gpu::BindingResource::TextureView(&glow_full) },
                ],
            })
        };
        let world = self.make_world_group(device, &mirror_full);
        let reflected = self.make_world_group(device, white_view);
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
            refl_steps,
            blur_steps,
            radiance_steps,
            light_group,
            radiance_group,
            final_group,
            world,
            reflected,
        });
        self.mirror_clear = false;
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render(
        &mut self,
        device: &gpu::Device,
        queue: &gpu::Queue,
        encoder: &mut gpu::CommandEncoder,
        target: &gpu::TextureView,
        width: u32,
        height: u32,
        frame: &Frame,
        meshes: &[Option<Geometry>],
        textures: &[Option<Image>; MAX_TEXTURES],
    ) -> bool {
        if frame.scene[19] & 256 == 0 || frame.draws.is_empty() || frame.draws.len() > MAX_DRAWS {
            return false;
        }
        let white = textures[0].as_ref().unwrap();
        self.ensure_draw_capacity(device, &white.view, frame.draws.len());

        self.world_list.clear();
        self.field_list.clear();
        self.sky_list.clear();
        self.mirror_list.clear();
        self.mirror_sky_list.clear();
        self.mist_list.clear();
        self.overlay_list.clear();
        self.shadow_list.clear();
        self.cutout_list.clear();
        self.spot_list.clear();

        let mut elements = 0u64;
        let mut world_unsorted = false;
        let mut mirror_unsorted = false;
        for (src, d) in frame.draws.iter().enumerate() {
            let id = d[0];
            let Some(mesh) = meshes.get(id as usize).and_then(Option::as_ref) else {
                continue;
            };
            let flags = d[1];
            if flags & 1024 != 0 {
                continue;
            }
            let skinned = mesh.flags & MESH_SKINNED != 0;
            if skinned && !self.shaders.skinning {
                return false;
            }
            elements += u64::from(mesh.count) * u64::from(1 + ((flags >> 12) & 1) + ((flags >> 13) & 1));
            if elements > MAX_ELEMENTS {
                return false;
            }
            let mirrored = flags & 512 != 0;
            if mirrored && self.mirror_solid.is_none() {
                return false;
            }
            let overlay = flags & 8 != 0;
            let alpha = flags & 2048 == 0 && (flags & 1 != 0 || mesh.flags & 2 != 0);
            let pass = if overlay { 2 } else if alpha { 1 } else { 0 };
            let raw_tex = d[3];
            let material = if raw_tex & 0xffff != 0 { raw_tex & 0xffff } else { mesh.texture };
            let aux = if self.shaders.aux_texture { raw_tex >> 16 } else { 0 };
            let shadow_kind = if flags & 4096 != 0 {
                if self.cutout.is_some() && (flags & DRAW_ALPHA_CUTOUT != 0 || mesh.flags & MESH_ALPHA_CUTOUT != 0) {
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
            let key = (u64::from(skinned) << 34)
                | (u64::from((material << 8) | aux) << 14)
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
                pass,
                bone_base: if skinned { flags >> 16 } else { 0 },
                shadow_kind,
                spot: flags & 8192 != 0,
                skinned,
            };
            if overlay {
                self.overlay_list.push(item);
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
                if self.field.is_none() || self.field_list.len() >= 8 {
                    return false;
                }
                self.field_list.push(item);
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
        if mirror_unsorted {
            self.mirror_list.sort_by_key(|it| it.key);
        }

        // Pre-populate material bind groups before borrowing `self.mat_groups`.
        for list in [
            &self.world_list,
            &self.mirror_list,
            &self.field_list,
            &self.sky_list,
            &self.mirror_sky_list,
            &self.mist_list,
            &self.overlay_list,
        ] {
            for item in list {
                ensure_material_group(
                    device,
                    &self.material_layout,
                    &self.repeat,
                    self.shaders.aux_texture,
                    &mut self.mat_groups,
                    textures,
                    item.material,
                    item.aux,
                );
            }
        }
        ensure_material_group(
            device,
            &self.material_layout,
            &self.repeat,
            self.shaders.aux_texture,
            &mut self.mat_groups,
            textures,
            0,
            0,
        );

        let mut slot = 0u32;
        let draws_raw = &mut self.draws_raw;
        let shadow_list = &mut self.shadow_list;
        let cutout_list = &mut self.cutout_list;
        let spot_list = &mut self.spot_list;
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
            }
        };
        pack(&mut self.world_list);
        pack(&mut self.mirror_list);
        pack(&mut self.field_list);
        pack(&mut self.sky_list);
        pack(&mut self.mirror_sky_list);
        pack(&mut self.mist_list);
        pack(&mut self.overlay_list);

        self.ensure_targets(device, &white.view, width, height);
        // Header: mat4x4f viewProj (64 B) + vec4f(camera.xyz, width) (16 B) + game uniforms.
        self.globals[..64].copy_from_slice(bytemuck::cast_slice(&frame.scene[..16]));
        self.globals[64..76].copy_from_slice(bytemuck::cast_slice(&frame.scene[16..19]));
        self.globals[76..80].copy_from_slice(&(width as f32).to_le_bytes());
        let u_len = frame.uniforms.len().min(MAX_UNIFORMS);
        self.globals[80..80 + u_len].copy_from_slice(&frame.uniforms[..u_len]);
        if u_len < self.last_uniform_len {
            self.globals[80 + u_len..80 + self.last_uniform_len].fill(0);
        }
        let write_u_len = 80 + u_len.max(self.last_uniform_len);
        self.last_uniform_len = u_len;
        queue.write_buffer(&self.scene_buffer, 0, &self.globals[..write_u_len]);
        if let Some(lights) = &self.lights_buffer {
            let l_len = frame
                .uniforms
                .len()
                .saturating_sub(MAX_UNIFORMS)
                .min(MAX_LIGHTS);
            let prev_l = self.last_lights_len;
            if l_len > 0 || prev_l > 0 {
                if l_len > 0 {
                    self.lights_scratch[..l_len]
                        .copy_from_slice(&frame.uniforms[MAX_UNIFORMS..MAX_UNIFORMS + l_len]);
                }
                if l_len < prev_l {
                    self.lights_scratch[l_len..prev_l].fill(0);
                }
                let write_l_len = l_len.max(prev_l).next_multiple_of(4).min(MAX_LIGHTS);
                self.last_lights_len = l_len;
                queue.write_buffer(lights, 0, &self.lights_scratch[..write_l_len]);
            }
        }
        let palette_offset = MAX_UNIFORMS + if self.lights_buffer.is_some() { MAX_LIGHTS } else { 0 };
        if let Some(pal) = &self.palette_buffer
            && frame.uniforms.len() > palette_offset
        {
            let p_len = (frame.uniforms.len() - palette_offset).min(MAX_PALETTE);
            queue.write_buffer(pal, 0, &frame.uniforms[palette_offset..palette_offset + p_len]);
        }
        if slot > 0 {
            queue.write_buffer(
                &self.draw_buffer,
                0,
                bytemuck::cast_slice(&self.draws_raw[..slot as usize * 24]),
            );
        }

        let targets = self.targets.as_ref().unwrap();
        let mat_groups = &self.mat_groups;
        let aux_enabled = self.shaders.aux_texture;
        let fallback_mat = mat_groups.get(&(0, 0)).unwrap();

        #[allow(clippy::too_many_arguments)]
        fn batch<'a>(
            pass: &mut gpu::RenderPass<'a>,
            pipeline: &'a gpu::RenderPipeline,
            group: &'a gpu::BindGroup,
            skin_pipeline: Option<&'a gpu::RenderPipeline>,
            skin_group: Option<&'a gpu::BindGroup>,
            items: &[Item],
            textured: bool,
            is_field: bool,
            meshes: &'a [Option<Geometry>],
            mat_groups: &'a HashMap<(u32, u32), gpu::BindGroup>,
            aux_enabled: bool,
            fallback_mat: &'a gpu::BindGroup,
        ) {
            let n = items.len();
            if n == 0 {
                return;
            }
            let mut active_skinned: Option<bool> = None;
            let mut last_mat: Option<(u32, u32)> = None;
            let mut last_mesh = u32::MAX;
            let mut i = 0;
            while i < n {
                let first = items[i];
                let mat_key = (first.material, if aux_enabled { first.aux } else { 0 });
                let mut end = i + 1;
                if is_field {
                    while end < n
                        && (!textured
                            || (items[end].material, if aux_enabled { items[end].aux } else { 0 })
                                == mat_key)
                        && items[end].k == first.k + (end - i) as u32
                    {
                        end += 1;
                    }
                    if active_skinned != Some(false) {
                        pass.set_pipeline(pipeline);
                        pass.set_bind_group(0, group, &[]);
                        active_skinned = Some(false);
                    }
                    if textured && last_mat != Some(mat_key) {
                        pass.set_bind_group(1, mat_groups.get(&mat_key).unwrap_or(fallback_mat), &[]);
                        last_mat = Some(mat_key);
                    }
                    pass.draw(0..3, first.k..first.k + (end - i) as u32);
                    i = end;
                    continue;
                }
                while end < n
                    && items[end].id == first.id
                    && items[end].skinned == first.skinned
                    && (!textured
                        || (items[end].material, if aux_enabled { items[end].aux } else { 0 })
                            == mat_key)
                    && items[end].k == first.k + (end - i) as u32
                {
                    end += 1;
                }
                let use_skin = first.skinned && skin_pipeline.is_some();
                if active_skinned != Some(use_skin) {
                    if use_skin {
                        pass.set_pipeline(skin_pipeline.unwrap());
                        pass.set_bind_group(0, skin_group.unwrap_or(group), &[]);
                    } else {
                        pass.set_pipeline(pipeline);
                        pass.set_bind_group(0, group, &[]);
                    }
                    active_skinned = Some(use_skin);
                }
                if textured && last_mat != Some(mat_key) {
                    pass.set_bind_group(1, mat_groups.get(&mat_key).unwrap_or(fallback_mat), &[]);
                    last_mat = Some(mat_key);
                }
                let mesh = meshes[first.id as usize].as_ref().unwrap();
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

        if !self.shadow_list.is_empty() || !self.cutout_list.is_empty() || !self.shadow_clear {
            let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                label: Some("Studio shadow"),
                color_attachments: &[],
                depth_stencil_attachment: Some(depth_att(&self.shadow_view, gpu::StoreOp::Store)),
                ..Default::default()
            });
            batch(
                &mut pass,
                &self.depth,
                &self.depth_group,
                self.skin_depth.as_ref(),
                self.skin_depth_group.as_ref(),
                &self.shadow_list,
                false,
                false,
                meshes,
                mat_groups,
                aux_enabled,
                fallback_mat,
            );
            if let Some(cutout) = &self.cutout
                && !self.cutout_list.is_empty()
            {
                batch(
                    &mut pass,
                    cutout,
                    &self.depth_group,
                    self.skin_cutout.as_ref(),
                    self.skin_depth_group.as_ref(),
                    &self.cutout_list,
                    true,
                    false,
                    meshes,
                    mat_groups,
                    aux_enabled,
                    fallback_mat,
                );
            }
            self.shadow_clear = self.shadow_list.is_empty() && self.cutout_list.is_empty();
        }
        if let Some(spot) = &self.spot
            && (!self.spot_list.is_empty() || !self.spot_clear)
        {
            let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                label: Some("Studio spot"),
                color_attachments: &[],
                depth_stencil_attachment: Some(depth_att(&self.lamp_shadow_view, gpu::StoreOp::Store)),
                ..Default::default()
            });
            batch(
                &mut pass,
                spot,
                &self.depth_group,
                self.skin_spot.as_ref(),
                self.skin_depth_group.as_ref(),
                &self.spot_list,
                false,
                false,
                meshes,
                mat_groups,
                aux_enabled,
                fallback_mat,
            );
            self.spot_clear = self.spot_list.is_empty();
        }
        if let Some(mirror_solid) = &self.mirror_solid {
            let has_mirror = !self.mirror_list.is_empty() || !self.mirror_sky_list.is_empty();
            if has_mirror || !self.mirror_clear {
                {
                    let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                        label: Some("Studio mirror"),
                        color_attachments: &[color_att(&targets.mirror)],
                        depth_stencil_attachment: Some(depth_att(&targets.mirror_z, gpu::StoreOp::Discard)),
                        ..Default::default()
                    });
                    batch(
                        &mut pass,
                        mirror_solid,
                        &targets.reflected,
                        self.skin_mirror.as_ref(),
                        Some(&targets.reflected),
                        &self.mirror_list,
                        true,
                        false,
                        meshes,
                        mat_groups,
                        aux_enabled,
                        fallback_mat,
                    );
                    let m_sky = self.mirror_sky_pipe.as_ref().unwrap_or(&self.sky_pipe);
                    batch(
                        &mut pass,
                        m_sky,
                        &targets.reflected,
                        None,
                        None,
                        &self.mirror_sky_list,
                        true,
                        false,
                        meshes,
                        mat_groups,
                        aux_enabled,
                        fallback_mat,
                    );
                }
                for (view, grp) in &targets.refl_steps {
                    screen(encoder, &self.copy_light, view, grp);
                }
                self.mirror_clear = !has_mirror;
            }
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
            let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                label: Some("Studio world"),
                color_attachments: att_slice,
                depth_stencil_attachment: Some(depth_att(&targets.z, gpu::StoreOp::Discard)),
                ..Default::default()
            });
            pass.set_viewport(0.0, 0.0, width as f32, height as f32, 0.02, 1.0);
            batch(
                &mut pass,
                &self.solid,
                &targets.world,
                self.skin_solid.as_ref(),
                Some(&targets.world),
                &self.world_list,
                true,
                false,
                meshes,
                mat_groups,
                aux_enabled,
                fallback_mat,
            );
            if let Some(field) = &self.field {
                batch(
                    &mut pass,
                    field,
                    &targets.world,
                    None,
                    None,
                    &self.field_list,
                    true,
                    true,
                    meshes,
                    mat_groups,
                    aux_enabled,
                    fallback_mat,
                );
            }
            batch(
                &mut pass,
                &self.sky_pipe,
                &targets.world,
                None,
                None,
                &self.sky_list,
                true,
                false,
                meshes,
                mat_groups,
                aux_enabled,
                fallback_mat,
            );
            batch(
                &mut pass,
                &self.mist,
                &targets.world,
                self.skin_mist.as_ref(),
                Some(&targets.world),
                &self.mist_list,
                true,
                false,
                meshes,
                mat_groups,
                aux_enabled,
                fallback_mat,
            );
            if !self.overlay_list.is_empty() {
                pass.set_viewport(0.0, 0.0, width as f32, height as f32, 0.0, 0.02);
                batch(
                    &mut pass,
                    &self.solid,
                    &targets.world,
                    self.skin_solid.as_ref(),
                    Some(&targets.world),
                    &self.overlay_list,
                    true,
                    false,
                    meshes,
                    mat_groups,
                    aux_enabled,
                    fallback_mat,
                );
            }
        }
        screen(encoder, &self.bright, &targets.glow, &targets.light_group);
        for (view, grp) in &targets.blur_steps {
            screen(encoder, &self.tent_light, view, grp);
        }
        if let (Some(rad_mip0), Some(rad_group)) = (&targets.radiance_mip0, &targets.radiance_group) {
            screen(encoder, &self.tent_light, rad_mip0, rad_group);
            for (view, grp) in &targets.radiance_steps {
                screen(encoder, &self.tent_light, view, grp);
            }
        }
        screen(encoder, &self.lens, target, &targets.final_group);
        true
    }
}
