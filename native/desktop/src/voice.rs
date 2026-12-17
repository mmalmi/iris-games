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
    collections::{HashMap, VecDeque},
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
const MAX_PEER_PCM_SAMPLES: usize = 9_600; // 200 ms jitter buffer cap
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

struct PeerDecoder {
    decoder: Decoder,
    last_seq: Option<u32>,
    last_at: Instant,
    pcm: VecDeque<f32>,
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
    peers: HashMap<u16, PeerDecoder>,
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

    fn process_frame(&mut self, frame: &mut [f32], compressor: &mut VoiceCompressor, now: Instant) -> bool {
        compressor.set_enabled(self.voice_compressor);
        compressor.set_noise_suppression(self.voice_compressor);
        let stats = compressor.process_in_place(frame);
        let rms = stats.input_rms;
        let meter_rms = if self.voice_compressor && stats.voice_active {
            stats.output_rms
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
            if stats.voice_active || rms >= VAD_THRESHOLD {
                if stats.voice_active {
                    self.last_voice_at = Some(now);
                }
            }
            stats.voice_active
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
            let should_send = match self.shared.lock() {
                Ok(mut st) => st.process_frame(&mut frame, &mut self.compressor, now),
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
            if let Ok(mut st) = self.shared.try_lock()
                && st.listen
            {
                for peer in st.peers.values_mut() {
                    let take = count.min(peer.pcm.len());
                    for sample in &mut chunk[..take] {
                        if let Some(v) = peer.pcm.pop_front() {
                            *sample += v;
                        }
                    }
                }
                for sample in chunk.iter_mut() {
                    *sample = sample.clamp(-1.0, 1.0);
                }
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
        drop(self.0.lock());
    }
}

struct ActivePlayback(AudioStreamWithCallback<PlaybackSink>);

impl Drop for ActivePlayback {
    fn drop(&mut self) {
        let _ = self.0.pause();
        drop(self.0.lock());
    }
}

pub struct VoiceEngine {
    shared: Arc<Mutex<SharedState>>,
    capture: Option<ActiveCapture>,
    playback: Option<ActivePlayback>,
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
            capture: None,
            playback: None,
            active_device: String::new(),
            active_test_only: false,
            mic_activated: false,
            error: None,
            last_prune: Instant::now(),
        }
    }

    pub fn activate_mic(&mut self) {
        self.mic_activated = true;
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
            if self.playback.is_none() {
                self.start_playback(sdl);
            }
        } else {
            self.playback = None;
        }

        if capture_wanted {
            if self.capture.is_none() || self.active_device != device_name {
                self.start_capture(sdl, device_name, false);
            }
        } else {
            self.stop_capture();
        }
    }

    pub fn toggle_test(&mut self, sdl: &sdl3::Sdl, smoke: bool, device_name: &str) {
        if smoke {
            return;
        }
        if self.is_testing() {
            self.stop_capture();
            self.active_test_only = false;
        } else {
            self.start_capture(sdl, device_name, true);
        }
    }

    pub fn update_test_device(&mut self, sdl: &sdl3::Sdl, device_name: &str) {
        if self.is_testing() && self.active_device != device_name {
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
        }
    }

    fn start_capture(&mut self, sdl: &sdl3::Sdl, device_name: &str, test_only: bool) {
        self.stop_capture();
        self.error = None;
        let Ok(audio) = sdl.audio() else {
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
                self.active_device = device_name.to_owned();
                self.active_test_only = test_only;
            }
            _ => {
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
        if let Ok(mut st) = self.shared.lock() {
            st.peers.remove(&peer_id);
        }
    }

    pub fn receive_packets(&mut self, packets: Vec<VoicePacket>) {
        let now = Instant::now();
        let Ok(mut st) = self.shared.lock() else {
            return;
        };
        if !st.listen {
            return;
        }
        let mut pcm_scratch = [0.0_f32; 2880];
        for pkt in packets {
            if pkt.bytes.is_empty() || pkt.bytes.len() > MAX_VOICE_BYTES {
                continue;
            }
            let entry = match st.peers.entry(pkt.peer_id) {
                std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                std::collections::hash_map::Entry::Vacant(v) => {
                    let Ok(decoder) = Decoder::new(SAMPLE_RATE as u32, Channels::Mono) else {
                        continue;
                    };
                    v.insert(PeerDecoder {
                        decoder,
                        last_seq: None,
                        last_at: now,
                        pcm: VecDeque::with_capacity(FRAME_SAMPLES * 4),
                    })
                }
            };
            if let Some(last_seq) = entry.last_seq
                && pkt.seq <= last_seq
            {
                let gap = last_seq.wrapping_sub(pkt.seq);
                if gap > 8
                    || now.saturating_duration_since(entry.last_at) > Duration::from_millis(1500)
                {
                    let _ = entry.decoder.reset_state();
                } else {
                    continue;
                }
            }
            entry.last_seq = Some(pkt.seq);
            entry.last_at = now;
            if let Ok(samples) = entry
                .decoder
                .decode_float(&pkt.bytes, &mut pcm_scratch, false)
            {
                for &s in &pcm_scratch[..samples] {
                    if entry.pcm.len() >= MAX_PEER_PCM_SAMPLES {
                        entry.pcm.pop_front();
                    }
                    entry.pcm.push_back(s);
                }
            }
        }
        if now.saturating_duration_since(self.last_prune) >= Duration::from_secs(2) {
            self.last_prune = now;
            st.peers
                .retain(|_, p| now.saturating_duration_since(p.last_at) <= IDLE_PEER_TIMEOUT);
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
}
