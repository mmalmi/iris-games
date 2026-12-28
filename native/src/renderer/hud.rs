use super::{Image, Samplers, TEXT_ATLAS};
use crate::frame::Hud;
use anyhow::{Result, ensure};
use fontdue::{Font, Metrics};
use std::collections::HashMap;

const SIDE: u32 = 2048;
const MAX_ASCII_PAGES: usize = 8;
pub(super) const MAX_QUADS: usize = 65536;

#[repr(C)]
#[derive(Copy, Clone, bytemuck::Pod, bytemuck::Zeroable)]
pub(super) struct Quad {
    pub rect: [f32; 4],
    uv: [f32; 4],
    color: u32,
}

#[derive(Default)]
pub(super) struct Batch {
    pub quads: Vec<Quad>,
    pub runs: Vec<(u32, Option<[f32; 4]>, std::ops::Range<u32>)>,
}

impl Batch {
    fn push(
        &mut self,
        slot: u32,
        clip: Option<[f32; 4]>,
        rect: [f32; 4],
        uv: [f32; 4],
        color: u32,
    ) -> Result<()> {
        ensure!(self.quads.len() < MAX_QUADS, "HUD exceeds glyph budget");
        let index = self.quads.len() as u32;
        self.quads.push(Quad { rect, uv, color });
        match self.runs.last_mut() {
            Some((id, prev_clip, range)) if *id == slot && *prev_clip == clip => range.end += 1,
            _ => self.runs.push((slot, clip, index..index + 1)),
        }
        Ok(())
    }
}

#[derive(Copy, Clone)]
struct Glyph {
    metrics: Metrics,
    uv: [f32; 4],
}

struct AsciiPage {
    size: u32,
    baseline: f32,
    glyphs: Box<[Option<Glyph>; 128]>,
}

pub(super) struct Atlas {
    font: Font,
    cache: HashMap<(char, u32), Glyph>,
    ascii_pages: Vec<AsciiPage>,
    line: Vec<Glyph>,
    pub sheet: Image,
    pub generation: u64,
    x: u32,
    y: u32,
    row: u32,
}

impl Atlas {
    pub fn new(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        samplers: &Samplers,
        fallback_palette: &wgpu::TextureView,
        bytes: &[u8],
    ) -> Result<Self> {
        Ok(Self {
            font: Font::from_bytes(bytes, Default::default()).map_err(anyhow::Error::msg)?,
            sheet: Image::glyph_mask(device, layout, samplers, fallback_palette, SIDE),
            generation: 0,
            line: Vec::new(),
            cache: HashMap::new(),
            ascii_pages: Vec::with_capacity(MAX_ASCII_PAGES),
            x: 0,
            y: 0,
            row: 0,
        })
    }

    fn ascii_page_index(&mut self, size: u32) -> (usize, f32) {
        if let Some(idx) = self.ascii_pages.iter().position(|p| p.size == size) {
            return (idx, self.ascii_pages[idx].baseline);
        }
        let baseline = self
            .font
            .horizontal_line_metrics(size as f32)
            .map_or(size as f32, |metrics| metrics.ascent);
        if self.ascii_pages.len() < MAX_ASCII_PAGES {
            let idx = self.ascii_pages.len();
            self.ascii_pages.push(AsciiPage {
                size,
                baseline,
                glyphs: Box::new([None; 128]),
            });
            return (idx, baseline);
        }
        self.ascii_pages.rotate_left(1);
        let idx = self.ascii_pages.len() - 1;
        let page = &mut self.ascii_pages[idx];
        page.size = size;
        page.baseline = baseline;
        page.glyphs.fill(None);
        (idx, baseline)
    }

    fn glyph(
        &mut self,
        queue: &wgpu::Queue,
        ch: char,
        size: u32,
        page_idx: usize,
    ) -> Result<Glyph> {
        let code = ch as u32;
        if code < 128
            && let Some(g) = self.ascii_pages[page_idx].glyphs[code as usize]
        {
            return Ok(g);
        }
        if let Some(&g) = self.cache.get(&(ch, size)) {
            if code < 128 {
                self.ascii_pages[page_idx].glyphs[code as usize] = Some(g);
            }
            return Ok(g);
        }
        let (metrics, bitmap) = self.font.rasterize(ch, size as f32);
        let (w, h) = (metrics.width as u32, metrics.height as u32);
        if self.x + w > SIDE {
            self.y += self.row;
            self.row = 0;
            self.x = 0;
        }
        ensure!(
            self.y + h <= SIDE && w <= SIDE && self.cache.len() < 8192,
            "HUD text exceeds atlas budget"
        );
        if !bitmap.is_empty() {
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    origin: wgpu::Origin3d {
                        x: self.x,
                        y: self.y,
                        z: 0,
                    },
                    ..self.sheet.texture.as_image_copy()
                },
                &bitmap,
                wgpu::TexelCopyBufferLayout {
                    bytes_per_row: Some(w),
                    ..Default::default()
                },
                wgpu::Extent3d {
                    width: w,
                    height: h,
                    depth_or_array_layers: 1,
                },
            );
        }
        let glyph = Glyph {
            metrics,
            uv: [self.x, self.y, self.x + w, self.y + h].map(|n| n as f32 / SIDE as f32),
        };
        self.cache.insert((ch, size), glyph);
        if code < 128 {
            self.ascii_pages[page_idx].glyphs[code as usize] = Some(glyph);
        }
        self.x += w;
        self.row = self.row.max(h);
        Ok(glyph)
    }

    pub fn prepare(
        &mut self,
        queue: &wgpu::Queue,
        commands: &[Hud],
        scale: f32,
        batch: &mut Batch,
    ) -> Result<()> {
        // Never evict glyphs within a frame: earlier draw commands still refer to their UVs.
        if self.y > SIDE * 2 / 3 || self.cache.len() > 4096 {
            self.cache.clear();
            self.ascii_pages.clear();
            self.x = 0;
            self.y = 0;
            self.row = 0;
            self.generation = self.generation.wrapping_add(1);
        }
        batch.quads.clear();
        batch.runs.clear();
        let mut clip: Option<[f32; 4]> = None;
        let mut glyphs = std::mem::take(&mut self.line);
        for cmd in commands {
            match *cmd {
                Hud::Clip { xywh } => {
                    clip = if xywh[2] > 0. && xywh[3] > 0. && xywh.iter().all(|v| v.is_finite()) {
                        Some(xywh)
                    } else {
                        None
                    };
                }
                Hud::Rect { xywh, color } => batch.push(0, clip, xywh, [0.; 4], color)?,
                Hud::Sprite {
                    texture,
                    xywh,
                    uv,
                    color,
                } => {
                    // Only the host's white icon masks take a tint. Guest sprites
                    // retain Canvas drawImage semantics (alpha only).
                    let tint = if texture == super::HOST_ICON_TEXTURE {
                        color
                    } else {
                        color | 0x00ffffff
                    };
                    batch.push(texture, clip, xywh, uv, tint)?;
                }
                Hud::Text {
                    x,
                    y,
                    size,
                    align,
                    flags,
                    color,
                    ref text,
                } => {
                    let px = (size.clamp(8., 96.) * scale).round().clamp(1., 192.) as u32;
                    let (page_idx, baseline) = self.ascii_page_index(px);
                    glyphs.clear();
                    for ch in text.chars() {
                        glyphs.push(self.glyph(queue, ch, px, page_idx)?);
                    }
                    let width: f32 = glyphs.iter().map(|g| g.metrics.advance_width).sum();
                    // Peer-name HUD labels (`flags >> 2 != 0`) fit within 9x font size per wasm-v1.
                    let horiz = if flags >> 2 != 0 {
                        let max_w = size.clamp(8., 96.) * 9. * scale;
                        if width > max_w && width > 0. {
                            max_w / width
                        } else {
                            1.
                        }
                    } else {
                        1.
                    };
                    let offset = match align {
                        1 => width * horiz * 0.5,
                        2 => width * horiz,
                        _ => 0.,
                    };
                    let mut line = |dx: f32, dy: f32, rgba: u32| -> Result<()> {
                        let mut cursor = (x + dx) * scale - offset;
                        for glyph in &glyphs {
                            let m = glyph.metrics;
                            if m.width > 0 && m.height > 0 {
                                let rect = [
                                    (cursor + m.xmin as f32 * horiz).round(),
                                    ((y + dy) * scale + baseline - m.ymin as f32 - m.height as f32)
                                        .round(),
                                    (m.width as f32 * horiz).max(1.),
                                    m.height as f32,
                                ]
                                .map(|v| v / scale);
                                batch.push(TEXT_ATLAS, clip, rect, glyph.uv, rgba)?;
                            }
                            cursor += m.advance_width * horiz;
                        }
                        Ok(())
                    };
                    if flags & 2 != 0 {
                        line(1.5, 1.5, 0xa6000000)?;
                    }
                    if flags & 1 != 0 {
                        line(1. / scale, 0., color)?;
                    }
                    line(0., 0., color)?;
                }
            }
        }
        self.line = glyphs;
        Ok(())
    }
}
