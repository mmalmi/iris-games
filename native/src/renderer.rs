//! Native wasm-v1 renderer. The host owns the GPU, shader source and upload limits.
//! Game packages provide only the same data commands as the browser sandbox.
mod bc7;
mod hud;
pub(crate) mod image;
mod pipelines;
mod studio;

use self::{
    bc7::Bc7Compressor,
    hud::Atlas,
    image::{Image, MipScratch, Samplers},
    pipelines::Pipelines,
    studio::{Studio, indirect::IndirectCuller},
};
use crate::frame::{Frame, Hud, Mesh};
use crate::net::roster::{Avatar, PlayerRow, SIDE};
use crate::runtime::lighting::GameShaders;
use anyhow::{Context, Result, ensure};
use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};
use wgpu::{self as gpu, util::DeviceExt};

const DEPTH: gpu::TextureFormat = gpu::TextureFormat::Depth24Plus;
const TEXT_ATLAS: u32 = u32::MAX;
const MAX_RESIDENT: u64 = if cfg!(target_os = "android") {
    512 * 1024 * 1024
} else {
    1024 * 1024 * 1024
};
const MAX_DRAWS: usize = 65536;
const MAX_ELEMENTS: u64 = 64 * 1024 * 1024;
const MAX_TEXTURES: usize = 1024;
// Guest sprite IDs are checked by runtime::abi and must be below this range.
pub const PLAYER_FACE_BASE: u32 = MAX_TEXTURES as u32;
/// Host-owned HUD texture slot for the Iris Games brand mark (persists across games).
pub const HOST_BRAND_TEXTURE: u32 = u32::MAX - 1;
pub const HOST_ICON_TEXTURE: u32 = HOST_BRAND_TEXTURE - 1;
/// Base slot for host-owned desktop UI textures (game cover art, hero banners).
pub const HOST_UI_TEXTURE_BASE: u32 = 0x8000_0000;
const MAX_HOST_UI_TEXTURES: usize = 64;
const MAX_MESHES: usize = 32768;
const OVERLAY: u32 = 8;
const TRANSLUCENT: u32 = 1;

/// Compiled on a startup worker, then transferred to the owning renderer.
#[derive(Default)]
pub struct PreparedShaders {
    studio: Option<Box<Studio>>,
    device_gen: u64,
}

/// One counter pair per launch. Workers finish in arbitrary order.
#[derive(Default)]
pub struct ShaderProgress {
    total: AtomicUsize,
    completed: AtomicUsize,
    cancelled: AtomicBool,
}

impl ShaderProgress {
    fn begin(&self, total: usize) {
        self.completed.store(0, Ordering::Relaxed);
        self.total.store(total, Ordering::Release);
    }

    fn finish_pipeline(&self) {
        self.completed.fetch_add(1, Ordering::Release);
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    pub fn counts(&self) -> (usize, usize) {
        let total = self.total.load(Ordering::Acquire);
        let done = self.completed.load(Ordering::Acquire).min(total);
        (done, total)
    }

    pub fn fraction(&self) -> f32 {
        let (done, total) = self.counts();
        done as f32 / total.max(1) as f32
    }
}

pub struct Renderer {
    surface: gpu::Surface<'static>,
    adapter: gpu::Adapter,
    font: Vec<u8>,
    config: gpu::SurfaceConfiguration,
    present_modes: Vec<gpu::PresentMode>,
    configured: bool,
    surface_timed_out: bool,
    depth: Option<gpu::TextureView>,
    gpu: Graphics,
    shader_lock: Arc<std::sync::Mutex<()>>,
    device_gen: u64,
    host_texture_data: [Option<(u32, u32, Vec<u8>)>; 2],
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
        let caps = surface.get_capabilities(&adapter);
        let mut config = surface
            .get_default_config(&adapter, 1, 1)
            .context("Unsupported window surface")?;
        // Game color bytes already encode display RGB, like WebGL's default framebuffer.
        config.format = caps
            .formats
            .into_iter()
            .find(|f| {
                matches!(
                    f,
                    gpu::TextureFormat::Bgra8Unorm | gpu::TextureFormat::Rgba8Unorm
                )
            })
            .context("Missing native 8-bit RGB surface format")?;
        // Prefer opaque composition on Wayland/Hyprland/DXGI so alpha channels never
        // cause transient compositor transparency flicker.
        if caps.alpha_modes.contains(&gpu::CompositeAlphaMode::Opaque) {
            config.alpha_mode = gpu::CompositeAlphaMode::Opaque;
        }
        // Prefer blocking Fifo vsync so present() paces cleanly to the display's native
        // refresh rate (60/120/144+ Hz) without CPU-side double-sleeping or spin loops.
        config.present_mode = if caps.present_modes.contains(&gpu::PresentMode::Fifo) {
            gpu::PresentMode::Fifo
        } else {
            gpu::PresentMode::AutoVsync
        };
        config.desired_maximum_frame_latency = 2;
        Ok(Self {
            surface,
            present_modes: caps.present_modes,
            configured: false,
            surface_timed_out: false,
            depth: None,
            gpu: Graphics::new(&adapter, config.format, font)?,
            shader_lock: Default::default(),
            device_gen: 0,
            host_texture_data: [None, None],
            adapter,
            font: font.to_vec(),
            config,
        })
    }

    /// Discard guest-owned resources between game sessions. Slot zero is the
    /// host's immutable white texture; the glyph atlas only contains font data.
    pub fn clear_game(&mut self) {
        self.surface_timed_out = false;
        self.depth = None;
        self.gpu.fallback_depth = None;
        self.gpu.studio = None;
        self.gpu.studio_enabled = true;
        for slot in &mut self.gpu.meshes {
            *slot = None;
        }
        for slot in &mut self.gpu.textures[1..] {
            *slot = None;
        }
        if let Some(ind) = &mut self.gpu.indirect {
            ind.clear();
        }
        self.gpu.portraits.clear();
        self.gpu.mip_scratch.release();
        self.gpu.resident = 0;
        self.gpu.hud_cache_valid = false;
        self.gpu.last_hud.clear();
    }

    pub fn set_shaders(&mut self, shaders: Option<&GameShaders>) {
        let _guard = self.shader_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.gpu.set_shaders_with_lock(shaders, self.shader_lock.clone());
        drop(_guard);
        self.recover_device();
    }

    /// Keep SDL and the surface on the window thread while building pipelines.
    /// A cancelled launch can still be compiling when the next one starts.
    pub fn shader_compiler(
        &self,
    ) -> impl FnOnce(Option<&GameShaders>, &ShaderProgress) -> PreparedShaders + Send + 'static + use<>
    {
        let gpu = &self.gpu;
        let device = gpu.device.clone();
        let queue = gpu.queue.clone();
        let lost = gpu.device_lost.clone();
        let adapter = gpu.adapter_info.clone();
        let cache = gpu.cache_dir.clone();
        let hdr = gpu.hdr_rgb;
        let format = gpu.format;
        let lock = self.shader_lock.clone();
        let cached_pipes = gpu.cached_pipes.clone();
        let device_gen = self.device_gen;
        move |shaders, progress| {
            let studio = shaders.and_then(|s| {
                // Error scopes and the pipeline cache belong to this device.
                let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                Studio::new_with_lock(
                    &device,
                    &queue,
                    lost.clone(),
                    lock.clone(),
                    &adapter,
                    cache.as_deref(),
                    hdr,
                    format,
                    s.clone(),
                    progress,
                    Some(&cached_pipes),
                )
                .map(Box::new)
            });
            PreparedShaders { studio, device_gen }
        }
    }

    pub fn install_shaders(&mut self, shaders: PreparedShaders) {
        if shaders.device_gen == self.device_gen {
            self.gpu.studio = shaders.studio.map(|studio| *studio);
            self.gpu.studio_enabled = true;
        } else {
            self.gpu.studio = None;
        }
        self.recover_device();
    }

    fn recover_device(&mut self) {
        // Some mobile/Vulkan drivers (e.g. PowerVR) fail complex Studio pipeline
        // creation with VK_ERROR_UNKNOWN, which causes wgpu to lose the shared Device.
        // Rebuild a clean standard-renderer Graphics handle instead of aborting.
        if self.gpu.device_lost.load(Ordering::Acquire) {
            let cache_dir = self.gpu.cache_dir.clone();
            if let Ok(mut fresh) = Graphics::new(&self.adapter, self.config.format, &self.font) {
                fresh.cache_dir = cache_dir;
                fresh.studio_enabled = false;
                self.gpu = fresh;
                self.device_gen = self.device_gen.wrapping_add(1);
                self.configured = false;
                self.depth = None;
                for slot_idx in 0..self.host_texture_data.len() {
                    if let Some((w, h, rgba)) = self.host_texture_data[slot_idx].clone() {
                        let id = HOST_BRAND_TEXTURE - slot_idx as u32;
                        self.upload_host_texture(id, w, h, &rgba);
                    }
                }
            }
        }
    }

    pub fn gpu_input_flags(&self) -> u32 {
        let f = self.gpu.device.features();
        const INPUT_TEX_BC: u32 = 1 << 19;
        const INPUT_TEX_ASTC: u32 = 1 << 20;
        const INPUT_MESH_TANGENT: u32 = 1 << 21;
        const INPUT_GPU_INDIRECT: u32 = 1 << 23;
        let mut flags = INPUT_MESH_TANGENT;
        if f.contains(gpu::Features::TEXTURE_COMPRESSION_BC) {
            flags |= INPUT_TEX_BC;
        }
        if f.contains(gpu::Features::TEXTURE_COMPRESSION_ASTC) {
            flags |= INPUT_TEX_ASTC;
        }
        if self.gpu.studio_enabled
            && self.gpu.studio.is_some()
            && f.contains(gpu::Features::INDIRECT_FIRST_INSTANCE)
        {
            flags |= INPUT_GPU_INDIRECT;
        }
        flags
    }

    pub fn set_cache_dir(&mut self, dir: PathBuf) {
        self.gpu.cache_dir = Some(dir);
    }

    pub fn toggle_studio(&mut self) -> bool {
        self.gpu.studio_enabled = !self.gpu.studio_enabled;
        self.gpu.studio_enabled && self.gpu.studio.is_some()
    }

    /// Reuse unchanged portraits while the list is visible. At most 64 small
    /// textures, released when the session panel closes or the game ends.
    pub fn set_players(&mut self, players: &[PlayerRow]) {
        self.set_portrait_iter(players.iter().take(64).map(|p| p.avatar.as_ref()));
    }

    /// Upload up to 64 circular 48×48 host/friend/profile avatars to `PLAYER_FACE_BASE + slot`.
    pub fn set_avatars(&mut self, avatars: &[Option<Arc<Avatar>>]) {
        self.set_portrait_iter(avatars.iter().take(64).map(Option::as_ref));
    }

    fn set_portrait_iter<'a>(&mut self, avatars: impl ExactSizeIterator<Item = Option<&'a Arc<Avatar>>>) {
        let gpu = &mut self.gpu;
        let len = avatars.len().min(64);
        let mut changed = gpu.portraits.len() != len;
        gpu.portraits.resize_with(len, || None);
        for (slot, avatar) in gpu.portraits.iter_mut().zip(avatars) {
            let Some(avatar) = avatar else {
                if slot.is_some() {
                    *slot = None;
                    changed = true;
                }
                continue;
            };
            if slot
                .as_ref()
                .is_some_and(|(old, _)| Arc::ptr_eq(avatar, old))
            {
                continue;
            }
            let white_view = &gpu.textures[0].as_ref().unwrap().view;
            let mut image = Image::new(
                &gpu.device,
                &gpu.image_layout,
                &gpu.samplers,
                white_view,
                SIDE,
                SIDE,
                0,
            );
            image.write(&gpu.queue, &avatar.rgba);
            *slot = Some((avatar.clone(), image));
            changed = true;
        }
        if changed {
            gpu.hud_cache_valid = false;
        }
    }

    /// Upload the host-owned brand logo texture (persists across game sessions).
    pub fn set_brand_texture(&mut self, width: u32, height: u32, rgba: &[u8]) {
        self.set_host_texture(HOST_BRAND_TEXTURE, width, height, rgba);
    }

    pub fn set_icon_texture(&mut self, width: u32, height: u32, rgba: &[u8]) {
        self.set_host_texture(HOST_ICON_TEXTURE, width, height, rgba);
    }

    fn set_host_texture(&mut self, id: u32, width: u32, height: u32, rgba: &[u8]) {
        if width == 0 || height == 0 || rgba.len() != (width as usize) * (height as usize) * 4 {
            return;
        }
        self.host_texture_data[(HOST_BRAND_TEXTURE - id) as usize] =
            Some((width, height, rgba.to_vec()));
        self.upload_host_texture(id, width, height, rgba);
    }

    fn upload_host_texture(&mut self, id: u32, width: u32, height: u32, rgba: &[u8]) {
        let gpu = &mut self.gpu;
        let white_view = &gpu.textures[0].as_ref().unwrap().view;
        let mut image = Image::new(
            &gpu.device,
            &gpu.image_layout,
            &gpu.samplers,
            white_view,
            width,
            height,
            4, // mipmaps for small toolbar sizes
        );
        image.write_with_scratch(&gpu.queue, rgba, &[], &mut gpu.mip_scratch);
        gpu.host_textures[(HOST_BRAND_TEXTURE - id) as usize] = Some(image);
        gpu.hud_cache_valid = false;
    }

    /// Upload a host-owned UI texture (e.g. a store game cover thumbnail) at
    /// `HOST_UI_TEXTURE_BASE + slot`.
    pub fn set_ui_texture(&mut self, slot: u32, width: u32, height: u32, rgba: &[u8]) {
        let index = slot as usize;
        if index >= MAX_HOST_UI_TEXTURES
            || width == 0
            || height == 0
            || rgba.len() != (width as usize) * (height as usize) * 4
        {
            return;
        }
        let gpu = &mut self.gpu;
        if gpu.ui_textures.len() <= index {
            gpu.ui_textures.resize_with(index + 1, || None);
        }
        let white_view = &gpu.textures[0].as_ref().unwrap().view;
        let mut image = Image::new(
            &gpu.device,
            &gpu.image_layout,
            &gpu.samplers,
            white_view,
            width,
            height,
            0,
        );
        image.write_with_scratch(&gpu.queue, rgba, &[], &mut gpu.mip_scratch);
        gpu.ui_textures[index] = Some(image);
        gpu.hud_cache_valid = false;
    }

    pub fn clear_ui_textures(&mut self) {
        self.gpu.ui_textures.clear();
        self.gpu.hud_cache_valid = false;
    }

    pub fn set_vsync(&mut self, enabled: bool) {
        self.config.present_mode = if enabled {
            if self.present_modes.contains(&gpu::PresentMode::Fifo) {
                gpu::PresentMode::Fifo
            } else {
                gpu::PresentMode::AutoVsync
            }
        } else {
            gpu::PresentMode::AutoNoVsync
        };
        self.configured = false;
        self.surface_timed_out = false;
    }

    pub fn surface_timed_out(&self) -> bool {
        self.surface_timed_out
    }

    pub fn is_vsync_blocking(&self) -> bool {
        matches!(
            self.config.present_mode,
            gpu::PresentMode::Fifo | gpu::PresentMode::FifoRelaxed
        )
    }

    pub fn render(&mut self, frame: &Frame, width: u32, height: u32, dpr: f32) -> Result<()> {
        self.surface_timed_out = false;
        self.recover_device();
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
        // Keep the standard depth target allocated lazily whenever needed (including
        // rare transient frames where Studio skips/falls back) so fallback never draws depthless.
        let use_studio = self.gpu.studio_enabled && self.gpu.studio.is_some();
        let studio_may_fallback =
            !use_studio || frame.draws.is_empty() || frame.uniforms.is_empty();
        if studio_may_fallback && self.depth.is_none() && !frame.draws.is_empty() {
            self.depth = Some(self.gpu.depth_target(width, height));
        }
        let output = match self.surface.get_current_texture() {
            Ok(texture) => texture,
            Err(error) => {
                self.gpu.queue.submit([]);
                match error {
                    gpu::SurfaceError::Timeout => {
                        self.surface_timed_out = true;
                        return Ok(());
                    }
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
        self.gpu.draw(
            frame,
            &target,
            self.depth.as_ref(),
            [width, height],
            points,
            dpr,
        )?;
        output.present();
        Ok(())
    }
}

fn hud_slice_eq(a: &[Hud], b: &[Hud]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let eq4 = |x: [f32; 4], y: [f32; 4]| {
        x[0].to_bits() == y[0].to_bits()
            && x[1].to_bits() == y[1].to_bits()
            && x[2].to_bits() == y[2].to_bits()
            && x[3].to_bits() == y[3].to_bits()
    };
    a.iter().zip(b).all(|(x, y)| match (x, y) {
        (Hud::Rect { xywh: a, color: ca }, Hud::Rect { xywh: b, color: cb }) => {
            ca == cb && eq4(*a, *b)
        }
        (
            Hud::Sprite {
                texture: ta,
                xywh: xa,
                uv: ua,
                color: ca,
            },
            Hud::Sprite {
                texture: tb,
                xywh: xb,
                uv: ub,
                color: cb,
            },
        ) => ta == tb && ca == cb && eq4(*xa, *xb) && eq4(*ua, *ub),
        (
            Hud::Text {
                x: xa,
                y: ya,
                size: sa,
                color: ca,
                align: aa,
                flags: fa,
                text: ta,
            },
            Hud::Text {
                x: xb,
                y: yb,
                size: sb,
                color: cb,
                align: ab,
                flags: fb,
                text: tb,
            },
        ) => {
            xa.to_bits() == xb.to_bits()
                && ya.to_bits() == yb.to_bits()
                && sa.to_bits() == sb.to_bits()
                && ca == cb
                && aa == ab
                && fa == fb
                && ta == tb
        }
        (Hud::Clip { xywh: a }, Hud::Clip { xywh: b }) => eq4(*a, *b),
        _ => false,
    })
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
    device_lost: Arc<AtomicBool>,
    adapter_info: gpu::AdapterInfo,
    cache_dir: Option<PathBuf>,
    flat: Pipelines,
    world: Option<Pipelines>,
    format: gpu::TextureFormat,
    hdr_rgb: gpu::TextureFormat,
    studio: Option<Studio>,
    cached_pipes: Arc<std::sync::Mutex<Option<studio::CachedPipelines>>>,
    studio_enabled: bool,
    fallback_depth: Option<(u32, u32, gpu::TextureView)>,
    scene_layout: gpu::BindGroupLayout,
    batch: hud::Batch,
    draws: Vec<[u32; 20]>,
    scene: gpu::Buffer,
    globals: gpu::BindGroup,
    image_layout: gpu::BindGroupLayout,
    samplers: Samplers,
    mip_scratch: MipScratch,
    bc7: Option<Bc7Compressor>,
    indirect: Option<IndirectCuller>,
    instances: gpu::Buffer,
    quads: gpu::Buffer,
    meshes: Vec<Option<Geometry>>,
    textures: Box<[Option<Image>; MAX_TEXTURES]>,
    portraits: Vec<Option<(Arc<Avatar>, Image)>>,
    host_textures: [Option<Image>; 2],
    ui_textures: Vec<Option<Image>>,
    atlas: Atlas,
    resident: u64,
    hud_cache_valid: bool,
    last_hud: Vec<Hud>,
    last_hud_dpr: u32,
    last_hud_points: [u32; 2],
    last_atlas_gen: u64,
}

impl Graphics {
    fn new(adapter: &gpu::Adapter, format: gpu::TextureFormat, font: &[u8]) -> Result<Self> {
        use gpu::*;
        let adapter_limits = adapter.limits();
        let mut required_limits =
            Limits::downlevel_defaults().using_resolution(adapter_limits.clone());
        required_limits.max_storage_buffers_per_shader_stage = required_limits
            .max_storage_buffers_per_shader_stage
            .max(8)
            .min(adapter_limits.max_storage_buffers_per_shader_stage);
        required_limits.max_sampled_textures_per_shader_stage = required_limits
            .max_sampled_textures_per_shader_stage
            .max(16)
            .min(adapter_limits.max_sampled_textures_per_shader_stage);
        required_limits.max_uniform_buffer_binding_size = required_limits
            .max_uniform_buffer_binding_size
            .max(65536)
            .min(adapter_limits.max_uniform_buffer_binding_size);
        let adapter_info = adapter.get_info();
        let required_features = adapter.features()
            & (Features::RG11B10UFLOAT_RENDERABLE
                | Features::PIPELINE_CACHE
                | Features::TEXTURE_COMPRESSION_BC
                | Features::TEXTURE_COMPRESSION_ASTC
                | Features::INDIRECT_FIRST_INSTANCE
                | Features::TIMESTAMP_QUERY);
        let (device, queue) = pollster::block_on(adapter.request_device(&DeviceDescriptor {
            required_features,
            required_limits,
            ..Default::default()
        }))?;
        let device_lost = Arc::new(AtomicBool::new(false));
        let lost_flag = device_lost.clone();
        device.set_device_lost_callback(move |_reason, _msg| {
            lost_flag.store(true, Ordering::Release);
        });
        let hdr_rgb = if device
            .features()
            .contains(Features::RG11B10UFLOAT_RENDERABLE)
        {
            TextureFormat::Rg11b10Ufloat
        } else {
            TextureFormat::Rgba16Float
        };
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
                BindGroupLayoutEntry {
                    binding: 2,
                    visibility: ShaderStages::FRAGMENT,
                    ty: BindingType::Texture {
                        sample_type: TextureSampleType::Float { filterable: true },
                        view_dimension: TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
            ],
        });
        let samplers = Samplers::new(&device);
        let flat = Pipelines::new(&device, format, &layout, &image_layout, false);
        let mut white = Image::white(&device, &image_layout, &samplers);
        white.write(&queue, &[255; 4]);
        let atlas = Atlas::new(&device, &image_layout, &samplers, &white.view, font)?;
        let mut textures: Box<[Option<Image>; MAX_TEXTURES]> =
            Box::new(std::array::from_fn(|_| None));
        textures[0] = Some(white);
        let bc7 = device
            .features()
            .contains(Features::TEXTURE_COMPRESSION_BC)
            .then(Bc7Compressor::new);
        let indirect = device
            .features()
            .contains(Features::INDIRECT_FIRST_INSTANCE)
            .then(IndirectCuller::new);
        Ok(Self {
            device,
            queue,
            device_lost,
            adapter_info,
            cache_dir: None,
            flat,
            format,
            hdr_rgb,
            studio: None,
            cached_pipes: Default::default(),
            studio_enabled: true,
            fallback_depth: None,
            world: None,
            scene_layout: layout,
            batch: hud::Batch::default(),
            draws: Vec::new(),
            scene,
            globals,
            image_layout,
            samplers,
            mip_scratch: MipScratch::default(),
            bc7,
            indirect,
            instances,
            quads,
            meshes: Vec::new(),
            textures,
            portraits: Vec::new(),
            host_textures: [None, None],
            ui_textures: Vec::new(),
            atlas,
            resident: 0,
            hud_cache_valid: false,
            last_hud: Vec::new(),
            last_hud_dpr: 0,
            last_hud_points: [0; 2],
            last_atlas_gen: 0,
        })
    }

    #[cfg_attr(not(test), allow(dead_code))]
    fn set_shaders(&mut self, shaders: Option<&GameShaders>) {
        self.set_shaders_with_lock(shaders, Arc::new(std::sync::Mutex::new(())));
    }

    fn set_shaders_with_lock(
        &mut self,
        shaders: Option<&GameShaders>,
        shader_lock: Arc<std::sync::Mutex<()>>,
    ) {
        self.studio = shaders.and_then(|s| {
            Studio::new_with_lock(
                &self.device,
                &self.queue,
                self.device_lost.clone(),
                shader_lock,
                &self.adapter_info,
                self.cache_dir.as_deref(),
                self.hdr_rgb,
                self.format,
                s.clone(),
                &ShaderProgress::default(),
                Some(&self.cached_pipes),
            )
        });
        self.studio_enabled = true;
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
        let max_dim = 8192u32.min(self.device.limits().max_texture_dimension_2d);
        for t in &frame.textures {
            let indexed = t.flags & image::TEX_INDEXED != 0;
            let comp_bits = t.flags & image::TEX_COMPRESSED_MASK;
            let compressed = comp_bits != 0;
            let expected_len = if indexed {
                1024 + (t.width * t.height) as usize
            } else if compressed {
                image::compressed_bytes(t.width, t.height, t.flags & 4 != 0)
            } else {
                (t.width * t.height * 4) as usize
            };
            ensure!(
                (1..MAX_TEXTURES as u32).contains(&t.id)
                    && (1..=max_dim).contains(&t.width)
                    && (1..=max_dim).contains(&t.height)
                    && t.rgba.len() == expected_len,
                "Invalid texture upload"
            );
            if compressed
                && image::compressed_format(t.flags, self.device.features()).is_none()
            {
                continue;
            }
            let auto_bc7 = self.bc7.is_some()
                && !t.mips.is_empty()
                && !indexed
                && !compressed
                && t.width >= 64
                && t.height >= 64
                && t.width.is_multiple_of(4)
                && t.height.is_multiple_of(4);
            let eff_flags = if auto_bc7 {
                t.flags | image::TEX_BC7
            } else {
                t.flags
            };
            let slot = t.id as usize;
            if let Some(old) = &mut self.textures[slot] {
                if old.flags == eff_flags
                    && old.texture.width() == t.width
                    && old.texture.height() == t.height
                {
                    if auto_bc7 {
                        let levels = old.texture.mip_level_count();
                        let staging = self.device.create_texture(&gpu::TextureDescriptor {
                            label: Some("bc7-staging-src"),
                            size: old.texture.size(),
                            mip_level_count: levels,
                            sample_count: 1,
                            dimension: gpu::TextureDimension::D2,
                            format: gpu::TextureFormat::Rgba8Unorm,
                            usage: gpu::TextureUsages::TEXTURE_BINDING | gpu::TextureUsages::COPY_DST,
                            view_formats: &[],
                        });
                        image::write_rgba_mips(
                            &self.queue,
                            &staging,
                            &t.rgba,
                            &t.mips,
                            &mut self.mip_scratch,
                        );
                        self.bc7.as_mut().unwrap().encode_mip_chain(
                            &self.device,
                            &self.queue,
                            &staging,
                            &old.texture,
                            levels,
                        );
                    } else {
                        old.write_with_scratch(&self.queue, &t.rgba, &t.mips, &mut self.mip_scratch);
                    }
                    continue;
                }
            }
            let old_bytes = self.textures[slot].as_ref().map_or(0, Image::bytes);
            let est_bytes = if indexed {
                (t.width as u64) * (t.height as u64) + 1024
            } else if compressed {
                t.rgba.len() as u64
            } else if auto_bc7 {
                image::compressed_bytes(t.width, t.height, t.flags & 4 != 0) as u64
            } else {
                (t.rgba.len() * 2) as u64
            };
            let base_resident = self.resident.saturating_sub(old_bytes);
            ensure!(
                base_resident.saturating_add(est_bytes) <= MAX_RESIDENT,
                "Texture budget exceeded"
            );
            let white_view = &self.textures[0].as_ref().unwrap().view;
            let mut image = Image::new(
                &self.device,
                &self.image_layout,
                &self.samplers,
                white_view,
                t.width,
                t.height,
                eff_flags,
            );
            if auto_bc7 {
                let levels = image.texture.mip_level_count();
                let staging = self.device.create_texture(&gpu::TextureDescriptor {
                    label: Some("bc7-staging-src"),
                    size: image.texture.size(),
                    mip_level_count: levels,
                    sample_count: 1,
                    dimension: gpu::TextureDimension::D2,
                    format: gpu::TextureFormat::Rgba8Unorm,
                    usage: gpu::TextureUsages::TEXTURE_BINDING | gpu::TextureUsages::COPY_DST,
                    view_formats: &[],
                });
                image::write_rgba_mips(
                    &self.queue,
                    &staging,
                    &t.rgba,
                    &t.mips,
                    &mut self.mip_scratch,
                );
                self.bc7.as_mut().unwrap().encode_mip_chain(
                    &self.device,
                    &self.queue,
                    &staging,
                    &image.texture,
                    levels,
                );
            } else {
                image.write_with_scratch(&self.queue, &t.rgba, &t.mips, &mut self.mip_scratch);
            }
            self.resident = base_resident.saturating_add(image.bytes());
            self.textures[slot] = Some(image);
            if let Some(studio) = &mut self.studio {
                studio.invalidate_materials();
            }
        }
        for op in &frame.meshes {
            if let Mesh::Instances {
                group_id,
                tex_id,
                aux_id,
                target_mesh_id,
                flags,
                instances,
            } = op
            {
                ensure!((1..=MAX_MESHES as u32).contains(group_id), "Invalid group ID");
                if let Some(ind) = &mut self.indirect {
                    ind.upload(
                        &self.device,
                        &self.queue,
                        *group_id,
                        *tex_id,
                        *aux_id,
                        *target_mesh_id,
                        *flags,
                        instances,
                        &mut self.resident,
                        MAX_RESIDENT,
                    )?;
                }
                continue;
            }
            let id = match op {
                Mesh::Delete(id) | Mesh::Upload { id, .. } => *id,
                Mesh::Instances { .. } => unreachable!(),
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
                if let Some(old) = self.meshes.get_mut(slot).and_then(Option::take) {
                    self.resident -= old.bytes();
                }
                continue;
            };
            if vertices.is_empty() {
                if let Some(old) = self.meshes.get_mut(slot).and_then(Option::take) {
                    self.resident -= old.bytes();
                }
                continue;
            }
            if slot >= self.meshes.len() {
                self.meshes.resize_with(slot + 1, || None);
            }
            let stride = 36
                + if flags & 32 != 0 { 8 } else { 0 }
                + if flags & 64 != 0 { 16 } else { 0 };
            let vertex_count = vertices.len() / stride;
            ensure!(
                vertices.len() % stride == 0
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

            // Reuse existing GPU buffers for dynamic per-frame mesh updates when capacity fits,
            // and grow geometrically (2x) like web Studio to avoid per-frame reallocations.
            let vlen = vertices.len() as u64;
            let ilen = indices.len() as u64;
            let (old_v_cap, old_i_cap) = if let Some(existing) = &mut self.meshes[slot] {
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
                (
                    v_cap,
                    existing.indices.as_ref().map_or(0, gpu::Buffer::size),
                )
            } else {
                (0, 0)
            };

            let old_bytes = self.meshes[slot].as_ref().map_or(0, Geometry::bytes);
            let base_resident = self.resident.saturating_sub(old_bytes);
            let mut next_v = if old_v_cap > 0 && vlen > old_v_cap {
                vlen.max(old_v_cap * 2).min(vlen * 2)
            } else {
                vlen
            };
            let mut next_i = if ilen == 0 {
                0
            } else if old_i_cap > 0 && ilen > old_i_cap {
                ilen.max(old_i_cap * 2).min(ilen * 2)
            } else {
                ilen
            };
            if base_resident.saturating_add(next_v).saturating_add(next_i) > MAX_RESIDENT {
                next_v = vlen;
                next_i = ilen;
            }
            let next_resident = base_resident.saturating_add(next_v).saturating_add(next_i);
            ensure!(next_resident <= MAX_RESIDENT, "Mesh budget exceeded");
            let _ = self.meshes[slot].take();
            self.resident = next_resident;
            let alloc_buf = |cap: u64, contents: &[u8], usage: gpu::BufferUsages| {
                if cap == contents.len() as u64 {
                    self.device
                        .create_buffer_init(&gpu::util::BufferInitDescriptor {
                            label: None,
                            usage: usage | gpu::BufferUsages::COPY_DST,
                            contents,
                        })
                } else {
                    let buf = self.device.create_buffer(&gpu::BufferDescriptor {
                        label: None,
                        size: cap,
                        usage: usage | gpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    });
                    self.queue.write_buffer(&buf, 0, contents);
                    buf
                }
            };
            self.meshes[slot] = Some(Geometry {
                vertices: alloc_buf(next_v, vertices, gpu::BufferUsages::VERTEX),
                indices: (!indices.is_empty())
                    .then(|| alloc_buf(next_i, indices, gpu::BufferUsages::INDEX)),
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
            if mesh.flags & 32 == 0 && draw[1] & (1 << 30) != 0 {
                continue;
            }
            total += mesh.count as u64;
            ensure!(total <= MAX_ELEMENTS, "Frame geometry budget exceeded");
            // Mesh flags (cutout, translucent, unlit, double-sided, lines) to DrawCall flags.
            draw[1] |= (mesh.flags & 1) << 4 | (mesh.flags & 14) >> 1 | (mesh.flags & 16) << 1;
            draw[3] &= 0xffff;
            if draw[3] == 0 {
                draw[3] = mesh.texture
            }
            if self
                .textures
                .get(draw[3] as usize)
                .and_then(Option::as_ref)
                .is_some_and(Image::is_indexed)
            {
                draw[1] |= 64;
            } else {
                draw[1] &= !64;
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

    #[allow(clippy::too_many_arguments)]
    fn draw_hud_runs<'a>(
        pass: &mut gpu::RenderPass<'a>,
        pipelines: &'a Pipelines,
        quads: &'a gpu::Buffer,
        atlas: &'a Atlas,
        textures: &'a [Option<Image>; MAX_TEXTURES],
        portraits: &'a [Option<(Arc<Avatar>, Image)>],
        host_textures: &'a [Option<Image>; 2],
        ui_textures: &'a [Option<Image>],
        runs: &[(u32, Option<[f32; 4]>, std::ops::Range<u32>)],
        surface_size: [u32; 2],
        dpr: f32,
    ) {
        if runs.is_empty() {
            return;
        }
        pass.set_vertex_buffer(0, quads.slice(..));
        let [surf_w, surf_h] = [surface_size[0].max(1), surface_size[1].max(1)];
        let mut last_mode: Option<u8> = None;
        let mut last_slot: Option<u32> = None;
        let mut last_scissor: [u32; 4] = [0, 0, surf_w, surf_h];
        for (id, clip, instances) in runs {
            let scissor = if let Some([cx, cy, cw, ch]) = *clip {
                let x0 = (cx * dpr).floor().clamp(0., surf_w as f32) as u32;
                let y0 = (cy * dpr).floor().clamp(0., surf_h as f32) as u32;
                let x1 = ((cx + cw) * dpr).ceil().clamp(0., surf_w as f32) as u32;
                let y1 = ((cy + ch) * dpr).ceil().clamp(0., surf_h as f32) as u32;
                if x1 <= x0 || y1 <= y0 {
                    continue;
                }
                [x0, y0, x1 - x0, y1 - y0]
            } else {
                [0, 0, surf_w, surf_h]
            };
            let is_text = *id == TEXT_ATLAS;
            let image = if is_text {
                &atlas.sheet
            } else if (HOST_ICON_TEXTURE..=HOST_BRAND_TEXTURE).contains(id) {
                let Some(image) = &host_textures[(HOST_BRAND_TEXTURE - id) as usize] else {
                    continue;
                };
                image
            } else if let Some(ui_idx) = id.checked_sub(HOST_UI_TEXTURE_BASE) {
                let Some(image) = ui_textures.get(ui_idx as usize).and_then(Option::as_ref) else {
                    continue;
                };
                image
            } else if let Some(image) =
                textures
                    .get(*id as usize)
                    .and_then(Option::as_ref)
                    .or_else(|| {
                        let index = id.checked_sub(PLAYER_FACE_BASE)? as usize;
                        portraits.get(index)?.as_ref().map(|(_, image)| image)
                    })
            {
                image
            } else {
                continue;
            };
            let mode = if is_text {
                1
            } else if image.is_indexed() {
                2
            } else {
                0
            };
            if scissor != last_scissor {
                pass.set_scissor_rect(scissor[0], scissor[1], scissor[2], scissor[3]);
                last_scissor = scissor;
            }
            if last_mode != Some(mode) {
                pass.set_pipeline(match mode {
                    1 => &pipelines.text,
                    2 => &pipelines.hud_indexed,
                    _ => &pipelines.hud,
                });
                last_mode = Some(mode);
            }
            if last_slot != Some(*id) {
                pass.set_bind_group(1, &image.group, &[]);
                last_slot = Some(*id);
            }
            pass.draw(0..4, instances.clone());
        }
    }

    fn draw(
        &mut self,
        frame: &Frame,
        target: &gpu::TextureView,
        depth: Option<&gpu::TextureView>,
        surface_size: [u32; 2],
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

        let dpr_bits = dpr.to_bits();
        let pts_bits = points.map(f32::to_bits);
        let hud_unchanged = self.hud_cache_valid
            && self.last_hud_dpr == dpr_bits
            && self.last_hud_points == pts_bits
            && self.last_atlas_gen == self.atlas.generation
            && hud_slice_eq(&self.last_hud, &frame.hud);

        self.queue
            .write_buffer(&self.scene, 0, bytemuck::cast_slice(&scene));

        if !hud_unchanged {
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
            if !hud.quads.is_empty() {
                self.queue
                    .write_buffer(&self.quads, 0, bytemuck::cast_slice(&hud.quads));
            }
            self.last_hud.clear();
            self.last_hud.extend_from_slice(&frame.hud);
            self.last_hud_dpr = dpr_bits;
            self.last_hud_points = pts_bits;
            self.last_atlas_gen = self.atlas.generation;
            self.hud_cache_valid = true;
        }

        let mut encoder = self.device.create_command_encoder(&Default::default());
        if self.studio_enabled
            && let Some(studio) = &mut self.studio
            && let Some((lens_pipe, lens_group)) = studio.render_scene(
                &self.device,
                &self.queue,
                &mut encoder,
                surface_size[0],
                surface_size[1],
                frame,
                &self.meshes,
                &self.textures,
                self.indirect.as_mut(),
            )
        {
            // Composite lens + crisp native HUD in ONE swapchain render pass
            // (eliminates a full-resolution TBDR LoadOp::Load pass every frame).
            {
                let mut pass = encoder.begin_render_pass(&gpu::RenderPassDescriptor {
                    label: Some("Studio lens + HUD"),
                    color_attachments: &[Some(gpu::RenderPassColorAttachment {
                        view: target,
                        resolve_target: None,
                        depth_slice: None,
                        ops: gpu::Operations {
                            load: gpu::LoadOp::Clear(gpu::Color::BLACK),
                            store: gpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    ..Default::default()
                });
                pass.set_pipeline(lens_pipe);
                pass.set_bind_group(0, lens_group, &[]);
                pass.draw(0..3, 0..1);
                if !self.batch.runs.is_empty() {
                    pass.set_bind_group(0, &self.globals, &[]);
                    Self::draw_hud_runs(
                        &mut pass,
                        &self.flat,
                        &self.quads,
                        &self.atlas,
                        &self.textures,
                        &self.portraits,
                        &self.host_textures,
                        &self.ui_textures,
                        &self.batch.runs,
                        surface_size,
                        dpr,
                    );
                }
            }
            self.queue.submit([encoder.finish()]);
            return Ok(());
        }

        self.order_draws(frame)?;
        let active_depth = if let Some(d) = depth {
            Some(d)
        } else if !self.draws.is_empty() {
            let [w, h] = surface_size;
            if self
                .fallback_depth
                .as_ref()
                .is_none_or(|(dw, dh, _)| *dw != w || *dh != h)
            {
                self.fallback_depth = Some((w, h, self.depth_target(w, h)));
            }
            self.fallback_depth.as_ref().map(|(_, _, v)| v)
        } else {
            None
        };
        let draws = &self.draws;
        let pipelines = if active_depth.is_some() {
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
        if !draws.is_empty() {
            self.queue
                .write_buffer(&self.instances, 0, bytemuck::cast_slice(draws));
        }
        let white = self.textures[0].as_ref().unwrap();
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
                depth_stencil_attachment: active_depth.map(|view| {
                    gpu::RenderPassDepthStencilAttachment {
                        view,
                        depth_ops: Some(gpu::Operations {
                            load: gpu::LoadOp::Clear(1.),
                            store: gpu::StoreOp::Discard,
                        }),
                        stencil_ops: None,
                    }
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
                    let layout_idx = (if mesh.flags & 32 != 0 { 6 } else { 0 })
                        + (if mesh.flags & 64 != 0 { 12 } else { 0 });
                    let pipe = mode + blend + layout_idx;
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
            if end == draws.len() {
                Self::draw_hud_runs(
                    &mut pass,
                    pipelines,
                    &self.quads,
                    &self.atlas,
                    &self.textures,
                    &self.portraits,
                    &self.host_textures,
                    &self.ui_textures,
                    &self.batch.runs,
                    surface_size,
                    dpr,
                );
                break;
            }
        }
        self.queue.submit([encoder.finish()]);
        Ok(())
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests;
