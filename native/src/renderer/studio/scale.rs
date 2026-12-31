//! Adaptive internal render-target scaling for native Studio (`iris.gpu.v1`).
//! Mirrors `src/sandbox/gpu/scale.ts`: protects native HUD crispness while smoothly
//! absorbing GPU load in fine 8% (`0.92x`) steps over 500 ms windows, with a desktop
//! `soft_floor` (1600x900) and futility guard so CPU-bound frames don't blur 3D needlessly.
use std::time::Instant;

const STEP: f64 = 0.92;
const WINDOW_MS: f64 = 500.0;
const PAUSE_DT_MS: f64 = 1000.0;
const SEVERE_MS: f64 = 32.0;
const SCENE_RES_SHIFT: u32 = 10;

/// 2-bit internal 3D render-resolution mode packed in `SceneState.flags [10..12]`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[repr(u8)]
pub(super) enum ResolutionMode {
    #[default]
    Auto = 0,
    Native = 1,
    Pct75 = 2,
    Pct50 = 3,
}

impl ResolutionMode {
    #[inline]
    pub const fn from_scene_flags(flags: u32) -> Self {
        match (flags >> SCENE_RES_SHIFT) & 3 {
            1 => Self::Native,
            2 => Self::Pct75,
            3 => Self::Pct50,
            _ => Self::Auto,
        }
    }

    #[inline]
    const fn fixed_scale(self) -> Option<f64> {
        match self {
            Self::Auto => None,
            Self::Native => Some(1.0),
            Self::Pct75 => Some(0.75),
            Self::Pct50 => Some(0.50),
        }
    }
}

pub(super) struct RenderScale {
    last: Option<Instant>,
    elapsed_ms: f64,
    frames: u32,
    slow: u32,
    fast: u32,
    level: i32,
    mode: ResolutionMode,
    recover_windows: u32,
    boost_windows: u32,
    since_recover_ms: f64,
    since_boost_ms: f64,
    trial_ms: f64,
    trial_level: i32,
    held_ms: f64,
    width: u32,
    height: u32,
    base: f64,
    floor: f64,
    soft_floor: f64,
    ceiling: f64,
    scale: f64,
    pixels: f64,
    max_pixels: f64,
    min_pixels: f64,
    soft_pixels: f64,
}

impl RenderScale {
    pub fn for_adapter(device_type: wgpu::DeviceType) -> Self {
        if cfg!(target_os = "android") {
            Self::with_floors(900_000.0, 1_440_000.0, 360_000.0, 360_000.0)
        } else if matches!(device_type, wgpu::DeviceType::Cpu) {
            Self::with_floors(
                (640 * 360) as f64,
                (1280 * 720) as f64,
                (480 * 270) as f64,
                (480 * 270) as f64,
            )
        } else {
            // Universal desktop scaling (mirrors `src/sandbox/gpu/scale.ts`): start crisp up to
            // 1440p (boost to 4K with headroom), hold native on capable desktop & integrated GPUs
            // (including AMD Ryzen iGPUs / Steam Deck), and keep 854x480 soft / 640x360 crisis
            // floors when pixel-bound.
            Self::with_floors(
                (2560 * 1440) as f64,
                (3840 * 2160) as f64,
                (640 * 360) as f64,
                (854 * 480) as f64,
            )
        }
    }

    #[cfg(test)]
    pub fn new(pixels: f64, max_pixels: f64) -> Self {
        let min_pixels = pixels.min((1920 * 1080) as f64) * (4.0 / 9.0);
        Self::with_floors(pixels, max_pixels, min_pixels, min_pixels)
    }

    #[cfg(test)]
    pub fn with_floor(pixels: f64, max_pixels: f64, min_pixels: f64) -> Self {
        Self::with_floors(pixels, max_pixels, min_pixels, min_pixels)
    }

    pub fn with_floors(pixels: f64, max_pixels: f64, min_pixels: f64, soft_pixels: f64) -> Self {
        let min_clamped = min_pixels.clamp(1.0, pixels);
        let soft_clamped = soft_pixels.clamp(min_clamped, pixels);
        Self {
            last: None,
            elapsed_ms: 0.0,
            frames: 0,
            slow: 0,
            fast: 0,
            level: 0,
            mode: ResolutionMode::Auto,
            recover_windows: 6,
            boost_windows: 16,
            since_recover_ms: 60_000.0,
            since_boost_ms: 60_000.0,
            trial_ms: 0.0,
            trial_level: 0,
            held_ms: 0.0,
            width: 0,
            height: 0,
            base: 1.0,
            floor: 1.0,
            soft_floor: 1.0,
            ceiling: 1.0,
            scale: 1.0,
            pixels,
            max_pixels,
            min_pixels: min_clamped,
            soft_pixels: soft_clamped,
        }
    }

    pub fn pause(&mut self) {
        self.last = None;
        self.elapsed_ms = 0.0;
        self.frames = 0;
        self.slow = 0;
        self.fast = 0;
    }

    #[allow(dead_code)]
    pub fn update(&mut self, w: u32, h: u32) -> (u32, u32) {
        self.update_mode(w, h, ResolutionMode::Auto)
    }

    pub fn update_mode(&mut self, w: u32, h: u32, mode: ResolutionMode) -> (u32, u32) {
        self.update_at(Instant::now(), w, h, mode)
    }

    fn update_at(&mut self, now: Instant, w: u32, h: u32, mode: ResolutionMode) -> (u32, u32) {
        let reset = mode != ResolutionMode::Auto
            || self.mode != ResolutionMode::Auto
            || w != self.width
            || h != self.height;
        let dt_ms = if reset {
            None
        } else {
            self.last
                .map(|prev| now.saturating_duration_since(prev).as_secs_f64() * 1000.0)
        };
        let out = self.update_dt_mode(dt_ms, w, h, mode);
        // Set `last` AFTER `update_dt_mode` (mirroring `scale.ts`): otherwise `self.pause()` on
        // the first frame or after any step resets `self.last = None` permanently and freezes
        // adaptive scaling at `level = 0`.
        self.last = Some(now);
        out
    }

    #[cfg(test)]
    fn update_dt(&mut self, dt_ms: Option<f64>, w: u32, h: u32) -> (u32, u32) {
        self.update_dt_mode(dt_ms, w, h, ResolutionMode::Auto)
    }

    fn update_dt_mode(
        &mut self,
        dt_ms: Option<f64>,
        w: u32,
        h: u32,
        mode: ResolutionMode,
    ) -> (u32, u32) {
        if let Some(fixed) = mode.fixed_scale() {
            self.pause();
            self.trial_ms = 0.0;
            self.held_ms = 0.0;
            self.level = 0;
            self.recover_windows = 6;
            self.boost_windows = 16;
            self.since_recover_ms = 60_000.0;
            self.since_boost_ms = 60_000.0;
            self.mode = mode;
            self.width = w;
            self.height = h;
            self.scale = fixed;
            let ow = ((w as f64 * fixed).round() as u32).max(1);
            let oh = ((h as f64 * fixed).round() as u32).max(1);
            return (ow, oh);
        }
        let was_fixed = self.mode != ResolutionMode::Auto;
        if was_fixed {
            self.mode = ResolutionMode::Auto;
        }
        if w != self.width || h != self.height || was_fixed {
            self.pause();
            self.trial_ms = 0.0;
            self.held_ms = 0.0;
            self.width = w;
            self.height = h;
            let area = (w as f64 * h as f64).max(1.0);
            let fit = |px: f64| (px / area).sqrt().min(1.0);
            self.base = fit(self.pixels);
            self.scale = self.base;
            self.ceiling = fit(self.max_pixels);
            // Respect absolute pixel floors so small windows never blur below min_pixels.
            self.floor = fit(self.min_pixels).min(self.base);
            self.soft_floor = fit(self.soft_pixels).min(self.base);
            self.level = 0;
            self.recover_windows = 6;
            self.boost_windows = 16;
            self.since_recover_ms = 60_000.0;
            self.since_boost_ms = 60_000.0;
        }
        match dt_ms {
            None => self.pause(),
            Some(dt) if dt > PAUSE_DT_MS => self.pause(),
            Some(dt) if dt > 0.0 => {
                self.elapsed_ms += dt;
                self.since_recover_ms = (self.since_recover_ms + dt).min(60_000.0);
                self.since_boost_ms = (self.since_boost_ms + dt).min(60_000.0);
                self.frames += 1;
                if self.elapsed_ms >= WINDOW_MS {
                    let mean = self.elapsed_ms / self.frames as f64;
                    let above_base = self.scale > self.base + 1e-4;
                    let recovering = self.scale < self.base - 1e-4;
                    let slow_limit = if above_base { 17.6 } else { 20.0 };
                    let severe = mean > SEVERE_MS;
                    self.slow = if mean > slow_limit {
                        self.slow + if severe { 2 } else { 1 }
                    } else {
                        0
                    };
                    // 60 Hz vsync reads ~16.67 ms regardless of GPU headroom, so allow locked 60 Hz
                    // (<17.1 ms) to trial-climb toward native 4K while backing off steeply on stall.
                    let fast_limit = if recovering { 17.4 } else { 17.1 };
                    self.fast = if mean < fast_limit {
                        self.fast + 1
                    } else {
                        self.fast.saturating_sub(1)
                    };
                    self.frames = 0;
                    self.elapsed_ms = 0.0;
                    let floor = if severe { self.floor } else { self.soft_floor };
                    let futile = !severe
                        && self.trial_ms > 0.0
                        && self.level >= self.trial_level + 3
                        && mean > self.trial_ms * 0.92;
                    if self.slow >= 2 && futile {
                        self.level = self.trial_level;
                        self.held_ms = mean.max(self.trial_ms);
                        self.trial_ms = 0.0;
                        self.pause();
                    } else if self.slow >= 2
                        && self.scale > floor + 1e-4
                        && (severe || mean > self.held_ms * 1.2)
                    {
                        self.held_ms = 0.0;
                        if self.trial_ms == 0.0 {
                            self.trial_ms = mean;
                            self.trial_level = self.level;
                        }
                        if above_base {
                            if self.since_boost_ms < 16_000.0 {
                                self.boost_windows = (self.boost_windows * 4).min(240);
                            }
                        } else if self.since_recover_ms < 12_000.0 {
                            self.recover_windows = (self.recover_windows * 2).min(24);
                        }
                        let step_count = if mean > 120.0 {
                            9
                        } else if mean > 60.0 {
                            3
                        } else {
                            1
                        };
                        let steps = (floor / self.base.max(1e-6)).ln() / STEP.ln();
                        let max_level = if severe {
                            (steps - 1e-6).ceil()
                        } else {
                            (steps + 1e-6).floor()
                        }
                        .max(0.0) as i32;
                        self.level = (self.level + step_count).min(max_level);
                        self.pause();
                    } else if self.scale < self.ceiling {
                        let need = if recovering {
                            self.recover_windows
                        } else {
                            self.boost_windows
                        };
                        if self.fast >= need {
                            self.level -= 1;
                            self.trial_ms = 0.0;
                            self.held_ms = 0.0;
                            if recovering {
                                self.since_recover_ms = 0.0;
                                if self.level <= 0 {
                                    self.recover_windows = 6;
                                }
                            } else {
                                self.since_boost_ms = 0.0;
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
        assert!(
            out.0 < 2355,
            "severe overload must step down within 0.5 s, got {out:?}"
        );
        // Recovers to 1440p cleanly at 60 Hz, boosts above 1440p at 16 ms, then drops back at 19 ms.
        for _ in 0..900 {
            out = s.update_dt(Some(16.0), 3840, 2160);
        }
        assert!(
            out.0 > 2560,
            "fast GPU should boost above 1440p, got {out:?}"
        );
        let boosted_w = out.0;
        for _ in 0..60 {
            out = s.update_dt(Some(19.0), 3840, 2160);
        }
        assert!(
            out.0 < boosted_w,
            "above-base 19 ms frames must shed 4K boost, got {out:?}"
        );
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
        assert_eq!(
            out,
            (1280, 720),
            "5 fps crisis must reach 720p floor within 1 s, got {out:?}"
        );
    }

    #[test]
    fn desktop_soft_floor_and_futility_guard_preserve_sharpness() {
        let mut s = RenderScale::with_floors(
            (2560 * 1440) as f64,
            (3840 * 2160) as f64,
            (1280 * 720) as f64,
            (1600 * 900) as f64,
        );
        assert_eq!(s.update_dt(None, 3840, 2160), (2560, 1440));
        // Constant 25 ms (CPU-bound, shrinking pixels never shortens frame time):
        // after 3 futile steps, DRS restores the pre-trial level instead of blurring to 720p.
        let mut out = (2560, 1440);
        for _ in 0..400 {
            out = s.update_dt(Some(25.0), 3840, 2160);
        }
        assert_eq!(
            out,
            (2560, 1440),
            "futile scale-down must restore sharpness"
        );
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
        assert!(
            distinct.len() >= 6,
            "mobile must take smooth steps, got {distinct:?}"
        );
        let last = *distinct.last().unwrap();
        let px = last.0 as f64 * last.1 as f64;
        assert!(
            (350_000.0..=370_000.0).contains(&px),
            "mobile floor should be ~360k px, got {last:?}"
        );
    }

    #[test]
    fn integrated_gpu_starts_responsive_and_scales_both_ways() {
        let mut s = RenderScale::with_floors(
            (1024 * 576) as f64,
            (2560 * 1440) as f64,
            (640 * 360) as f64,
            (800 * 450) as f64,
        );
        // On a 1536x1020 HiDPI laptop screen, starts below native so heavy 3D is responsive on frame 1.
        let start = s.update_dt(None, 1536, 1020);
        assert!(start.0 < 1100 && start.1 < 750, "got {start:?}");
        // Heavy 60 ms GPU load scales smoothly below 800x550.
        let mut cur = start;
        for _ in 0..40 {
            cur = s.update_dt(Some(60.0), 1536, 1020);
        }
        assert!(cur.0 < 800 && cur.1 < 550, "got {cur:?}");
        // Light 10 ms frames scale all the way back up to native 1536x1020.
        for _ in 0..8000 {
            cur = s.update_dt(Some(10.0), 1536, 1020);
        }
        assert_eq!(cur, (1536, 1020));

        // Universal desktop adapter starts crisp native on 1080p/1440p for both Discrete and Integrated GPUs.
        let mut igpu = RenderScale::for_adapter(wgpu::DeviceType::IntegratedGpu);
        assert_eq!(igpu.update_dt(None, 1920, 1080), (1920, 1080));
        assert_eq!(igpu.update_dt(None, 2560, 1440), (2560, 1440));
    }

    #[test]
    fn fixed_resolution_modes_override_drs_and_reset_cleanly_on_auto() {
        assert_eq!(ResolutionMode::from_scene_flags(0), ResolutionMode::Auto);
        assert_eq!(
            ResolutionMode::from_scene_flags(1 << 10),
            ResolutionMode::Native
        );
        assert_eq!(
            ResolutionMode::from_scene_flags(2 << 10),
            ResolutionMode::Pct75
        );
        assert_eq!(
            ResolutionMode::from_scene_flags(3 << 10),
            ResolutionMode::Pct50
        );

        let mut s = RenderScale::with_floors(
            (2560 * 1440) as f64,
            (3840 * 2160) as f64,
            (1280 * 720) as f64,
            (1600 * 900) as f64,
        );
        // Native stays 1:1 even on 5K and under sustained 50 ms load.
        for _ in 0..40 {
            assert_eq!(
                s.update_dt_mode(Some(50.0), 5120, 2880, ResolutionMode::Native),
                (5120, 2880)
            );
        }
        assert_eq!(
            s.update_dt_mode(Some(50.0), 3840, 2160, ResolutionMode::Pct75),
            (2880, 1620)
        );
        assert_eq!(
            s.update_dt_mode(Some(50.0), 3840, 2160, ResolutionMode::Pct50),
            (1920, 1080)
        );
        // Switching back to Auto starts fresh at base (1440p) with no stale slow-frame state.
        assert_eq!(
            s.update_dt_mode(Some(16.67), 3840, 2160, ResolutionMode::Auto),
            (2560, 1440)
        );
    }

    #[test]
    fn sixty_hz_4k_climbs_to_native_and_backs_off_when_above_base_stalls() {
        let mut fast = RenderScale::with_floors(
            (2560 * 1440) as f64,
            (3840 * 2160) as f64,
            (1280 * 720) as f64,
            (1600 * 900) as f64,
        );
        let mut out = fast.update_dt(None, 3840, 2160);
        assert_eq!(out, (2560, 1440));
        for _ in 0..3200 {
            out = fast.update_dt(Some(16.67), 3840, 2160);
        }
        assert_eq!(out, (3840, 2160), "fast 60 Hz GPU must reach native 4K");

        // GPU that holds 60 Hz at 1440p but slows to 22 ms above 1440p steps back and backs off.
        let mut capped = RenderScale::with_floors(
            (2560 * 1440) as f64,
            (3840 * 2160) as f64,
            (1280 * 720) as f64,
            (1600 * 900) as f64,
        );
        let mut cur = capped.update_dt(None, 3840, 2160);
        let mut flips = 0u32;
        for _ in 0..180 * 60 {
            let dt = if cur.0 > 2560 { 22.0 } else { 16.67 };
            let next = capped.update_dt(Some(dt), 3840, 2160);
            if next != cur {
                flips += 1;
                cur = next;
            }
        }
        assert_eq!(cur, (2560, 1440));
        assert!(flips <= 6, "60 Hz boost backoff must prevent oscillation, got {flips} changes");
    }

    #[test]
    fn update_at_arms_clock_after_initial_frame_pauses_and_steps() {
        use std::time::Duration;
        let mut s = RenderScale::for_adapter(wgpu::DeviceType::DiscreteGpu);
        let mut now = Instant::now();
        // First frame at 3440x1440 starts at base (2968x1242) and must arm `self.last`
        // so subsequent frames accumulate real dt rather than resetting `self.last = None` forever.
        let base = s.update_at(now, 3440, 1440, ResolutionMode::Auto);
        assert_eq!(base, (2968, 1242));
        // Sustained GPU-bound load (~26 ms at base, scaling with pixel area) must step down smoothly.
        let mut out = base;
        let base_px = (base.0 * base.1) as f64;
        for _ in 0..160 {
            let dt_ms = (26.0 * ((out.0 * out.1) as f64 / base_px)).round().max(15.0) as u64;
            now += Duration::from_millis(dt_ms);
            out = s.update_at(now, 3440, 1440, ResolutionMode::Auto);
        }
        assert!(
            out.0 < 2600 && out.1 < 1100,
            "update_at must step down across multiple windows under GPU-bound load, stayed at {out:?}"
        );
        // After a long pause (>1s), clock must re-arm and continue adapting afterward.
        now += Duration::from_secs(3);
        let paused = s.update_at(now, 3440, 1440, ResolutionMode::Auto);
        assert_eq!(paused, out);
        let mut recovered = paused;
        for _ in 0..400 {
            now += Duration::from_millis(16);
            recovered = s.update_at(now, 3440, 1440, ResolutionMode::Auto);
        }
        assert!(
            recovered.0 > paused.0,
            "update_at must recover resolution after pause when frames drop to 16 ms: {paused:?} -> {recovered:?}"
        );
        // Switching Fixed -> Auto resets cleanly to base and still adapts afterwards.
        now += Duration::from_millis(25);
        assert_eq!(
            s.update_at(now, 3440, 1440, ResolutionMode::Native),
            (3440, 1440)
        );
        now += Duration::from_millis(25);
        assert_eq!(
            s.update_at(now, 3440, 1440, ResolutionMode::Auto),
            (2968, 1242)
        );
        let mut after_switch = (2968, 1242);
        for _ in 0..80 {
            now += Duration::from_millis(26);
            after_switch = s.update_at(now, 3440, 1440, ResolutionMode::Auto);
        }
        assert!(
            after_switch.0 < 2968,
            "update_at must adapt after Fixed -> Auto mode switch, stayed at {after_switch:?}"
        );
    }
}
