//! Peer-to-peer multiplayer voice engine for SDL3 desktop using pure-Rust Opus (`mousiki`).
use iris_games::net::voice::{
    MAX_VOICE_BYTES, VoiceCompressor, VoiceCompressorConfig, VoicePacket,
};
use mousiki::{Application, Bitrate, Channels, Decoder, Encoder, Signal};
use sdl3::audio::{
    AudioCallback, AudioDevice, AudioFormat, AudioRecordingCallback, AudioSpec, AudioStream,
    AudioStreamWithCallback,
};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const SAMPLE_RATE: i32 = 48_000;
const FRAME_SAMPLES: usize = 960; // 20 ms at 48 kHz mono
const VOICE_BITRATE: i32 = 24_000;
const VAD_THRESHOLD: f32 = 0.002;
const VAD_HANGOVER: Duration = Duration::from_millis(340);
const PTT_HANGOVER: Duration = Duration::from_millis(160);
const SIGNAL_DETECT_RMS: f32 = 0.001;
const PTT_SILENCE_WARN: Duration = Duration::from_millis(1200);
const OPEN_SILENCE_WARN: Duration = Duration::from_millis(3000);
const MAX_OUTBOUND_QUEUE: usize = 16;
const MIN_PREBUFFER_SAMPLES: usize = 2_880; // 60 ms base jitter floor (40 ms cushion for 20 ms frames)
const EXTRA_JITTER_HEADROOM: usize = 1_920; // +40 ms beyond frame size (80 ms base for 40 ms frames)
const MAX_ADAPTIVE_EXTRA: usize = 3_840; // up to +80 ms adaptive cushion
const ADAPTIVE_STEP_SAMPLES: usize = 960; // +20 ms bump on mid-speech underrun
const CLEAN_RELAX_SAMPLES: usize = 192_000; // 4 s glitch-free playback relaxes adaptive cushion
const RELAX_STEP_SAMPLES: usize = 480;
const MAX_LAG_EXTRA_SAMPLES: usize = 3_840; // +80 ms headroom above target before trimming
const MAX_PEER_PCM_SAMPLES: usize = 11_520; // 240 ms hard cap
const SPEECH_GAP_SAMPLES: usize = 24_000; // 500 ms separates pause from jitter underrun
const FADE_OUT_SAMPLES: usize = 144; // 3 ms fade-out on underrun
const FADE_IN_SAMPLES: usize = 96; // 2 ms fade-in on recovery
const REORDER_MAX_PENDING: usize = 4;
const REORDER_MAX_WAIT: Duration = Duration::from_millis(45);
const IDLE_PEER_TIMEOUT: Duration = Duration::from_secs(5);

pub fn normalize_mic_rms(rms: f32) -> f32 {
    if !rms.is_finite() || rms <= 0.0 {
        return 0.0;
    }
    (rms / 0.12).sqrt().min(1.0)
}

pub fn list_mic_devices(sdl: &sdl3::Sdl) -> Vec<String> {
    let Ok(audio) = sdl.audio() else {
        return Vec::new();
    };
    let Ok(ids) = audio.audio_recording_device_ids() else {
        return Vec::new();
    };
    let mut names = Vec::new();
    for id in ids {
        if let Ok(name) = id.name() {
            let trimmed = name.trim();
            if !trimmed.is_empty() && !names.iter().any(|existing: &String| existing == trimmed) {
                names.push(trimmed.to_owned());
            }
        }
    }
    names
}

struct PeerJitterBuffer {
    pcm: VecDeque<f32>,
    primed: bool,
    last_frame_samples: usize,
    adaptive_extra: usize,
    clean_samples: usize,
    silent_samples: usize,
    hold_samples: usize,
    last_sample: f32,
    fade_out_rem: usize,
    fade_in_rem: usize,
}

impl PeerJitterBuffer {
    fn new() -> Self {
        Self {
            pcm: VecDeque::with_capacity(FRAME_SAMPLES * 8),
            primed: false,
            last_frame_samples: FRAME_SAMPLES,
            adaptive_extra: 0,
            clean_samples: 0,
            silent_samples: SPEECH_GAP_SAMPLES + 1,
            hold_samples: 0,
            last_sample: 0.0,
            fade_out_rem: 0,
            fade_in_rem: 0,
        }
    }

    fn reset(&mut self) {
        self.pcm.clear();
        self.primed = false;
        self.last_frame_samples = FRAME_SAMPLES;
        self.adaptive_extra = 0;
        self.clean_samples = 0;
        self.silent_samples = SPEECH_GAP_SAMPLES + 1;
        self.hold_samples = 0;
        self.last_sample = 0.0;
        self.fade_out_rem = 0;
        self.fade_in_rem = 0;
    }

    fn target_prebuffer(&self) -> usize {
        let base = MIN_PREBUFFER_SAMPLES.max(self.last_frame_samples + EXTRA_JITTER_HEADROOM);
        (base + self.adaptive_extra).min(MAX_PEER_PCM_SAMPLES - FRAME_SAMPLES)
    }

    fn push_pcm(&mut self, samples: &[f32]) {
        if samples.is_empty() {
            return;
        }
        if (480..=5_760).contains(&samples.len()) {
            self.last_frame_samples = samples.len();
        }
        if !self.primed && self.pcm.is_empty() {
            if self.silent_samples > 0 && self.silent_samples <= SPEECH_GAP_SAMPLES {
                self.adaptive_extra =
                    (self.adaptive_extra + ADAPTIVE_STEP_SAMPLES).min(MAX_ADAPTIVE_EXTRA);
                self.clean_samples = 0;
                self.fade_in_rem = FADE_IN_SAMPLES;
            } else {
                self.adaptive_extra = self.adaptive_extra.saturating_sub(ADAPTIVE_STEP_SAMPLES);
                self.fade_in_rem = FADE_IN_SAMPLES;
            }
        }
        self.silent_samples = 0;

        let target = self.target_prebuffer();
        let max_buf = (target + MAX_LAG_EXTRA_SAMPLES).min(MAX_PEER_PCM_SAMPLES);
        if self.pcm.len() + samples.len() > max_buf {
            let drop = (self.pcm.len() + samples.len())
                .saturating_sub(target)
                .min(self.pcm.len());
            self.pcm.drain(..drop);
        }
        for &s in samples {
            if self.pcm.len() >= MAX_PEER_PCM_SAMPLES {
                self.pcm.pop_front();
            }
            self.pcm.push_back(s);
        }
        if !self.primed && self.pcm.len() >= target {
            self.primed = true;
            self.hold_samples = 0;
        }
    }

    fn mix_into(&mut self, out: &mut [f32]) {
        let count = out.len();
        if !self.primed {
            if self.fade_out_rem > 0 {
                let fn_len = count.min(self.fade_out_rem);
                for sample in &mut out[..fn_len] {
                    let g = (self.fade_out_rem - 1) as f32 / FADE_OUT_SAMPLES as f32;
                    *sample += self.last_sample * g;
                    self.fade_out_rem -= 1;
                }
                if self.fade_out_rem == 0 {
                    self.last_sample = 0.0;
                }
            }
            if self.pcm.is_empty() {
                self.hold_samples = 0;
                if self.silent_samples <= SPEECH_GAP_SAMPLES {
                    self.silent_samples = self.silent_samples.saturating_add(count);
                }
                return;
            }
            self.hold_samples = self.hold_samples.saturating_add(count);
            if self.hold_samples >= self.target_prebuffer() + FRAME_SAMPLES {
                self.primed = true;
                self.hold_samples = 0;
            } else {
                return;
            }
        }
        if self.pcm.is_empty() {
            self.primed = false;
            self.fade_out_rem = if self.last_sample.abs() > 1e-4 {
                FADE_OUT_SAMPLES
            } else {
                0
            };
            self.silent_samples = self.silent_samples.saturating_add(count);
            return;
        }
        let take = count.min(self.pcm.len());
        for sample in &mut out[..take] {
            if let Some(mut v) = self.pcm.pop_front() {
                if self.fade_in_rem > 0 {
                    let g = 1.0 - (self.fade_in_rem as f32 / FADE_IN_SAMPLES as f32);
                    v *= g;
                    self.fade_in_rem -= 1;
                }
                *sample += v;
                self.last_sample = v;
            }
        }
        if self.pcm.is_empty() {
            self.primed = false;
            let tail = count - take;
            if self.last_sample.abs() > 1e-4 {
                self.fade_out_rem = FADE_OUT_SAMPLES;
                let fn_len = tail.min(self.fade_out_rem);
                for sample in &mut out[take..take + fn_len] {
                    let g = (self.fade_out_rem - 1) as f32 / FADE_OUT_SAMPLES as f32;
                    *sample += self.last_sample * g;
                    self.fade_out_rem -= 1;
                }
                if self.fade_out_rem == 0 {
                    self.last_sample = 0.0;
                }
            }
            self.silent_samples = self.silent_samples.saturating_add(tail);
        } else {
            self.clean_samples = self.clean_samples.saturating_add(take);
            if self.adaptive_extra > 0 && self.clean_samples >= CLEAN_RELAX_SAMPLES {
                self.clean_samples = 0;
                self.adaptive_extra = self.adaptive_extra.saturating_sub(RELAX_STEP_SAMPLES);
            }
        }
    }
}

struct PeerDecoder {
    decoder: Decoder,
    next_seq: Option<u32>,
    pending: BTreeMap<u32, (Vec<u8>, Instant)>,
    last_at: Instant,
    last_frame_samples: usize,
}

impl PeerDecoder {
    fn drain_contiguous(&mut self, out: &mut Vec<(Option<Vec<u8>>, usize)>) {
        while let Some(next_seq) = self.next_seq {
            let Some((bytes, _)) = self.pending.remove(&next_seq) else {
                break;
            };
            out.push((Some(bytes), 0));
            self.next_seq = Some(next_seq.wrapping_add(1));
        }
    }

    fn advance_and_drain(&mut self, out: &mut Vec<(Option<Vec<u8>>, usize)>) {
        let Some(base) = self.next_seq else {
            return;
        };
        let Some((&min_seq, _)) = self
            .pending
            .iter()
            .filter(|&(&s, _)| s.wrapping_sub(base) as i32 >= 0)
            .min_by_key(|&(&s, _)| s.wrapping_sub(base) as i32)
        else {
            return;
        };
        let missed = (min_seq.wrapping_sub(base) as i32).clamp(0, 2) as usize;
        if missed > 0 {
            out.push((None, missed));
        }
        self.next_seq = Some(min_seq);
        self.drain_contiguous(out);
    }

    fn flush_expired(&mut self, now: Instant, out: &mut Vec<(Option<Vec<u8>>, usize)>) {
        if self.pending.is_empty() {
            return;
        }
        let earliest = self.pending.values().map(|(_, at)| *at).min().unwrap_or(now);
        if now.saturating_duration_since(earliest) >= REORDER_MAX_WAIT {
            self.advance_and_drain(out);
        }
    }

    fn push_packet(
        &mut self,
        seq: u32,
        bytes: Vec<u8>,
        now: Instant,
        out: &mut Vec<(Option<Vec<u8>>, usize)>,
    ) -> bool {
        let idle_reset = self.next_seq.is_some_and(|next_seq| {
            let diff = seq.wrapping_sub(next_seq) as i32;
            now.saturating_duration_since(self.last_at) > Duration::from_millis(1200)
                || (next_seq > 32 && seq < 16 && diff < -16)
        });
        if self.next_seq.is_none() || idle_reset {
            self.pending.clear();
            if idle_reset {
                let _ = self.decoder.reset_state();
            }
            self.next_seq = Some(seq.wrapping_add(1));
            self.last_at = now;
            out.push((Some(bytes), 0));
            return idle_reset;
        }
        let next_seq = self.next_seq.unwrap();
        let diff = seq.wrapping_sub(next_seq) as i32;
        if diff < 0 {
            return false;
        }
        self.last_at = now;
        if diff == 0 {
            out.push((Some(bytes), 0));
            self.next_seq = Some(next_seq.wrapping_add(1));
            self.drain_contiguous(out);
            return false;
        }
        if diff > REORDER_MAX_PENDING as i32 {
            let mut ordered: Vec<(u32, Vec<u8>)> =
                self.pending.iter().map(|(&k, (v, _))| (k, v.clone())).collect();
            self.pending.clear();
            ordered.sort_by_key(|(k, _)| k.wrapping_sub(next_seq) as i32);
            for (_, v) in ordered {
                out.push((Some(v), 0));
            }
            out.push((Some(bytes), 0));
            self.next_seq = Some(seq.wrapping_add(1));
            return false;
        }
        self.pending.entry(seq).or_insert((bytes, now));
        if self.pending.len() >= REORDER_MAX_PENDING {
            self.advance_and_drain(out);
        } else {
            self.flush_expired(now, out);
        }
        false
    }
}

struct SharedState {
    listen: bool,
    speak: bool,
    test_only: bool,
    mic_mode_open: bool,
    voice_compressor: bool,
    ptt_held: bool,
    ptt_pressed_at: Option<Instant>,
    ptt_released_at: Option<Instant>,
    ptt_peak_rms: f32,
    capture_started_at: Option<Instant>,
    ever_heard_signal: bool,
    last_voice_at: Option<Instant>,
    smooth_level: f32,
    no_signal: bool,
    local_talking: bool,
    out_seq: u32,
    stream_start: Instant,
    outbound: VecDeque<(Vec<u8>, u32, u32)>,
    peers: HashMap<u16, PeerJitterBuffer>,
}

impl Default for SharedState {
    fn default() -> Self {
        Self {
            listen: true,
            speak: false,
            test_only: false,
            mic_mode_open: false,
            voice_compressor: true,
            ptt_held: false,
            ptt_pressed_at: None,
            ptt_released_at: None,
            ptt_peak_rms: 0.0,
            capture_started_at: None,
            ever_heard_signal: false,
            last_voice_at: None,
            smooth_level: 0.0,
            no_signal: false,
            local_talking: false,
            out_seq: 0,
            stream_start: Instant::now(),
            outbound: VecDeque::new(),
            peers: HashMap::new(),
        }
    }
}

impl SharedState {
    fn reset_signal_monitor(&mut self, now: Instant) {
        self.capture_started_at = Some(now);
        self.ever_heard_signal = false;
        self.ptt_pressed_at = self.ptt_held.then_some(now);
        self.ptt_peak_rms = 0.0;
        self.no_signal = false;
        self.smooth_level = 0.0;
        self.local_talking = false;
    }

    #[cfg(test)]
    fn process_frame(
        &mut self,
        frame: &mut [f32],
        compressor: &mut VoiceCompressor,
        now: Instant,
    ) -> bool {
        compressor.set_enabled(self.voice_compressor);
        compressor.set_noise_suppression(self.voice_compressor);
        let stats = compressor.process_in_place(frame);
        self.apply_frame_stats(stats.input_rms, stats.output_rms, stats.voice_active, now)
    }

    fn apply_frame_stats(
        &mut self,
        rms: f32,
        output_rms: f32,
        voice_active: bool,
        now: Instant,
    ) -> bool {
        let meter_rms = if self.voice_compressor && voice_active {
            output_rms
        } else {
            rms
        };
        let raw = normalize_mic_rms(meter_rms);
        self.smooth_level = if raw >= self.smooth_level {
            raw
        } else {
            self.smooth_level * 0.72 + raw * 0.28
        };
        if self.smooth_level < 0.01 {
            self.smooth_level = 0.0;
        }
        if rms >= SIGNAL_DETECT_RMS {
            self.ever_heard_signal = true;
            self.no_signal = false;
        }
        if self.test_only || self.mic_mode_open {
            if !self.ever_heard_signal
                && self
                    .capture_started_at
                    .is_some_and(|t| now.saturating_duration_since(t) >= OPEN_SILENCE_WARN)
            {
                self.no_signal = true;
            }
        } else if self.ptt_held {
            if rms > self.ptt_peak_rms {
                self.ptt_peak_rms = rms;
            }
            if self
                .ptt_pressed_at
                .is_some_and(|t| now.saturating_duration_since(t) >= PTT_SILENCE_WARN)
                && self.ptt_peak_rms < SIGNAL_DETECT_RMS
            {
                self.no_signal = true;
            }
        }
        if self.test_only || !self.speak {
            self.local_talking = false;
            return false;
        }
        let should_send = if self.mic_mode_open {
            let active = voice_active || rms >= VAD_THRESHOLD;
            if active {
                self.last_voice_at = Some(now);
            }
            active
                || self
                    .last_voice_at
                    .is_some_and(|t| now.saturating_duration_since(t) <= VAD_HANGOVER)
        } else {
            self.ptt_held
                || self
                    .ptt_released_at
                    .is_some_and(|t| now.saturating_duration_since(t) <= PTT_HANGOVER)
        };
        self.local_talking = should_send;
        should_send
    }
}

struct CaptureSink {
    shared: Arc<Mutex<SharedState>>,
    encoder: Option<Encoder>,
    compressor: VoiceCompressor,
    accum: Vec<f32>,
    opus_buf: Vec<u8>,
}

impl AudioRecordingCallback<f32> for CaptureSink {
    fn callback(&mut self, stream: &mut AudioStream, available: i32) {
        let mut tmp = [0.0_f32; 1024];
        let mut remaining = available.max(0) as usize;
        while remaining > 0 {
            let want = remaining.min(tmp.len());
            let Ok(read) = stream.read_f32_samples(&mut tmp[..want]) else {
                break;
            };
            if read == 0 {
                break;
            }
            self.accum.extend_from_slice(&tmp[..read]);
            remaining = remaining.saturating_sub(read);
        }
        let now = Instant::now();
        while self.accum.len() >= FRAME_SAMPLES {
            let mut frame: Vec<f32> = self.accum.drain(..FRAME_SAMPLES).collect();
            let comp_enabled = self
                .shared
                .lock()
                .map_or(true, |st| st.voice_compressor);
            self.compressor.set_enabled(comp_enabled);
            self.compressor.set_noise_suppression(comp_enabled);
            let stats = self.compressor.process_in_place(&mut frame);
            let should_send = match self.shared.lock() {
                Ok(mut st) => {
                    st.apply_frame_stats(stats.input_rms, stats.output_rms, stats.voice_active, now)
                }
                Err(_) => false,
            };
            if !should_send {
                continue;
            }
            let Some(encoder) = self.encoder.as_mut() else {
                continue;
            };
            if let Ok(len) = encoder.encode_float(&frame, &mut self.opus_buf)
                && len > 0
                && len <= MAX_VOICE_BYTES
                && let Ok(mut st) = self.shared.lock()
            {
                let seq = st.out_seq;
                st.out_seq = st.out_seq.wrapping_add(1);
                let ts_ms = now
                    .saturating_duration_since(st.stream_start)
                    .as_millis()
                    .min(u32::MAX as u128) as u32;
                while st.outbound.len() >= MAX_OUTBOUND_QUEUE {
                    st.outbound.pop_front();
                }
                st.outbound
                    .push_back((self.opus_buf[..len].to_vec(), seq, ts_ms));
            }
        }
    }
}

struct PlaybackSink {
    shared: Arc<Mutex<SharedState>>,
}

impl AudioCallback<f32> for PlaybackSink {
    fn callback(&mut self, stream: &mut AudioStream, requested: i32) {
        let mut block = [0.0_f32; 1024];
        let mut remaining = requested.max(0) as usize;
        while remaining > 0 {
            let count = remaining.min(block.len());
            let chunk = &mut block[..count];
            chunk.fill(0.0);
            for _ in 0..8 {
                if let Ok(mut st) = self.shared.try_lock() {
                    if st.listen {
                        for jitter in st.peers.values_mut() {
                            jitter.mix_into(chunk);
                        }
                        for sample in chunk.iter_mut() {
                            *sample = sample.clamp(-1.0, 1.0);
                        }
                    }
                    break;
                }
                std::hint::spin_loop();
            }
            if stream.put_data_f32(chunk).is_err() {
                break;
            }
            remaining -= count;
        }
    }
}

struct ActiveCapture(AudioStreamWithCallback<CaptureSink>);

impl Drop for ActiveCapture {
    fn drop(&mut self) {
        let _ = self.0.pause();
        // SAFETY: `self.0.raw()` is a live stream owned by `self.0`. Clearing
        // the put-callback locks the stream so any in-flight capture callback
        // returns before `AudioStreamWithCallback::drop` frees its userdata.
        unsafe {
            sdl3::sys::audio::SDL_SetAudioStreamPutCallback(
                self.0.raw(),
                None,
                std::ptr::null_mut(),
            );
        }
    }
}

struct ActivePlayback(AudioStreamWithCallback<PlaybackSink>);

impl Drop for ActivePlayback {
    fn drop(&mut self) {
        let _ = self.0.pause();
        // SAFETY: `self.0.raw()` is a live stream owned by `self.0`. Clearing
        // the get-callback locks the stream so any in-flight playback callback
        // returns before `AudioStreamWithCallback::drop` frees its userdata.
        unsafe {
            sdl3::sys::audio::SDL_SetAudioStreamGetCallback(
                self.0.raw(),
                None,
                std::ptr::null_mut(),
            );
        }
    }
}

pub struct VoiceEngine {
    shared: Arc<Mutex<SharedState>>,
    decoders: HashMap<u16, PeerDecoder>,
    capture: Option<ActiveCapture>,
    playback: Option<ActivePlayback>,
    playback_failed: bool,
    capture_failed_device: Option<String>,
    active_device: String,
    active_test_only: bool,
    mic_activated: bool,
    pub error: Option<String>,
    last_prune: Instant,
}

impl Default for VoiceEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl VoiceEngine {
    pub fn new() -> Self {
        Self {
            shared: Arc::new(Mutex::new(SharedState::default())),
            decoders: HashMap::new(),
            capture: None,
            playback: None,
            playback_failed: false,
            capture_failed_device: None,
            active_device: String::new(),
            active_test_only: false,
            mic_activated: false,
            error: None,
            last_prune: Instant::now(),
        }
    }

    pub fn activate_mic(&mut self) {
        self.mic_activated = true;
        self.capture_failed_device = None;
    }

    pub fn is_capturing(&self) -> bool {
        self.capture.is_some()
    }

    pub fn is_testing(&self) -> bool {
        self.capture.is_some() && self.active_test_only
    }

    pub fn mic_level(&self) -> f32 {
        self.shared.lock().map_or(0.0, |st| st.smooth_level)
    }

    pub fn mic_no_signal(&self) -> bool {
        self.shared.lock().is_ok_and(|st| st.no_signal)
    }

    pub fn local_talking(&self) -> bool {
        self.shared.lock().is_ok_and(|st| st.local_talking)
    }

    pub fn set_ptt_held(&self, held: bool) {
        if let Ok(mut st) = self.shared.lock() {
            let now = Instant::now();
            if held && !st.ptt_held {
                st.ptt_pressed_at = Some(now);
                st.ptt_peak_rms = 0.0;
            } else if !held && st.ptt_held {
                st.ptt_released_at = Some(now);
            }
            st.ptt_held = held;
        }
    }

    pub fn sync_session(
        &mut self,
        sdl: &sdl3::Sdl,
        smoke: bool,
        online: bool,
        prefs: &iris_games::settings::Preferences,
    ) {
        let listen = prefs.voice_listen;
        let speak = prefs.voice_speak;
        let mic_mode_open = prefs.mic_mode == "open";
        let voice_compressor = prefs.voice_compressor;
        let device_name = prefs.mic_device_id.as_str();
        if smoke {
            self.mic_activated = false;
            self.stop_all();
            return;
        }
        if !online {
            self.mic_activated = false;
            if !self.active_test_only {
                self.stop_all();
            }
            return;
        }
        if !speak {
            self.mic_activated = false;
        }
        let capture_wanted = speak && (mic_mode_open || self.mic_activated);
        self.active_test_only = false;
        let mode_changed = if let Ok(mut st) = self.shared.lock() {
            let changed = st.mic_mode_open != mic_mode_open;
            st.listen = listen;
            st.speak = capture_wanted;
            st.test_only = false;
            st.mic_mode_open = mic_mode_open;
            st.voice_compressor = voice_compressor;
            if changed {
                st.reset_signal_monitor(Instant::now());
            }
            if !listen {
                st.peers.clear();
            }
            changed
        } else {
            false
        };
        let _ = mode_changed;

        if listen {
            if self.playback.is_none() && !self.playback_failed {
                self.start_playback(sdl);
            }
        } else {
            self.playback = None;
            self.playback_failed = false;
            self.decoders.clear();
        }

        if capture_wanted {
            let device_changed = self.active_device != device_name;
            let failed_same = self.capture_failed_device.as_deref() == Some(device_name);
            if (self.capture.is_none() && !failed_same) || (self.capture.is_some() && device_changed)
            {
                self.start_capture(sdl, device_name, false);
            }
        } else {
            self.capture_failed_device = None;
            self.stop_capture();
        }
    }

    pub fn toggle_test(&mut self, sdl: &sdl3::Sdl, smoke: bool, device_name: &str) {
        if smoke {
            return;
        }
        self.capture_failed_device = None;
        if self.is_testing() {
            self.stop_capture();
            self.active_test_only = false;
        } else {
            self.start_capture(sdl, device_name, true);
        }
    }

    pub fn update_test_device(&mut self, sdl: &sdl3::Sdl, device_name: &str) {
        if self.is_testing() && self.active_device != device_name {
            self.capture_failed_device = None;
            self.start_capture(sdl, device_name, true);
        }
    }

    pub fn stop_test(&mut self) {
        if self.active_test_only {
            self.stop_capture();
            self.active_test_only = false;
        }
    }

    fn start_playback(&mut self, sdl: &sdl3::Sdl) {
        let Ok(audio) = sdl.audio() else {
            self.playback_failed = true;
            return;
        };
        let spec = AudioSpec {
            freq: Some(SAMPLE_RATE),
            channels: Some(1),
            format: Some(AudioFormat::f32_sys()),
        };
        if let Ok(stream) = audio.open_playback_stream(
            &spec,
            PlaybackSink {
                shared: self.shared.clone(),
            },
        ) && stream.resume().is_ok()
        {
            self.playback = Some(ActivePlayback(stream));
            self.playback_failed = false;
        } else {
            self.playback_failed = true;
        }
    }

    fn start_capture(&mut self, sdl: &sdl3::Sdl, device_name: &str, test_only: bool) {
        self.stop_capture();
        self.error = None;
        let Ok(audio) = sdl.audio() else {
            self.capture_failed_device = Some(device_name.to_owned());
            self.error = Some("Audio unavailable.".into());
            return;
        };
        let spec = AudioSpec {
            freq: Some(SAMPLE_RATE),
            channels: Some(1),
            format: Some(AudioFormat::f32_sys()),
        };
        let encoder = if test_only {
            None
        } else {
            match Encoder::builder(SAMPLE_RATE as u32, Channels::Mono, Application::Voip)
                .bitrate(Bitrate::Bits(VOICE_BITRATE))
                .signal(Signal::Voice)
                .build()
            {
                Ok(enc) => Some(enc),
                Err(_) => {
                    self.capture_failed_device = Some(device_name.to_owned());
                    self.error = Some("Could not initialize voice encoder.".into());
                    return;
                }
            }
        };
        let target_id = if !device_name.is_empty() {
            audio.audio_recording_device_ids().ok().and_then(|ids| {
                ids.into_iter()
                    .find(|id| id.name().is_ok_and(|n| n.trim() == device_name))
            })
        } else {
            None
        };
        let opened = AudioDevice::open_recording(&audio, target_id.as_ref(), &spec);
        let device = match opened {
            Ok(dev) => dev,
            Err(_) => match AudioDevice::open_recording(&audio, None, &spec) {
                Ok(dev) => dev,
                Err(_) => {
                    self.capture_failed_device = Some(device_name.to_owned());
                    self.error = Some("No working microphone found.".into());
                    return;
                }
            },
        };
        if let Ok(mut st) = self.shared.lock() {
            st.test_only = test_only;
            st.speak = !test_only;
            st.out_seq = 0;
            st.stream_start = Instant::now();
            st.outbound.clear();
            st.reset_signal_monitor(Instant::now());
        }
        let sink = CaptureSink {
            shared: self.shared.clone(),
            encoder,
            compressor: VoiceCompressor::new(VoiceCompressorConfig {
                sample_rate: SAMPLE_RATE as u32,
                ..Default::default()
            }),
            accum: Vec::with_capacity(FRAME_SAMPLES * 2),
            opus_buf: vec![0u8; MAX_VOICE_BYTES],
        };
        match device.open_recording_stream_with_callback(&spec, sink) {
            Ok(stream) if stream.resume().is_ok() => {
                self.capture = Some(ActiveCapture(stream));
                self.capture_failed_device = None;
                self.active_device = device_name.to_owned();
                self.active_test_only = test_only;
            }
            _ => {
                self.capture_failed_device = Some(device_name.to_owned());
                self.error = Some("Could not open microphone stream.".into());
            }
        }
    }

    pub fn drain_outbound(&self) -> Vec<(Vec<u8>, u32, u32)> {
        let Ok(mut st) = self.shared.lock() else {
            return Vec::new();
        };
        st.outbound.drain(..).collect()
    }

    pub fn drop_peer(&mut self, peer_id: u16) {
        self.decoders.remove(&peer_id);
        if let Ok(mut st) = self.shared.lock() {
            st.peers.remove(&peer_id);
        }
    }

    pub fn receive_packets(&mut self, packets: Vec<VoicePacket>) {
        let now = Instant::now();
        let listen = self.shared.lock().is_ok_and(|st| st.listen);
        if !listen {
            return;
        }
        // Decode Opus outside the playback mutex so real-time audio callbacks never stall on CPU decode.
        let mut pcm_scratch = [0.0_f32; 5_760];
        let mut ready: Vec<(Option<Vec<u8>>, usize)> = Vec::new();
        let mut decoded_chunks: Vec<(u16, bool, Vec<f32>)> = Vec::new();
        for pkt in packets {
            if pkt.bytes.is_empty() || pkt.bytes.len() > MAX_VOICE_BYTES {
                continue;
            }
            let entry = match self.decoders.entry(pkt.peer_id) {
                std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                std::collections::hash_map::Entry::Vacant(v) => {
                    let Ok(decoder) = Decoder::new(SAMPLE_RATE as u32, Channels::Mono) else {
                        continue;
                    };
                    v.insert(PeerDecoder {
                        decoder,
                        next_seq: None,
                        pending: BTreeMap::new(),
                        last_at: now,
                        last_frame_samples: FRAME_SAMPLES,
                    })
                }
            };
            ready.clear();
            let mut needs_reset = entry.push_packet(pkt.seq, pkt.bytes, now, &mut ready);
            for (opt_bytes, plc_frames) in ready.drain(..) {
                if let Some(bytes) = opt_bytes {
                    if let Ok(samples) = entry.decoder.decode_float(&bytes, &mut pcm_scratch, false)
                    {
                        if samples > 0 {
                            entry.last_frame_samples = samples;
                        }
                        decoded_chunks.push((
                            pkt.peer_id,
                            std::mem::take(&mut needs_reset),
                            pcm_scratch[..samples].to_vec(),
                        ));
                    }
                } else {
                    let plc_len = entry.last_frame_samples.clamp(480, 2_880);
                    for _ in 0..plc_frames {
                        if let Ok(samples) =
                            entry
                                .decoder
                                .decode_float(&[], &mut pcm_scratch[..plc_len], false)
                        {
                            decoded_chunks.push((
                                pkt.peer_id,
                                std::mem::take(&mut needs_reset),
                                pcm_scratch[..samples].to_vec(),
                            ));
                        }
                    }
                }
            }
        }
        // Flush any expired out-of-order packets even on ticks with zero new inbound traffic.
        for (&peer_id, entry) in &mut self.decoders {
            if entry.pending.is_empty() {
                continue;
            }
            ready.clear();
            entry.flush_expired(now, &mut ready);
            for (opt_bytes, plc_frames) in ready.drain(..) {
                if let Some(bytes) = opt_bytes {
                    if let Ok(samples) = entry.decoder.decode_float(&bytes, &mut pcm_scratch, false)
                    {
                        if samples > 0 {
                            entry.last_frame_samples = samples;
                        }
                        decoded_chunks.push((peer_id, false, pcm_scratch[..samples].to_vec()));
                    }
                } else {
                    let plc_len = entry.last_frame_samples.clamp(480, 2_880);
                    for _ in 0..plc_frames {
                        if let Ok(samples) =
                            entry
                                .decoder
                                .decode_float(&[], &mut pcm_scratch[..plc_len], false)
                        {
                            decoded_chunks.push((peer_id, false, pcm_scratch[..samples].to_vec()));
                        }
                    }
                }
            }
        }
        let mut expired_peers = Vec::new();
        if now.saturating_duration_since(self.last_prune) >= Duration::from_secs(2) {
            self.last_prune = now;
            self.decoders.retain(|&id, p| {
                let keep = now.saturating_duration_since(p.last_at) <= IDLE_PEER_TIMEOUT;
                if !keep {
                    expired_peers.push(id);
                }
                keep
            });
        }
        if (!decoded_chunks.is_empty() || !expired_peers.is_empty())
            && let Ok(mut st) = self.shared.lock()
        {
            if st.listen {
                for (peer_id, reset, pcm) in decoded_chunks {
                    let jitter = st.peers.entry(peer_id).or_insert_with(PeerJitterBuffer::new);
                    if reset {
                        jitter.reset();
                    }
                    jitter.push_pcm(&pcm);
                }
            }
            for id in expired_peers {
                st.peers.remove(&id);
            }
        }
    }

    pub fn stop_capture(&mut self) {
        self.capture = None;
        self.active_device.clear();
        if let Ok(mut st) = self.shared.lock() {
            st.speak = false;
            st.test_only = false;
            st.ptt_held = false;
            st.local_talking = false;
            st.smooth_level = 0.0;
            st.no_signal = false;
            st.outbound.clear();
        }
    }

    pub fn stop_all(&mut self) {
        self.stop_capture();
        self.playback = None;
        self.playback_failed = false;
        self.capture_failed_device = None;
        self.decoders.clear();
        self.active_test_only = false;
        self.error = None;
        if let Ok(mut st) = self.shared.lock() {
            st.peers.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opus_encode_decode_roundtrip_and_zero_signal_detection() {
        let mut enc = Encoder::builder(48_000, Channels::Mono, Application::Voip)
            .bitrate(Bitrate::Bits(24_000))
            .signal(Signal::Voice)
            .build()
            .unwrap();
        let mut dec = Decoder::new(48_000, Channels::Mono).unwrap();
        let pcm: Vec<f32> = (0..FRAME_SAMPLES)
            .map(|i| (i as f32 * 440.0 * std::f32::consts::TAU / 48_000.0).sin() * 0.25)
            .collect();
        let mut packet = [0u8; MAX_VOICE_BYTES];
        let n = enc.encode_float(&pcm, &mut packet).unwrap();
        assert!(n > 0 && n <= MAX_VOICE_BYTES);
        let mut out = [0.0_f32; 2880];
        let decoded = dec.decode_float(&packet[..n], &mut out, false).unwrap();
        assert_eq!(decoded, FRAME_SAMPLES);

        assert_eq!(normalize_mic_rms(0.0), 0.0);
        assert!(normalize_mic_rms(0.03) > 0.45);
        assert_eq!(normalize_mic_rms(1.0), 1.0);

        let mut st = SharedState {
            speak: true,
            mic_mode_open: false,
            ptt_held: true,
            ..Default::default()
        };
        let t0 = Instant::now();
        st.reset_signal_monitor(t0);
        let mut comp = VoiceCompressor::new(VoiceCompressorConfig::default());
        let mut silent = [0.0_f32; FRAME_SAMPLES];
        assert!(st.process_frame(&mut silent, &mut comp, t0 + Duration::from_millis(500)));
        assert!(!st.no_signal);
        assert!(st.process_frame(&mut silent, &mut comp, t0 + Duration::from_millis(1300)));
        assert!(st.no_signal);
        // Any signal clears the zero-signal warning immediately.
        let mut pcm_buf = pcm.clone();
        assert!(st.process_frame(&mut pcm_buf, &mut comp, t0 + Duration::from_millis(1320)));
        assert!(!st.no_signal);
    }

    #[test]
    fn open_mic_vad_triggers_and_holds_hangover_on_rms_threshold() {
        let mut st = SharedState {
            speak: true,
            mic_mode_open: true,
            voice_compressor: false,
            ..Default::default()
        };
        let t0 = Instant::now();
        st.reset_signal_monitor(t0);
        assert!(!st.apply_frame_stats(0.0, 0.0, false, t0));
        assert!(st.apply_frame_stats(VAD_THRESHOLD + 0.005, 0.0, false, t0 + Duration::from_millis(20)));
        assert!(st.local_talking);
        // Hangover keeps transmitting briefly after audio drops below threshold.
        assert!(st.apply_frame_stats(0.0, 0.0, false, t0 + Duration::from_millis(120)));
        // Past hangover window, transmission stops.
        assert!(!st.apply_frame_stats(0.0, 0.0, false, t0 + Duration::from_millis(500)));
        assert!(!st.local_talking);
    }

    #[test]
    fn jitter_buffer_eliminates_display_tick_and_wifi_silence_gaps_and_adapts() {
        let simulate = |packet_ms: usize, jitter_ms: &[usize], quantize_60hz: bool| -> (bool, Vec<f32>, f32) {
            let mut jb = PeerJitterBuffer::new();
            let pkt_samples = packet_ms * 48;
            let mut arrivals: Vec<(f64, usize)> = jitter_ms
                .iter()
                .enumerate()
                .map(|(i, &j)| {
                    let net_ms = (i * packet_ms + j) as f64;
                    let t_ms = if quantize_60hz {
                        (net_ms / (1000.0 / 60.0)).ceil() * (1000.0 / 60.0)
                    } else {
                        net_ms
                    };
                    (t_ms, pkt_samples)
                })
                .collect();
            arrivals.sort_by(|a, b| a.0.total_cmp(&b.0));

            let mut next_arr = 0usize;
            let mut started = false;
            let mut cur_zero = 0usize;
            let mut gaps_ms = Vec::new();
            let mut prev = 0.0_f32;
            let mut max_step = 0.0_f32;
            let mut out = [0.0_f32; 512];
            let last_ms = arrivals.last().map_or(0.0, |a| a.0) + 120.0;
            let total_cbs = ((last_ms * 48.0) / 512.0).ceil() as usize;
            let frame_pcm = vec![0.3_f32; pkt_samples];
            for cb in 0..total_cbs {
                let t_end_ms = ((cb + 1) * 512) as f64 / 48.0;
                while next_arr < arrivals.len() && arrivals[next_arr].0 <= t_end_ms {
                    jb.push_pcm(&frame_pcm);
                    next_arr += 1;
                }
                out.fill(0.0);
                jb.mix_into(&mut out);
                for &s in &out {
                    if !started && s.abs() > 0.01 {
                        started = true;
                    }
                    if started {
                        max_step = max_step.max((s - prev).abs());
                        if s.abs() < 1e-4 {
                            cur_zero += 1;
                        } else {
                            if cur_zero >= 16 {
                                gaps_ms.push(cur_zero as f32 / 48.0);
                            }
                            cur_zero = 0;
                        }
                    }
                    prev = s;
                }
            }
            (started, gaps_ms, max_step)
        };

        // 20 ms packets behind 60 Hz display-tick polling + 0..12 ms Wi-Fi jitter (previously produced ~10 ms silences).
        let jitter20: Vec<usize> = (0..50).map(|i| (i * 7 + (i % 3) * 4) % 13).collect();
        let (started20, gaps20, _) = simulate(20, &jitter20, true);
        assert!(started20);
        assert!(gaps20.is_empty(), "unexpected 20ms silence gaps: {gaps20:?}");

        // 40 ms browser packets + 0..18 ms Wi-Fi jitter.
        let jitter40: Vec<usize> = (0..40).map(|i| (i * 7 + (i % 3) * 5) % 19).collect();
        let (started40, gaps40, _) = simulate(40, &jitter40, true);
        assert!(started40);
        assert!(gaps40.is_empty(), "unexpected 40ms silence gaps: {gaps40:?}");

        // Extreme 95 ms stall de-clicks smoothly and adapts so subsequent 45 ms jitter swings stop breaking audio.
        let stall: Vec<usize> = (0..60)
            .map(|i| {
                if i < 15 {
                    0
                } else if i == 15 {
                    95
                } else {
                    95 + if i % 2 == 0 { 45 } else { 0 }
                }
            })
            .collect();
        let (started_stall, gaps_stall, max_step) = simulate(20, &stall, false);
        assert!(started_stall);
        assert!(max_step < 0.05, "expected smooth de-click ramp, got max_step={max_step}");
        assert!(
            gaps_stall.len() <= 2,
            "expected adaptive recovery after stall, got gaps={gaps_stall:?}"
        );
    }
}
