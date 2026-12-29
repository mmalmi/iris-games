//! Bounded audio sink for the wasm-v1 stereo PCM and synthesized cue streams.
//! Uses a pre-allocated ring buffer, adaptive jitter priming, soft underrun decay,
//! and trim crossfading so visual/GPU spikes never produce clicks or buzzing.
use crate::frame::{Cue, Frame};
use std::f32::consts::{FRAC_PI_4, TAU};
use std::sync::Mutex;

const RATE: u32 = 48_000;
const MAX_VOICES: usize = 24;
const RING_SIZE: usize = 32_768;
const RING_MASK: usize = RING_SIZE - 1;
const MIN_TARGET_FRAMES: usize = RATE as usize * 72 / 1000;
const MAX_TARGET_FRAMES: usize = RATE as usize * 200 / 1000;
const RECOVERY_MIN_FRAMES: usize = RATE as usize * 48 / 1000;
const STEP_UP_FRAMES: usize = RATE as usize * 40 / 1000;
const STEP_DOWN_FRAMES: usize = RATE as usize * 15 / 1000;
const CLEAN_WINDOW_FRAMES: usize = RATE as usize * 8;
const FADE_STEP: f32 = 1.0 / 64.0;
const TRIM_XFADE: usize = 64;

/// Stateful linear resampler kept on the simulation side so resampling happens
/// outside the real-time audio mutex.
#[derive(Default)]
pub struct PcmResampler {
    phase: u32,
    previous: [f32; 2],
    source_rate: u32,
}

impl PcmResampler {
    pub fn resample_into(&mut self, pcm: &[i16], rate: u32, out: &mut Vec<[f32; 2]>) {
        out.clear();
        if pcm.is_empty() || !(8000..=RATE).contains(&rate) {
            return;
        }
        const INV_I16: f32 = 1.0 / 32768.0;
        const INV_RATE: f32 = 1.0 / RATE as f32;
        let pairs = pcm.as_chunks::<2>().0;
        let count = pairs.len().min(8192);
        if rate == RATE {
            out.reserve(count);
            for pair in &pairs[..count] {
                let sample = [pair[0] as f32 * INV_I16, pair[1] as f32 * INV_I16];
                out.push(sample);
                self.previous = sample;
            }
            self.source_rate = RATE;
            self.phase = 0;
            return;
        }
        out.reserve((count * RATE as usize) / rate as usize + 8);
        for pair in &pairs[..count] {
            let current = [pair[0] as f32 * INV_I16, pair[1] as f32 * INV_I16];
            if rate != self.source_rate {
                self.source_rate = rate;
                self.previous = current;
                self.phase = 0;
            }
            // Carry the exact fractional position across packet boundaries.
            self.phase += RATE;
            while self.phase >= rate {
                self.phase -= rate;
                let t = 1. - self.phase as f32 * INV_RATE;
                out.push([
                    self.previous[0] + t * (current[0] - self.previous[0]),
                    self.previous[1] + t * (current[1] - self.previous[1]),
                ]);
            }
            self.previous = current;
        }
    }
}

pub struct Mixer {
    voices: Vec<Voice>,
    cooldown: usize,
    ring: Box<[[f32; 2]]>,
    read_pos: usize,
    write_pos: usize,
    primed: bool,
    recovering: bool,
    target_frames: usize,
    underrun_streak: u8,
    clean_frames: usize,
    fade: f32,
    last: [f32; 2],
    resampler: PcmResampler,
    scratch: Vec<[f32; 2]>,
    noise_seed: u32,
}

impl Default for Mixer {
    fn default() -> Self {
        Self {
            voices: Vec::with_capacity(MAX_VOICES),
            cooldown: 0,
            ring: vec![[0.0; 2]; RING_SIZE].into_boxed_slice(),
            read_pos: 0,
            write_pos: 0,
            primed: false,
            recovering: false,
            target_frames: MIN_TARGET_FRAMES,
            underrun_streak: 0,
            clean_frames: 0,
            fade: 0.0,
            last: [0.0; 2],
            resampler: PcmResampler::default(),
            scratch: Vec::new(),
            noise_seed: 0,
        }
    }
}

/// Real-time audio callback entry point: retries `try_lock` briefly over the
/// sub-microsecond non-allocating `push_ready` critical section so callbacks
/// do not drop whole buffers to zero on transient contention.
pub fn try_fill(mutex: &Mutex<Mixer>, samples: &mut [f32]) {
    for _ in 0..128 {
        if let Ok(mut mixer) = mutex.try_lock() {
            mixer.fill(samples);
            return;
        }
        std::hint::spin_loop();
    }
    samples.fill(0.0);
}

impl Mixer {
    pub fn push(&mut self, frame: &Frame) {
        let mut scratch = std::mem::take(&mut self.scratch);
        self.resampler
            .resample_into(&frame.pcm, frame.rate, &mut scratch);
        self.push_ready(&frame.cues, &scratch);
        self.scratch = scratch;
    }

    /// Push cues and pre-resampled 48 kHz stereo PCM into the pre-allocated ring buffer.
    /// Performs zero heap allocations so the mutex hold stays sub-microsecond.
    pub fn push_ready(&mut self, cues: &[Cue], samples: &[[f32; 2]]) {
        if self.cooldown == 0 && !cues.is_empty() {
            self.cooldown = RATE as usize / 40;
            for cue in cues.iter().take(6) {
                if self.voices.len() >= MAX_VOICES {
                    break;
                }
                self.noise_seed = self.noise_seed.wrapping_add(0x9e3779b9);
                if let Some(voice) = Voice::new(cue, self.noise_seed) {
                    self.voices.push(voice);
                }
            }
        }
        if samples.is_empty() {
            return;
        }
        let max_queued = (self.target_frames + RATE as usize * 140 / 1000)
            .max(RATE as usize * 280 / 1000)
            .min(RING_SIZE - 256);
        let trim_to = (self.target_frames + RATE as usize * 25 / 1000)
            .max(RATE as usize * 85 / 1000)
            .min(max_queued);
        let queued = self.write_pos.wrapping_sub(self.read_pos);
        let mut xf_prev = [[0.0f32; 2]; TRIM_XFADE];
        let mut xf_count = 0usize;
        let mut drop_from_new = 0usize;
        if queued + samples.len() > max_queued {
            let drop = (queued + samples.len()).saturating_sub(trim_to);
            if drop > 0 {
                let old_r = self.read_pos;
                xf_count = TRIM_XFADE.min(queued);
                for (i, slot) in xf_prev.iter_mut().take(xf_count).enumerate() {
                    *slot = self.ring[old_r.wrapping_add(i) & RING_MASK];
                }
                let drop_from_ring = queued.min(drop);
                self.read_pos = old_r.wrapping_add(drop_from_ring);
                drop_from_new = samples.len().min(drop - drop_from_ring);
            }
        }
        let queued = self.write_pos.wrapping_sub(self.read_pos);
        let space = (RING_SIZE - 1).saturating_sub(queued);
        let to_write = &samples[drop_from_new..];
        let n = to_write.len().min(space);
        let mut w = self.write_pos;
        for &s in &to_write[..n] {
            self.ring[w & RING_MASK] = s;
            w = w.wrapping_add(1);
        }
        self.write_pos = w;
        if xf_count > 0 {
            let rem = self.write_pos.wrapping_sub(self.read_pos);
            let xf = xf_count.min(rem);
            for (i, a) in xf_prev.iter().take(xf).enumerate() {
                let t = (i + 1) as f32 / (xf + 1) as f32;
                let dst = &mut self.ring[self.read_pos.wrapping_add(i) & RING_MASK];
                dst[0] = a[0] * (1.0 - t) + dst[0] * t;
                dst[1] = a[1] * (1.0 - t) + dst[1] * t;
            }
        }
    }

    fn note_clean(&mut self, frames: usize) {
        if self.target_frames <= MIN_TARGET_FRAMES && self.underrun_streak == 0 {
            return;
        }
        self.clean_frames += frames;
        if self.clean_frames >= CLEAN_WINDOW_FRAMES {
            self.clean_frames = 0;
            self.underrun_streak = self.underrun_streak.saturating_sub(1);
            self.target_frames = self
                .target_frames
                .saturating_sub(STEP_DOWN_FRAMES)
                .max(MIN_TARGET_FRAMES);
        }
    }

    /// Output interleaved stereo at 48 kHz, with soft underrun fade and adaptive priming.
    /// No allocations, locks or calls to the game occur here.
    pub fn fill(&mut self, samples: &mut [f32]) {
        self.cooldown = self.cooldown.saturating_sub(samples.len() / 2);
        let (frames, tail) = samples.as_chunks_mut::<2>();
        let queued = self.write_pos.wrapping_sub(self.read_pos);
        if self.voices.is_empty()
            && queued == 0
            && self.last[0].abs() < 1e-6
            && self.last[1].abs() < 1e-6
        {
            self.last = [0.0; 2];
            samples.fill(0.0);
            return;
        }

        let prime_frames = if self.recovering && self.underrun_streak <= 1 {
            RECOVERY_MIN_FRAMES
        } else {
            self.target_frames
        };
        if !self.primed {
            if queued < prime_frames {
                for dst in frames.iter_mut() {
                    self.last[0] *= 0.92;
                    self.last[1] *= 0.92;
                    *dst = self.last;
                }
                self.mix_voices_and_master(frames);
                tail.fill(0.0);
                return;
            }
            self.primed = true;
            self.recovering = false;
            self.clean_frames = 0;
        }

        let mut r = self.read_pos;
        let w = self.write_pos;
        let mut fade = self.fade;
        let mut last = self.last;
        let mut underran = false;

        for dst in frames.iter_mut() {
            if r != w {
                let mut s = self.ring[r & RING_MASK];
                r = r.wrapping_add(1);
                if fade < 1.0 {
                    fade = (fade + FADE_STEP).min(1.0);
                    s[0] *= fade;
                    s[1] *= fade;
                }
                last = s;
                *dst = s;
            } else {
                underran = true;
                fade *= 0.92;
                last[0] *= 0.92;
                last[1] *= 0.92;
                *dst = last;
            }
        }
        self.read_pos = r;
        self.fade = fade;
        self.last = last;
        if underran {
            self.primed = false;
            self.recovering = true;
            self.underrun_streak = (self.underrun_streak + 1).min(8);
            self.clean_frames = 0;
            self.target_frames = (self.target_frames + STEP_UP_FRAMES).min(MAX_TARGET_FRAMES);
        } else {
            self.note_clean(frames.len());
        }

        self.mix_voices_and_master(frames);
        tail.fill(0.0);
    }

    fn mix_voices_and_master(&mut self, frames: &mut [[f32; 2]]) {
        if !self.voices.is_empty() {
            for voice in &mut self.voices {
                let n = (voice.remaining as usize).min(frames.len());
                let [pl, pr] = voice.pan;
                for dst in &mut frames[..n] {
                    let v = voice.tick();
                    dst[0] += v * pl;
                    dst[1] += v * pr;
                }
            }
            self.voices.retain(|voice| voice.remaining > 0);
        }
        for dst in frames.iter_mut() {
            dst[0] = (dst[0] * 0.95).clamp(-1., 1.);
            dst[1] = (dst[1] * 0.95).clamp(-1., 1.);
        }
    }
}

struct Voice {
    kind: u32,
    phase: f32,
    step: f32,
    remaining: u32,
    pitch_change: u32,
    pan: [f32; 2],
    gain: f32,
    decay: f32,
    seed: u32,
    bandpass: [f32; 3],
    state: [f32; 2],
}

impl Voice {
    fn new(cue: &Cue, seed: u32) -> Option<Self> {
        let finite = |v: f32, fallback| if v.is_finite() { v } else { fallback };
        let raw = finite(cue.gain, 0.3).clamp(0., 0.85);
        let gain = if cue.kind == 4 {
            (raw * 2.8).min(0.95)
        } else {
            (raw * 1.35).min(0.9)
        };
        if gain <= 0.001 {
            return None;
        }
        let length = (finite(cue.ms, 80.).clamp(20., 1200.) * (RATE / 1000) as f32) as u32;
        let step = finite(cue.freq, 220.).clamp(40., 4000.) / RATE as f32;
        let theta = (1. + finite(cue.pan, 0.).clamp(-1., 1.)) * FRAC_PI_4;
        // Constant peak gain band-pass biquad, Q = 0.85 as in the web player.
        let alpha = (TAU * step).sin() / (2. * 0.85);
        Some(Self {
            kind: cue.kind,
            step,
            phase: 0.,
            remaining: length,
            pitch_change: length * 55 / 100,
            pan: [theta.cos(), theta.sin()],
            gain,
            decay: (0.001 / gain).powf(1. / length as f32),
            seed,
            bandpass: [alpha, 2. * (TAU * step).cos(), alpha - 1.].map(|v| v / (1. + alpha)),
            state: [0.; 2],
        })
    }

    fn tick(&mut self) -> f32 {
        if self.kind == 5 && self.remaining == self.pitch_change {
            self.step *= 1.25;
        }
        let value = match self.kind {
            2 => 1. - 4. * ((self.phase + 0.25).fract() - 0.5).abs(),
            3 => {
                if self.phase < 0.5 {
                    1.
                } else {
                    -1.
                }
            }
            4 => {
                self.seed = self.seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let noise = (self.seed as i32 as f32 / 2147483648.) * self.bandpass[0];
                let out = noise + self.state[0];
                self.state = [
                    out * self.bandpass[1] + self.state[1],
                    out * self.bandpass[2] - noise,
                ];
                out
            }
            _ => (self.phase * TAU).sin(),
        };
        let sample = self.gain * value;
        self.gain *= self.decay;
        self.phase = (self.phase + self.step).fract();
        self.remaining -= 1;
        sample
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn streams_pcm_at_exact_rate_across_packets() {
        let mut mixer = Mixer::default();
        let frame = Frame {
            pcm: [16384, -16384].repeat(441),
            rate: 44100,
            ..Default::default()
        };
        // 8 * 441 @ 44.1 kHz = 80 ms = 3840 frames @ 48 kHz (exceeds 72 ms initial prime).
        for _ in 0..8 {
            mixer.push(&frame);
        }
        assert_eq!(mixer.write_pos.wrapping_sub(mixer.read_pos), 3840);
        let mut out = vec![1.; 3840 * 2 + 64];
        mixer.fill(&mut out);
        // First 64 samples fade in smoothly, then exact steady-state amplitude 0.475.
        let pairs = out.as_chunks::<2>().0;
        assert!(pairs[0][0] > 0.0 && pairs[0][0] < 0.05);
        assert!(pairs[64..3840].iter().all(|s| *s == [0.475, -0.475]));
        // Underrun decays smoothly instead of jumping abruptly to zero.
        assert!(pairs[3840][0] > 0.40 && pairs[3840][0] < 0.475);
        assert!(pairs[3871][0] < 0.05);
    }
    #[test]
    fn underrun_expands_jitter_cushion_and_recovers_without_hard_edges() {
        let mut mixer = Mixer::default();
        let frame = Frame {
            pcm: [16384, -16384].repeat(480),
            rate: 48000,
            ..Default::default()
        };
        for _ in 0..8 {
            mixer.push(&frame);
        }
        let target_before = mixer.target_frames;
        let mut out = vec![0.0; 4800 * 2]; // drains all 3840 + triggers underrun
        mixer.fill(&mut out);
        assert!(!mixer.primed);
        assert!(mixer.target_frames > target_before);
        let pairs = out.as_chunks::<2>().0;
        let mut max_step = 0.0f32;
        for w in pairs.windows(2) {
            max_step = max_step.max((w[1][0] - w[0][0]).abs());
        }
        assert!(max_step < 0.06, "soft fade must prevent hard step: {max_step}");
    }
    #[test]
    fn backlog_trim_crossfades_without_step_click() {
        let mut mixer = Mixer::default();
        let pos = Frame {
            pcm: [16384, 16384].repeat(4800), // 100 ms
            rate: 48000,
            ..Default::default()
        };
        mixer.push(&pos);
        let mut pre = vec![0.0; 256 * 2];
        mixer.fill(&mut pre);
        let prev = pre[pre.len() - 2];
        assert!((prev - 0.475).abs() < 0.01, "expected ~0.475 steady level, got {prev}");

        let neg = Frame {
            pcm: [-16384, -16384].repeat(8000), // two packets exceed max_queued and trim old -> new
            rate: 48000,
            ..Default::default()
        };
        mixer.push(&neg);
        mixer.push(&neg);
        let mut after = vec![0.0; 128 * 2];
        mixer.fill(&mut after);
        let pairs = after.as_chunks::<2>().0;
        let mut max_step = (pairs[0][0] - prev).abs();
        for w in pairs.windows(2) {
            max_step = max_step.max((w[1][0] - w[0][0]).abs());
        }
        assert!(max_step < 0.05, "trim crossfade must avoid step click: {max_step}");
        assert!(pairs[127][0] < -0.45);
    }
    #[test]
    fn cue_limits_pan_and_silence() {
        let frame = Frame {
            cues: (1..=32)
                .map(|kind| Cue {
                    kind,
                    freq: f32::NAN,
                    ms: 20.,
                    gain: 0.8,
                    pan: -1.,
                })
                .collect(),
            ..Default::default()
        };
        let mut mixer = Mixer::default();
        for _ in 0..100 {
            mixer.push(&frame);
        }
        assert_eq!(mixer.voices.len(), 6);
        let mut out = vec![1.; 2000];
        mixer.fill(&mut out);
        assert!(
            out.as_chunks::<2>()
                .0
                .iter()
                .all(|s| s[0].abs() <= 1. && s[1] == 0.)
        );
        assert!(out.iter().any(|v| v.abs() > 0.1));
        assert_eq!(out[1920..], [0.; 80]);
    }
}
