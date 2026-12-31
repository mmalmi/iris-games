//! Exercise the real GPU pipeline on a small offscreen attachment.
use super::*;
use crate::frame::{Hud, Texture};
use crate::runtime::lighting::{DEFAULT_GPU_LIGHTS, DEFAULT_GPU_UNIFORMS, MAX_GPU_UNIFORMS};

#[test]
fn pipeline_progress_counts_completed_jobs_across_workers() {
    let progress = ShaderProgress::default();
    assert_eq!(progress.fraction(), 0.);
    progress.begin(8);
    std::thread::scope(|scope| {
        for _ in 0..3 {
            scope.spawn(|| progress.finish_pipeline());
        }
    });
    assert_eq!(progress.fraction(), 0.375);
    for _ in 3..8 {
        progress.finish_pipeline();
    }
    assert_eq!(progress.fraction(), 1.);
}

fn test_font() -> Result<Vec<u8>> {
    for path in [
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/usr/share/fonts/Adwaita/AdwaitaSans-Regular.ttf",
        "/usr/share/fonts/TTF/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/noto/NotoSans-Regular.ttf",
    ] {
        if let Ok(bytes) = std::fs::read(path) {
            return Ok(bytes);
        }
    }
    anyhow::bail!("no test system font found")
}

#[test]
fn renders_indexed_geometry_and_hud_on_metal() -> Result<()> {
    let font = test_font()?;
    let instance = gpu::Instance::default();
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
    let format = gpu::TextureFormat::Rgba8Unorm;
    let mut graphics = Graphics::new(&adapter, format, &font)?;
    let target = graphics.device.create_texture(&gpu::TextureDescriptor {
        label: None,
        size: gpu::Extent3d {
            width: 64,
            height: 64,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: gpu::TextureDimension::D2,
        format,
        usage: gpu::TextureUsages::RENDER_ATTACHMENT | gpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let mut frame = Frame::default();
    let mut draw = [0u32; 20];
    draw[0] = 1;
    draw[1] = 2; // unlit
    for i in [0, 5, 10, 15] {
        frame.scene[i] = 1f32.to_bits();
        draw[i + 4] = 1f32.to_bits();
    }
    frame.scene[26] = 0xff0000ff; // red background
    let mut vertices = Vec::new();
    for (x, y) in [(-0.75f32, -0.75f32), (0.75, -0.75), (0., 0.75)] {
        vertices.extend_from_slice(bytemuck::bytes_of(&[
            x.to_bits(),
            y.to_bits(),
            0,
            0,
            0,
            0,
            0,
            0,
            0xff00ff00,
        ]));
    }
    frame.meshes.push(Mesh::Upload {
        id: 1,
        texture: 0,
        flags: 0,
        vertices,
        indices: bytemuck::bytes_of(&[0u32, 1, 2]).to_vec(),
    });
    frame.draws.push(draw);
    frame.textures.push(Texture {
        id: 1,
        width: 2,
        height: 2,
        flags: 7,
        rgba: [0, 0, 255, 255].repeat(4),
        mips: Vec::new(),
    });
    let mut indexed_data = vec![0u8; 1024 + 4];
    indexed_data[7 * 4..7 * 4 + 4].copy_from_slice(&[255, 0, 255, 255]); // palette[7] = magenta
    indexed_data[1024..1028].copy_from_slice(&[7, 7, 7, 7]);
    frame.textures.push(Texture {
        id: 2,
        width: 2,
        height: 2,
        flags: 9, // TEX_NEAREST | TEX_INDEXED
        rgba: indexed_data,
        mips: Vec::new(),
    });
    frame.hud.push(Hud::Rect {
        xywh: [0., 0., 6., 6.],
        color: 0xffffff00,
    });
    frame.hud.push(Hud::Sprite {
        xywh: [58., 0., 6., 6.],
        texture: 1,
        uv: [0., 0., 1., 1.],
        color: u32::MAX,
    });
    frame.hud.push(Hud::Sprite {
        xywh: [58., 58., 6., 6.],
        texture: 2,
        uv: [0., 0., 1., 1.],
        color: u32::MAX,
    });
    frame.hud.push(Hud::Text {
        x: 2.,
        y: 48.,
        size: 10.,
        color: u32::MAX,
        align: 0,
        flags: 0,
        text: "Iris".into(),
    });
    frame.hud.push(Hud::Text {
        x: 34.,
        y: 48.,
        size: 14.,
        color: u32::MAX,
        align: 0,
        flags: 0,
        text: "Go".into(),
    });
    frame.hud.push(Hud::Text {
        x: 2.,
        y: 36.,
        size: 10.,
        color: u32::MAX,
        align: 0,
        flags: 0,
        text: "Ok".into(),
    });
    // A flat frame must leave the depth pipelines unallocated and use a
    // single channel for text, even when switching to a 3D game next.
    assert_eq!(
        graphics.atlas.sheet.texture.format(),
        gpu::TextureFormat::R8Unorm
    );
    graphics.draw(
        &Frame::default(),
        &target.create_view(&Default::default()),
        None,
        [64, 64],
        [64., 64.],
        1.,
    )?;
    assert!(graphics.world.is_none());
    graphics.upload(&frame)?;
    graphics.draw(
        &frame,
        &target.create_view(&Default::default()),
        Some(&graphics.depth_target(64, 64)),
        [64, 64],
        [64., 64.],
        1.,
    )?;

    let device = &graphics.device;
    let buffer = device.create_buffer(&gpu::BufferDescriptor {
        label: None,
        size: 64 * 256,
        usage: gpu::BufferUsages::COPY_DST | gpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut encoder = device.create_command_encoder(&Default::default());
    encoder.copy_texture_to_buffer(
        target.as_image_copy(),
        gpu::TexelCopyBufferInfo {
            buffer: &buffer,
            layout: gpu::TexelCopyBufferLayout {
                bytes_per_row: Some(256),
                ..Default::default()
            },
        },
        target.size(),
    );
    graphics.queue.submit([encoder.finish()]);
    buffer.map_async(gpu::MapMode::Read, .., |res| res.unwrap());
    device.poll(gpu::PollType::Wait)?;
    let pixels = buffer.slice(..).get_mapped_range();
    let pixel = |x: usize, y: usize| pixels[y * 256 + x * 4..y * 256 + x * 4 + 4].to_vec();
    assert_eq!(pixel(1, 1), [0, 255, 255, 255]);
    assert_eq!(pixel(60, 1), [0, 0, 255, 255]);
    assert_eq!(pixel(60, 60), [255, 0, 255, 255]);
    assert_eq!(pixel(32, 32), [0, 255, 0, 255]);
    assert_eq!(pixel(32, 0), [255, 0, 0, 255]);
    assert!((48..64).any(|y| (0..24).any(|x| pixel(x, y)[1] > 128)));
    Ok(())
}

#[test]
fn batches_only_adjacent_compatible_draws_within_each_pass() {
    let mut draws = [[0u32; 20]; 6];
    draws[1][2] = 0xff00ff00;
    draws[2][4] = 1f32.to_bits();
    draws[3][3] = 8;
    draws[4][1] = super::OVERLAY;
    draws[5][0] = 1;
    assert_eq!(instance_end(&draws, 0, 6), 3);
    assert_eq!(instance_end(&draws, 0, 2), 2);
    assert_eq!(instance_end(&draws, 3, 6), 4);
    assert_eq!(instance_end(&draws, 4, 6), 5);
}

#[test]
fn native_studio_renders_custom_wgsl_and_hud_clip_on_metal() -> Result<()> {
    let font = test_font()?;
    let instance = gpu::Instance::default();
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
    let format = gpu::TextureFormat::Rgba8Unorm;
    let mut graphics = Graphics::new(&adapter, format, &font)?;
    let world_wgsl = r#"
struct Globals { vp: mat4x4f, eye: vec4f, tint: vec4f }
struct Instance { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(0) @binding(5) var local_shadows: texture_depth_2d;
@group(0) @binding(6) var iso_repeat: sampler;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct V { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @builtin(instance_index) idx: u32 }
struct F { @builtin(position) clip: vec4f, @location(0) color: vec4f }
@vertex fn shadow(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn vertex(v: V) -> F { return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0), g.tint); }
@fragment fn fragment(f: F) -> @location(0) vec4f { return f.color; }
@fragment fn skyFragment(f: F) -> @location(0) vec4f { return f.color; }
@fragment fn mistFragment(f: F) -> @location(0) vec4f { return f.color; }
"#;
    let lens_wgsl = r#"
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var glow: texture_2d<f32>;
struct Out { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Out {
    let x = f32((i & 1u) * 4u) - 1.0;
    let y = f32((i & 2u) * 2u) - 1.0;
    return Out(vec4f(x, y, 0.0, 1.0), vec2f(x * 0.5 + 0.5, 0.5 - y * 0.5));
}
@fragment fn copy(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn tent(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn bright(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) * 0.0; }
@fragment fn lens(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) + textureSample(glow, smp, o.uv) * 0.0; }
"#;
    graphics.set_shaders(Some(&GameShaders {
        world: world_wgsl.into(),
        lens: lens_wgsl.into(),
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        field: false,
        skinning: false,
        aux_texture: false,
        gbuffer: false,
        post_scene: false,
        lights: false,
        lamp_shadow: false,
        lamps: 1,
        uniform_bytes: DEFAULT_GPU_UNIFORMS,
        lights_bytes: DEFAULT_GPU_LIGHTS,
        temporal: false,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: false,
        cutout_solid: false,
        cutout_prepass: false,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    }));
    assert!(
        graphics.studio.is_some(),
        "native Studio should compile valid WGSL on Metal"
    );

    let target = graphics.device.create_texture(&gpu::TextureDescriptor {
        label: None,
        size: gpu::Extent3d {
            width: 64,
            height: 64,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: gpu::TextureDimension::D2,
        format,
        usage: gpu::TextureUsages::RENDER_ATTACHMENT | gpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let mut frame = Frame::default();
    frame.scene[19] = 256; // SCENE_GPU
    for i in [0, 5, 10, 15] {
        frame.scene[i] = 1f32.to_bits();
    }
    // Custom uniform tint = pure cyan (0, 1, 1, 1)
    frame.uniforms = bytemuck::cast_slice(&[0.0f32, 1.0, 1.0, 1.0]).to_vec();
    let mut draw = [0u32; 20];
    draw[0] = 1;
    draw[1] = 4096; // directional shadow + world
    draw[2] = u32::MAX;
    for i in [0, 5, 10, 15] {
        draw[i + 4] = 1f32.to_bits();
    }
    let mut vertices = Vec::new();
    for (x, y) in [(-1.0f32, -1.0f32), (3.0, -1.0), (-1.0, 3.0)] {
        vertices.extend_from_slice(bytemuck::bytes_of(&[
            x.to_bits(),
            y.to_bits(),
            0.5f32.to_bits(),
            0,
            0,
            0,
            0,
            0,
            u32::MAX,
        ]));
    }
    frame.meshes.push(Mesh::Upload {
        id: 1,
        texture: 0,
        flags: 0,
        vertices,
        indices: vec![],
    });
    frame.draws.push(draw);
    // Clipped red HUD rect: clip [0, 0, 16, 16] clips a 32x32 red rect so (8,8) is red and (24,24) stays cyan!
    frame.hud.push(Hud::Clip {
        xywh: [0., 0., 16., 16.],
    });
    frame.hud.push(Hud::Rect {
        xywh: [0., 0., 32., 32.],
        color: 0xff0000ff,
    });
    frame.hud.push(Hud::Clip {
        xywh: [0., 0., 0., 0.],
    });

    graphics.upload(&frame)?;
    graphics.draw(
        &frame,
        &target.create_view(&Default::default()),
        None,
        [64, 64],
        [64., 64.],
        1.,
    )?;

    let device = &graphics.device;
    let buffer = device.create_buffer(&gpu::BufferDescriptor {
        label: None,
        size: 64 * 256,
        usage: gpu::BufferUsages::COPY_DST | gpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut encoder = device.create_command_encoder(&Default::default());
    encoder.copy_texture_to_buffer(
        target.as_image_copy(),
        gpu::TexelCopyBufferInfo {
            buffer: &buffer,
            layout: gpu::TexelCopyBufferLayout {
                bytes_per_row: Some(256),
                ..Default::default()
            },
        },
        target.size(),
    );
    graphics.queue.submit([encoder.finish()]);
    buffer.map_async(gpu::MapMode::Read, .., |res| res.unwrap());
    device.poll(gpu::PollType::Wait)?;
    let pixels = buffer.slice(..).get_mapped_range();
    let pixel = |x: usize, y: usize| pixels[y * 256 + x * 4..y * 256 + x * 4 + 4].to_vec();
    assert_eq!(
        pixel(8, 8),
        [255, 0, 0, 255],
        "inside HUD_CLIP should be red"
    );
    assert_eq!(
        pixel(24, 24),
        [0, 255, 255, 255],
        "outside HUD_CLIP should show Studio cyan"
    );
    assert_eq!(
        pixel(48, 48),
        [0, 255, 255, 255],
        "Studio custom WGSL rendered to target"
    );
    Ok(())
}

#[test]
fn native_studio_gbuffer_post_scene_and_dynamic_lights_on_metal() -> Result<()> {
    let font = test_font()?;
    let instance = gpu::Instance::default();
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
    let format = gpu::TextureFormat::Rgba8Unorm;
    let mut graphics = Graphics::new(&adapter, format, &font)?;

    let world_wgsl = r#"
struct Globals { vp: mat4x4f, eye: vec4f, postTint: vec4f }
struct Instance { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(0) @binding(5) var local_shadows: texture_depth_2d;
@group(0) @binding(6) var iso_repeat: sampler;
@group(0) @binding(7) var<storage, read> palette: array<mat4x4f>;
@group(0) @binding(8) var<storage, read> dyn_lights: array<vec4f>;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct V { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @builtin(instance_index) idx: u32 }
struct SV { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @location(4) j: vec4u, @location(5) w: vec4f, @builtin(instance_index) idx: u32 }
struct F { @builtin(position) clip: vec4f, @location(0) color: vec4f }
struct GOut { @location(0) color: vec4f, @location(1) gbuf: vec4f }
@vertex fn shadow(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn skinShadow(v: SV) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * palette[0] * vec4f(v.pos, 1.0); }
@vertex fn vertex(v: V) -> F { return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0), v.c); }
@vertex fn skinVertex(v: SV) -> F {
    let m = palette[0];
    return F(g.vp * objects[v.idx].model * m * vec4f(v.pos, 1.0), vec4f(m[0][0], m[1][1], m[2][2], 1.0));
}
@vertex fn fieldVertex(@builtin(vertex_index) i: u32, @builtin(instance_index) idx: u32) -> F {
    let x = f32((i & 1u) * 4u) - 1.0;
    let y = f32((i & 2u) * 2u) - 1.0;
    return F(vec4f(x, y, 0.5, 1.0), objects[idx].tint);
}
@fragment fn fragment(f: F) -> GOut {
    let lit = dyn_lights[0].rgb + dyn_lights[2].rgb;
    return GOut(vec4f(lit, 1.0), vec4f(0.25, 0.75, 0.5, 1.0));
}
@fragment fn fieldFragment(f: F) -> GOut { return GOut(f.color, vec4f(0.5, 0.5, 1.0, 0.0)); }
@fragment fn mirrorFragment(f: F) -> @location(0) vec4f { return f.color; }
@fragment fn skyFragment(f: F) -> GOut { return GOut(f.color, vec4f(0.5, 0.5, 1.0, 0.0)); }
@fragment fn mistFragment(f: F) -> GOut { return GOut(vec4f(0.0, 0.0, 0.0, 0.0), vec4f(0.0, 0.0, 0.0, 0.0)); }
"#;
    let lens_wgsl = r#"
struct Globals { vp: mat4x4f, eye: vec4f, postTint: vec4f }
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var glow: texture_2d<f32>;
@group(0) @binding(3) var<uniform> g: Globals;
@group(0) @binding(4) var gbuf: texture_2d<f32>;
@group(0) @binding(5) var radiance: texture_2d<f32>;
struct Out { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Out {
    let x = f32((i & 1u) * 4u) - 1.0;
    let y = f32((i & 2u) * 2u) - 1.0;
    return Out(vec4f(x, y, 0.0, 1.0), vec2f(x * 0.5 + 0.5, 0.5 - y * 0.5));
}
@fragment fn copy(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn tent(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn bright(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) * 0.0; }
@fragment fn lens(o: Out) -> @location(0) vec4f {
    let c = textureSample(src, smp, o.uv);
    let gb = textureSample(gbuf, smp, o.uv);
    let rad = textureSampleLevel(radiance, smp, o.uv, 2.0);
    let _gl = textureSample(glow, smp, o.uv);
    // Left half outputs radiance.rg + postTint.b (tests lights + radiance mip + postScene);
    // right half outputs gbuf.rgb (tests MRT write + clear).
    if o.uv.x < 0.5 {
        return vec4f(rad.r, rad.g, g.postTint.b, 1.0);
    }
    return vec4f(gb.r, gb.g, gb.b, 1.0) + c * 0.0 + _gl * 0.0;
}
"#;
    graphics.set_shaders(Some(&GameShaders {
        world: world_wgsl.into(),
        lens: lens_wgsl.into(),
        reflection: true,
        local_shadow: false,
        cutout_shadow: false,
        field: true,
        skinning: true,
        aux_texture: false,
        gbuffer: true,
        post_scene: true,
        lights: true,
        lamp_shadow: false,
        lamps: 1,
        uniform_bytes: DEFAULT_GPU_UNIFORMS,
        lights_bytes: DEFAULT_GPU_LIGHTS,
        temporal: false,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: false,
        cutout_solid: false,
        cutout_prepass: false,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    }));
    assert!(
        graphics.studio.is_some(),
        "native Studio should compile MRT gbuffer + postScene + dynamic lights + reflection + skinning on Metal"
    );

    let target = graphics.device.create_texture(&gpu::TextureDescriptor {
        label: None,
        size: gpu::Extent3d {
            width: 64,
            height: 64,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: gpu::TextureDimension::D2,
        format,
        usage: gpu::TextureUsages::RENDER_ATTACHMENT | gpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });

    let read_pixels = |graphics: &Graphics| -> Result<Vec<u8>> {
        let device = &graphics.device;
        let buffer = device.create_buffer(&gpu::BufferDescriptor {
            label: None,
            size: 64 * 256,
            usage: gpu::BufferUsages::COPY_DST | gpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_buffer(
            target.as_image_copy(),
            gpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: gpu::TexelCopyBufferLayout {
                    bytes_per_row: Some(256),
                    ..Default::default()
                },
            },
            target.size(),
        );
        graphics.queue.submit([encoder.finish()]);
        buffer.map_async(gpu::MapMode::Read, .., |res| res.unwrap());
        device.poll(gpu::PollType::Wait)?;
        let out = buffer.slice(..).get_mapped_range().to_vec();
        Ok(out)
    };

    // Triangle covering left 3/4 of screen (x in [-1, 0.5], y in [-1, 1]) so right strip stays cleared gbuf!
    let mut vertices = Vec::new();
    for (x, y) in [
        (-1.0f32, -1.0f32),
        (0.5, -1.0),
        (0.5, 1.0),
        (-1.0, -1.0),
        (0.5, 1.0),
        (-1.0, 1.0),
    ] {
        vertices.extend_from_slice(bytemuck::bytes_of(&[
            x.to_bits(),
            y.to_bits(),
            0.5f32.to_bits(),
            0,
            0,
            0,
            0,
            0,
            u32::MAX,
        ]));
    }
    let mut frame = Frame::default();
    frame.scene[19] = 256 | 512; // SCENE_GPU | SCENE_GPU_PALETTE
    for i in [0, 5, 10, 15] {
        frame.scene[i] = 1f32.to_bits();
    }
    // 4096 uniforms (postTint.b = 0.5) + 1024 lights (light0 = red, light1 = green) + 64 palette (identity).
    let mut uniforms = vec![0u8; 4096 + 1024 + 64];
    uniforms[..16].copy_from_slice(bytemuck::cast_slice(&[0.0f32, 0.0, 0.5, 1.0]));
    uniforms[4096..4096 + 16].copy_from_slice(bytemuck::cast_slice(&[1.0f32, 0.0, 0.0, 1.0]));
    uniforms[4096 + 32..4096 + 48].copy_from_slice(bytemuck::cast_slice(&[0.0f32, 1.0, 0.0, 1.0]));
    let mut id_mat = [0f32; 16];
    id_mat[0] = 1.0;
    id_mat[5] = 1.0;
    id_mat[10] = 1.0;
    id_mat[15] = 1.0;
    uniforms[4096 + 1024..4096 + 1024 + 64].copy_from_slice(bytemuck::cast_slice(&id_mat));
    frame.uniforms = uniforms;
    let mut draw = [0u32; 20];
    draw[0] = 1;
    draw[1] = 0;
    draw[2] = u32::MAX;
    for i in [0, 5, 10, 15] {
        draw[i + 4] = 1f32.to_bits();
    }
    frame.meshes.push(Mesh::Upload {
        id: 1,
        texture: 0,
        flags: 0,
        vertices,
        indices: vec![],
    });
    frame.draws.push(draw);

    graphics.upload(&frame)?;
    graphics.draw(
        &frame,
        &target.create_view(&Default::default()),
        None,
        [64, 64],
        [64., 64.],
        1.,
    )?;

    let px0 = read_pixels(&graphics)?;
    fn at(buf: &[u8], x: usize, y: usize) -> &[u8] {
        &buf[y * 256 + x * 4..y * 256 + x * 4 + 4]
    }
    // Left half (16, 32): radiance mip 2 has both light0 (R=255) + light1 (G=255), postTint B≈128.
    let p_left = at(&px0, 16, 32);
    assert!(
        p_left[0] > 200 && p_left[1] > 200,
        "lights 0+1 should appear in radiance mip: {p_left:?}"
    );
    assert!(
        (110..=145).contains(&p_left[2]),
        "postScene uniform binding 3 should tint blue: {p_left:?}"
    );
    // Right half covered by quad (40, 32): gbuf written by fragment = (0.25, 0.75, 0.5) ≈ (64, 191, 128).
    let p_gb = at(&px0, 40, 32);
    assert!(
        (55..=75).contains(&p_gb[0])
            && (180..=205).contains(&p_gb[1])
            && (118..=138).contains(&p_gb[2]),
        "gbuf MRT write: {p_gb:?}"
    );
    // Right edge uncovered by quad (60, 32): gbuf cleared to (0.5, 0.5, 1.0, 0.0) ≈ (128, 128, 255).
    let p_clear = at(&px0, 60, 32);
    assert!(
        (118..=138).contains(&p_clear[0]) && (118..=138).contains(&p_clear[1]) && p_clear[2] > 245,
        "gbuf clear value: {p_clear:?}"
    );

    // Frame 1: shorten lights tail to only light 0 (32 B past 4096) — light 1 (green) MUST be zero-padded!
    frame.meshes.clear();
    frame.uniforms.truncate(4096 + 32);
    graphics.draw(
        &frame,
        &target.create_view(&Default::default()),
        None,
        [64, 64],
        [64., 64.],
        1.,
    )?;
    let px1 = read_pixels(&graphics)?;
    let p_left1 = at(&px1, 16, 32);
    assert!(
        p_left1[0] > 200 && p_left1[1] < 10,
        "stale light 1 must be zero-padded: {p_left1:?}"
    );

    // Verify sparse lens layouts compile cleanly on Metal: post_scene-only and gbuffer-only.
    let lens_post_only = r#"
struct Globals { vp: mat4x4f, eye: vec4f, postTint: vec4f }
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var glow: texture_2d<f32>;
@group(0) @binding(3) var<uniform> g: Globals;
struct Out { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Out {
    let x = f32((i & 1u) * 4u) - 1.0;
    let y = f32((i & 2u) * 2u) - 1.0;
    return Out(vec4f(x, y, 0.0, 1.0), vec2f(x * 0.5 + 0.5, 0.5 - y * 0.5));
}
@fragment fn copy(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn tent(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn bright(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn lens(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) + textureSample(glow, smp, o.uv) * 0.0 + g.postTint * 0.0; }
"#;
    let world_simple = r#"
struct Globals { vp: mat4x4f, eye: vec4f }
struct Instance { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(0) @binding(5) var local_shadows: texture_depth_2d;
@group(0) @binding(6) var iso_repeat: sampler;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct V { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @builtin(instance_index) idx: u32 }
struct F { @builtin(position) clip: vec4f }
@vertex fn shadow(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn vertex(v: V) -> F { return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0)); }
@fragment fn fragment(f: F) -> @location(0) vec4f { return vec4f(1.0); }
@fragment fn skyFragment(f: F) -> @location(0) vec4f { return vec4f(1.0); }
@fragment fn mistFragment(f: F) -> @location(0) vec4f { return vec4f(1.0); }
"#;
    graphics.set_shaders(Some(&GameShaders {
        world: world_simple.into(),
        lens: lens_post_only.into(),
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        field: false,
        skinning: false,
        aux_texture: false,
        gbuffer: false,
        post_scene: true,
        lights: false,
        lamp_shadow: false,
        lamps: 1,
        uniform_bytes: DEFAULT_GPU_UNIFORMS,
        lights_bytes: DEFAULT_GPU_LIGHTS,
        temporal: false,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: false,
        cutout_solid: false,
        cutout_prepass: false,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    }));
    assert!(
        graphics.studio.is_some(),
        "post_scene-only Studio should compile on Metal"
    );

    let lens_gbuf_only = r#"
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var glow: texture_2d<f32>;
@group(0) @binding(4) var gbuf: texture_2d<f32>;
@group(0) @binding(5) var radiance: texture_2d<f32>;
struct Out { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Out {
    let x = f32((i & 1u) * 4u) - 1.0;
    let y = f32((i & 2u) * 2u) - 1.0;
    return Out(vec4f(x, y, 0.0, 1.0), vec2f(x * 0.5 + 0.5, 0.5 - y * 0.5));
}
@fragment fn copy(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn tent(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn bright(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn lens(o: Out) -> @location(0) vec4f {
    return textureSample(src, smp, o.uv) + textureSample(glow, smp, o.uv) * 0.0
         + textureSample(gbuf, smp, o.uv) * 0.0 + textureSample(radiance, smp, o.uv) * 0.0;
}
"#;
    let world_gbuf_only = r#"
struct Globals { vp: mat4x4f, eye: vec4f }
struct Instance { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(0) @binding(5) var local_shadows: texture_depth_2d;
@group(0) @binding(6) var iso_repeat: sampler;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct V { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @builtin(instance_index) idx: u32 }
struct F { @builtin(position) clip: vec4f }
struct GOut { @location(0) color: vec4f, @location(1) gbuf: vec4f }
@vertex fn shadow(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn vertex(v: V) -> F { return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0)); }
@fragment fn fragment(f: F) -> GOut { return GOut(vec4f(1.0), vec4f(0.5, 0.5, 1.0, 0.0)); }
@fragment fn skyFragment(f: F) -> GOut { return GOut(vec4f(1.0), vec4f(0.5, 0.5, 1.0, 0.0)); }
@fragment fn mistFragment(f: F) -> GOut { return GOut(vec4f(0.0), vec4f(0.0)); }
"#;
    graphics.set_shaders(Some(&GameShaders {
        world: world_gbuf_only.into(),
        lens: lens_gbuf_only.into(),
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        field: false,
        skinning: false,
        aux_texture: false,
        gbuffer: true,
        post_scene: false,
        lights: false,
        lamp_shadow: false,
        lamps: 1,
        uniform_bytes: DEFAULT_GPU_UNIFORMS,
        lights_bytes: DEFAULT_GPU_LIGHTS,
        temporal: false,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: false,
        cutout_solid: false,
        cutout_prepass: false,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    }));
    assert!(
        graphics.studio.is_some(),
        "gbuffer-only Studio should compile on Metal"
    );

    // Verify lamp_shadow (@binding(9)) + temporal (resolve ping-pong + 24-bit depth + Temporal uniform) on Metal.
    let world_temp = r#"
struct Globals { vp: mat4x4f, eye: vec4f }
struct Instance { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(0) @binding(5) var local_shadows: texture_depth_2d;
@group(0) @binding(6) var iso_repeat: sampler;
@group(0) @binding(9) var spot_lamp: texture_depth_2d;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct V { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @builtin(instance_index) idx: u32 }
struct F { @builtin(position) clip: vec4f }
struct GOut { @location(0) color: vec4f, @location(1) gbuf: vec4f }
@vertex fn shadow(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn lampShadow(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn vertex(v: V) -> F { return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0)); }
@fragment fn fragment(f: F) -> GOut {
    let s = textureSampleCompareLevel(spot_lamp, compare, vec2f(0.5, 0.5), 0.5);
    return GOut(vec4f(s, 0.5, 0.25, 1.0), vec4f(0.5, 0.5, 1.0, 0.0));
}
@fragment fn skyFragment(f: F) -> GOut { return GOut(vec4f(0.1, 0.2, 0.3, 1.0), vec4f(0.5, 0.5, 1.0, 0.0)); }
@fragment fn mistFragment(f: F) -> GOut { return GOut(vec4f(0.0), vec4f(0.0)); }
"#;
    let lens_temp = r#"
struct Globals { vp: mat4x4f, eye: vec4f }
struct Temporal { cur_vp: mat4x4f, prev_vp: mat4x4f, inv_vp: mat4x4f, info: vec4f }
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var glow: texture_2d<f32>;
@group(0) @binding(3) var<uniform> g: Globals;
@group(0) @binding(4) var gbuf: texture_2d<f32>;
@group(0) @binding(5) var radiance: texture_2d<f32>;
@group(0) @binding(6) var history: texture_2d<f32>;
@group(0) @binding(7) var depth_tex: texture_depth_2d;
@group(0) @binding(8) var<uniform> temporal: Temporal;
struct Out { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Out {
    let x = f32((i & 1u) * 4u) - 1.0;
    let y = f32((i & 2u) * 2u) - 1.0;
    return Out(vec4f(x, y, 0.0, 1.0), vec2f(x * 0.5 + 0.5, 0.5 - y * 0.5));
}
@fragment fn copy(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn tent(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn bright(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) * 0.0; }
@fragment fn resolve(o: Out) -> @location(0) vec4f {
    let cur = textureSampleLevel(src, smp, o.uv, 0.0);
    let prev = textureSampleLevel(history, smp, o.uv, 0.0);
    let d = textureLoad(depth_tex, vec2i(o.p.xy), 0);
    let w = select(0.0, 0.5, temporal.info.z > 0.5);
    let gb = textureSampleLevel(gbuf, smp, o.uv, 0.0);
    let rad = textureSampleLevel(radiance, smp, o.uv, 0.0);
    return mix(cur, prev, w) + vec4f(d * 0.0) + (gb + rad) * 0.0 + vec4f(g.eye.x * 0.0);
}
@fragment fn lens(o: Out) -> @location(0) vec4f {
    return textureSample(src, smp, o.uv) + textureSample(glow, smp, o.uv) * 0.0
         + textureSample(gbuf, smp, o.uv) * 0.0 + textureSample(radiance, smp, o.uv) * 0.0
         + vec4f(g.eye.x * 0.0);
}
"#;
    graphics.set_shaders(Some(&GameShaders {
        world: world_temp.into(),
        lens: lens_temp.into(),
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        field: false,
        skinning: false,
        aux_texture: false,
        gbuffer: true,
        post_scene: true,
        lights: false,
        lamp_shadow: true,
        lamps: 1,
        uniform_bytes: DEFAULT_GPU_UNIFORMS,
        lights_bytes: DEFAULT_GPU_LIGHTS,
        temporal: true,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: false,
        cutout_solid: false,
        cutout_prepass: false,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    }));
    assert!(
        graphics.studio.is_some(),
        "lamp_shadow + temporal Studio should compile on Metal"
    );

    // Verify gi_half (@binding(9) half-res GI into resolve) + lamp_cull + cutout_solid compiles on Metal.
    let world_cutout = format!(
        "{world_temp}\n@fragment fn cutoutSolidFragment(f: F) -> GOut {{ return GOut(vec4f(1.0), vec4f(0.5, 0.5, 1.0, 0.0)); }}\n"
    );
    let lens_gi_half = format!(
        "{}\n@group(0) @binding(9) var gi_tex: texture_2d<f32>;\n@fragment fn gi(o: Out) -> @location(0) vec4f {{ return textureSampleLevel(src, smp, o.uv, 0.0) + textureSampleLevel(history, smp, o.uv, 0.0) * 0.0 + textureSampleLevel(gbuf, smp, o.uv, 0.0) * 0.0 + textureSampleLevel(radiance, smp, o.uv, 0.0) * 0.0 + vec4f(textureLoad(depth_tex, vec2i(o.p.xy), 0) * 0.0 + g.eye.x * 0.0 + temporal.info.x * 0.0); }}\n",
        lens_temp.replace(
            "return mix(cur, prev, w)",
            "return mix(cur, prev, w) + textureSampleLevel(gi_tex, smp, o.uv, 0.0) * 0.0"
        )
    );
    graphics.set_shaders(Some(&GameShaders {
        world: world_cutout,
        lens: lens_gi_half,
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        field: false,
        skinning: false,
        aux_texture: false,
        gbuffer: true,
        post_scene: true,
        lights: false,
        lamp_shadow: true,
        lamps: 1,
        uniform_bytes: DEFAULT_GPU_UNIFORMS,
        lights_bytes: DEFAULT_GPU_LIGHTS,
        temporal: true,
        gi_half: true,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: true,
        cutout_solid: true,
        cutout_prepass: false,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    }));
    assert!(
        graphics.studio.is_some(),
        "gi_half + lamp_cull + cutout_solid Studio should compile on Metal"
    );

    // Verify opt-in 64 KiB game uniforms + 4 KiB lights: uniform read at offset 65440 + lights at 65456 + palette at 69552.
    let world_8k = r#"
struct Globals {
    vp: mat4x4f,
    eye: vec4f,
    head: array<vec4f, 4090>,
    tail: vec4f,
}
struct Instance { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(0) @binding(5) var local_shadows: texture_depth_2d;
@group(0) @binding(6) var iso_repeat: sampler;
@group(0) @binding(7) var<storage, read> palette: array<mat4x4f>;
@group(0) @binding(8) var<storage, read> lights: array<vec4f>;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct V { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @builtin(instance_index) idx: u32 }
struct SV { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @location(4) j: vec4u, @location(5) w: vec4f, @builtin(instance_index) idx: u32 }
struct F { @builtin(position) clip: vec4f, @location(0) p0: f32 }
@vertex fn shadow(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn skinShadow(v: SV) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * palette[0] * vec4f(v.pos, 1.0); }
@vertex fn vertex(v: V) -> F { return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0), palette[0][0][0]); }
@vertex fn skinVertex(v: SV) -> F { return F(g.vp * objects[v.idx].model * palette[0] * vec4f(v.pos, 1.0), palette[0][0][0]); }
@fragment fn fragment(f: F) -> @location(0) vec4f { return vec4f(g.tail.r, lights[255].g, f.p0 * 0.5, 1.0); }
@fragment fn skyFragment(f: F) -> @location(0) vec4f { return vec4f(0.0, 0.0, 0.0, 1.0); }
@fragment fn mistFragment(f: F) -> @location(0) vec4f { return vec4f(0.0); }
"#;
    let lens_8k = r#"
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var glow: texture_2d<f32>;
struct Out { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Out {
    let x = f32((i & 1u) * 4u) - 1.0;
    let y = f32((i & 2u) * 2u) - 1.0;
    return Out(vec4f(x, y, 0.0, 1.0), vec2f(x * 0.5 + 0.5, 0.5 - y * 0.5));
}
@fragment fn copy(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn tent(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn bright(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) * 0.0; }
@fragment fn lens(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) + textureSample(glow, smp, o.uv) * 0.0; }
"#;
    let wide_lights = 4096usize;
    graphics.set_shaders(Some(&GameShaders {
        world: world_8k.into(),
        lens: lens_8k.into(),
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        field: false,
        skinning: true,
        aux_texture: false,
        gbuffer: false,
        post_scene: false,
        lights: true,
        lamp_shadow: false,
        lamps: 1,
        uniform_bytes: MAX_GPU_UNIFORMS,
        lights_bytes: wide_lights,
        temporal: false,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: false,
        cutout_solid: false,
        cutout_prepass: false,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    }));
    assert!(
        graphics.studio.is_some(),
        "64 KiB uniformBytes + 4 KiB lightsBytes Studio should compile on Metal"
    );
    let mut u8k = vec![0u8; MAX_GPU_UNIFORMS + wide_lights + 64];
    u8k[MAX_GPU_UNIFORMS - 16..MAX_GPU_UNIFORMS]
        .copy_from_slice(bytemuck::cast_slice(&[1.0f32, 0.0, 0.0, 1.0]));
    u8k[MAX_GPU_UNIFORMS + wide_lights - 16..MAX_GPU_UNIFORMS + wide_lights]
        .copy_from_slice(bytemuck::cast_slice(&[0.0f32, 1.0, 0.0, 1.0]));
    u8k[MAX_GPU_UNIFORMS + wide_lights..MAX_GPU_UNIFORMS + wide_lights + 64]
        .copy_from_slice(bytemuck::cast_slice(&id_mat));
    frame.uniforms = u8k;
    graphics.draw(
        &frame,
        &target.create_view(&Default::default()),
        None,
        [64, 64],
        [64., 64.],
        1.,
    )?;
    let px8k = read_pixels(&graphics)?;
    let p8k = at(&px8k, 16, 32);
    assert!(
        p8k[0] > 230 && p8k[1] > 230 && (110..=145).contains(&p8k[2]),
        "64 KiB tail uniform + lights@65456 + palette@69552: {p8k:?}"
    );
    Ok(())
}

#[test]
fn native_studio_split_solid_prepass_multi_lamp_and_fresh_history() -> Result<()> {
    let font = test_font()?;
    let instance = gpu::Instance::default();
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
    let format = gpu::TextureFormat::Rgba8Unorm;
    let mut graphics = Graphics::new(&adapter, format, &font)?;

    // Left quad -> solidFragment (red); right quad (DRAW_ALT_SOLID = 64) -> altSolidFragment (green).
    // Also exercises 4-lamp shadow atlas (lampShadow..lampShadow3), opaque Z-prepass (cutout_solid),
    // and temporal.info.z == -1.0 on frame 0 (fresh target) -> 1.0 on frame 1 -> 0.0 on camera jump.
    let world_wgsl = r#"
struct Globals { vp: mat4x4f, eye: vec4f }
struct Instance { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(0) @binding(5) var local_shadows: texture_depth_2d;
@group(0) @binding(6) var iso_repeat: sampler;
@group(0) @binding(9) var spot_lamp: texture_depth_2d;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct V { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @builtin(instance_index) idx: u32 }
struct F { @builtin(position) clip: vec4f }
struct GOut { @location(0) color: vec4f, @location(1) gbuf: vec4f }
@vertex fn shadow(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn lampShadow(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn lampShadow1(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn lampShadow2(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn lampShadow3(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn vertex(v: V) -> F { return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0)); }
@fragment fn fragment(f: F) -> GOut { return GOut(vec4f(0.0, 0.0, 1.0, 1.0), vec4f(0.5, 0.5, 1.0, 0.0)); }
@fragment fn solidFragment(f: F) -> GOut {
    let s = textureSampleCompareLevel(spot_lamp, compare, vec2f(0.25, 0.25), 0.5) * 0.0;
    return GOut(vec4f(1.0 + s, 0.0, 0.0, 1.0), vec4f(0.5, 0.5, 1.0, 0.0));
}
@fragment fn altSolidFragment(f: F) -> GOut {
    return GOut(vec4f(0.0, 1.0, 0.0, 1.0), vec4f(0.5, 0.5, 1.0, 0.0));
}
@fragment fn cutoutSolidFragment(f: F) -> GOut { return GOut(vec4f(1.0, 1.0, 0.0, 1.0), vec4f(0.5, 0.5, 1.0, 0.0)); }
@fragment fn skyFragment(f: F) -> GOut { return GOut(vec4f(0.0, 0.0, 0.0, 1.0), vec4f(0.5, 0.5, 1.0, 0.0)); }
@fragment fn mistFragment(f: F) -> GOut { return GOut(vec4f(0.0), vec4f(0.0)); }
"#;
    let lens_wgsl = r#"
struct Globals { vp: mat4x4f, eye: vec4f }
struct Temporal { cur_vp: mat4x4f, prev_vp: mat4x4f, inv_vp: mat4x4f, info: vec4f }
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var glow: texture_2d<f32>;
@group(0) @binding(3) var<uniform> g: Globals;
@group(0) @binding(4) var gbuf: texture_2d<f32>;
@group(0) @binding(5) var radiance: texture_2d<f32>;
@group(0) @binding(6) var history: texture_2d<f32>;
@group(0) @binding(7) var depth_tex: texture_depth_2d;
@group(0) @binding(8) var<uniform> temporal: Temporal;
struct Out { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Out {
    let x = f32((i & 1u) * 4u) - 1.0;
    let y = f32((i & 2u) * 2u) - 1.0;
    return Out(vec4f(x, y, 0.0, 1.0), vec2f(x * 0.5 + 0.5, 0.5 - y * 0.5));
}
@fragment fn copy(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn tent(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn bright(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) * 0.0; }
@fragment fn resolve(o: Out) -> @location(0) vec4f {
    let cur = textureSampleLevel(src, smp, o.uv, 0.0);
    let _prev = textureSampleLevel(history, smp, o.uv, 0.0);
    let _d = textureLoad(depth_tex, vec2i(o.p.xy), 0);
    let _gb = textureSampleLevel(gbuf, smp, o.uv, 0.0);
    let _rad = textureSampleLevel(radiance, smp, o.uv, 0.0);
    // Encode temporal.info.z (-1 -> 0.0, 0 -> 0.5, 1 -> 1.0) into blue channel.
    let flag_b = clamp(temporal.info.z * 0.5 + 0.5, 0.0, 1.0);
    return vec4f(cur.r, cur.g, flag_b, 1.0) + (_prev + _gb + _rad) * 0.0 + vec4f((_d + g.eye.x) * 0.0);
}
@fragment fn lens(o: Out) -> @location(0) vec4f {
    return textureSample(src, smp, o.uv) + textureSample(glow, smp, o.uv) * 0.0
         + textureSample(gbuf, smp, o.uv) * 0.0 + textureSample(radiance, smp, o.uv) * 0.0
         + vec4f(g.eye.x * 0.0);
}
"#;
    graphics.set_shaders(Some(&GameShaders {
        world: world_wgsl.into(),
        lens: lens_wgsl.into(),
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        field: false,
        skinning: false,
        aux_texture: false,
        gbuffer: true,
        post_scene: true,
        lights: false,
        lamp_shadow: true,
        lamps: 4,
        uniform_bytes: DEFAULT_GPU_UNIFORMS,
        lights_bytes: DEFAULT_GPU_LIGHTS,
        temporal: true,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: false,
        cutout_solid: true,
        cutout_prepass: false,
        split_solid: true,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    }));
    assert!(
        graphics.studio.is_some(),
        "split_solid + 4-lamp + prepass + temporal Studio should compile"
    );

    let target = graphics.device.create_texture(&gpu::TextureDescriptor {
        label: None,
        size: gpu::Extent3d {
            width: 64,
            height: 64,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: gpu::TextureDimension::D2,
        format,
        usage: gpu::TextureUsages::RENDER_ATTACHMENT | gpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let view = target.create_view(&Default::default());
    let read_pixels = |g: &Graphics| -> Result<Vec<u8>> {
        let buffer = g.device.create_buffer(&gpu::BufferDescriptor {
            label: None,
            size: 64 * 256,
            usage: gpu::BufferUsages::COPY_DST | gpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = g.device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_buffer(
            target.as_image_copy(),
            gpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: gpu::TexelCopyBufferLayout {
                    bytes_per_row: Some(256),
                    ..Default::default()
                },
            },
            target.size(),
        );
        g.queue.submit([encoder.finish()]);
        buffer.map_async(gpu::MapMode::Read, .., |res| res.unwrap());
        g.device.poll(gpu::PollType::Wait)?;
        Ok(buffer.slice(..).get_mapped_range().to_vec())
    };
    let at = |px: &[u8], x: usize, y: usize| [px[y * 256 + x * 4], px[y * 256 + x * 4 + 1], px[y * 256 + x * 4 + 2]];

    let make_quad = |x0: f32, x1: f32| -> Vec<u8> {
        let mut out = Vec::new();
        for (x, y) in [(x0, -1.0f32), (x1, -1.0), (x1, 1.0), (x0, -1.0), (x1, 1.0), (x0, 1.0)] {
            out.extend_from_slice(bytemuck::bytes_of(&[
                x.to_bits(),
                y.to_bits(),
                0.5f32.to_bits(),
                0,
                0,
                1f32.to_bits(),
                0,
                0,
                u32::MAX,
            ]));
        }
        out
    };
    let mut frame = Frame::default();
    frame.scene[19] = 256; // SCENE_GPU
    for i in [0, 5, 10, 15] {
        frame.scene[i] = 1f32.to_bits();
    }
    frame.uniforms = vec![0u8; DEFAULT_GPU_UNIFORMS];
    frame.meshes.push(Mesh::Upload {
        id: 1,
        texture: 0,
        flags: 0,
        vertices: make_quad(-1.0, 0.0),
        indices: vec![],
    });
    frame.meshes.push(Mesh::Upload {
        id: 2,
        texture: 0,
        flags: 0,
        vertices: make_quad(0.0, 1.0),
        indices: vec![],
    });
    let mut draw_left = [0u32; 20];
    draw_left[0] = 1;
    draw_left[1] = 4096; // solidFragment + directional shadow
    draw_left[2] = u32::MAX;
    let mut draw_right = [0u32; 20];
    draw_right[0] = 2;
    draw_right[1] = 64 | 4096; // DRAW_ALT_SOLID -> altSolidFragment
    draw_right[2] = u32::MAX;
    for i in [0, 5, 10, 15] {
        draw_left[i + 4] = 1f32.to_bits();
        draw_right[i + 4] = 1f32.to_bits();
    }
    frame.draws.push(draw_left);
    frame.draws.push(draw_right);

    graphics.upload(&frame)?;
    frame.meshes.clear();

    // Frame 0: fresh target -> temporal.info.z == -1.0 (blue ~= 0), left red (solidFragment), right green (altSolidFragment).
    graphics.draw(&frame, &view, None, [64, 64], [64., 64.], 1.)?;
    let px0 = read_pixels(&graphics)?;
    let l0 = at(&px0, 16, 32);
    let r0 = at(&px0, 48, 32);
    assert!(l0[0] > 230 && l0[1] < 20 && l0[2] < 20, "frame 0 left solidFragment + fresh hist (-1): {l0:?}");
    assert!(r0[0] < 20 && r0[1] > 230 && r0[2] < 20, "frame 0 right altSolidFragment + fresh hist (-1): {r0:?}");

    // Frame 1: steady camera -> temporal.info.z == 1.0 (blue ~= 255).
    graphics.draw(&frame, &view, None, [64, 64], [64., 64.], 1.)?;
    let px1 = read_pixels(&graphics)?;
    let l1 = at(&px1, 16, 32);
    assert!(l1[0] > 230 && l1[2] > 230, "frame 1 valid history (+1): {l1:?}");

    // Frame 2: large camera teleport (>10 m) -> temporal.info.z == 0.0 (blue ~= 128).
    frame.scene[16] = 50.0f32.to_bits();
    graphics.draw(&frame, &view, None, [64, 64], [64., 64.], 1.)?;
    let px2 = read_pixels(&graphics)?;
    let l2 = at(&px2, 16, 32);
    assert!(l2[0] > 230 && (110..=145).contains(&l2[2]), "frame 2 camera jump (0): {l2:?}");
    Ok(())
}

#[test]
fn native_studio_lean_variants_routes_draw_lean_draws() -> Result<()> {
    let font = test_font()?;
    let instance = gpu::Instance::default();
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
    let format = gpu::TextureFormat::Rgba8Unorm;
    let mut graphics = Graphics::new(&adapter, format, &font)?;

    // Four vertical quadrants across x in [-1, 1]:
    // q0: solid (LEAN == false) -> red
    // q1: solid + DRAW_LEAN (128) (LEAN == true) -> yellow
    // q2: alt_solid + DRAW_LEAN (64 | 128) (LEAN == true) -> cyan
    // q3: sky + DRAW_LEAN (256 | 128) (LEAN == true) -> magenta
    let world_wgsl = r#"
override LEAN: bool = false;
struct Globals { vp: mat4x4f, eye: vec4f }
struct Instance { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(0) @binding(5) var local_shadows: texture_depth_2d;
@group(0) @binding(6) var iso_repeat: sampler;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct V { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @builtin(instance_index) idx: u32 }
struct F { @builtin(position) clip: vec4f }
struct GOut { @location(0) color: vec4f, @location(1) gbuf: vec4f }
@vertex fn shadow(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn vertex(v: V) -> F { return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0)); }
@fragment fn fragment(f: F) -> GOut { return GOut(vec4f(0.0, 0.0, 1.0, 1.0), vec4f(0.5, 0.5, 1.0, 0.0)); }
@fragment fn solidFragment(f: F) -> GOut {
    let c = select(vec4f(1.0, 0.0, 0.0, 1.0), vec4f(1.0, 1.0, 0.0, 1.0), LEAN);
    return GOut(c, vec4f(0.5, 0.5, 1.0, 0.0));
}
@fragment fn altSolidFragment(f: F) -> GOut {
    let c = select(vec4f(0.0, 1.0, 0.0, 1.0), vec4f(0.0, 1.0, 1.0, 1.0), LEAN);
    return GOut(c, vec4f(0.5, 0.5, 1.0, 0.0));
}
@fragment fn cutoutSolidFragment(f: F) -> GOut {
    let c = select(vec4f(0.5, 0.5, 0.0, 1.0), vec4f(1.0, 0.5, 0.0, 1.0), LEAN);
    return GOut(c, vec4f(0.5, 0.5, 1.0, 0.0));
}
@fragment fn skyFragment(f: F) -> GOut {
    let c = select(vec4f(0.0, 0.0, 0.5, 1.0), vec4f(1.0, 0.0, 1.0, 1.0), LEAN);
    return GOut(c, vec4f(0.5, 0.5, 1.0, 0.0));
}
@fragment fn mistFragment(f: F) -> GOut { return GOut(vec4f(0.0), vec4f(0.0)); }
"#;
    let lens_wgsl = r#"
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var glow: texture_2d<f32>;
struct Out { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Out {
    let x = f32((i & 1u) * 4u) - 1.0;
    let y = f32((i & 2u) * 2u) - 1.0;
    return Out(vec4f(x, y, 0.0, 1.0), vec2f(x * 0.5 + 0.5, 0.5 - y * 0.5));
}
@fragment fn copy(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn tent(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn bright(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) * 0.0; }
@fragment fn lens(o: Out) -> @location(0) vec4f {
    return textureSample(src, smp, o.uv) + textureSample(glow, smp, o.uv) * 0.0;
}
"#;
    graphics.set_shaders(Some(&GameShaders {
        world: world_wgsl.into(),
        lens: lens_wgsl.into(),
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        field: false,
        skinning: false,
        aux_texture: false,
        gbuffer: true,
        post_scene: false,
        lights: false,
        lamp_shadow: false,
        lamps: 1,
        uniform_bytes: DEFAULT_GPU_UNIFORMS,
        lights_bytes: DEFAULT_GPU_LIGHTS,
        temporal: false,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: false,
        cutout_solid: true,
        cutout_prepass: false,
        split_solid: true,
        lean_variants: true,
        tier_variants: false,
        materials: Vec::new(),
    }));
    assert!(
        graphics.studio.is_some(),
        "lean_variants Studio should compile all specialized LEAN=true pipelines"
    );

    let target = graphics.device.create_texture(&gpu::TextureDescriptor {
        label: None,
        size: gpu::Extent3d {
            width: 64,
            height: 64,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: gpu::TextureDimension::D2,
        format,
        usage: gpu::TextureUsages::RENDER_ATTACHMENT | gpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let view = target.create_view(&Default::default());
    let make_quad = |x0: f32, x1: f32| -> Vec<u8> {
        let mut out = Vec::new();
        for (x, y) in [(x0, -1.0f32), (x1, -1.0), (x1, 1.0), (x0, -1.0), (x1, 1.0), (x0, 1.0)] {
            out.extend_from_slice(bytemuck::bytes_of(&[
                x.to_bits(),
                y.to_bits(),
                0.5f32.to_bits(),
                0,
                0,
                1f32.to_bits(),
                0,
                0,
                u32::MAX,
            ]));
        }
        out
    };
    let mut frame = Frame::default();
    frame.scene[19] = 256; // SCENE_GPU
    for i in [0, 5, 10, 15] {
        frame.scene[i] = 1f32.to_bits();
    }
    frame.uniforms = vec![0u8; DEFAULT_GPU_UNIFORMS];
    for (id, (x0, x1)) in [(-1.0, -0.5), (-0.5, 0.0), (0.0, 0.5), (0.5, 1.0)].into_iter().enumerate() {
        frame.meshes.push(Mesh::Upload {
            id: id as u32 + 1,
            texture: 0,
            flags: 0,
            vertices: make_quad(x0, x1),
            indices: vec![],
        });
    }
    for (id, flags) in [(1, 0u32), (2, 128), (3, 64 | 128), (4, 256 | 128)] {
        let mut d = [0u32; 20];
        d[0] = id;
        d[1] = flags;
        d[2] = u32::MAX;
        for i in [0, 5, 10, 15] {
            d[i + 4] = 1f32.to_bits();
        }
        frame.draws.push(d);
    }
    graphics.upload(&frame)?;
    frame.meshes.clear();
    graphics.draw(&frame, &view, None, [64, 64], [64., 64.], 1.)?;

    let buffer = graphics.device.create_buffer(&gpu::BufferDescriptor {
        label: None,
        size: 64 * 256,
        usage: gpu::BufferUsages::COPY_DST | gpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut encoder = graphics.device.create_command_encoder(&Default::default());
    encoder.copy_texture_to_buffer(
        target.as_image_copy(),
        gpu::TexelCopyBufferInfo {
            buffer: &buffer,
            layout: gpu::TexelCopyBufferLayout {
                bytes_per_row: Some(256),
                ..Default::default()
            },
        },
        target.size(),
    );
    graphics.queue.submit([encoder.finish()]);
    buffer.map_async(gpu::MapMode::Read, .., |res| res.unwrap());
    graphics.device.poll(gpu::PollType::Wait)?;
    let px = buffer.slice(..).get_mapped_range();
    let at = |x: usize| [px[32 * 256 + x * 4], px[32 * 256 + x * 4 + 1], px[32 * 256 + x * 4 + 2]];
    let q0 = at(8);
    let q1 = at(24);
    let q2 = at(40);
    let q3 = at(56);
    assert!(q0[0] > 230 && q0[1] < 20 && q0[2] < 20, "solid full (red): {q0:?}");
    assert!(q1[0] > 230 && q1[1] > 230 && q1[2] < 20, "solid lean (yellow): {q1:?}");
    assert!(q2[0] < 20 && q2[1] > 230 && q2[2] > 230, "alt_solid lean (cyan): {q2:?}");
    assert!(q3[0] > 230 && q3[1] < 20 && q3[2] > 230, "sky lean (magenta): {q3:?}");
    Ok(())
}

#[test]
fn studio_reuses_compiled_pipelines_for_matching_shaders_and_replaces_on_change() -> Result<()> {
    let font = test_font()?;
    let instance = gpu::Instance::default();
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
    let format = gpu::TextureFormat::Rgba8Unorm;
    let mut graphics = Graphics::new(&adapter, format, &font)?;
    let make_shaders = |tint_r: f32| GameShaders {
        world: format!(
            r#"
struct Globals {{ vp: mat4x4f, eye: vec4f }}
struct Instance {{ model: mat4x4f, tint: vec4f, info: vec4u }}
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(0) @binding(5) var local_shadows: texture_depth_2d;
@group(0) @binding(6) var iso_repeat: sampler;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct V {{ @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @builtin(instance_index) idx: u32 }}
struct F {{ @builtin(position) clip: vec4f }}
@vertex fn shadow(v: V) -> @builtin(position) vec4f {{ return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }}
@vertex fn vertex(v: V) -> F {{ return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0)); }}
@fragment fn fragment(_f: F) -> @location(0) vec4f {{ return vec4f({tint_r}, 0.0, 0.0, 1.0); }}
@fragment fn skyFragment(_f: F) -> @location(0) vec4f {{ return vec4f(0.0, 0.0, 0.0, 1.0); }}
@fragment fn mistFragment(_f: F) -> @location(0) vec4f {{ return vec4f(0.0, 0.0, 0.0, 1.0); }}
"#
        ),
        lens: r#"
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var glow: texture_2d<f32>;
struct Out { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Out {
    let x = f32((i & 1u) * 4u) - 1.0;
    let y = f32((i & 2u) * 2u) - 1.0;
    return Out(vec4f(x, y, 0.0, 1.0), vec2f(x * 0.5 + 0.5, 0.5 - y * 0.5));
}
@fragment fn copy(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn tent(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn bright(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) * 0.0; }
@fragment fn lens(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) + textureSample(glow, smp, o.uv) * 0.0; }
"#
        .into(),
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        field: false,
        skinning: false,
        aux_texture: false,
        gbuffer: false,
        post_scene: false,
        lights: false,
        lamp_shadow: false,
        lamps: 0,
        uniform_bytes: DEFAULT_GPU_UNIFORMS,
        lights_bytes: DEFAULT_GPU_LIGHTS,
        temporal: false,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: false,
        cutout_solid: false,
        cutout_prepass: false,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    };

    let shaders_a = make_shaders(1.0);
    graphics.set_shaders(Some(&shaders_a));
    let ptr1 = graphics.studio.as_ref().expect("studio a1").pipes_ptr();

    // Clearing the active session drops Studio buffers/targets but keeps compiled pipelines warm.
    graphics.studio = None;
    graphics.set_shaders(Some(&shaders_a));
    let ptr2 = graphics.studio.as_ref().expect("studio a2").pipes_ptr();
    assert_eq!(ptr1, ptr2, "relaunching same game should reuse StudioPipelines");

    // Different game shaders compile a fresh pipeline set and replace the single cached entry.
    let shaders_b = make_shaders(0.5);
    graphics.studio = None;
    graphics.set_shaders(Some(&shaders_b));
    let ptr3 = graphics.studio.as_ref().expect("studio b").pipes_ptr();
    assert_ne!(ptr2, ptr3, "different shaders must compile fresh StudioPipelines");
    Ok(())
}

#[test]
fn studio_named_material_tangent_and_bc7_upload_on_metal() -> Result<()> {
    let instance = gpu::Instance::default();
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))
        .context("GPU adapter")?;
    let font = test_font()?;
    let mut graphics = Graphics::new(&adapter, gpu::TextureFormat::Bgra8Unorm, &font)?;
    let world = r#"
struct Globals { vp: mat4x4f, eye: vec4f }
struct Instance { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(0) @binding(5) var local_shadows: texture_depth_2d;
@group(0) @binding(6) var iso_repeat: sampler;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct V { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @builtin(instance_index) idx: u32 }
struct F { @builtin(position) clip: vec4f }
@vertex fn shadow(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn vertex(v: V) -> F { return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0)); }
@fragment fn fragment(_f: F) -> @location(0) vec4f { return vec4f(0.2, 0.2, 0.2, 1.0); }
@fragment fn skyFragment(_f: F) -> @location(0) vec4f { return vec4f(0.0, 0.0, 0.0, 1.0); }
@fragment fn mistFragment(_f: F) -> @location(0) vec4f { return vec4f(0.0, 0.0, 0.0, 1.0); }
"#;
    let mat_wgsl = r#"
struct Globals { vp: mat4x4f, eye: vec4f }
struct Instance { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(0) @binding(5) var local_shadows: texture_depth_2d;
@group(0) @binding(6) var iso_repeat: sampler;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct VT { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @location(4) tan: vec4f, @builtin(instance_index) idx: u32 }
struct F { @builtin(position) clip: vec4f, @location(0) col: vec4f }
@vertex fn tanVertex(v: VT) -> F { return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0), vec4f(abs(v.tan.xyz), 1.0)); }
@fragment fn tanFrag(f: F) -> @location(0) vec4f { return f.col * textureSample(surface, linear, vec2f(0.5, 0.5)); }
"#;
    let lens = r#"
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var glow: texture_2d<f32>;
struct Out { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Out {
    let v = vec2f(f32(i & 1u) * 2.0, f32(i >> 1u) * 2.0);
    return Out(vec4f(v * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0, 1.0), v);
}
@fragment fn copy(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn tent(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn bright(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) * 0.0; }
@fragment fn lens(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) + textureSample(glow, smp, o.uv) * 0.0; }
"#;
    graphics.set_shaders(Some(&GameShaders {
        world: world.into(),
        lens: lens.into(),
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        field: false,
        skinning: false,
        aux_texture: false,
        gbuffer: false,
        post_scene: false,
        lights: false,
        lamp_shadow: false,
        lamps: 0,
        uniform_bytes: DEFAULT_GPU_UNIFORMS,
        lights_bytes: DEFAULT_GPU_LIGHTS,
        temporal: false,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: false,
        cutout_solid: false,
        cutout_prepass: false,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: vec![crate::runtime::lighting::MaterialShader {
            name: "pbr_tangent".into(),
            stage: crate::runtime::lighting::MaterialStage::Solid,
            fragment: "tanFrag".into(),
            vertex: Some("tanVertex".into()),
            skin_vertex: None,
            wgsl: Some(mat_wgsl.into()),
            lean: false,
            tier_variants: false,
            tangent: true,
        }],
    }));
    assert!(
        graphics.studio.is_some(),
        "Studio should compile standalone named material with tangent vertex buffer"
    );
    // Upload a 4x4 BC7 texture (16 bytes) and a 52-byte tangent triangle mesh routed to material slot 1.
    let mut verts = Vec::with_capacity(3 * 52);
    for (x, y) in [(-1.0f32, -1.0f32), (1.0, -1.0), (0.0, 1.0)] {
        verts.extend_from_slice(&x.to_le_bytes());
        verts.extend_from_slice(&y.to_le_bytes());
        verts.extend_from_slice(&0.5f32.to_le_bytes());
        verts.extend_from_slice(&0.0f32.to_le_bytes());
        verts.extend_from_slice(&0.0f32.to_le_bytes());
        verts.extend_from_slice(&1.0f32.to_le_bytes());
        verts.extend_from_slice(&0.5f32.to_le_bytes());
        verts.extend_from_slice(&0.5f32.to_le_bytes());
        verts.extend_from_slice(&0xffff_ffffu32.to_le_bytes());
        // Tangent (1, 0, 0, 1)
        verts.extend_from_slice(&1.0f32.to_le_bytes());
        verts.extend_from_slice(&0.0f32.to_le_bytes());
        verts.extend_from_slice(&0.0f32.to_le_bytes());
        verts.extend_from_slice(&1.0f32.to_le_bytes());
    }
    let mut frame = Frame::default();
    frame.flags = 1;
    frame.scene[0] = 1.0f32.to_bits();
    frame.scene[5] = 1.0f32.to_bits();
    frame.scene[10] = 1.0f32.to_bits();
    frame.scene[15] = 1.0f32.to_bits();
    frame.scene[19] = 256;
    frame.uniforms = vec![0u8; 64];
    frame.textures.push(crate::frame::Texture {
        id: 1,
        width: 4,
        height: 4,
        flags: super::image::TEX_BC7,
        rgba: vec![0u8; 16],
        mips: Vec::new(),
    });
    frame.meshes.push(Mesh::Upload {
        id: 1,
        texture: 1,
        flags: (1 << 6) | (1 << 8), // MESH_TANGENT | material slot 1
        vertices: verts,
        indices: Vec::new(),
    });
    let mut draw = [0u32; 20];
    draw[0] = 1;
    draw[2] = 0xffff_ffff;
    draw[4] = 1.0f32.to_bits();
    draw[9] = 1.0f32.to_bits();
    draw[14] = 1.0f32.to_bits();
    draw[19] = 1.0f32.to_bits();
    frame.draws.push(draw);
    graphics.upload(&frame)?;
    let target = graphics.device.create_texture(&gpu::TextureDescriptor {
        label: Some("named mat test target"),
        size: gpu::Extent3d {
            width: 32,
            height: 32,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: gpu::TextureDimension::D2,
        format: gpu::TextureFormat::Bgra8Unorm,
        usage: gpu::TextureUsages::RENDER_ATTACHMENT,
        view_formats: &[],
    });
    let view = target.create_view(&Default::default());
    graphics.draw(&frame, &view, None, [32, 32], [32.0, 32.0], 1.0)?;
    Ok(())
}

#[test]
fn studio_gpu_indirect_culls_and_renders_visible_instances() -> Result<()> {
    let instance = gpu::Instance::default();
    let adapter = pollster::block_on(instance.request_adapter(&gpu::RequestAdapterOptions {
        power_preference: gpu::PowerPreference::HighPerformance,
        ..Default::default()
    }))
    .expect("Metal adapter");
    if !adapter
        .features()
        .contains(gpu::Features::INDIRECT_FIRST_INSTANCE)
    {
        return Ok(());
    }
    let font = test_font()?;
    let mut graphics = Graphics::new(&adapter, gpu::TextureFormat::Bgra8Unorm, &font)?;
    assert!(
        graphics.indirect.is_some(),
        "IndirectCuller should initialize when INDIRECT_FIRST_INSTANCE is supported"
    );
    let world_wgsl = r#"
struct Scene { vp: mat4x4f, eye: vec4f, pad: vec4f }
struct Draw { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> scene: Scene;
@group(0) @binding(1) var<storage, read> draws: array<Draw>;
@group(0) @binding(2) var shadowTex: texture_depth_2d;
@group(0) @binding(3) var shadowSamp: sampler_comparison;
@group(0) @binding(4) var mirrorTex: texture_2d<f32>;
@group(0) @binding(5) var localShadowTex: texture_depth_2d;
@group(0) @binding(6) var repSamp: sampler;
@group(0) @binding(9) var lampShadowTex: texture_depth_2d;
@group(1) @binding(0) var albedoTex: texture_2d<f32>;
@group(1) @binding(1) var albedoSamp: sampler;

struct Vin {
  @location(0) pos: vec3f,
  @location(1) nrm: vec3f,
  @location(2) uv: vec2f,
  @location(3) col: vec4f,
}
struct Vout {
  @builtin(position) pos: vec4f,
  @location(0) tint: vec4f,
}

@vertex fn shadow(v: Vin, @builtin(instance_index) ii: u32) -> @builtin(position) vec4f {
  let d = draws[ii];
  return scene.vp * (d.model * vec4f(v.pos, 1.0));
}
@vertex fn localShadow(v: Vin, @builtin(instance_index) ii: u32) -> @builtin(position) vec4f {
  let d = draws[ii];
  return scene.vp * (d.model * vec4f(v.pos, 1.0));
}
@vertex fn lampShadow(v: Vin, @builtin(instance_index) ii: u32) -> @builtin(position) vec4f {
  let d = draws[ii];
  return scene.vp * (d.model * vec4f(v.pos, 1.0));
}
@vertex fn vertex(v: Vin, @builtin(instance_index) ii: u32) -> Vout {
  let d = draws[ii];
  var o: Vout;
  o.pos = scene.vp * (d.model * vec4f(v.pos, 1.0));
  o.tint = d.tint * v.col;
  return o;
}
@fragment fn fragment(v: Vout) -> @location(0) vec4f {
  let a = textureSample(albedoTex, albedoSamp, vec2f(0.5, 0.5));
  let s0 = textureSampleCompare(shadowTex, shadowSamp, vec2f(0.5, 0.5), 0.99);
  let s1 = textureSampleCompare(localShadowTex, shadowSamp, vec2f(0.5, 0.5), 0.99);
  let s2 = textureSampleCompare(lampShadowTex, shadowSamp, vec2f(0.5, 0.5), 0.99);
  // All three indirect shadow maps received the z=0.5 quad, so depth(0.5) < 0.99 => compare == 0.0.
  let shadowed = select(0.25, 1.0, s0 < 0.5 && s1 < 0.5 && s2 < 0.5);
  return vec4f(v.tint.rgb * a.rgb * shadowed, 1.0);
}
@fragment fn skyFragment(v: Vout) -> @location(0) vec4f { return vec4f(0.0, 0.0, 0.0, 1.0); }
@fragment fn mistFragment(v: Vout) -> @location(0) vec4f { return vec4f(v.tint.rgb, 0.5); }
"#;
    let lens_wgsl = r#"
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var bloomTex: texture_2d<f32>;
struct Vout { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Vout {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var o: Vout;
  o.pos = vec4f(p[i], 0.0, 1.0);
  o.uv = vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);
  return o;
}
@fragment fn copy(v: Vout) -> @location(0) vec4f { return textureSample(srcTex, samp, v.uv); }
@fragment fn tent(v: Vout) -> @location(0) vec4f { return textureSample(srcTex, samp, v.uv); }
@fragment fn bright(v: Vout) -> @location(0) vec4f { return textureSample(srcTex, samp, v.uv) * 0.0; }
@fragment fn lens(v: Vout) -> @location(0) vec4f {
  let b = textureSample(bloomTex, samp, v.uv);
  return textureSample(srcTex, samp, v.uv) + b * 0.0;
}
"#;
    graphics.set_shaders(Some(&crate::runtime::lighting::GameShaders {
        world: world_wgsl.into(),
        lens: lens_wgsl.into(),
        field: false,
        reflection: false,
        local_shadow: true,
        cutout_shadow: false,
        skinning: false,
        aux_texture: false,
        gbuffer: false,
        post_scene: false,
        lights: false,
        lamp_shadow: true,
        lamps: 1,
        uniform_bytes: 64,
        lights_bytes: 1024,
        temporal: false,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: true,
        cutout_solid: false,
        cutout_prepass: false,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    }));
    assert!(graphics.studio.is_some());

    // Build a full-screen quad mesh at z=0.5 (indexed)
    let mut verts = Vec::with_capacity(4 * 36);
    for (x, y) in [(-0.8f32, -0.8f32), (0.8, -0.8), (0.8, 0.8), (-0.8, 0.8)] {
        verts.extend_from_slice(&x.to_le_bytes());
        verts.extend_from_slice(&y.to_le_bytes());
        verts.extend_from_slice(&0.5f32.to_le_bytes());
        verts.extend_from_slice(&0.0f32.to_le_bytes());
        verts.extend_from_slice(&0.0f32.to_le_bytes());
        verts.extend_from_slice(&1.0f32.to_le_bytes());
        verts.extend_from_slice(&0.5f32.to_le_bytes());
        verts.extend_from_slice(&0.5f32.to_le_bytes());
        verts.extend_from_slice(&0xffff_ffffu32.to_le_bytes());
    }
    let mut indices = Vec::with_capacity(6 * 4);
    for ix in [0u32, 1, 2, 0, 2, 3] {
        indices.extend_from_slice(&ix.to_le_bytes());
    }

    // Two instances in group 10:
    //  - inst 0: offset (0, 0, 0), bright green tint -> INSIDE frustum
    //  - inst 1: offset (50, 0, 0), bright red tint -> OUTSIDE frustum (culled)
    let push_inst = |buf: &mut Vec<u8>, tx: f32, tint: u32| {
        buf.extend_from_slice(&1.0f32.to_le_bytes()); // cullRadius
        buf.extend_from_slice(&100.0f32.to_le_bytes()); // maxDist
        buf.extend_from_slice(&tint.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        let mut mat = [0.0f32; 16];
        mat[0] = 1.0;
        mat[5] = 1.0;
        mat[10] = 1.0;
        mat[15] = 1.0;
        mat[12] = tx;
        for v in mat {
            buf.extend_from_slice(&v.to_le_bytes());
        }
    };
    let mut inst_bytes = Vec::with_capacity(160);
    push_inst(&mut inst_bytes, 0.0, 0xff00_ff00); // green (ABGR)
    push_inst(&mut inst_bytes, 50.0, 0xff00_00ff); // red (culled)

    let mut frame = Frame::default();
    frame.flags = 1;
    frame.scene[0] = 1.0f32.to_bits();
    frame.scene[5] = 1.0f32.to_bits();
    frame.scene[10] = 1.0f32.to_bits();
    frame.scene[15] = 1.0f32.to_bits();
    frame.scene[19] = 256 | (1 << 10); // custom uniforms + Native res
    frame.uniforms = vec![0u8; 64];
    frame.meshes.push(Mesh::Upload {
        id: 1,
        texture: 0,
        flags: 0,
        vertices: verts,
        indices,
    });
    frame.meshes.push(Mesh::Instances {
        group_id: 10,
        tex_id: 0,
        aux_id: 0,
        target_mesh_id: 1,
        flags: 0,
        instances: inst_bytes,
    });
    let mut draw = [0u32; 20];
    draw[0] = 10; // group_id
    draw[1] = (1 << 30) | 4096 | 8192 | 32768; // DRAW_INDIRECT_GROUP + dir/local/lamp shadows
    draw[2] = 0xffff_ffff;
    draw[4] = 1.0f32.to_bits();
    draw[9] = 1.0f32.to_bits();
    draw[14] = 1.0f32.to_bits();
    draw[19] = 1.0f32.to_bits();
    frame.draws.push(draw);

    graphics.upload(&frame)?;
    let target = graphics.device.create_texture(&gpu::TextureDescriptor {
        label: Some("indirect test target"),
        size: gpu::Extent3d {
            width: 32,
            height: 32,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: gpu::TextureDimension::D2,
        format: gpu::TextureFormat::Bgra8Unorm,
        usage: gpu::TextureUsages::RENDER_ATTACHMENT | gpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let view = target.create_view(&Default::default());
    graphics.draw(&frame, &view, None, [32, 32], [32.0, 32.0], 1.0)?;

    let readback = graphics.device.create_buffer(&gpu::BufferDescriptor {
        label: Some("indirect readback"),
        size: 256 * 32,
        usage: gpu::BufferUsages::COPY_DST | gpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut enc = graphics.device.create_command_encoder(&Default::default());
    enc.copy_texture_to_buffer(
        target.as_image_copy(),
        gpu::TexelCopyBufferInfo {
            buffer: &readback,
            layout: gpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(256),
                rows_per_image: Some(32),
            },
        },
        target.size(),
    );
    graphics.queue.submit([enc.finish()]);
    let slice = readback.slice(..);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(gpu::MapMode::Read, move |r| {
        let _ = tx.send(r);
    });
    let _ = graphics.device.poll(gpu::PollType::Wait);
    rx.recv().unwrap().unwrap();
    let pixels = slice.get_mapped_range();
    // Center pixel (16, 16) in BGRA8Unorm should be green (B<20, G>200, R<20)
    let off = 16 * 256 + 16 * 4;
    let (b, g, r) = (pixels[off], pixels[off + 1], pixels[off + 2]);
    assert!(
        g > 200 && r < 20 && b < 20,
        "Expected green indirect instance at center, got BGRA=({b},{g},{r})"
    );
    Ok(())
}

#[test]
fn studio_forwards_mesh_shader_tag_into_instance_info_w() -> Result<()> {
    let instance = gpu::Instance::default();
    let adapter = pollster::block_on(instance.request_adapter(&gpu::RequestAdapterOptions {
        power_preference: gpu::PowerPreference::HighPerformance,
        ..Default::default()
    }))
    .expect("Metal adapter");
    if !adapter
        .features()
        .contains(gpu::Features::INDIRECT_FIRST_INSTANCE)
    {
        return Ok(());
    }
    let font = test_font()?;
    let mut graphics = Graphics::new(&adapter, gpu::TextureFormat::Bgra8Unorm, &font)?;
    let world_wgsl = r#"
struct Scene { vp: mat4x4f, eye: vec4f, pad: vec4f }
struct Draw { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> scene: Scene;
@group(0) @binding(1) var<storage, read> draws: array<Draw>;
@group(0) @binding(2) var shadowTex: texture_depth_2d;
@group(0) @binding(3) var shadowSamp: sampler_comparison;
@group(0) @binding(4) var mirrorTex: texture_2d<f32>;
@group(0) @binding(5) var localShadowTex: texture_depth_2d;
@group(0) @binding(6) var repSamp: sampler;
@group(1) @binding(0) var albedoTex: texture_2d<f32>;
@group(1) @binding(1) var albedoSamp: sampler;

struct Vin {
  @location(0) pos: vec3f,
  @location(1) nrm: vec3f,
  @location(2) uv: vec2f,
  @location(3) col: vec4f,
}
struct Vout {
  @builtin(position) pos: vec4f,
  @location(0) encoded: vec4f,
}

@vertex fn shadow(v: Vin, @builtin(instance_index) ii: u32) -> @builtin(position) vec4f {
  let d = draws[ii];
  return scene.vp * (d.model * vec4f(v.pos, 1.0));
}
@vertex fn vertex(v: Vin, @builtin(instance_index) ii: u32) -> Vout {
  let d = draws[ii];
  let tag = d.info.w >> 16u;
  let pass_id = d.info.w & 0xffffu;
  var o: Vout;
  o.pos = scene.vp * (d.model * vec4f(v.pos, 1.0));
  o.encoded = vec4f(
    f32(tag & 0xffu) / 255.0,
    f32((tag >> 8u) & 0xffu) / 255.0,
    f32(pass_id * 100u) / 255.0,
    1.0,
  );
  return o;
}
@fragment fn fragment(v: Vout) -> @location(0) vec4f {
  let _a = textureSample(albedoTex, albedoSamp, vec2f(0.5, 0.5));
  let _s = textureSampleCompare(shadowTex, shadowSamp, vec2f(0.5, 0.5), 0.99);
  return vec4f(v.encoded.rgb + _a.rgb * 0.0 + _s * 0.0, 1.0);
}
@fragment fn skyFragment(v: Vout) -> @location(0) vec4f { return vec4f(0.0, 0.0, 0.0, 1.0); }
@fragment fn mistFragment(v: Vout) -> @location(0) vec4f { return vec4f(v.encoded.rgb, 1.0); }
"#;
    let lens_wgsl = r#"
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var bloomTex: texture_2d<f32>;
struct Vout { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Vout {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var o: Vout;
  o.pos = vec4f(p[i], 0.0, 1.0);
  o.uv = vec2f(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);
  return o;
}
@fragment fn copy(v: Vout) -> @location(0) vec4f { return textureSample(srcTex, samp, v.uv); }
@fragment fn tent(v: Vout) -> @location(0) vec4f { return textureSample(srcTex, samp, v.uv); }
@fragment fn bright(v: Vout) -> @location(0) vec4f { return textureSample(srcTex, samp, v.uv) * 0.0; }
@fragment fn lens(v: Vout) -> @location(0) vec4f {
  let b = textureSample(bloomTex, samp, v.uv);
  return textureSample(srcTex, samp, v.uv) + b * 0.0;
}
"#;
    graphics.set_shaders(Some(&crate::runtime::lighting::GameShaders {
        world: world_wgsl.into(),
        lens: lens_wgsl.into(),
        field: false,
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        skinning: false,
        aux_texture: false,
        gbuffer: false,
        post_scene: false,
        lights: false,
        lamp_shadow: false,
        lamps: 0,
        uniform_bytes: 64,
        lights_bytes: 1024,
        temporal: false,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: false,
        cutout_solid: false,
        cutout_prepass: false,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    }));
    assert!(graphics.studio.is_some());

    let quad = |x0: f32, x1: f32| -> (Vec<u8>, Vec<u8>) {
        let mut verts = Vec::with_capacity(4 * 36);
        for (x, y) in [(x0, -0.8f32), (x1, -0.8), (x1, 0.8), (x0, 0.8)] {
            verts.extend_from_slice(&x.to_le_bytes());
            verts.extend_from_slice(&y.to_le_bytes());
            verts.extend_from_slice(&0.5f32.to_le_bytes());
            verts.extend_from_slice(&0.0f32.to_le_bytes());
            verts.extend_from_slice(&0.0f32.to_le_bytes());
            verts.extend_from_slice(&1.0f32.to_le_bytes());
            verts.extend_from_slice(&0.5f32.to_le_bytes());
            verts.extend_from_slice(&0.5f32.to_le_bytes());
            verts.extend_from_slice(&0xffff_ffffu32.to_le_bytes());
        }
        let mut indices = Vec::with_capacity(6 * 4);
        for ix in [0u32, 1, 2, 0, 2, 3] {
            indices.extend_from_slice(&ix.to_le_bytes());
        }
        (verts, indices)
    };

    let mut frame = Frame::default();
    frame.flags = 1;
    frame.scene[0] = 1.0f32.to_bits();
    frame.scene[5] = 1.0f32.to_bits();
    frame.scene[10] = 1.0f32.to_bits();
    frame.scene[15] = 1.0f32.to_bits();
    frame.scene[19] = 256 | (1 << 10);
    frame.uniforms = vec![0u8; 64];

    // Mesh 1 (left): direct solid (pass=0), tag=0x28C8 (R=200, G=40, B=0)
    let (v1, i1) = quad(-0.95, -0.35);
    frame.meshes.push(Mesh::Upload {
        id: 1,
        texture: 0,
        flags: 0x28C8u32 << 16,
        vertices: v1,
        indices: i1,
    });
    // Mesh 2 (center): direct translucent (pass=1), tag=0xA050 (bit 31 set! R=80, G=160, B=100)
    let (v2, i2) = quad(-0.30, 0.30);
    frame.meshes.push(Mesh::Upload {
        id: 2,
        texture: 0,
        flags: 0xA050u32 << 16,
        vertices: v2,
        indices: i2,
    });
    // Mesh 3 (right): indirect group 10 (pass=0), tag=0x46BE (R=190, G=70, B=0)
    let (v3, i3) = quad(0.35, 0.95);
    frame.meshes.push(Mesh::Upload {
        id: 3,
        texture: 0,
        flags: 0x46BEu32 << 16,
        vertices: v3,
        indices: i3,
    });
    let mut inst_bytes = Vec::with_capacity(80);
    inst_bytes.extend_from_slice(&2.0f32.to_le_bytes());
    inst_bytes.extend_from_slice(&100.0f32.to_le_bytes());
    inst_bytes.extend_from_slice(&0xffff_ffffu32.to_le_bytes());
    inst_bytes.extend_from_slice(&0u32.to_le_bytes());
    let mut ident = [0.0f32; 16];
    ident[0] = 1.0;
    ident[5] = 1.0;
    ident[10] = 1.0;
    ident[15] = 1.0;
    for v in ident {
        inst_bytes.extend_from_slice(&v.to_le_bytes());
    }
    frame.meshes.push(Mesh::Instances {
        group_id: 10,
        tex_id: 0,
        aux_id: 0,
        target_mesh_id: 3,
        flags: 0,
        instances: inst_bytes,
    });

    let make_draw = |id: u32, flags: u32| -> [u32; 20] {
        let mut d = [0u32; 20];
        d[0] = id;
        d[1] = flags;
        d[2] = 0xffff_ffff;
        d[4] = 1.0f32.to_bits();
        d[9] = 1.0f32.to_bits();
        d[14] = 1.0f32.to_bits();
        d[19] = 1.0f32.to_bits();
        d
    };
    frame.draws.push(make_draw(1, 0));
    frame.draws.push(make_draw(2, 1)); // DRAW_TRANSLUCENT => pass = 1
    frame.draws.push(make_draw(10, 1 << 30)); // DRAW_INDIRECT_GROUP => pass = 0

    graphics.upload(&frame)?;
    let target = graphics.device.create_texture(&gpu::TextureDescriptor {
        label: Some("shader-tag target"),
        size: gpu::Extent3d {
            width: 64,
            height: 32,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: gpu::TextureDimension::D2,
        format: gpu::TextureFormat::Bgra8Unorm,
        usage: gpu::TextureUsages::RENDER_ATTACHMENT | gpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let view = target.create_view(&Default::default());
    graphics.draw(&frame, &view, None, [64, 32], [64.0, 32.0], 1.0)?;

    let readback = graphics.device.create_buffer(&gpu::BufferDescriptor {
        label: Some("shader-tag readback"),
        size: 256 * 32,
        usage: gpu::BufferUsages::COPY_DST | gpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut enc = graphics.device.create_command_encoder(&Default::default());
    enc.copy_texture_to_buffer(
        target.as_image_copy(),
        gpu::TexelCopyBufferInfo {
            buffer: &readback,
            layout: gpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(256),
                rows_per_image: Some(32),
            },
        },
        target.size(),
    );
    graphics.queue.submit([enc.finish()]);
    let slice = readback.slice(..);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(gpu::MapMode::Read, move |r| {
        let _ = tx.send(r);
    });
    let _ = graphics.device.poll(gpu::PollType::Wait);
    rx.recv().unwrap().unwrap();
    let pixels = slice.get_mapped_range();
    let sample = |x: usize| {
        let off = 16 * 256 + x * 4;
        (pixels[off + 2], pixels[off + 1], pixels[off]) // RGB from BGRA
    };
    let check = |label: &str, got: (u8, u8, u8), want: (u8, u8, u8)| {
        assert!(
            got.0.abs_diff(want.0) <= 3
                && got.1.abs_diff(want.1) <= 3
                && got.2.abs_diff(want.2) <= 3,
            "{label}: got RGB={got:?}, want {want:?}"
        );
    };
    check("direct solid (0x28C8, pass=0)", sample(12), (200, 40, 0));
    check("direct mist (0xA050, pass=1)", sample(32), (80, 160, 100));
    check("indirect solid (0x46BE, pass=0)", sample(52), (190, 70, 0));
    Ok(())
}

#[test]
fn studio_half_res_clouds_sky_and_cutout_prepass_modules_on_metal() -> Result<()> {
    let font = test_font()?;
    let instance = gpu::Instance::default();
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
    let mut graphics = Graphics::new(&adapter, gpu::TextureFormat::Bgra8Unorm, &font)?;
    let common_world = r#"
struct Globals { vp: mat4x4f, eye: vec4f, pad: array<vec4f, 4> }
struct Instance { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct V { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @builtin(instance_index) idx: u32 }
struct F { @builtin(position) @invariant clip: vec4f, @location(0) uv: vec2f, @location(1) tint: vec4f }
@vertex fn shadow(v: V) -> @builtin(position) vec4f { return vec4f(v.pos, 1.0); }
@vertex fn vertex(v: V) -> F {
    let o = objects[v.idx];
    return F(vec4f(v.pos, 1.0), v.uv, o.tint);
}
"#;
    let world_wgsl = format!(
        "{common_world}
@fragment fn fragment(f: F) -> @location(0) vec4f {{ return f.tint; }}
@fragment fn cutoutSolidFragment(f: F) -> @location(0) vec4f {{
    if (f.uv.x > 0.5) {{ discard; }}
    return f.tint;
}}
@fragment fn cutoutPrepassFragment(f: F) {{
    if (f.uv.x > 0.5) {{ discard; }}
}}
@fragment fn skyFragment(f: F) -> @location(0) vec4f {{ return vec4f(1.0, 0.0, 0.0, 1.0); }}
@fragment fn mistFragment(f: F) -> @location(0) vec4f {{ return f.tint; }}
"
    );
    let cutout_prepass_wgsl = format!(
        "{common_world}
@fragment fn cutoutPrepassFragment(f: F) {{
    if (f.uv.x > 0.5) {{ discard; }}
}}
"
    );
    let sky_wgsl = format!(
        "{common_world}
@group(0) @binding(10) var cloudTex: texture_2d<f32>;
struct CloudTemporal {{ curVp: mat4x4f, prevVp: mat4x4f, invVp: mat4x4f, info: vec4f }}
@group(0) @binding(11) var<uniform> cloudTemporal: CloudTemporal;
@group(0) @binding(12) var cloudDepthTex: texture_depth_2d;
struct CloudScreen {{ @builtin(position) pos: vec4f }}
@vertex fn cloudScreen(@builtin(vertex_index) i: u32) -> CloudScreen {{
    let v = vec2f(f32(i & 1u) * 2.0, f32(i >> 1u) * 2.0);
    return CloudScreen(vec4f(v * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0, 1.0));
}}
@fragment fn clouds(f: CloudScreen) -> @location(0) vec4f {{
    let dims = vec2i(textureDimensions(cloudDepthTex));
    let base = vec2i(f.pos.xy) * 2;
    let maxP = dims - vec2i(1);
    let d00 = textureLoad(cloudDepthTex, clamp(base, vec2i(0), maxP), 0);
    let d10 = textureLoad(cloudDepthTex, clamp(base + vec2i(1, 0), vec2i(0), maxP), 0);
    let d01 = textureLoad(cloudDepthTex, clamp(base + vec2i(0, 1), vec2i(0), maxP), 0);
    let d11 = textureLoad(cloudDepthTex, clamp(base + vec2i(1, 1), vec2i(0), maxP), 0);
    let valid = select(0.0, 1.0, cloudTemporal.info.w >= 0.0);
    if (max(max(d00, d10), max(d01, d11)) <= 0.9902) {{
        return vec4f(0.0, 0.0, 0.0, -1.0);
    }}
    return vec4f(0.0, 0.8 * valid, 0.9 * valid, 0.5);
}}
@fragment fn skyFragment(f: F) -> @location(0) vec4f {{
    let cMax = vec2i(textureDimensions(cloudTex)) - vec2i(1);
    let gp = clamp(vec2i(f.clip.xy * 0.5), vec2i(0), cMax);
    let c = textureLoad(cloudTex, gp, 0);
    if (c.a < 0.0) {{ return vec4f(1.0, 0.0, 0.0, 1.0); }}
    return vec4f(c.rgb, 1.0);
}}
"
    );
    let lens_wgsl = r#"
struct Temporal { curVp: mat4x4f, prevVp: mat4x4f, invVp: mat4x4f, info: vec4f }
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var bloomTex: texture_2d<f32>;
@group(0) @binding(6) var histTex: texture_2d<f32>;
@group(0) @binding(7) var depthTex: texture_depth_2d;
@group(0) @binding(8) var<uniform> temporal: Temporal;
struct Out { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Out {
    let v = vec2f(f32(i & 1u) * 2.0, f32(i >> 1u) * 2.0);
    return Out(vec4f(v * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0, 1.0), v);
}
@fragment fn copy(f: Out) -> @location(0) vec4f { return textureSample(srcTex, samp, f.uv); }
@fragment fn tent(f: Out) -> @location(0) vec4f { return textureSample(srcTex, samp, f.uv); }
@fragment fn bright(f: Out) -> @location(0) vec4f { return textureSample(srcTex, samp, f.uv) * 0.0; }
@fragment fn resolve(f: Out) -> @location(0) vec4f {
    let _h = textureSample(histTex, samp, f.uv);
    let _d = textureLoad(depthTex, vec2i(0), 0);
    let _t = temporal.info.w;
    return textureSample(srcTex, samp, f.uv);
}
@fragment fn lens(f: Out) -> @location(0) vec4f {
    let _b = textureSample(bloomTex, samp, f.uv);
    return textureSample(srcTex, samp, f.uv);
}
"#;
    graphics.set_shaders(Some(&crate::runtime::lighting::GameShaders {
        world: world_wgsl,
        lens: lens_wgsl.into(),
        field: false,
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        skinning: false,
        aux_texture: false,
        gbuffer: false,
        post_scene: false,
        lights: false,
        lamp_shadow: false,
        lamps: 0,
        uniform_bytes: 64,
        lights_bytes: DEFAULT_GPU_LIGHTS,
        temporal: true,
        gi_half: false,
        cloud_half: true,
        sky_wgsl: Some(sky_wgsl),
        cutout_prepass_wgsl: Some(cutout_prepass_wgsl),
        lamp_cull: false,
        cutout_solid: true,
        cutout_prepass: true,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    }));
    assert!(graphics.studio.is_some());

    let make_quad = |z: f32| -> (Vec<u8>, Vec<u8>) {
        let mut verts = Vec::with_capacity(4 * 36);
        for (x, y, u) in [
            (-1.0f32, -1.0f32, 0.0f32),
            (1.0, -1.0, 1.0),
            (1.0, 1.0, 1.0),
            (-1.0, 1.0, 0.0),
        ] {
            verts.extend_from_slice(&x.to_le_bytes());
            verts.extend_from_slice(&y.to_le_bytes());
            verts.extend_from_slice(&z.to_le_bytes());
            verts.extend_from_slice(&0.0f32.to_le_bytes());
            verts.extend_from_slice(&0.0f32.to_le_bytes());
            verts.extend_from_slice(&1.0f32.to_le_bytes());
            verts.extend_from_slice(&u.to_le_bytes());
            verts.extend_from_slice(&0.5f32.to_le_bytes());
            verts.extend_from_slice(&0xffff_ffffu32.to_le_bytes());
        }
        let mut idx = Vec::with_capacity(6 * 4);
        for ix in [0u32, 1, 2, 0, 2, 3] {
            idx.extend_from_slice(&ix.to_le_bytes());
        }
        (verts, idx)
    };
    let (v_cut, i_cut) = make_quad(0.5);
    let (v_sky, i_sky) = make_quad(0.995);

    let mut frame = Frame::default();
    frame.flags = 1;
    frame.scene[0] = 1.0f32.to_bits();
    frame.scene[5] = 1.0f32.to_bits();
    frame.scene[10] = 1.0f32.to_bits();
    frame.scene[15] = 1.0f32.to_bits();
    frame.scene[19] = 256 | (1 << 10);
    frame.uniforms = vec![0u8; 64];
    frame.meshes.push(Mesh::Upload {
        id: 1,
        texture: 0,
        flags: 0,
        vertices: v_cut,
        indices: i_cut,
    });
    frame.meshes.push(Mesh::Upload {
        id: 2,
        texture: 0,
        flags: 0,
        vertices: v_sky,
        indices: i_sky,
    });
    let make_draw = |id: u32, flags: u32, tint: u32| -> [u32; 20] {
        let mut d = [0u32; 20];
        d[0] = id;
        d[1] = flags;
        d[2] = tint;
        d[4] = 1.0f32.to_bits();
        d[9] = 1.0f32.to_bits();
        d[14] = 1.0f32.to_bits();
        d[19] = 1.0f32.to_bits();
        d
    };
    // Cutout quad covers left half (uv.x <= 0.5) in green; right half discarded -> sky reads half-res cloud cyan.
    frame.draws.push(make_draw(1, 1 << 4, 0xff00_ff00)); // GPU_ALPHA_CUTOUT = 1 << 4
    frame.draws.push(make_draw(2, 1 << 8, 0xffff_ffff)); // GPU_SKY = 1 << 8

    graphics.upload(&frame)?;
    let target = graphics.device.create_texture(&gpu::TextureDescriptor {
        label: Some("cloud-half target"),
        size: gpu::Extent3d {
            width: 64,
            height: 32,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: gpu::TextureDimension::D2,
        format: gpu::TextureFormat::Bgra8Unorm,
        usage: gpu::TextureUsages::RENDER_ATTACHMENT | gpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let view = target.create_view(&Default::default());
    graphics.draw(&frame, &view, None, [64, 32], [64.0, 32.0], 1.0)?;

    let readback = graphics.device.create_buffer(&gpu::BufferDescriptor {
        label: Some("cloud-half readback"),
        size: 256 * 32,
        usage: gpu::BufferUsages::COPY_DST | gpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut enc = graphics.device.create_command_encoder(&Default::default());
    enc.copy_texture_to_buffer(
        target.as_image_copy(),
        gpu::TexelCopyBufferInfo {
            buffer: &readback,
            layout: gpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(256),
                rows_per_image: Some(32),
            },
        },
        target.size(),
    );
    graphics.queue.submit([enc.finish()]);
    let slice = readback.slice(..);
    let (tx, rx) = std::sync::mpsc::channel();
    slice.map_async(gpu::MapMode::Read, move |r| {
        let _ = tx.send(r);
    });
    let _ = graphics.device.poll(gpu::PollType::Wait);
    rx.recv().unwrap().unwrap();
    let pixels = slice.get_mapped_range();
    let sample = |x: usize| {
        let off = 16 * 256 + x * 4;
        (pixels[off + 2], pixels[off + 1], pixels[off])
    };
    let left = sample(12);
    let right = sample(52);
    assert!(
        left.0 <= 4 && left.1 >= 250 && left.2 <= 4,
        "left cutout solid should be green, got {left:?}"
    );
    assert!(
        right.0 <= 4 && right.1 >= 195 && right.2 >= 220,
        "right sky should sample half-res cyan cloudTex, got {right:?}"
    );
    Ok(())
}

#[test]
fn studio_progress_counts_solid_and_material_pipelines_and_aligns_tier_mats() -> Result<()> {
    let instance = gpu::Instance::default();
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))
        .context("GPU adapter")?;
    let font = test_font()?;
    let graphics = Graphics::new(&adapter, gpu::TextureFormat::Bgra8Unorm, &font)?;
    let world = r#"
override LEAN: bool = false;
override MAX_TIER: u32 = 3u;
struct Globals { vp: mat4x4f, eye: vec4f }
struct Instance { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(0) @binding(5) var local_shadows: texture_depth_2d;
@group(0) @binding(6) var iso_repeat: sampler;
@group(0) @binding(7) var<storage, read> bones: array<mat4x4f>;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct V { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @builtin(instance_index) idx: u32 }
struct SV { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @location(4) j: vec4u, @location(5) w: vec4f, @builtin(instance_index) idx: u32 }
struct F { @builtin(position) clip: vec4f }
@vertex fn shadow(v: V) -> @builtin(position) vec4f { return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn skinShadow(v: SV) -> @builtin(position) vec4f { let _b = bones[v.j.x]; return g.vp * objects[v.idx].model * vec4f(v.pos, 1.0); }
@vertex fn vertex(v: V) -> F { return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0)); }
@vertex fn skinVertex(v: SV) -> F { let _b = bones[v.j.x]; return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0)); }
@fragment fn fragment(_f: F) -> @location(0) vec4f { return vec4f(f32(MAX_TIER) * 0.25, select(0.2, 0.8, LEAN), 0.2, 1.0); }
@fragment fn skyFragment(_f: F) -> @location(0) vec4f { return vec4f(0.0, 0.0, 0.0, 1.0); }
@fragment fn mistFragment(_f: F) -> @location(0) vec4f { return vec4f(0.0, 0.0, 0.0, 1.0); }
"#;
    let mat_wgsl = r#"
override LEAN: bool = false;
override MAX_TIER: u32 = 3u;
struct Globals { vp: mat4x4f, eye: vec4f }
struct Instance { model: mat4x4f, tint: vec4f, info: vec4u }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> objects: array<Instance>;
@group(0) @binding(2) var shadows: texture_depth_2d;
@group(0) @binding(3) var compare: sampler_comparison;
@group(0) @binding(4) var mirror_tex: texture_2d<f32>;
@group(0) @binding(5) var local_shadows: texture_depth_2d;
@group(0) @binding(6) var iso_repeat: sampler;
@group(0) @binding(7) var<storage, read> bones: array<mat4x4f>;
@group(1) @binding(0) var surface: texture_2d<f32>;
@group(1) @binding(1) var linear: sampler;
struct V { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @builtin(instance_index) idx: u32 }
struct SV { @location(0) pos: vec3f, @location(1) n: vec3f, @location(2) uv: vec2f, @location(3) c: vec4f, @location(4) j: vec4u, @location(5) w: vec4f, @builtin(instance_index) idx: u32 }
struct F { @builtin(position) clip: vec4f }
@vertex fn vertex(v: V) -> F { return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0)); }
@vertex fn skinVertex(v: SV) -> F { let _b = bones[v.j.x]; return F(g.vp * objects[v.idx].model * vec4f(v.pos, 1.0)); }
@fragment fn matFrag(_f: F) -> @location(0) vec4f { return vec4f(f32(MAX_TIER) * 0.25, select(0.1, 0.9, LEAN), 0.5, 1.0); }
"#;
    let lens = r#"
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var glow: texture_2d<f32>;
struct Out { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn screen(@builtin(vertex_index) i: u32) -> Out {
    let v = vec2f(f32(i & 1u) * 2.0, f32(i >> 1u) * 2.0);
    return Out(vec4f(v * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0, 1.0), v);
}
@fragment fn copy(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn tent(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv); }
@fragment fn bright(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) * 0.0; }
@fragment fn lens(o: Out) -> @location(0) vec4f { return textureSample(src, smp, o.uv) + textureSample(glow, smp, o.uv) * 0.0; }
"#;
    let base_shaders = GameShaders {
        world: world.into(),
        lens: lens.into(),
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        field: false,
        skinning: true,
        aux_texture: false,
        gbuffer: false,
        post_scene: false,
        lights: false,
        lamp_shadow: false,
        lamps: 0,
        uniform_bytes: DEFAULT_GPU_UNIFORMS,
        lights_bytes: DEFAULT_GPU_LIGHTS,
        temporal: false,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: false,
        cutout_solid: false,
        cutout_prepass: false,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    };
    let base_progress = ShaderProgress::default();
    let base_studio = Studio::new_with_cache(
        &graphics.device,
        &graphics.queue,
        &graphics.device_lost,
        &graphics.adapter_info,
        None,
        graphics.hdr_rgb,
        graphics.format,
        base_shaders.clone(),
        &base_progress,
        None,
    );
    assert!(base_studio.is_some());
    let (base_done, base_total) = base_progress.counts();
    assert_eq!(base_done, base_total);
    // 1 solid + 10 base jobs (skinSolid, mist, skinMist, sky, lens, shadow, skinShadow, copy, tent, bright) = 11.
    assert_eq!(base_total, 11);

    let mut with_mats = base_shaders;
    with_mats.materials = vec![
        crate::runtime::lighting::MaterialShader {
            name: "mat_no_tier".into(),
            stage: crate::runtime::lighting::MaterialStage::Solid,
            fragment: "fragment".into(),
            vertex: None,
            skin_vertex: None,
            wgsl: None,
            lean: false,
            tier_variants: false,
            tangent: false,
        },
        crate::runtime::lighting::MaterialShader {
            name: "mat_skinned_tier".into(),
            stage: crate::runtime::lighting::MaterialStage::Solid,
            fragment: "matFrag".into(),
            vertex: Some("vertex".into()),
            skin_vertex: Some("skinVertex".into()),
            wgsl: Some(mat_wgsl.into()),
            lean: true,
            tier_variants: true,
            tangent: false,
        },
    ];
    let mat_progress = ShaderProgress::default();
    let mat_studio = Studio::new_with_cache(
        &graphics.device,
        &graphics.queue,
        &graphics.device_lost,
        &graphics.adapter_info,
        None,
        graphics.hdr_rgb,
        graphics.format,
        with_mats,
        &mat_progress,
        None,
    )
    .context("Studio with named materials")?;
    let (mat_done, mat_total) = mat_progress.counts();
    assert_eq!(mat_done, mat_total);
    // +1 base (mat_no_tier) +2 base+skin (mat_skinned_tier) = +3 pipelines included in progress.
    assert_eq!(mat_total, base_total + 3);
    assert_eq!(mat_progress.fraction(), 1.0);
    assert_eq!(mat_studio.material_skin_flags(), vec![false, true]);

    // Wait for background tier-0 compile and verify slot alignment ([None, Some(true)]).
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    let tier0_flags = loop {
        if let Some(flags) = mat_studio.tier_material_skin_flags(&graphics.device, 0) {
            break flags;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for tier-0 material pipelines"
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    };
    assert_eq!(tier0_flags, vec![None, Some(true)]);
    Ok(())
}

#[test]
fn studio_skips_cpu_software_adapters_for_vulkan_and_dx12() -> Result<()> {
    let instance = gpu::Instance::default();
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))
        .context("GPU adapter")?;
    let font = test_font()?;
    let graphics = Graphics::new(&adapter, gpu::TextureFormat::Bgra8Unorm, &font)?;
    let shaders = GameShaders {
        world: "fn f(){}".into(),
        lens: "fn g(){}".into(),
        reflection: false,
        local_shadow: false,
        cutout_shadow: false,
        field: false,
        skinning: false,
        aux_texture: false,
        gbuffer: false,
        post_scene: false,
        lights: false,
        lamp_shadow: false,
        lamps: 0,
        uniform_bytes: DEFAULT_GPU_UNIFORMS,
        lights_bytes: DEFAULT_GPU_LIGHTS,
        temporal: false,
        gi_half: false,
        cloud_half: false,
        sky_wgsl: None,
        cutout_prepass_wgsl: None,
        lamp_cull: false,
        cutout_solid: false,
        cutout_prepass: false,
        split_solid: false,
        lean_variants: false,
        tier_variants: false,
        materials: Vec::new(),
    };
    for backend in [gpu::Backend::Vulkan, gpu::Backend::Dx12] {
        let mut cpu_info = graphics.adapter_info.clone();
        cpu_info.backend = backend;
        cpu_info.device_type = gpu::DeviceType::Cpu;
        let progress = ShaderProgress::default();
        let studio = Studio::new_with_cache(
            &graphics.device,
            &graphics.queue,
            &graphics.device_lost,
            &cpu_info,
            None,
            graphics.hdr_rgb,
            graphics.format,
            shaders.clone(),
            &progress,
            None,
        );
        assert!(
            studio.is_none(),
            "CPU software adapter on {backend:?} must skip Studio shaders"
        );
        assert_eq!(progress.counts(), (0, 0));
    }
    Ok(())
}
