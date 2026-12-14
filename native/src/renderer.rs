//! Native wasm-v1 renderer. The host owns the GPU, shader source and upload limits.
//! Game packages provide only the same data commands as the browser sandbox.
mod hud;
mod image;
mod pipelines;

use self::{hud::Atlas, image::Image, pipelines::Pipelines};
use crate::frame::{Frame, Mesh};
use anyhow::{Context, Result, ensure};
use std::collections::HashMap;
use wgpu::{self as gpu, util::DeviceExt};

const DEPTH: gpu::TextureFormat = gpu::TextureFormat::Depth24Plus;
const TEXT_ATLAS: u32 = u32::MAX;
const MAX_RESIDENT: u64 = 192 * 1024 * 1024;
const MAX_DRAWS: usize = 8192;
const MAX_ELEMENTS: u64 = 8 * 1024 * 1024;
const OVERLAY: u32 = 8;
const TRANSLUCENT: u32 = 1;

pub struct Renderer {
    surface: gpu::Surface<'static>,
    config: gpu::SurfaceConfiguration,
    configured: bool,
    depth: Option<gpu::TextureView>,
    gpu: Graphics,
}

impl Renderer {
    pub fn new(
        surface: gpu::Surface<'static>,
        instance: &gpu::Instance,
        font: &[u8],
    ) -> Result<Self> {
        let adapter = pollster::block_on(instance.request_adapter(&gpu::RequestAdapterOptions {
            compatible_surface: Some(&surface),
            ..Default::default()
        }))?;
        let mut config = surface
            .get_default_config(&adapter, 1, 1)
            .context("Unsupported window surface")?;
        // Game color bytes already encode display RGB, like WebGL's default framebuffer.
        config.format = surface
            .get_capabilities(&adapter)
            .formats
            .into_iter()
            .find(|f| {
                matches!(
                    f,
                    gpu::TextureFormat::Bgra8Unorm | gpu::TextureFormat::Rgba8Unorm
                )
            })
            .context("Missing native 8-bit RGB surface format")?;
        config.present_mode = gpu::PresentMode::AutoVsync;
        Ok(Self {
            surface,
            configured: false,
            depth: None,
            gpu: Graphics::new(&adapter, config.format, font)?,
            config,
        })
    }

    /// Discard guest-owned resources between game sessions. Slot zero is the
    /// host's immutable white texture; the glyph atlas only contains font data.
    pub fn clear_game(&mut self) {
        self.depth = None;
        self.gpu.meshes.clear();
        self.gpu.textures.retain(|slot, _| *slot == 0);
        self.gpu.resident = 0;
    }

    pub fn render(&mut self, frame: &Frame, width: u32, height: u32, dpr: f32) -> Result<()> {
        self.gpu.upload(frame)?;
        if frame.flags & 1 == 0 || width == 0 || height == 0 {
            self.gpu.queue.submit([]);
            return Ok(());
        }
        let max_side = self.gpu.device.limits().max_texture_dimension_2d;
        ensure!(
            width <= max_side && height <= max_side && dpr.is_finite() && dpr > 0.,
            "Invalid game viewport"
        );
        if !self.configured || width != self.config.width || height != self.config.height {
            self.config.width = width;
            self.config.height = height;
            self.surface.configure(&self.gpu.device, &self.config);
            self.configured = true;
            self.depth = None;
        }
        // A 2D game or library needs no depth attachment. Keep one for the
        // lifetime of a 3D session rather than reallocating on each empty frame.
        if self.depth.is_none() && !frame.draws.is_empty() {
            self.depth = Some(self.gpu.depth_target(width, height));
        }
        let output = match self.surface.get_current_texture() {
            Ok(texture) => texture,
            Err(error) => {
                self.gpu.queue.submit([]);
                match error {
                    gpu::SurfaceError::Timeout => return Ok(()),
                    gpu::SurfaceError::Lost | gpu::SurfaceError::Outdated => {
                        self.configured = false;
                        self.depth = None;
                        return Ok(());
                    }
                    _ => return Err(error.into()),
                }
            }
        };
        let target = output.texture.create_view(&Default::default());
        let points = [width as f32 / dpr, height as f32 / dpr];
        self.gpu
            .draw(frame, &target, self.depth.as_ref(), points, dpr)?;
        output.present();
        Ok(())
    }
}

fn instance_end(draws: &[[u32; 20]], start: usize, end: usize) -> usize {
    let first = &draws[start];
    let mut i = start + 1;
    while i < end && draws[i][0] == first[0] && draws[i][1] == first[1] && draws[i][3] == first[3] {
        i += 1;
    }
    i
}

struct Geometry {
    vertices: gpu::Buffer,
    indices: Option<gpu::Buffer>,
    count: u32,
    texture: u32,
    flags: u32,
}

impl Geometry {
    fn bytes(&self) -> u64 {
        self.vertices.size() + self.indices.as_ref().map_or(0, gpu::Buffer::size)
    }
}

struct Graphics {
    device: gpu::Device,
    queue: gpu::Queue,
    flat: Pipelines,
    world: Option<Pipelines>,
    format: gpu::TextureFormat,
    scene_layout: gpu::BindGroupLayout,
    batch: hud::Batch,
    draws: Vec<[u32; 20]>,
    scene: gpu::Buffer,
    globals: gpu::BindGroup,
    image_layout: gpu::BindGroupLayout,
    instances: gpu::Buffer,
    quads: gpu::Buffer,
    meshes: HashMap<u32, Geometry>,
    textures: HashMap<u32, Image>,
    atlas: Atlas,
    resident: u64,
}

impl Graphics {
    fn new(adapter: &gpu::Adapter, format: gpu::TextureFormat, font: &[u8]) -> Result<Self> {
        use gpu::*;
        let (device, queue) = pollster::block_on(adapter.request_device(&DeviceDescriptor {
            required_limits: Limits::downlevel_defaults().using_resolution(adapter.limits()),
            ..Default::default()
        }))?;
        let buffer = |size, usage| {
            device.create_buffer(&BufferDescriptor {
                size,
                usage: usage | BufferUsages::COPY_DST,
                label: None,
                mapped_at_creation: false,
            })
        };
        let scene = buffer(144, BufferUsages::UNIFORM);
        let instances = buffer(MAX_DRAWS as u64 * 80, BufferUsages::VERTEX);
        let quads = buffer(
            (hud::MAX_QUADS * size_of::<hud::Quad>()) as u64,
            BufferUsages::VERTEX,
        );
        let layout = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("SceneState"),
            entries: &[BindGroupLayoutEntry {
                binding: 0,
                visibility: ShaderStages::VERTEX_FRAGMENT,
                ty: BindingType::Buffer {
                    ty: BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let globals = device.create_bind_group(&BindGroupDescriptor {
            label: None,
            layout: &layout,
            entries: &[BindGroupEntry {
                binding: 0,
                resource: scene.as_entire_binding(),
            }],
        });
        let image_layout = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
            label: Some("Game texture"),
            entries: &[
                BindGroupLayoutEntry {
                    binding: 0,
                    visibility: ShaderStages::FRAGMENT,
                    ty: BindingType::Texture {
                        sample_type: TextureSampleType::Float { filterable: true },
                        view_dimension: TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                BindGroupLayoutEntry {
                    binding: 1,
                    visibility: ShaderStages::FRAGMENT,
                    ty: BindingType::Sampler(SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });
        let flat = Pipelines::new(&device, format, &layout, &image_layout, false);
        let atlas = Atlas::new(&device, &image_layout, font)?;
        let white = Image::new(&device, &image_layout, 1, 1, 1);
        white.write(&queue, &[255; 4]);
        Ok(Self {
            device,
            queue,
            flat,
            format,
            world: None,
            scene_layout: layout,
            batch: hud::Batch::default(),
            draws: Vec::new(),
            scene,
            globals,
            image_layout,
            instances,
            quads,
            meshes: HashMap::new(),
            textures: HashMap::from([(0, white)]),
            atlas,
            resident: 0,
        })
    }

    fn depth_target(&self, width: u32, height: u32) -> gpu::TextureView {
        self.device
            .create_texture(&gpu::TextureDescriptor {
                label: Some("Game depth"),
                size: gpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: gpu::TextureDimension::D2,
                format: DEPTH,
                usage: gpu::TextureUsages::RENDER_ATTACHMENT,
                view_formats: &[],
            })
            .create_view(&Default::default())
    }

    fn upload(&mut self, frame: &Frame) -> Result<()> {
        for t in &frame.textures {
            ensure!(
                (1..64).contains(&t.id)
                    && (1..=2048).contains(&t.width)
                    && (1..=2048).contains(&t.height)
                    && t.rgba.len() == (t.width * t.height * 4) as usize,
                "Invalid texture upload"
            );
            if let Some(old) = self.textures.get(&t.id) {
                if old.flags == t.flags
                    && old.texture.width() == t.width
                    && old.texture.height() == t.height
                {
                    old.write(&self.queue, &t.rgba);
                    continue;
                }
                self.resident -= old.bytes();
            }
            ensure!(
                self.resident + (t.rgba.len() * 2) as u64 <= MAX_RESIDENT,
                "Texture budget exceeded"
            );
            let image = Image::new(&self.device, &self.image_layout, t.width, t.height, t.flags);
            image.write(&self.queue, &t.rgba);
            self.resident += image.bytes();
            self.textures.insert(t.id, image);
        }
        for op in &frame.meshes {
            let id = match op {
                Mesh::Delete(id) | Mesh::Upload { id, .. } => *id,
            };
            ensure!((1..=4096).contains(&id), "Invalid mesh ID");
            if let Some(old) = self.meshes.remove(&id) {
                self.resident -= old.bytes()
            }
            let Mesh::Upload {
                texture,
                flags,
                vertices,
                indices,
                ..
            } = op
            else {
                continue;
            };
            if vertices.is_empty() {
                continue;
            }
            let vertex_count = vertices.len() / 36;
            ensure!(
                vertices.len() % 36 == 0
                    && indices.len() % 4 == 0
                    && indices
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .all(|ix| (u32::from_le_bytes(*ix) as usize) < vertex_count),
                "Invalid mesh indices"
            );
            self.resident += (vertices.len() + indices.len()) as u64;
            ensure!(self.resident <= MAX_RESIDENT, "Mesh budget exceeded");
            let buffer = |contents: &[u8], usage| {
                self.device
                    .create_buffer_init(&gpu::util::BufferInitDescriptor {
                        label: None,
                        usage,
                        contents,
                    })
            };
            self.meshes.insert(
                id,
                Geometry {
                    vertices: buffer(vertices, gpu::BufferUsages::VERTEX),
                    indices: (!indices.is_empty())
                        .then(|| buffer(indices, gpu::BufferUsages::INDEX)),
                    count: if indices.is_empty() {
                        vertex_count
                    } else {
                        indices.len() / 4
                    } as u32,
                    texture: *texture,
                    flags: *flags,
                },
            );
        }
        Ok(())
    }

    fn order_draws(&mut self, frame: &Frame) -> Result<()> {
        ensure!(frame.draws.len() <= MAX_DRAWS, "Too many draws");
        let draws = &mut self.draws;
        draws.clear();
        let mut total = 0u64;
        for mut draw in frame.draws.iter().copied() {
            let Some(mesh) = self.meshes.get(&draw[0]) else {
                continue;
            };
            total += mesh.count as u64;
            ensure!(total <= MAX_ELEMENTS, "Frame geometry budget exceeded");
            // Mesh flags (cutout, translucent, unlit, double-sided, lines) to DrawCall flags.
            draw[1] |= (mesh.flags & 1) << 4 | (mesh.flags & 14) >> 1 | (mesh.flags & 16) << 1;
            if draw[3] == 0 {
                draw[3] = mesh.texture
            }
            draws.push(draw);
        }
        // Keep author order inside the opaque, translucent and depth-reset overlay passes.
        draws.sort_by_key(|d| {
            if d[1] & OVERLAY != 0 {
                2
            } else {
                d[1] & TRANSLUCENT
            }
        });
        Ok(())
    }

    fn draw(
        &mut self,
        frame: &Frame,
        target: &gpu::TextureView,
        depth: Option<&gpu::TextureView>,
        points: [f32; 2],
        dpr: f32,
    ) -> Result<()> {
        let mut scene = [0u32; 36];
        scene[..32].copy_from_slice(&frame.scene);
        scene[32..34].copy_from_slice(&points.map(f32::to_bits));
        self.order_draws(frame)?;
        let draws = &self.draws;
        let pipelines = if depth.is_some() {
            self.world.get_or_insert_with(|| {
                Pipelines::new(
                    &self.device,
                    self.format,
                    &self.scene_layout,
                    &self.image_layout,
                    true,
                )
            })
        } else {
            &self.flat
        };
        let hud = &mut self.batch;
        self.atlas.prepare(&self.queue, &frame.hud, dpr, hud)?;
        let mut fill = 0.0;
        for q in &hud.quads {
            fill += q.rect[2].abs().min(points[0]) * q.rect[3].abs().min(points[1]);
        }
        ensure!(
            fill <= 128. * points[0].max(128.) * points[1].max(128.),
            "HUD fill budget exceeded"
        );

        self.queue
            .write_buffer(&self.scene, 0, bytemuck::cast_slice(&scene));
        self.queue
            .write_buffer(&self.instances, 0, bytemuck::cast_slice(draws));
        self.queue
            .write_buffer(&self.quads, 0, bytemuck::cast_slice(&hud.quads));
        let mut encoder = self.device.create_command_encoder(&Default::default());
        let overlay = draws.partition_point(|d| d[1] & OVERLAY == 0);
        for (first, start, end) in [(true, 0, overlay), (false, overlay, draws.len())] {
            let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                label: Some("Game"),
                color_attachments: &[Some(gpu::RenderPassColorAttachment {
                    view: target,
                    resolve_target: None,
                    depth_slice: None,
                    ops: gpu::Operations {
                        load: if first {
                            gpu::LoadOp::Clear(gpu::Color::BLACK)
                        } else {
                            gpu::LoadOp::Load
                        },
                        store: gpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: depth.map(|view| gpu::RenderPassDepthStencilAttachment {
                    view,
                    depth_ops: Some(gpu::Operations {
                        load: gpu::LoadOp::Clear(1.),
                        store: gpu::StoreOp::Discard,
                    }),
                    stencil_ops: None,
                }),
                ..Default::default()
            });
            pass.set_bind_group(0, &self.globals, &[]);
            if first {
                pass.set_pipeline(&pipelines.sky);
                pass.set_bind_group(1, &self.textures[&0].group, &[]);
                pass.draw(0..3, 0..1);
            }
            if start != end {
                pass.set_vertex_buffer(1, self.instances.slice(..));
                let mut i = start;
                while i < end {
                    let d = &draws[i];
                    let mesh = &self.meshes[&d[0]];
                    let tex = self.textures.get(&d[3]).unwrap_or(&self.textures[&0]);
                    let mode = if d[1] & 32 != 0 {
                        2
                    } else if d[1] & 4 != 0 {
                        1
                    } else {
                        0
                    };
                    let blend = if first && d[1] & TRANSLUCENT != 0 {
                        3
                    } else {
                        0
                    };
                    pass.set_pipeline(&pipelines.meshes[mode + blend]);
                    pass.set_bind_group(1, &tex.group, &[]);
                    pass.set_vertex_buffer(0, mesh.vertices.slice(..));
                    // Adjacent draws share pipeline and resources. Per-instance
                    // transforms and colors stay in author order in the buffer.
                    let next = instance_end(draws, i, end);
                    let instance = i as u32..next as u32;
                    i = next;
                    if let Some(index) = &mesh.indices {
                        pass.set_index_buffer(index.slice(..), gpu::IndexFormat::Uint32);
                        pass.draw_indexed(0..mesh.count, 0, instance);
                    } else {
                        pass.draw(0..mesh.count, instance);
                    }
                }
            }
            if end == draws.len() && !hud.runs.is_empty() {
                pass.set_vertex_buffer(0, self.quads.slice(..));
                for (id, instances) in &hud.runs {
                    let image = if *id == TEXT_ATLAS {
                        pass.set_pipeline(&pipelines.text);
                        &self.atlas.sheet
                    } else if let Some(image) = self.textures.get(id) {
                        pass.set_pipeline(&pipelines.hud);
                        image
                    } else {
                        continue;
                    };
                    pass.set_bind_group(1, &image.group, &[]);
                    pass.draw(0..4, instances.clone());
                }
            }
            if end == draws.len() {
                break;
            }
        }
        self.queue.submit([encoder.finish()]);
        Ok(())
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests;
