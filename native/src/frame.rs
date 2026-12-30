//! Commands copied out of the sandbox. Never expose a mutable guest pointer to the host.
const MAX_POOL_BUFFERS: usize = 16;
const MAX_POOL_BYTES: usize = 16 * 1024 * 1024;
const MAX_SINGLE_POOL_BUFFER: usize = 8 * 1024 * 1024;

#[derive(Default, Debug)]
pub struct BufferPool {
    buffers: Vec<Vec<u8>>,
    total_bytes: usize,
}

impl BufferPool {
    fn take_from_slice(&mut self, src: &[u8]) -> Vec<u8> {
        let len = src.len();
        if len == 0 {
            return Vec::new();
        }
        let mut best_idx: Option<usize> = None;
        let mut best_cap = usize::MAX;
        for (i, buf) in self.buffers.iter().enumerate() {
            let cap = buf.capacity();
            if cap >= len && cap < best_cap {
                best_idx = Some(i);
                best_cap = cap;
            }
        }
        let mut out = if let Some(idx) = best_idx {
            let buf = self.buffers.swap_remove(idx);
            self.total_bytes = self.total_bytes.saturating_sub(buf.capacity());
            buf
        } else {
            Vec::with_capacity(len)
        };
        out.clear();
        out.extend_from_slice(src);
        out
    }

    fn recycle(&mut self, mut buf: Vec<u8>) {
        let cap = buf.capacity();
        if cap == 0 || cap > MAX_SINGLE_POOL_BUFFER {
            return;
        }
        buf.clear();
        while !self.buffers.is_empty()
            && (self.buffers.len() >= MAX_POOL_BUFFERS || self.total_bytes + cap > MAX_POOL_BYTES)
        {
            let evicted = self.buffers.remove(0);
            self.total_bytes = self.total_bytes.saturating_sub(evicted.capacity());
        }
        self.total_bytes += cap;
        self.buffers.push(buf);
    }
}

#[derive(Default, Debug)]
pub struct Frame {
    pub flags: u32,
    pub scene: [u32; 32], // 128 bytes, identical layout to wasm-v1, including float bits
    pub uniforms: Vec<u8>,
    pub draws: Vec<[u32; 20]>,
    pub meshes: Vec<Mesh>,
    pub textures: Vec<Texture>,
    pub hud: Vec<Hud>,
    pub cues: Vec<Cue>,
    pub pcm: Vec<i16>,
    pub net: Vec<u8>,
    pub io_out: Vec<u8>,
    pub rate: u32,
    #[doc(hidden)]
    pub pool: BufferPool,
}

impl Frame {
    pub(crate) fn copy_buf(&mut self, src: &[u8]) -> Vec<u8> {
        self.pool.take_from_slice(src)
    }

    pub fn recycle_uploads(&mut self) {
        for mesh in self.meshes.drain(..) {
            match mesh {
                Mesh::Upload {
                    vertices, indices, ..
                } => {
                    self.pool.recycle(vertices);
                    self.pool.recycle(indices);
                }
                Mesh::Instances { instances, .. } => {
                    self.pool.recycle(instances);
                }
                Mesh::Delete(_) => {}
            }
        }
        for tex in self.textures.drain(..) {
            self.pool.recycle(tex.rgba);
        }
    }

    pub fn clear(&mut self) {
        self.flags = 0;
        self.scene = [0; 32];
        self.uniforms.clear();
        self.draws.clear();
        self.recycle_uploads();
        self.hud.clear();
        self.cues.clear();
        self.pcm.clear();
        self.net.clear();
        self.io_out.clear();
        self.rate = 0;
    }
}

#[derive(Debug)]
pub enum Mesh {
    Delete(u32),
    Upload {
        id: u32,
        texture: u32,
        flags: u32,
        vertices: Vec<u8>,
        indices: Vec<u8>,
    },
    Instances {
        group_id: u32,
        tex_id: u32,
        aux_id: u32,
        target_mesh_id: u32,
        flags: u32,
        instances: Vec<u8>,
    },
}

#[derive(Debug)]
pub struct Texture {
    pub id: u32,
    pub width: u32,
    pub height: u32,
    pub flags: u32,
    /// Raw RGBA8 bytes (`width * height * 4`), or when `flags & 8 != 0`
    /// (`TEX_INDEXED`), 1024-byte RGBA8 palette followed by `width * height` 8-bit indices.
    pub rgba: Vec<u8>,
    /// Optional precomputed mip levels `1..N` built off-thread for decoded image assets.
    pub mips: Vec<Vec<u8>>,
}

#[derive(Clone, Debug)]
pub enum Hud {
    Rect {
        xywh: [f32; 4],
        color: u32,
    },
    Sprite {
        texture: u32,
        xywh: [f32; 4],
        uv: [f32; 4],
        color: u32,
    },
    Text {
        x: f32,
        y: f32,
        size: f32,
        color: u32,
        align: u8,
        flags: u8,
        text: String,
    },
    Clip {
        xywh: [f32; 4],
    },
}

#[derive(Debug)]
pub struct Cue {
    pub kind: u32,
    pub freq: f32,
    pub ms: f32,
    pub gain: f32,
    pub pan: f32,
}
