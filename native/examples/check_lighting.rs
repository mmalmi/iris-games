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
    let directory = std::path::PathBuf::from(std::env::args_os().nth(1).expect("shader directory"));
    let print_timings = std::env::args().any(|a| a == "--timings");
    let shader = |file: &str| {
        let source = std::fs::read_to_string(directory.join(file)).expect("read game shader");
        iris_games::runtime::lighting::bounded_shader(&source)
            .unwrap_or_else(|| panic!("{file} violated iris.gpu.v1 WGSL safety rules"));
        device.create_shader_module(ShaderModuleDescriptor {
            label: Some(file),
            source: ShaderSource::Wgsl(source.into()),
        })
    };
    let world = shader("world.wgsl");
    let lens = shader("lens.wgsl");
    let world_src = std::fs::read_to_string(directory.join("world.wgsl")).unwrap();
    let lens_src = std::fs::read_to_string(directory.join("lens.wgsl")).unwrap();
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
