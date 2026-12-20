//! Exercise the real GPU pipeline on a small offscreen attachment.
use super::*;
use crate::frame::{Hud, Texture};

#[test]
fn renders_indexed_geometry_and_hud_on_metal() -> Result<()> {
    let font = std::fs::read("/System/Library/Fonts/Supplemental/Arial.ttf")?;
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
        [64., 64.],
        1.,
    )?;
    assert!(graphics.world.is_none());
    graphics.upload(&frame)?;
    graphics.draw(
        &frame,
        &target.create_view(&Default::default()),
        Some(&graphics.depth_target(64, 64)),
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
