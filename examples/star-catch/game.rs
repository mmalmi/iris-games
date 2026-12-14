// Star Catch • A dependency-free, single-player Iris Games starter.
// Tune the timing here. A full pass takes PASS_MS at the start of a run.
const PASS_MS: f32 = 1600.0;
const GATE_WIDTH: f32 = 0.21; // fraction of the track
const GOAL: u32 = 5;

// The first three blocks are 128 bytes each. The host writes input,
// then reads the scene and the variable-length HUD after each step.
#[repr(C, align(8))]
struct Game {
    header: [u32; 32],
    input: [u32; 32],
    scene: [u32; 32],
    hud: [u32; 512],
    phase: f32,
    score: u32,
    feedback_ms: f32,
}

static mut GAME: Game = Game {
    header: [0; 32],
    input: [0; 32],
    scene: [0; 32],
    hud: [0; 512],
    phase: 0.0,
    score: 0,
    feedback_ms: 0.0,
};

// The worker calls these exports one at a time on a single thread.
#[no_mangle]
pub extern "C" fn init(_seed: i32, _role: i32) -> u32 {
    let g = unsafe { &mut *(&raw mut GAME) };
    g.header[0] = 0x5741534d;
    g.header[1] = 1;
    g.header[2] = g.input.as_ptr() as u32;
    g.header[3] = g.scene.as_ptr() as u32;
    g.header[10] = g.hud.as_ptr() as u32;
    g.scene[19] = 2; // sky gradient
    g.scene[25] = 0xff321508; // 0xAABBGGRR
    g.scene[26] = 0xff60221f;
    g.header.as_ptr() as u32
}

#[no_mangle]
pub extern "C" fn step(dt_ms: f32) -> u32 {
    let g = unsafe { &mut *(&raw mut GAME) };
    let pressed = g.input[6] & 16 != 0 || g.input[13] & 256 != 0; // Space or tap/click
    if g.input[3] & 4 != 0 {
        // game has focus
        g.update(dt_ms, pressed);
    }
    g.draw(g.input[0] as f32, g.input[1] as f32);
    1 // STEP_RENDER
}

impl Game {
    fn update(&mut self, dt: f32, pressed: bool) {
        if self.score == GOAL {
            if pressed {
                self.score = 0;
                self.feedback_ms = 0.0;
            }
        } else if self.feedback_ms > 0.0 {
            self.feedback_ms -= dt;
        } else if pressed {
            // Judge the position shown on the previous frame.
            let caught = (self.phase - 0.5).abs() <= GATE_WIDTH / 2.0;
            self.score = if caught { self.score + 1 } else { 0 };
            self.feedback_ms = 420.0;
            self.phase = 0.0;
        } else {
            let speed = 1.0 + self.score as f32 * 0.2;
            self.phase = (self.phase + dt * speed / PASS_MS) % 1.0;
        }
    }

    fn draw(&mut self, w: f32, h: f32) {
        let x = w / 2.0;
        let y = h / 2.0;
        let track = (w * 0.78).min(580.0);
        let gate = track * GATE_WIDTH;
        let scale = (track / 320.0).min(h / 340.0).min(1.4);
        let mint = 0xffb5ff79;
        let gold = 0xff61dbff;
        let white = 0xfffff8ff;
        self.header[11] = 0;

        // Scatter stars above and below the play area.
        for i in 0..44 {
            let px = ((i * 73 + 9) % 101) as f32 * w / 101.0;
            let py = ((i * 47 + 3) % 103) as f32 * h / 103.0;
            if (py - y).abs() > 130.0 * scale {
                let size = (i % 3 + 1) as f32;
                self.rect(px, py, size, size, 0x66ffdecc);
            }
        }
        self.label(x, y - 120.0 * scale, 32.0 * scale, white, "Star Catch");
        for i in 0..GOAL {
            let dx = (i as f32 - GOAL as f32 / 2.0) * 24.0;
            let color = if i < self.score { gold } else { 0x44ffffff };
            self.rect(x + (dx + 3.0) * scale, y - 68.0 * scale, 18.0 * scale, 5.0 * scale, color);
        }
        self.rect(x - track / 2.0, y - 2.0, track, 4.0, 0x55ffffff);
        self.rect(x - gate / 2.0, y - 31.0 * scale, gate, 62.0 * scale, 0x33b5ff79);
        for edge in [-0.5, 0.5] {
            self.rect(x + edge * gate - 2.0, y - 31.0 * scale, 4.0, 62.0 * scale, mint);
        }
        let star = if self.score == GOAL { x } else { x + (self.phase - 0.5) * track };
        for (width, height, color) in [
            (38.0, 38.0, 0x1861dbff),
            (24.0, 24.0, 0x4061dbff),
            (6.0, 34.0, gold),
            (30.0, 6.0, gold),
            (16.0, 16.0, gold),
            (8.0, 8.0, white),
        ] {
            let (sw, sh) = (width * scale, height * scale);
            self.rect(star - sw / 2.0, y - sh / 2.0, sw, sh, color);
        }
        let (message, color) = if self.score == GOAL {
            ("You win! Tap or Space to replay", gold)
        } else if self.feedback_ms > 0.0 {
            if self.score == 0 {
                ("Miss! Try again", 0xffab94ff)
            } else {
                ("Caught!", mint)
            }
        } else {
            ("Tap or press Space inside the gate", white)
        };
        self.label(x, y + 60.0 * scale, 17.0 * scale, color, message);
    }

    // HUD commands are packed 32-bit words. header[11] counts bytes.
    fn push(&mut self, words: &[u32]) {
        let start = self.header[11] as usize / 4;
        self.hud[start..start + words.len()].copy_from_slice(words);
        self.header[11] += words.len() as u32 * 4;
    }

    fn rect(&mut self, x: f32, y: f32, w: f32, h: f32, color: u32) {
        self.push(&[1, x.to_bits(), y.to_bits(), w.to_bits(), h.to_bits(), color]);
    }

    fn label(&mut self, x: f32, y: f32, size: f32, color: u32, text: &'static str) {
        let centered_bold = 3 | (1 << 16) | (1 << 24);
        self.push(&[
            centered_bold,
            x.to_bits(),
            y.to_bits(),
            size.to_bits(),
            color,
            text.as_ptr() as u32,
            text.len() as u32,
        ]);
    }
}
