//! Commands copied out of the sandbox. Never expose a mutable guest pointer to the host.
#[derive(Default, Debug)]
pub struct Frame {
    pub flags: u32,
    pub scene: [u32; 32], // 128 bytes, identical layout to wasm-v1, including float bits
    pub draws: Vec<[u32; 20]>,
    pub meshes: Vec<Mesh>,
    pub textures: Vec<Texture>,
    pub hud: Vec<Hud>,
    pub cues: Vec<Cue>,
    pub pcm: Vec<i16>,
    pub net: Vec<u8>,
    pub rate: u32,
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
}

#[derive(Debug)]
pub struct Texture {
    pub id: u32,
    pub width: u32,
    pub height: u32,
    pub flags: u32,
    pub rgba: Vec<u8>,
}

#[derive(Debug)]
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
}

#[derive(Debug)]
pub struct Cue {
    pub kind: u32,
    pub freq: f32,
    pub ms: f32,
    pub gain: f32,
    pub pan: f32,
}
