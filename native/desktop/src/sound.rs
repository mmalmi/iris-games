use iris_games::audio::Mixer;
use sdl3::audio::{AudioCallback, AudioFormat, AudioSpec, AudioStream, AudioStreamWithCallback};
use std::sync::{Arc, Mutex};

struct Sink(Arc<Mutex<Mixer>>);

pub struct Playback(AudioStreamWithCallback<Sink>);

impl Drop for Playback {
    fn drop(&mut self) {
        // Stop new calls and let an in-flight callback return before SDL's
        // Rust wrapper drops its callback data.
        let _ = self.0.pause();
        drop(self.0.lock());
    }
}

impl AudioCallback<f32> for Sink {
    fn callback(&mut self, stream: &mut AudioStream, requested: i32) {
        let mut block = [0.; 2048];
        let mut remaining = requested.max(0) as usize;
        while remaining > 0 {
            let count = remaining.min(block.len());
            let chunk = &mut block[..count];
            if let Ok(mut mixer) = self.0.try_lock() {
                mixer.fill(chunk)
            } else {
                chunk.fill(0.)
            }
            if stream.put_data_f32(chunk).is_err() {
                break;
            }
            remaining -= count;
        }
    }
}

pub fn start(sdl: &sdl3::Sdl, mixer: Arc<Mutex<Mixer>>) -> Result<Playback, sdl3::Error> {
    let spec = AudioSpec {
        freq: Some(48000),
        channels: Some(2),
        format: Some(AudioFormat::f32_sys()),
    };
    let stream = sdl.audio()?.open_playback_stream(&spec, Sink(mixer))?;
    stream.resume()?;
    Ok(Playback(stream))
}
