// Compile the exact browser WGSL with the native player's wgpu version.
// This catches shader portability regressions and reports per-pipeline compile times.
use std::time::Instant;
use wgpu::*;

fn main() {
    let adapter = pollster::block_on(Instance::default().request_adapter(&Default::default()))
        .expect("GPU adapter");
    let (device, _) = pollster::block_on(adapter.request_device(&DeviceDescriptor::default()))
        .expect("GPU device");
    device.push_error_scope(ErrorFilter::Validation);
    let target = std::path::PathBuf::from(std::env::args_os().nth(1).expect("shader directory or .wasm"));
    let print_timings = std::env::args().any(|a| a == "--timings");
    let (world_src, lens_src, sky_wgsl, cutout_prepass_wgsl, cloud_half, materials) = if target.is_file() {
        let wasm = std::fs::read(&target).expect("read game wasm");
        let parsed = iris_games::runtime::lighting::game_shaders(&wasm)
            .expect("invalid or missing iris.gpu.v1 section in game wasm");
        (
            parsed.world,
            parsed.lens,
            parsed.sky_wgsl,
            parsed.cutout_prepass_wgsl,
            parsed.cloud_half,
            parsed.materials,
        )
    } else {
        let world_src = std::fs::read_to_string(target.join("world.wgsl")).expect("read world.wgsl");
        let lens_src = std::fs::read_to_string(target.join("lens.wgsl")).expect("read lens.wgsl");
        iris_games::runtime::lighting::bounded_shader(&world_src)
            .expect("world.wgsl violated iris.gpu.v1 WGSL safety rules");
        iris_games::runtime::lighting::bounded_shader(&lens_src)
            .expect("lens.wgsl violated iris.gpu.v1 WGSL safety rules");
        (world_src, lens_src, None, None, false, Vec::new())
    };
    let world = device.create_shader_module(ShaderModuleDescriptor {
        label: Some("world.wgsl"),
        source: ShaderSource::Wgsl(world_src.as_str().into()),
    });
    let lens = device.create_shader_module(ShaderModuleDescriptor {
        label: Some("lens.wgsl"),
        source: ShaderSource::Wgsl(lens_src.as_str().into()),
    });
    let vertex = [VertexBufferLayout {
        array_stride: 36,
        step_mode: VertexStepMode::Vertex,
        attributes: &vertex_attr_array![0=>Float32x3,1=>Float32x3,2=>Float32x2,3=>Unorm8x4],
    }];
    let total_t0 = Instant::now();
    let mut slowest = (String::new(), 0.0f64);
    for (vs, fs, format) in [
        ("shadow", None, TextureFormat::Rgba16Float),
        ("localShadow", None, TextureFormat::Rgba16Float),
        ("lampShadow", None, TextureFormat::Rgba16Float),
        (
            "cutoutShadow",
            Some("cutoutFragment"),
            TextureFormat::Rgba16Float,
        ),
        ("vertex", Some("fragment"), TextureFormat::Rgba16Float),
        ("vertex", Some("solidFragment"), TextureFormat::Rgba16Float),
        ("vertex", Some("altSolidFragment"), TextureFormat::Rgba16Float),
        (
            "vertex",
            Some("cutoutPrepassFragment"),
            TextureFormat::Rgba16Float,
        ),
        (
            "vertex",
            Some("cutoutSolidFragment"),
            TextureFormat::Rgba16Float,
        ),
        (
            "fieldVertex",
            Some("fieldFragment"),
            TextureFormat::Rgba16Float,
        ),
        ("vertex", Some("mirrorFragment"), TextureFormat::Rgba16Float),
        ("vertex", Some("skyFragment"), TextureFormat::Rgba16Float),
        ("vertex", Some("mistFragment"), TextureFormat::Rgba16Float),
        ("screen", Some("copy"), TextureFormat::Rgba8Unorm),
        ("screen", Some("copy"), TextureFormat::Rgba16Float),
        ("screen", Some("tent"), TextureFormat::Rgba16Float),
        ("screen", Some("bright"), TextureFormat::Rgba16Float),
        ("screen", Some("resolve"), TextureFormat::Rgba16Float),
        ("screen", Some("lens"), TextureFormat::Bgra8Unorm),
    ] {
        let scene = vs != "screen";
        let entry = fs.unwrap_or(vs);
        if matches!(
            entry,
            "fieldFragment"
                | "mirrorFragment"
                | "localShadow"
                | "lampShadow"
                | "cutoutFragment"
                | "solidFragment"
                | "altSolidFragment"
                | "cutoutPrepassFragment"
                | "cutoutSolidFragment"
        ) && !world_src.contains(&format!("fn {entry}("))
        {
            continue;
        }
        if entry == "resolve" && !lens_src.contains("fn resolve(") {
            continue;
        }
        let module = if scene { &world } else { &lens };
        let mrt = scene
            && world_src.contains("@location(1)")
            && matches!(
                fs,
                Some(
                    "fragment"
                        | "solidFragment"
                        | "altSolidFragment"
                        | "cutoutSolidFragment"
                        | "fieldFragment"
                        | "skyFragment"
                        | "mistFragment"
                )
            );
        let targets_single = [Some(format.into())];
        let targets_mrt = [Some(format.into()), Some(TextureFormat::Rgba8Unorm.into())];
        let targets: &[Option<ColorTargetState>] =
            if vs == "cutoutShadow" || fs == Some("cutoutPrepassFragment") {
                &[]
            } else if mrt {
            &targets_mrt
        } else {
            &targets_single
        };
        let p_t0 = Instant::now();
        let _pipeline = device.create_render_pipeline(&RenderPipelineDescriptor {
            label: Some(fs.unwrap_or(vs)),
            layout: None,
            vertex: VertexState {
                module,
                entry_point: Some(vs),
                compilation_options: Default::default(),
                buffers: if scene && vs != "fieldVertex" {
                    &vertex
                } else {
                    &[]
                },
            },
            fragment: fs.map(|name| FragmentState {
                module,
                entry_point: Some(name),
                compilation_options: Default::default(),
                targets,
            }),
            primitive: Default::default(),
            depth_stencil: scene.then_some(DepthStencilState {
                format: TextureFormat::Depth24Plus,
                depth_write_enabled: true,
                depth_compare: CompareFunction::LessEqual,
                stencil: Default::default(),
                bias: Default::default(),
            }),
            multisample: Default::default(),
            multiview: None,
            cache: None,
        });
        let p_ms = p_t0.elapsed().as_secs_f64() * 1000.0;
        if p_ms > slowest.1 {
            slowest = (entry.to_string(), p_ms);
        }
        if print_timings {
            println!("  {entry:24} {p_ms:6.1} ms");
        }
    }
    for m in &materials {
        let mat_mod_opt = m.wgsl.as_deref().map(|src| {
            device.create_shader_module(ShaderModuleDescriptor {
                label: Some(&m.name),
                source: ShaderSource::Wgsl(src.into()),
            })
        });
        let module = mat_mod_opt.as_ref().unwrap_or(&world);
        let vs = m.vertex.as_deref().unwrap_or("vertex");
        let mrt = m.wgsl.as_deref().unwrap_or(&world_src).contains("@location(1)");
        let targets_single = [Some(TextureFormat::Rgba16Float.into())];
        let targets_mrt = [
            Some(TextureFormat::Rgba16Float.into()),
            Some(TextureFormat::Rgba8Unorm.into()),
        ];
        let targets: &[Option<ColorTargetState>] = if mrt {
            &targets_mrt
        } else {
            &targets_single
        };
        let consts: &[(&str, f64)] = if m.lean { &[("LEAN", 1.0)] } else { &[] };
        let p_t0 = Instant::now();
        let _pipeline = device.create_render_pipeline(&RenderPipelineDescriptor {
            label: Some(&m.name),
            layout: None,
            vertex: VertexState {
                module,
                entry_point: Some(vs),
                compilation_options: Default::default(),
                buffers: &vertex,
            },
            fragment: Some(FragmentState {
                module,
                entry_point: Some(&m.fragment),
                compilation_options: PipelineCompilationOptions {
                    constants: consts,
                    ..Default::default()
                },
                targets,
            }),
            primitive: Default::default(),
            depth_stencil: Some(DepthStencilState {
                format: TextureFormat::Depth24Plus,
                depth_write_enabled: m.stage != iris_games::runtime::lighting::MaterialStage::Mist,
                depth_compare: CompareFunction::LessEqual,
                stencil: Default::default(),
                bias: Default::default(),
            }),
            multisample: Default::default(),
            multiview: None,
            cache: None,
        });
        let p_ms = p_t0.elapsed().as_secs_f64() * 1000.0;
        let label = format!("mat:{}", m.name);
        if p_ms > slowest.1 {
            slowest = (label.clone(), p_ms);
        }
        if print_timings {
            println!("  {label:24} {p_ms:6.1} ms");
        }
    }
    if let Some(src) = sky_wgsl.as_deref() {
        let sky_mod = device.create_shader_module(ShaderModuleDescriptor {
            label: Some("skyWgsl"),
            source: ShaderSource::Wgsl(src.into()),
        });
        let targets_mrt = [
            Some(TextureFormat::Rgba16Float.into()),
            Some(TextureFormat::Rgba8Unorm.into()),
        ];
        let p_t0 = Instant::now();
        let _pipeline = device.create_render_pipeline(&RenderPipelineDescriptor {
            label: Some("skyWgsl:skyFragment"),
            layout: None,
            vertex: VertexState {
                module: &sky_mod,
                entry_point: Some("vertex"),
                compilation_options: Default::default(),
                buffers: &vertex,
            },
            fragment: Some(FragmentState {
                module: &sky_mod,
                entry_point: Some("skyFragment"),
                compilation_options: Default::default(),
                targets: &targets_mrt,
            }),
            primitive: Default::default(),
            depth_stencil: Some(DepthStencilState {
                format: TextureFormat::Depth24Plus,
                depth_write_enabled: true,
                depth_compare: CompareFunction::LessEqual,
                stencil: Default::default(),
                bias: Default::default(),
            }),
            multisample: Default::default(),
            multiview: None,
            cache: None,
        });
        let p_ms = p_t0.elapsed().as_secs_f64() * 1000.0;
        if p_ms > slowest.1 {
            slowest = ("skyWgsl:skyFragment".to_string(), p_ms);
        }
        if print_timings {
            println!("  {:24} {p_ms:6.1} ms", "skyWgsl:skyFragment");
        }
        if cloud_half {
            let p_t0 = Instant::now();
            let _cpipe = device.create_render_pipeline(&RenderPipelineDescriptor {
                label: Some("skyWgsl:clouds"),
                layout: None,
                vertex: VertexState {
                    module: &sky_mod,
                    entry_point: Some("cloudScreen"),
                    compilation_options: Default::default(),
                    buffers: &[],
                },
                fragment: Some(FragmentState {
                    module: &sky_mod,
                    entry_point: Some("clouds"),
                    compilation_options: Default::default(),
                    targets: &[Some(TextureFormat::Rgba16Float.into())],
                }),
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                multiview: None,
                cache: None,
            });
            let p_ms = p_t0.elapsed().as_secs_f64() * 1000.0;
            if p_ms > slowest.1 {
                slowest = ("skyWgsl:clouds".to_string(), p_ms);
            }
            if print_timings {
                println!("  {:24} {p_ms:6.1} ms", "skyWgsl:clouds");
            }
        }
    }
    if let Some(src) = cutout_prepass_wgsl.as_deref() {
        let cp_mod = device.create_shader_module(ShaderModuleDescriptor {
            label: Some("cutoutPrepassWgsl"),
            source: ShaderSource::Wgsl(src.into()),
        });
        let p_t0 = Instant::now();
        let _pipeline = device.create_render_pipeline(&RenderPipelineDescriptor {
            label: Some("cutoutPrepassWgsl"),
            layout: None,
            vertex: VertexState {
                module: &cp_mod,
                entry_point: Some("vertex"),
                compilation_options: Default::default(),
                buffers: &vertex,
            },
            fragment: Some(FragmentState {
                module: &cp_mod,
                entry_point: Some("cutoutPrepassFragment"),
                compilation_options: Default::default(),
                targets: &[],
            }),
            primitive: Default::default(),
            depth_stencil: Some(DepthStencilState {
                format: TextureFormat::Depth24Plus,
                depth_write_enabled: true,
                depth_compare: CompareFunction::LessEqual,
                stencil: Default::default(),
                bias: Default::default(),
            }),
            multisample: Default::default(),
            multiview: None,
            cache: None,
        });
        let p_ms = p_t0.elapsed().as_secs_f64() * 1000.0;
        if p_ms > slowest.1 {
            slowest = ("cutoutPrepassWgsl".to_string(), p_ms);
        }
        if print_timings {
            println!("  {:24} {p_ms:6.1} ms", "cutoutPrepassWgsl");
        }
    }
    if let Some(error) = pollster::block_on(device.pop_error_scope()) {
        panic!("{error}");
    }
    let total_ms = total_t0.elapsed().as_secs_f64() * 1000.0;
    println!(
        "WGSL pipelines validated on {:?} ({total_ms:.1} ms total, slowest: {} {:.1} ms)",
        adapter.get_info().backend,
        slowest.0,
        slowest.1
    );
}
