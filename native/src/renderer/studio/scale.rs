//! Adaptive internal render-target scaling for native Studio (`iris.gpu.v1`).
//! Mirrors `src/sandbox/gpu/scale.ts`: protects native HUD crispness while keeping
//! internal HDR + G-buffer + bloom passes smooth on 4K/5K displays.
use std::time::Instant;

pub(super) struct RenderScale {
    last: Option<Instant>,
    elapsed_ms: f64,
    frames: u32,
    slow: u32,
    fast: u32,
    level: i32,
    width: u32,
    height: u32,
    base: f64,
    floor: f64,
    ceiling: f64,
    scale: f64,
    pixels: f64,
    max_pixels: f64,
}

impl RenderScale {
    pub fn for_display() -> Self {
        if cfg!(target_os = "android") {
            Self::new(900_000.0, 900_000.0)
        } else {
            Self::new((2560 * 1440) as f64, (3840 * 2160) as f64)
        }
    }

    pub fn new(pixels: f64, max_pixels: f64) -> Self {
        Self {
            last: None,
            elapsed_ms: 0.0,
            frames: 0,
            slow: 0,
            fast: 0,
            level: 0,
            width: 0,
            height: 0,
            base: 1.0,
            floor: 1.0,
            ceiling: 1.0,
            scale: 1.0,
            pixels,
            max_pixels,
        }
    }

    pub fn pause(&mut self) {
        self.last = None;
        self.elapsed_ms = 0.0;
        self.frames = 0;
        self.slow = 0;
        self.fast = 0;
    }

    pub fn update(&mut self, w: u32, h: u32) -> (u32, u32) {
        let now = Instant::now();
        let dt_ms = self.last.map(|prev| now.duration_since(prev).as_secs_f64() * 1000.0);
        self.last = Some(now);
        self.update_dt(dt_ms, w, h)
    }

    fn update_dt(&mut self, dt_ms: Option<f64>, w: u32, h: u32) -> (u32, u32) {
        if w != self.width || h != self.height {
            self.pause();
            self.width = w;
            self.height = h;
            let area = (w as f64 * h as f64).max(1.0);
            let fit = |px: f64| (px / area).sqrt().min(1.0);
            self.base = fit(self.pixels);
            self.scale = self.base;
            self.ceiling = fit(self.max_pixels);
            self.floor = fit(self.pixels.min((1920 * 1080) as f64)) * 0.64;
            self.level = 0;
        }
        match dt_ms {
            None => self.pause(),
            Some(dt) if dt > 150.0 => self.pause(),
            Some(dt) if dt > 0.0 => {
                self.elapsed_ms += dt;
                self.frames += 1;
                if self.elapsed_ms >= 1000.0 {
                    let mean = self.elapsed_ms / self.frames as f64;
                    self.slow = if mean > 19.2 { self.slow + 1 } else { 0 };
                    self.fast = if mean < 17.0 { self.fast + 1 } else { 0 };
                    self.frames = 0;
                    self.elapsed_ms = 0.0;
                    if self.slow >= 2 && self.scale > self.floor {
                        self.level += 1;
                        self.pause();
                    } else if self.fast >= 8 && self.scale < self.ceiling {
                        self.level -= 1;
                        self.pause();
                    }
                }
            }
            _ => {}
        }
        self.scale = (self.base * 0.8_f64.powi(self.level)).clamp(self.floor, self.ceiling);
        let ow = ((w as f64 * self.scale).round() as u32).max(1);
        let oh = ((h as f64 * self.scale).round() as u32).max(1);
        (ow, oh)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scales_down_on_slow_frames_and_recovers_on_fast() {
        let mut s = RenderScale::new((2560 * 1440) as f64, (3840 * 2160) as f64);
        assert_eq!(s.update_dt(None, 2560, 1440), (2560, 1440));
        assert_eq!(s.update_dt(None, 3840, 2160), (2560, 1440));
        // 55 fps (18ms) must neither ramp up nor cut back.
        for _ in 0..600 {
            assert_eq!(s.update_dt(Some(18.0), 3840, 2160), (2560, 1440));
        }
        // Sustained 50 fps (20ms > 19.2ms) cuts back after 2 full windows.
        let mut out = (0, 0);
        for _ in 0..120 {
            out = s.update_dt(Some(20.0), 3840, 2160);
        }
        assert_eq!(out, (2048, 1152));
        // Sustained 60+ fps recovers back to 2560x1440 then 3200x1800.
        for _ in 0..560 {
            out = s.update_dt(Some(16.0), 3840, 2160);
        }
        assert_eq!(out, (2560, 1440));
    }
}
