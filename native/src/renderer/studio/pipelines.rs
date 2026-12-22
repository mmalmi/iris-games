//! Pipeline builders, bind-group layouts, and render-target pyramids for native Studio.
use super::super::DEPTH;
use crate::runtime::lighting::GameShaders;
use wgpu as gpu;

pub(super) const HDR: gpu::TextureFormat = gpu::TextureFormat::Rgba16Float;
pub(super) const GBUF: gpu::TextureFormat = gpu::TextureFormat::Rgba8Unorm;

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

pub(super) struct StudioPipelines {
    pub material_layout: gpu::BindGroupLayout,
    pub shadow_scene_layout: gpu::BindGroupLayout,
    pub skin_shadow_scene_layout: Option<gpu::BindGroupLayout>,
    pub world_scene_layout: gpu::BindGroupLayout,
    pub gi_layout: Option<gpu::BindGroupLayout>,
    pub resolve_layout: Option<gpu::BindGroupLayout>,
    pub lens_layout: Option<gpu::BindGroupLayout>,
    pub depth: gpu::RenderPipeline,
    pub spot: Option<gpu::RenderPipeline>,
    pub lamp_depth: Option<gpu::RenderPipeline>,
    pub cutout: Option<gpu::RenderPipeline>,
    pub solid: gpu::RenderPipeline,
    pub solid_cutout: Option<gpu::RenderPipeline>,
    pub field: Option<gpu::RenderPipeline>,
    pub mirror_solid: Option<gpu::RenderPipeline>,
    pub sky_pipe: gpu::RenderPipeline,
    pub mirror_sky_pipe: Option<gpu::RenderPipeline>,
    pub mist: gpu::RenderPipeline,
    pub skin_depth: Option<gpu::RenderPipeline>,
    pub skin_spot: Option<gpu::RenderPipeline>,
    pub skin_lamp_depth: Option<gpu::RenderPipeline>,
    pub skin_cutout: Option<gpu::RenderPipeline>,
    pub skin_solid: Option<gpu::RenderPipeline>,
    pub skin_solid_cutout: Option<gpu::RenderPipeline>,
    pub skin_mirror: Option<gpu::RenderPipeline>,
    pub skin_mist: Option<gpu::RenderPipeline>,
    pub copy_light: gpu::RenderPipeline,
    pub tent_light: gpu::RenderPipeline,
    pub bright: gpu::RenderPipeline,
    pub gi_pipe: Option<gpu::RenderPipeline>,
    pub resolve: Option<gpu::RenderPipeline>,
    pub lens: gpu::RenderPipeline,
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
    pub fn build(
        device: &gpu::Device,
        hdr_rgb: gpu::TextureFormat,
        output: gpu::TextureFormat,
        shaders: &GameShaders,
    ) -> Self {
        let module = device.create_shader_module(gpu::ShaderModuleDescriptor {
            label: Some("iris.gpu.v1 world"),
            source: gpu::ShaderSource::Wgsl(shaders.world.as_str().into()),
        });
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
            buffer_entry(0, gpu::ShaderStages::VERTEX_FRAGMENT, gpu::BufferBindingType::Uniform),
            buffer_entry(1, gpu::ShaderStages::VERTEX, ro_storage),
        ];
        let palette_entry = buffer_entry(7, gpu::ShaderStages::VERTEX, ro_storage);
        let lights_entry = buffer_entry(8, gpu::ShaderStages::VERTEX_FRAGMENT, ro_storage);
        let mut shadow_entries = vec![scene_entries[0], scene_entries[1]];
        if shaders.lights {
            shadow_entries.push(lights_entry);
        }
        let shadow_scene_layout = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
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
        if shaders.lamp_shadow {
            world_entries.push(tex_entry(9, gpu::TextureSampleType::Depth));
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
        let world_layout = pipe_layout(&[&world_scene_layout, &material_layout]);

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
        let lamp_depth = shaders.lamp_shadow.then(|| {
            make_pipe("lampShadow", &shadow_layout, "lampShadow", &static_vbuf, None, &[], depth_state(true, 1, 1.4))
        });
        let cutout = shaders.cutout_shadow.then(|| {
            make_pipe("cutoutShadow", &cutout_layout, "cutoutShadow", &static_vbuf, Some("cutoutFragment"), &[], depth_state(true, 1, 1.55))
        });
        let solid = make_pipe("solid", &world_layout, "vertex", &static_vbuf, Some("fragment"), solid_targets, depth_state(true, 0, 0.0));
        let solid_cutout = shaders.cutout_solid.then(|| {
            make_pipe("solidCutout", &world_layout, "vertex", &static_vbuf, Some("cutoutSolidFragment"), solid_targets, depth_state(true, 0, 0.0))
        });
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

        let (skin_depth, skin_spot, skin_lamp_depth, skin_cutout, skin_solid, skin_solid_cutout, skin_mirror, skin_mist) =
            if let Some(skin_sl) = &skin_shadow_scene_layout {
                let skin_shadow_layout = pipe_layout(&[skin_sl]);
                let skin_cutout_layout = pipe_layout(&[skin_sl, &material_layout]);
                (
                    Some(make_pipe("skinShadow", &skin_shadow_layout, "skinShadow", &skin_vbuf, None, &[], depth_state(true, 1, 1.55))),
                    shaders.local_shadow.then(|| make_pipe("skinLocalShadow", &skin_shadow_layout, "skinLocalShadow", &skin_vbuf, None, &[], depth_state(true, 1, 1.4))),
                    shaders.lamp_shadow.then(|| make_pipe("skinLampShadow", &skin_shadow_layout, "skinLampShadow", &skin_vbuf, None, &[], depth_state(true, 1, 1.4))),
                    shaders.cutout_shadow.then(|| make_pipe("skinCutoutShadow", &skin_cutout_layout, "skinCutoutShadow", &skin_vbuf, Some("cutoutFragment"), &[], depth_state(true, 1, 1.55))),
                    Some(make_pipe("skinSolid", &world_layout, "skinVertex", &skin_vbuf, Some("fragment"), solid_targets, depth_state(true, 0, 0.0))),
                    shaders.cutout_solid.then(|| make_pipe("skinSolidCutout", &world_layout, "skinVertex", &skin_vbuf, Some("cutoutSolidFragment"), solid_targets, depth_state(true, 0, 0.0))),
                    shaders.reflection.then(|| make_pipe("skinMirror", &world_layout, "skinVertex", &skin_vbuf, Some("mirrorFragment"), &hdr_rgb_target, depth_state(true, 0, 0.0))),
                    Some(make_pipe("skinMist", &world_layout, "skinVertex", &skin_vbuf, Some("mistFragment"), mist_targets, depth_state(false, 0, 0.0))),
                )
            } else {
                (None, None, None, None, None, None, None, None)
            };

        let fullscreen = |entry: &str, fmt: gpu::TextureFormat, layout: Option<&gpu::PipelineLayout>| {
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
                cache: None,
            })
        };
        let copy_light = fullscreen("copy", hdr_rgb, None);
        let tent_light = fullscreen("tent", hdr_rgb, None);
        let bright = fullscreen("bright", hdr_rgb, None);
        let (gi_layout, gi_pipe, resolve_layout, resolve) = if shaders.temporal {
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
            let (gl, gp) = if shaders.gi_half {
                let gl = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
                    label: Some("Studio gi"),
                    entries: &entries,
                });
                let gpl = pipe_layout(&[&gl]);
                let gp = fullscreen("gi", HDR, Some(&gpl));
                entries.push(tex_entry(9, float_tex));
                (Some(gl), Some(gp))
            } else {
                (None, None)
            };
            let layout = device.create_bind_group_layout(&gpu::BindGroupLayoutDescriptor {
                label: Some("Studio resolve"),
                entries: &entries,
            });
            let p_layout = pipe_layout(&[&layout]);
            let pipe = fullscreen("resolve", HDR, Some(&p_layout));
            (gl, gp, Some(layout), Some(pipe))
        } else {
            (None, None, None, None)
        };
        let (lens_layout, lens) = if shaders.post_scene || shaders.gbuffer {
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
            let pipe = fullscreen("lens", output, Some(&p_layout));
            (Some(layout), pipe)
        } else {
            (None, fullscreen("lens", output, None))
        };

        Self {
            material_layout,
            shadow_scene_layout,
            skin_shadow_scene_layout,
            world_scene_layout,
            gi_layout,
            resolve_layout,
            lens_layout,
            depth,
            spot,
            lamp_depth,
            cutout,
            solid,
            solid_cutout,
            field,
            mirror_solid,
            sky_pipe,
            mirror_sky_pipe,
            mist,
            skin_depth,
            skin_spot,
            skin_lamp_depth,
            skin_cutout,
            skin_solid,
            skin_solid_cutout,
            skin_mirror,
            skin_mist,
            copy_light,
            tent_light,
            bright,
            gi_pipe,
            resolve,
            lens,
        }
    }
}
