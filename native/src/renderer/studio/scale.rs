//! Adaptive internal render-target scaling for native Studio (`iris.gpu.v1`).
//! Mirrors `src/sandbox/gpu/scale.ts`: protects native HUD crispness while smoothly
//! absorbing GPU load in fine 8% (`0.92x`) steps over 500 ms windows.
use std::time::Instant;

const STEP: f64 = 0.92;
const WINDOW_MS: f64 = 500.0;
const PAUSE_DT_MS: f64 = 1000.0;

pub(super) struct RenderScale {
    last: Option<Instant>,
    elapsed_ms: f64,
    frames: u32,
    slow: u32,
    fast: u32,
    level: i32,
    recover_windows: u32,
    since_recover_ms: f64,
    width: u32,
    height: u32,
    base: f64,
    floor: f64,
    ceiling: f64,
    scale: f64,
    pixels: f64,
    max_pixels: f64,
    min_pixels: f64,
}

impl RenderScale {
    pub fn for_display() -> Self {
        if cfg!(target_os = "android") {
            Self::with_floor(900_000.0, 900_000.0, 360_000.0)
        } else {
            Self::with_floor(
                (2560 * 1440) as f64,
                (3840 * 2160) as f64,
                (1280 * 720) as f64,
            )
        }
    }

    #[cfg(test)]
    pub fn new(pixels: f64, max_pixels: f64) -> Self {
        let min_pixels = pixels.min((1920 * 1080) as f64) * (4.0 / 9.0);
        Self::with_floor(pixels, max_pixels, min_pixels)
    }

    pub fn with_floor(pixels: f64, max_pixels: f64, min_pixels: f64) -> Self {
        Self {
            last: None,
            elapsed_ms: 0.0,
            frames: 0,
            slow: 0,
            fast: 0,
            level: 0,
            recover_windows: 6,
            since_recover_ms: 60_000.0,
            width: 0,
            height: 0,
            base: 1.0,
            floor: 1.0,
            ceiling: 1.0,
            scale: 1.0,
            pixels,
            max_pixels,
            min_pixels: min_pixels.clamp(1.0, pixels),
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
            let floor_ref = self.pixels.min((1920 * 1080) as f64);
            let floor_ratio = (self.min_pixels.min(floor_ref) / floor_ref).sqrt();
            self.floor = fit(floor_ref) * floor_ratio;
            self.level = 0;
            self.recover_windows = 6;
            self.since_recover_ms = 60_000.0;
        }
        match dt_ms {
            None => self.pause(),
            Some(dt) if dt > PAUSE_DT_MS => self.pause(),
            Some(dt) if dt > 0.0 => {
                self.elapsed_ms += dt;
                self.since_recover_ms = (self.since_recover_ms + dt).min(60_000.0);
                self.frames += 1;
                if self.elapsed_ms >= WINDOW_MS {
                    let mean = self.elapsed_ms / self.frames as f64;
                    let above_base = self.scale > self.base + 1e-4;
                    let recovering = self.scale < self.base - 1e-4;
                    let slow_limit = if above_base { 18.0 } else { 20.0 };
                    let severe = mean > 32.0;
                    self.slow = if mean > slow_limit {
                        self.slow + if severe { 2 } else { 1 }
                    } else {
                        0
                    };
                    let fast_limit = if recovering { 17.4 } else { 16.5 };
                    self.fast = if mean < fast_limit {
                        self.fast + 1
                    } else {
                        self.fast.saturating_sub(1)
                    };
                    self.frames = 0;
                    self.elapsed_ms = 0.0;
                    if self.slow >= 2 && self.scale > self.floor {
                        if self.since_recover_ms < 12_000.0 {
                            self.recover_windows = (self.recover_windows * 3).min(60);
                        }
                        let step_count = if mean > 120.0 {
                            9
                        } else if mean > 60.0 {
                            3
                        } else {
                            1
                        };
                        let max_level = ((self.floor / self.base.max(1e-6)).ln() / STEP.ln())
                            .ceil()
                            .max(0.0) as i32;
                        self.level = (self.level + step_count).min(max_level);
                        self.pause();
                    } else if self.scale < self.ceiling {
                        let need = if recovering { self.recover_windows } else { 16 };
                        if self.fast >= need {
                            self.level -= 1;
                            self.since_recover_ms = 0.0;
                            if self.level <= 0 {
                                self.recover_windows = 6;
                            }
                            self.pause();
                        }
                    }
                }
            }
            _ => {}
        }
        self.scale = (self.base * STEP.powi(self.level)).clamp(self.floor, self.ceiling);
        let ow = ((w as f64 * self.scale).round() as u32).max(1);
        let oh = ((h as f64 * self.scale).round() as u32).max(1);
        (ow, oh)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scales_down_smoothly_drops_4k_above_18ms_and_backs_off() {
        let mut s = RenderScale::new((2560 * 1440) as f64, (3840 * 2160) as f64);
        assert_eq!(s.update_dt(None, 2560, 1440), (2560, 1440));
        assert_eq!(s.update_dt(None, 3840, 2160), (2560, 1440));
        // 55 fps (18 ms) holds steady at 1440p base: no 4K boost, no premature cutback.
        for _ in 0..600 {
            assert_eq!(s.update_dt(Some(18.0), 3840, 2160), (2560, 1440));
        }
        // Sustained 40 fps (25 ms) cuts smoothly by 0.92x within ~1 s (two 500 ms windows).
        s.pause();
        let mut out = (0, 0);
        for _ in 0..40 {
            out = s.update_dt(Some(25.0), 3840, 2160);
        }
        assert_eq!(out, (2355, 1325));
        // Severe overload (40 ms) cuts in a single 500 ms window.
        for _ in 0..13 {
            out = s.update_dt(Some(40.0), 3840, 2160);
        }
        assert!(out.0 < 2355, "severe overload must step down within 0.5 s, got {out:?}");
        // Recovers to 1440p cleanly at 60 Hz, boosts above 1440p at 16 ms, then drops back at 19 ms.
        for _ in 0..900 {
            out = s.update_dt(Some(16.0), 3840, 2160);
        }
        assert!(out.0 > 2560, "fast GPU should boost above 1440p, got {out:?}");
        let boosted_w = out.0;
        for _ in 0..60 {
            out = s.update_dt(Some(19.0), 3840, 2160);
        }
        assert!(out.0 < boosted_w, "above-base 19 ms frames must shed 4K boost, got {out:?}");
    }

    #[test]
    fn five_fps_startup_does_not_pause_and_reaches_720p_floor_within_one_second() {
        let mut s = RenderScale::with_floor(
            (2560 * 1440) as f64,
            (3840 * 2160) as f64,
            (1280 * 720) as f64,
        );
        assert_eq!(s.update_dt(None, 3840, 2160), (2560, 1440));
        let mut out = (2560, 1440);
        // 5 fps = 200 ms per frame: 5 frames = 1.0 s must drop straight to 1280x720 floor.
        for _ in 0..5 {
            out = s.update_dt(Some(200.0), 3840, 2160);
        }
        assert_eq!(out, (1280, 720), "5 fps crisis must reach 720p floor within 1 s, got {out:?}");
    }

    #[test]
    fn mobile_budget_sheds_smoothly_to_360k_floor() {
        let mut mobile = RenderScale::with_floor(900_000.0, 900_000.0, 360_000.0);
        let start = mobile.update_dt(None, 2000, 1250);
        assert_eq!(start, (1200, 750));
        let mut distinct = vec![start];
        for _ in 0..400 {
            let cur = mobile.update_dt(Some(36.0), 2000, 1250);
            if *distinct.last().unwrap() != cur {
                distinct.push(cur);
            }
        }
        assert!(distinct.len() >= 6, "mobile must take smooth steps, got {distinct:?}");
        let last = *distinct.last().unwrap();
        let px = last.0 as f64 * last.1 as f64;
        assert!((350_000.0..=370_000.0).contains(&px), "mobile floor should be ~360k px, got {last:?}");
    }
}
