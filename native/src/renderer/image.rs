use wgpu::*;

pub(super) struct Image {
    pub texture: Texture,
    pub group: BindGroup,
    pub flags: u32,
}

impl Image {
    pub fn new(
        device: &Device,
        layout: &BindGroupLayout,
        width: u32,
        height: u32,
        flags: u32,
    ) -> Self {
        Self::create(
            device,
            layout,
            width,
            height,
            flags,
            TextureFormat::Rgba8Unorm,
        )
    }

    pub fn glyph_mask(device: &Device, layout: &BindGroupLayout, side: u32) -> Self {
        Self::create(device, layout, side, side, 1, TextureFormat::R8Unorm)
    }

    fn create(
        device: &Device,
        layout: &BindGroupLayout,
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
        let filter = if flags & 1 != 0 {
            FilterMode::Nearest
        } else {
            FilterMode::Linear
        };
        let wrap = if flags & 2 != 0 {
            AddressMode::Repeat
        } else {
            AddressMode::ClampToEdge
        };
        let sampler = device.create_sampler(&SamplerDescriptor {
            address_mode_u: wrap,
            address_mode_v: wrap,
            mag_filter: filter,
            min_filter: filter,
            mipmap_filter: FilterMode::Linear,
            ..Default::default()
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
                    resource: BindingResource::Sampler(&sampler),
                },
            ],
        });
        Self {
            texture,
            group,
            flags,
        }
    }

    pub fn write(&self, queue: &Queue, rgba: &[u8]) {
        let mut pixels = std::borrow::Cow::Borrowed(rgba);
        let mut size = self.texture.size();
        for level in 0..self.texture.mip_level_count() {
            if level != 0 {
                let input = image::ImageBuffer::<image::Rgba<u8>, _>::from_raw(
                    size.width,
                    size.height,
                    pixels.as_ref(),
                )
                .unwrap();
                size.width = (size.width / 2).max(1);
                size.height = (size.height / 2).max(1);
                pixels = std::borrow::Cow::Owned(
                    image::imageops::resize(
                        &input,
                        size.width,
                        size.height,
                        image::imageops::Triangle,
                    )
                    .into_raw(),
                );
            }
            queue.write_texture(
                TexelCopyTextureInfo {
                    mip_level: level,
                    ..self.texture.as_image_copy()
                },
                &pixels,
                TexelCopyBufferLayout {
                    bytes_per_row: Some(size.width * 4),
                    ..Default::default()
                },
                size,
            );
        }
    }

    pub fn bytes(&self) -> u64 {
        // Include mipmap headroom, including the worst case of a one-pixel-wide strip.
        self.texture.width() as u64
            * self.texture.height() as u64
            * if self.flags & 4 != 0 { 8 } else { 4 }
    }
}
