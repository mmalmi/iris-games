//! Bounded audio sink for the wasm-v1 stereo PCM and synthesized cue streams.
use crate::frame::{Cue, Frame};
use std::collections::VecDeque;
use std::f32::consts::{FRAC_PI_4, TAU};

const RATE: u32 = 48_000;
const MAX_VOICES: usize = 24;

#[derive(Default)]
pub struct Mixer {
    voices: Vec<Voice>,
    cooldown: usize,
    pcm: VecDeque<[f32; 2]>,
    phase: u32,
    previous: [f32; 2],
    source_rate: u32,
    noise_seed: u32,
}

impl Mixer {
    pub fn push(&mut self, frame: &Frame) {
        if self.cooldown == 0 && !frame.cues.is_empty() {
            self.cooldown = RATE as usize / 40;
            for cue in frame.cues.iter().take(6) {
                if self.voices.len() >= MAX_VOICES {
                    break;
                }
                self.noise_seed = self.noise_seed.wrapping_add(0x9e3779b9);
                if let Some(voice) = Voice::new(cue, self.noise_seed) {
                    self.voices.push(voice);
                }
            }
        }
        let rate = frame.rate;
        if frame.pcm.is_empty() || !(8000..=RATE).contains(&rate) {
            return;
        }
        // Bound latency without dropping to zero (matches pcm-worklet.js ~68 ms trim).
        let max_queued = RATE as usize / 4;
        let target_queued = RATE as usize * 68 / 1000;
        if self.pcm.len() > max_queued {
            let drop = self.pcm.len().saturating_sub(target_queued);
            self.pcm.drain(..drop);
        }
        const INV_I16: f32 = 1.0 / 32768.0;
        const INV_RATE: f32 = 1.0 / RATE as f32;
        if rate == RATE {
            let pairs = frame.pcm.as_chunks::<2>().0;
            let count = pairs.len().min(8192);
            self.pcm.reserve(count);
            for pair in &pairs[..count] {
                let sample = [pair[0] as f32 * INV_I16, pair[1] as f32 * INV_I16];
                self.pcm.push_back(sample);
                self.previous = sample;
            }
            self.source_rate = RATE;
            self.phase = 0;
            return;
        }
        let pairs = frame.pcm.as_chunks::<2>().0;
        let count = pairs.len().min(8192);
        self.pcm.reserve((count * RATE as usize) / rate as usize + 8);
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
                self.pcm.push_back([
                    self.previous[0] + t * (current[0] - self.previous[0]),
                    self.previous[1] + t * (current[1] - self.previous[1]),
                ]);
            }
            self.previous = current;
        }
    }

    /// Output interleaved stereo at 48 kHz, including silence on underrun.
    /// No allocations, locks or calls to the game occur here.
    pub fn fill(&mut self, samples: &mut [f32]) {
        self.cooldown = self.cooldown.saturating_sub(samples.len() / 2);
        if self.voices.is_empty() && self.pcm.is_empty() {
            samples.fill(0.);
            return;
        }
        let (frames, tail) = samples.as_chunks_mut::<2>();
        let avail = self.pcm.len().min(frames.len());
        if self.voices.is_empty() {
            // Fast path: drain contiguous PCM slices directly with master gain + clamp.
            let (head, back) = self.pcm.as_slices();
            let first = avail.min(head.len());
            for (dst, src) in frames[..first].iter_mut().zip(&head[..first]) {
                dst[0] = (src[0] * 0.95).clamp(-1., 1.);
                dst[1] = (src[1] * 0.95).clamp(-1., 1.);
            }
            let second = avail - first;
            if second > 0 {
                for (dst, src) in frames[first..avail].iter_mut().zip(&back[..second]) {
                    dst[0] = (src[0] * 0.95).clamp(-1., 1.);
                    dst[1] = (src[1] * 0.95).clamp(-1., 1.);
                }
            }
            self.pcm.drain(..avail);
            for dst in &mut frames[avail..] {
                *dst = [0., 0.];
            }
            tail.fill(0.);
            return;
        }
        // Copy available PCM first, zero-fill remainder, then mix each active voice block-wise.
        {
            let (head, back) = self.pcm.as_slices();
            let first = avail.min(head.len());
            frames[..first].copy_from_slice(&head[..first]);
            let second = avail - first;
            if second > 0 {
                frames[first..avail].copy_from_slice(&back[..second]);
            }
            self.pcm.drain(..avail);
            for dst in &mut frames[avail..] {
                *dst = [0., 0.];
            }
        }
        for voice in &mut self.voices {
            let n = (voice.remaining as usize).min(frames.len());
            let [pl, pr] = voice.pan;
            for dst in &mut frames[..n] {
                let v = voice.tick();
                dst[0] += v * pl;
                dst[1] += v * pr;
            }
        }
        for dst in frames.iter_mut() {
            dst[0] = (dst[0] * 0.95).clamp(-1., 1.);
            dst[1] = (dst[1] * 0.95).clamp(-1., 1.);
        }
        tail.fill(0.);
        self.voices.retain(|voice| voice.remaining > 0);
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
        for _ in 0..5 {
            mixer.push(&frame);
        }
        assert_eq!(mixer.pcm.len(), 2400);
        let mut out = vec![1.; 4802];
        mixer.fill(&mut out);
        assert!(
            out[..4800]
                .as_chunks::<2>()
                .0
                .iter()
                .all(|s| *s == [0.475, -0.475])
        );
        assert_eq!(&out[4800..], &[0.; 2]);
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
