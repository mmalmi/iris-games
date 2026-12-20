//! Native wasm-v1 renderer. The host owns the GPU, shader source and upload limits.
//! Game packages provide only the same data commands as the browser sandbox.
mod hud;
mod image;
mod pipelines;

use self::{
    hud::Atlas,
    image::{Image, MipScratch, Samplers},
    pipelines::Pipelines,
};
use crate::frame::{Frame, Mesh};
use crate::net::roster::{Avatar, PlayerRow, SIDE};
use anyhow::{Context, Result, ensure};
use std::sync::Arc;
use wgpu::{self as gpu, util::DeviceExt};

const DEPTH: gpu::TextureFormat = gpu::TextureFormat::Depth24Plus;
const TEXT_ATLAS: u32 = u32::MAX;
const MAX_RESIDENT: u64 = 192 * 1024 * 1024;
const MAX_DRAWS: usize = 8192;
const MAX_ELEMENTS: u64 = 8 * 1024 * 1024;
const MAX_TEXTURES: usize = 64;
// Guest sprite IDs are checked by runtime::abi and must be below this range.
pub const PLAYER_FACE_BASE: u32 = MAX_TEXTURES as u32;
const MAX_MESHES: usize = 4096;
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
            power_preference: gpu::PowerPreference::HighPerformance,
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
        for slot in &mut self.gpu.meshes {
            *slot = None;
        }
        for slot in &mut self.gpu.textures[1..] {
            *slot = None;
        }
        self.gpu.portraits.clear();
        self.gpu.mip_scratch.release();
        self.gpu.resident = 0;
    }

    /// Reuse unchanged portraits while the list is visible. At most 64 small
    /// textures, released when the session panel closes or the game ends.
    pub fn set_players(&mut self, players: &[PlayerRow]) {
        let gpu = &mut self.gpu;
        gpu.portraits.resize_with(players.len().min(64), || None);
        for (slot, player) in gpu.portraits.iter_mut().zip(players) {
            let Some(avatar) = &player.avatar else {
                *slot = None;
                continue;
            };
            if slot
                .as_ref()
                .is_some_and(|(old, _)| Arc::ptr_eq(avatar, old))
            {
                continue;
            }
            let image = Image::new(&gpu.device, &gpu.image_layout, &gpu.samplers, SIDE, SIDE, 0);
            image.write(&gpu.queue, &avatar.rgba);
            *slot = Some((avatar.clone(), image));
        }
    }

    pub fn set_vsync(&mut self, enabled: bool) {
        self.config.present_mode = if enabled {
            gpu::PresentMode::AutoVsync
        } else {
            gpu::PresentMode::AutoNoVsync
        };
        self.configured = false;
    }

    pub fn render(&mut self, frame: &Frame, width: u32, height: u32, dpr: f32) -> Result<()> {
        self.gpu.upload(frame)?;
        if frame.flags & 1 == 0 || width == 0 || height == 0 {
            if !frame.textures.is_empty() || !frame.meshes.is_empty() {
                self.gpu.queue.submit([]);
            }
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
    samplers: Samplers,
    mip_scratch: MipScratch,
    instances: gpu::Buffer,
    quads: gpu::Buffer,
    meshes: Vec<Option<Geometry>>,
    textures: Box<[Option<Image>; MAX_TEXTURES]>,
    portraits: Vec<Option<(Arc<Avatar>, Image)>>,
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
        let samplers = Samplers::new(&device);
        let flat = Pipelines::new(&device, format, &layout, &image_layout, false);
        let atlas = Atlas::new(&device, &image_layout, &samplers, font)?;
        let white = Image::new(&device, &image_layout, &samplers, 1, 1, 1);
        white.write(&queue, &[255; 4]);
        let mut textures: Box<[Option<Image>; MAX_TEXTURES]> =
            Box::new(std::array::from_fn(|_| None));
        textures[0] = Some(white);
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
            samplers,
            mip_scratch: MipScratch::default(),
            instances,
            quads,
            meshes: (0..=MAX_MESHES).map(|_| None).collect(),
            textures,
            portraits: Vec::new(),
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
                (1..MAX_TEXTURES as u32).contains(&t.id)
                    && (1..=2048).contains(&t.width)
                    && (1..=2048).contains(&t.height)
                    && t.rgba.len() == (t.width * t.height * 4) as usize,
                "Invalid texture upload"
            );
            let slot = t.id as usize;
            if let Some(old) = &self.textures[slot] {
                if old.flags == t.flags
                    && old.texture.width() == t.width
                    && old.texture.height() == t.height
                {
                    old.write_with_scratch(&self.queue, &t.rgba, &mut self.mip_scratch);
                    continue;
                }
                self.resident -= old.bytes();
            }
            ensure!(
                self.resident + (t.rgba.len() * 2) as u64 <= MAX_RESIDENT,
                "Texture budget exceeded"
            );
            let image = Image::new(
                &self.device,
                &self.image_layout,
                &self.samplers,
                t.width,
                t.height,
                t.flags,
            );
            image.write_with_scratch(&self.queue, &t.rgba, &mut self.mip_scratch);
            self.resident += image.bytes();
            self.textures[slot] = Some(image);
        }
        for op in &frame.meshes {
            let id = match op {
                Mesh::Delete(id) | Mesh::Upload { id, .. } => *id,
            };
            ensure!((1..=MAX_MESHES as u32).contains(&id), "Invalid mesh ID");
            let slot = id as usize;
            let Mesh::Upload {
                texture,
                flags,
                vertices,
                indices,
                ..
            } = op
            else {
                if let Some(old) = self.meshes[slot].take() {
                    self.resident -= old.bytes();
                }
                continue;
            };
            if vertices.is_empty() {
                if let Some(old) = self.meshes[slot].take() {
                    self.resident -= old.bytes();
                }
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
            let count = if indices.is_empty() {
                vertex_count
            } else {
                indices.len() / 4
            } as u32;

            // Reuse existing GPU buffers for dynamic per-frame mesh updates when capacity fits.
            let vlen = vertices.len() as u64;
            let ilen = indices.len() as u64;
            if let Some(existing) = &mut self.meshes[slot] {
                let v_cap = existing.vertices.size();
                let v_ok = v_cap >= vlen && (v_cap <= 64 * 1024 || v_cap <= vlen * 4);
                let i_ok = match (&existing.indices, ilen == 0) {
                    (None, true) => true,
                    (Some(buf), false) => {
                        let i_cap = buf.size();
                        i_cap >= ilen && (i_cap <= 64 * 1024 || i_cap <= ilen * 4)
                    }
                    _ => false,
                };
                if v_ok && i_ok {
                    self.queue.write_buffer(&existing.vertices, 0, vertices);
                    if let Some(buf) = &existing.indices {
                        self.queue.write_buffer(buf, 0, indices);
                    }
                    existing.count = count;
                    existing.texture = *texture;
                    existing.flags = *flags;
                    continue;
                }
            }

            if let Some(old) = self.meshes[slot].take() {
                self.resident -= old.bytes();
            }
            self.resident += vlen + ilen;
            ensure!(self.resident <= MAX_RESIDENT, "Mesh budget exceeded");
            let buffer = |contents: &[u8], usage| {
                self.device
                    .create_buffer_init(&gpu::util::BufferInitDescriptor {
                        label: None,
                        usage: usage | gpu::BufferUsages::COPY_DST,
                        contents,
                    })
            };
            self.meshes[slot] = Some(Geometry {
                vertices: buffer(vertices, gpu::BufferUsages::VERTEX),
                indices: (!indices.is_empty()).then(|| buffer(indices, gpu::BufferUsages::INDEX)),
                count,
                texture: *texture,
                flags: *flags,
            });
        }
        Ok(())
    }

    fn order_draws(&mut self, frame: &Frame) -> Result<()> {
        ensure!(frame.draws.len() <= MAX_DRAWS, "Too many draws");
        let draws = &mut self.draws;
        draws.clear();
        let mut total = 0u64;
        let mut needs_sort = false;
        let mut last_bucket = 0u32;
        for mut draw in frame.draws.iter().copied() {
            let Some(mesh) = self.meshes.get(draw[0] as usize).and_then(Option::as_ref) else {
                continue;
            };
            total += mesh.count as u64;
            ensure!(total <= MAX_ELEMENTS, "Frame geometry budget exceeded");
            // Mesh flags (cutout, translucent, unlit, double-sided, lines) to DrawCall flags.
            draw[1] |= (mesh.flags & 1) << 4 | (mesh.flags & 14) >> 1 | (mesh.flags & 16) << 1;
            if draw[3] == 0 {
                draw[3] = mesh.texture
            }
            let bucket = if draw[1] & OVERLAY != 0 {
                2
            } else {
                draw[1] & TRANSLUCENT
            };
            if bucket < last_bucket {
                needs_sort = true;
            }
            last_bucket = bucket;
            draws.push(draw);
        }
        // Keep author order inside the opaque, translucent and depth-reset overlay passes.
        if needs_sort {
            draws.sort_by_key(|d| {
                if d[1] & OVERLAY != 0 {
                    2
                } else {
                    d[1] & TRANSLUCENT
                }
            });
        }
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
        // Pre-normalize the sun direction once on CPU instead of per fragment on GPU.
        let sx = f32::from_bits(scene[20]);
        let sy = f32::from_bits(scene[21]);
        let sz = f32::from_bits(scene[22]);
        let slen = (sx * sx + sy * sy + sz * sz).sqrt().max(0.00001);
        scene[20] = (sx / slen).to_bits();
        scene[21] = (sy / slen).to_bits();
        scene[22] = (sz / slen).to_bits();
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
        if !draws.is_empty() {
            self.queue
                .write_buffer(&self.instances, 0, bytemuck::cast_slice(draws));
        }
        if !hud.quads.is_empty() {
            self.queue
                .write_buffer(&self.quads, 0, bytemuck::cast_slice(&hud.quads));
        }
        let white = self.textures[0].as_ref().unwrap();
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
                pass.set_bind_group(1, &white.group, &[]);
                pass.draw(0..3, 0..1);
            }
            if start != end {
                pass.set_vertex_buffer(1, self.instances.slice(..));
                let mut last_pipe = usize::MAX;
                let mut last_tex = u32::MAX;
                let mut last_mesh = u32::MAX;
                let mut i = start;
                while i < end {
                    let d = &draws[i];
                    let mesh_id = d[0];
                    let mesh = self.meshes[mesh_id as usize].as_ref().unwrap();
                    let tex_id = d[3];
                    let (resolved_tex_id, tex) = self
                        .textures
                        .get(tex_id as usize)
                        .and_then(Option::as_ref)
                        .map_or((0, white), |img| (tex_id, img));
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
                    let pipe = mode + blend;
                    if pipe != last_pipe {
                        pass.set_pipeline(&pipelines.meshes[pipe]);
                        last_pipe = pipe;
                    }
                    if resolved_tex_id != last_tex {
                        pass.set_bind_group(1, &tex.group, &[]);
                        last_tex = resolved_tex_id;
                    }
                    if mesh_id != last_mesh {
                        pass.set_vertex_buffer(0, mesh.vertices.slice(..));
                        if let Some(index) = &mesh.indices {
                            pass.set_index_buffer(index.slice(..), gpu::IndexFormat::Uint32);
                        }
                        last_mesh = mesh_id;
                    }
                    // Adjacent draws share pipeline and resources. Per-instance
                    // transforms and colors stay in author order in the buffer.
                    let next = instance_end(draws, i, end);
                    let instance = i as u32..next as u32;
                    i = next;
                    if mesh.indices.is_some() {
                        pass.draw_indexed(0..mesh.count, 0, instance);
                    } else {
                        pass.draw(0..mesh.count, instance);
                    }
                }
            }
            if end == draws.len() && !hud.runs.is_empty() {
                pass.set_vertex_buffer(0, self.quads.slice(..));
                let mut last_is_text: Option<bool> = None;
                let mut last_slot = u32::MAX - 1;
                for (id, instances) in &hud.runs {
                    let is_text = *id == TEXT_ATLAS;
                    let image = if is_text {
                        &self.atlas.sheet
                    } else if let Some(image) = self
                        .textures
                        .get(*id as usize)
                        .and_then(Option::as_ref)
                        .or_else(|| {
                            let index = id.checked_sub(PLAYER_FACE_BASE)? as usize;
                            self.portraits.get(index)?.as_ref().map(|(_, image)| image)
                        })
                    {
                        image
                    } else {
                        continue;
                    };
                    if last_is_text != Some(is_text) {
                        pass.set_pipeline(if is_text {
                            &pipelines.text
                        } else {
                            &pipelines.hud
                        });
                        last_is_text = Some(is_text);
                    }
                    if *id != last_slot {
                        pass.set_bind_group(1, &image.group, &[]);
                        last_slot = *id;
                    }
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
