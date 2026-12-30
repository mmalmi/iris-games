use wgpu::*;

pub(super) struct Samplers([Sampler; 4]);

impl Samplers {
    pub fn new(device: &Device) -> Self {
        Self(std::array::from_fn(|bits| {
            let filter = if bits & 1 != 0 {
                FilterMode::Nearest
            } else {
                FilterMode::Linear
            };
            let wrap = if bits & 2 != 0 {
                AddressMode::Repeat
            } else {
                AddressMode::ClampToEdge
            };
            device.create_sampler(&SamplerDescriptor {
                address_mode_u: wrap,
                address_mode_v: wrap,
                mag_filter: filter,
                min_filter: filter,
                mipmap_filter: FilterMode::Linear,
                ..Default::default()
            })
        }))
    }

    pub fn get(&self, flags: u32) -> &Sampler {
        &self.0[(flags & 3) as usize]
    }
}

#[derive(Default)]
pub(super) struct MipScratch {
    src: Vec<u8>,
    dst: Vec<u8>,
}

impl MipScratch {
    pub fn release(&mut self) {
        self.src = Vec::new();
        self.dst = Vec::new();
    }
}

pub(crate) const TEX_INDEXED: u32 = 1 << 3;
pub(crate) const TEX_BC7: u32 = 1 << 4;
pub(crate) const TEX_ASTC_4X4: u32 = 1 << 5;
pub(crate) const TEX_BC3: u32 = 1 << 6;
pub(crate) const TEX_COMPRESSED_MASK: u32 = TEX_BC7 | TEX_ASTC_4X4 | TEX_BC3;

pub(crate) fn compressed_bytes(width: u32, height: u32, mipmap: bool) -> usize {
    let mut total = 0usize;
    let mut w = width;
    let mut h = height;
    let levels = if mipmap {
        1 + w.max(h).ilog2()
    } else {
        1
    };
    for _ in 0..levels {
        total += (w.div_ceil(4) as usize) * (h.div_ceil(4) as usize) * 16;
        w = (w >> 1).max(1);
        h = (h >> 1).max(1);
    }
    total
}

pub(crate) fn compressed_format(flags: u32, features: Features) -> Option<TextureFormat> {
    match flags & TEX_COMPRESSED_MASK {
        TEX_BC7 if features.contains(Features::TEXTURE_COMPRESSION_BC) => {
            Some(TextureFormat::Bc7RgbaUnorm)
        }
        TEX_BC3 if features.contains(Features::TEXTURE_COMPRESSION_BC) => {
            Some(TextureFormat::Bc3RgbaUnorm)
        }
        TEX_ASTC_4X4 if features.contains(Features::TEXTURE_COMPRESSION_ASTC) => {
            Some(TextureFormat::Astc {
                block: AstcBlock::B4x4,
                channel: AstcChannel::Unorm,
            })
        }
        _ => None,
    }
}

pub(super) struct Image {
    pub texture: Texture,
    pub view: TextureView,
    pub group: BindGroup,
    pub flags: u32,
    palette: Option<Texture>,
    last_palette: Option<Box<[u8; 1024]>>,
}

impl Image {
    pub fn is_indexed(&self) -> bool {
        self.flags & TEX_INDEXED != 0
    }

    pub fn is_compressed(&self) -> bool {
        self.flags & TEX_COMPRESSED_MASK != 0
    }

    pub fn white(device: &Device, layout: &BindGroupLayout, samplers: &Samplers) -> Self {
        let size = Extent3d {
            width: 1,
            height: 1,
            depth_or_array_layers: 1,
        };
        let texture = device.create_texture(&TextureDescriptor {
            label: Some("Game white"),
            size,
            mip_level_count: 1,
            sample_count: 1,
            dimension: TextureDimension::D2,
            format: TextureFormat::Rgba8Unorm,
            usage: TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let view = texture.create_view(&Default::default());
        let group = device.create_bind_group(&BindGroupDescriptor {
            layout,
            label: Some("Game white"),
            entries: &[
                BindGroupEntry {
                    binding: 0,
                    resource: BindingResource::TextureView(&view),
                },
                BindGroupEntry {
                    binding: 1,
                    resource: BindingResource::Sampler(samplers.get(1)),
                },
                BindGroupEntry {
                    binding: 2,
                    resource: BindingResource::TextureView(&view),
                },
            ],
        });
        Self {
            texture,
            view,
            group,
            flags: 1,
            palette: None,
            last_palette: None,
        }
    }

    pub fn new(
        device: &Device,
        layout: &BindGroupLayout,
        samplers: &Samplers,
        fallback_palette: &TextureView,
        width: u32,
        height: u32,
        flags: u32,
    ) -> Self {
        if flags & TEX_INDEXED != 0 {
            let size = Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            };
            let texture = device.create_texture(&TextureDescriptor {
                label: Some("Game indexed texture"),
                size,
                mip_level_count: 1,
                sample_count: 1,
                dimension: TextureDimension::D2,
                format: TextureFormat::R8Unorm,
                usage: TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_DST,
                view_formats: &[],
            });
            let view = texture.create_view(&Default::default());
            let palette = device.create_texture(&TextureDescriptor {
                label: Some("Game palette"),
                size: Extent3d {
                    width: 256,
                    height: 1,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: TextureDimension::D2,
                format: TextureFormat::Rgba8Unorm,
                usage: TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_DST,
                view_formats: &[],
            });
            let palette_view = palette.create_view(&Default::default());
            let group = device.create_bind_group(&BindGroupDescriptor {
                layout,
                label: Some("Game indexed texture"),
                entries: &[
                    BindGroupEntry {
                        binding: 0,
                        resource: BindingResource::TextureView(&view),
                    },
                    BindGroupEntry {
                        binding: 1,
                        resource: BindingResource::Sampler(samplers.get(flags)),
                    },
                    BindGroupEntry {
                        binding: 2,
                        resource: BindingResource::TextureView(&palette_view),
                    },
                ],
            });
            return Self {
                texture,
                view,
                group,
                flags,
                palette: Some(palette),
                last_palette: None,
            };
        }
        if let Some(comp_fmt) = compressed_format(flags, device.features()) {
            return Self::create(
                device,
                layout,
                samplers.get(flags),
                fallback_palette,
                width,
                height,
                flags,
                comp_fmt,
            );
        }
        Self::create(
            device,
            layout,
            samplers.get(flags),
            fallback_palette,
            width,
            height,
            flags,
            TextureFormat::Rgba8Unorm,
        )
    }

    pub fn glyph_mask(
        device: &Device,
        layout: &BindGroupLayout,
        samplers: &Samplers,
        fallback_palette: &TextureView,
        side: u32,
    ) -> Self {
        Self::create(
            device,
            layout,
            samplers.get(1),
            fallback_palette,
            side,
            side,
            1,
            TextureFormat::R8Unorm,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn create(
        device: &Device,
        layout: &BindGroupLayout,
        sampler: &Sampler,
        fallback_palette: &TextureView,
        width: u32,
        height: u32,
        flags: u32,
        format: TextureFormat,
    ) -> Self {
        let size = Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        };
        let texture = device.create_texture(&TextureDescriptor {
            label: Some("Game texture"),
            size,
            mip_level_count: if flags & 4 != 0 {
                size.max_mips(TextureDimension::D2)
            } else {
                1
            },
            sample_count: 1,
            dimension: TextureDimension::D2,
            format,
            usage: TextureUsages::TEXTURE_BINDING | TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let view = texture.create_view(&Default::default());
        let group = device.create_bind_group(&BindGroupDescriptor {
            layout,
            label: Some("Game texture"),
            entries: &[
                BindGroupEntry {
                    binding: 0,
                    resource: BindingResource::TextureView(&view),
                },
                BindGroupEntry {
                    binding: 1,
                    resource: BindingResource::Sampler(sampler),
                },
                BindGroupEntry {
                    binding: 2,
                    resource: BindingResource::TextureView(fallback_palette),
                },
            ],
        });
        Self {
            texture,
            view,
            group,
            flags,
            palette: None,
            last_palette: None,
        }
    }

    pub fn write(&mut self, queue: &Queue, rgba: &[u8]) {
        let mut scratch = MipScratch::default();
        self.write_with_scratch(queue, rgba, &[], &mut scratch);
    }

    pub fn write_with_scratch(
        &mut self,
        queue: &Queue,
        data: &[u8],
        mips: &[Vec<u8>],
        scratch: &mut MipScratch,
    ) {
        if self.is_indexed() {
            let pal = &data[..1024];
            let indices = &data[1024..];
            let size = self.texture.size();
            queue.write_texture(
                self.texture.as_image_copy(),
                indices,
                TexelCopyBufferLayout {
                    bytes_per_row: Some(size.width),
                    ..Default::default()
                },
                size,
            );
            let changed = self
                .last_palette
                .as_deref()
                .is_none_or(|prev| prev.as_slice() != pal);
            if changed && let Some(palette_tex) = &self.palette {
                queue.write_texture(
                    palette_tex.as_image_copy(),
                    pal,
                    TexelCopyBufferLayout {
                        bytes_per_row: Some(1024),
                        ..Default::default()
                    },
                    Extent3d {
                        width: 256,
                        height: 1,
                        depth_or_array_layers: 1,
                    },
                );
                let cache = self
                    .last_palette
                    .get_or_insert_with(|| Box::new([0u8; 1024]));
                cache.copy_from_slice(pal);
            }
            return;
        }
        if self.is_compressed() {
            let mut w = self.texture.width();
            let mut h = self.texture.height();
            let levels = self.texture.mip_level_count();
            let mut offset = 0usize;
            for level in 0..levels {
                let bw = w.div_ceil(4);
                let bh = h.div_ceil(4);
                let level_bytes = (bw as usize) * (bh as usize) * 16;
                let Some(slice) = data.get(offset..offset + level_bytes) else {
                    break;
                };
                queue.write_texture(
                    TexelCopyTextureInfo {
                        mip_level: level,
                        ..self.texture.as_image_copy()
                    },
                    slice,
                    TexelCopyBufferLayout {
                        bytes_per_row: Some(bw * 16),
                        rows_per_image: Some(bh),
                        ..Default::default()
                    },
                    Extent3d {
                        width: bw * 4,
                        height: bh * 4,
                        depth_or_array_layers: 1,
                    },
                );
                offset += level_bytes;
                w = (w >> 1).max(1);
                h = (h >> 1).max(1);
            }
            return;
        }
        write_rgba_mips(queue, &self.texture, data, mips, scratch);
    }

    pub fn bytes(&self) -> u64 {
        if self.is_indexed() {
            return self.texture.width() as u64 * self.texture.height() as u64 + 1024;
        }
        if self.is_compressed() {
            return compressed_bytes(
                self.texture.width(),
                self.texture.height(),
                self.flags & 4 != 0,
            ) as u64;
        }
        // Include mipmap headroom, including the worst case of a one-pixel-wide strip.
        self.texture.width() as u64
            * self.texture.height() as u64
            * if self.flags & 4 != 0 { 8 } else { 4 }
    }
}

pub(super) fn write_rgba_mips(
    queue: &Queue,
    texture: &Texture,
    rgba: &[u8],
    mips: &[Vec<u8>],
    scratch: &mut MipScratch,
) {
    let mut size = texture.size();
    let levels = texture.mip_level_count();
    let upload = |level, data: &[u8], size: Extent3d| {
        queue.write_texture(
            TexelCopyTextureInfo {
                mip_level: level,
                ..texture.as_image_copy()
            },
            data,
            TexelCopyBufferLayout {
                bytes_per_row: Some(size.width * 4),
                ..Default::default()
            },
            size,
        );
    };
    upload(0, rgba, size);
    if levels <= 1 {
        return;
    }
    if mips.len() + 1 == levels as usize {
        for (idx, mip) in mips.iter().enumerate() {
            let (dw, dh) = ((size.width / 2).max(1), (size.height / 2).max(1));
            size.width = dw;
            size.height = dh;
            upload((idx + 1) as u32, mip, size);
        }
        return;
    }
    for level in 1..levels {
        let (sw, sh) = (size.width as usize, size.height as usize);
        let (dw, dh) = ((sw / 2).max(1), (sh / 2).max(1));
        let src = if level == 1 { rgba } else { &scratch.src };
        downsample_rgba(src, sw, sh, &mut scratch.dst, dw, dh);
        size.width = dw as u32;
        size.height = dh as u32;
        upload(level, &scratch.dst, size);
        std::mem::swap(&mut scratch.src, &mut scratch.dst);
    }
}

/// Precompute mip levels `1..N` off-thread so the frame thread never blocks on CPU box-filtering.
pub(crate) fn build_mip_chain(rgba: &[u8], width: u32, height: u32) -> Vec<Vec<u8>> {
    let size = Extent3d {
        width,
        height,
        depth_or_array_layers: 1,
    };
    let levels = size.max_mips(TextureDimension::D2) as usize;
    if levels <= 1 {
        return Vec::new();
    }
    let mut out: Vec<Vec<u8>> = Vec::with_capacity(levels - 1);
    let (mut sw, mut sh) = (width as usize, height as usize);
    for level in 1..levels {
        let (dw, dh) = ((sw / 2).max(1), (sh / 2).max(1));
        let mut dst = Vec::new();
        let src: &[u8] = if level == 1 {
            rgba
        } else {
            &out[level - 2]
        };
        downsample_rgba(src, sw, sh, &mut dst, dw, dh);
        out.push(dst);
        sw = dw;
        sh = dh;
    }
    out
}

/// Fast integer 2x2 box filter for mipmap generation without pulling in generic image resize code.
fn downsample_rgba(src: &[u8], sw: usize, sh: usize, dst: &mut Vec<u8>, dw: usize, dh: usize) {
    dst.resize(dw * dh * 4, 0);
    let stride = sw * 4;
    if sw >= 2 && sh >= 2 {
        let row_bytes = dw * 8;
        let out_stride = dw * 4;
        for y in 0..dh {
            let r0 = &src[y * 2 * stride..y * 2 * stride + row_bytes];
            let r1 = &src[(y * 2 + 1) * stride..(y * 2 + 1) * stride + row_bytes];
            let out = &mut dst[y * out_stride..y * out_stride + out_stride];
            for ((p0, p1), o) in r0
                .chunks_exact(8)
                .zip(r1.chunks_exact(8))
                .zip(out.chunks_exact_mut(4))
            {
                for c in 0..4 {
                    let sum = u32::from(p0[c])
                        + u32::from(p0[c + 4])
                        + u32::from(p1[c])
                        + u32::from(p1[c + 4]);
                    o[c] = ((sum + 2) >> 2) as u8;
                }
            }
        }
        return;
    }
    for y in 0..dh {
        let y0 = (y * 2).min(sh - 1) * stride;
        let y1 = (y * 2 + 1).min(sh - 1) * stride;
        let out_row = y * dw * 4;
        for x in 0..dw {
            let x0 = (x * 2).min(sw - 1) * 4;
            let x1 = (x * 2 + 1).min(sw - 1) * 4;
            let p00 = y0 + x0;
            let p10 = y0 + x1;
            let p01 = y1 + x0;
            let p11 = y1 + x1;
            let o = out_row + x * 4;
            for c in 0..4 {
                let sum = u32::from(src[p00 + c])
                    + u32::from(src[p10 + c])
                    + u32::from(src[p01 + c])
                    + u32::from(src[p11 + c]);
                dst[o + c] = ((sum + 2) >> 2) as u8;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::downsample_rgba;

    #[test]
    fn box_filter_averages_quadrants_and_handles_odd_edges() {
        let src = [
            0, 100, 200, 255, 4, 100, 200, 255, // row 0
            8, 100, 200, 255, 12, 100, 200, 255, // row 1
        ];
        let mut dst = Vec::new();
        downsample_rgba(&src, 2, 2, &mut dst, 1, 1);
        assert_eq!(dst, [6, 100, 200, 255]);

        let strip = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120];
        downsample_rgba(&strip, 3, 1, &mut dst, 1, 1);
        assert_eq!(dst, [30, 40, 50, 60]);

        // Odd 5x3 image exercises fast path (sw >= 2 && sh >= 2) with trailing odd column/row.
        let mut odd = vec![0u8; 5 * 3 * 4];
        for (i, px) in odd.chunks_exact_mut(4).enumerate() {
            px.copy_from_slice(&[(i * 7) as u8, (i * 13) as u8, (i * 29) as u8, 255]);
        }
        downsample_rgba(&odd, 5, 3, &mut dst, 2, 1);
        assert_eq!(dst.len(), 8);
        for x in 0..2 {
            let p00 = (x * 2) * 4;
            let p10 = (x * 2 + 1) * 4;
            let p01 = (5 + x * 2) * 4;
            let p11 = (5 + x * 2 + 1) * 4;
            for c in 0..4 {
                let sum = u32::from(odd[p00 + c])
                    + u32::from(odd[p10 + c])
                    + u32::from(odd[p01 + c])
                    + u32::from(odd[p11 + c]);
                assert_eq!(dst[x * 4 + c], ((sum + 2) >> 2) as u8);
            }
        }
    }

    #[test]
    fn compressed_byte_counts_match_webgpu_block_layout() {
        assert_eq!(super::compressed_bytes(4, 4, false), 16);
        assert_eq!(super::compressed_bytes(8, 8, false), 64);
        assert_eq!(super::compressed_bytes(8, 8, true), 64 + 16 + 16 + 16);
        assert_eq!(super::compressed_bytes(16, 8, true), 128 + 32 + 16 + 16 + 16);
    }
}
