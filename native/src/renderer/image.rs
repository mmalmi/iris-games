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

pub(super) struct Image {
    pub texture: Texture,
    pub view: TextureView,
    pub group: BindGroup,
    pub flags: u32,
}

impl Image {
    pub fn new(
        device: &Device,
        layout: &BindGroupLayout,
        samplers: &Samplers,
        width: u32,
        height: u32,
        flags: u32,
    ) -> Self {
        Self::create(
            device,
            layout,
            samplers.get(flags),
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
        side: u32,
    ) -> Self {
        Self::create(
            device,
            layout,
            samplers.get(1),
            side,
            side,
            1,
            TextureFormat::R8Unorm,
        )
    }

    fn create(
        device: &Device,
        layout: &BindGroupLayout,
        sampler: &Sampler,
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
            ],
        });
        Self {
            texture,
            view,
            group,
            flags,
        }
    }

    pub fn write(&self, queue: &Queue, rgba: &[u8]) {
        let mut scratch = MipScratch::default();
        self.write_with_scratch(queue, rgba, &mut scratch);
    }

    pub fn write_with_scratch(&self, queue: &Queue, rgba: &[u8], scratch: &mut MipScratch) {
        let mut size = self.texture.size();
        let levels = self.texture.mip_level_count();
        let upload = |level, data: &[u8], size: Extent3d| {
            queue.write_texture(
                TexelCopyTextureInfo {
                    mip_level: level,
                    ..self.texture.as_image_copy()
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

    pub fn bytes(&self) -> u64 {
        // Include mipmap headroom, including the worst case of a one-pixel-wide strip.
        self.texture.width() as u64
            * self.texture.height() as u64
            * if self.flags & 4 != 0 { 8 } else { 4 }
    }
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
}
