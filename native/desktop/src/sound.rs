use iris_games::audio::Mixer;
use sdl3::audio::{AudioCallback, AudioFormat, AudioSpec, AudioStream, AudioStreamWithCallback};
use std::sync::{Arc, Mutex};

struct Sink(Arc<Mutex<Mixer>>);

pub struct Playback(AudioStreamWithCallback<Sink>);

impl Drop for Playback {
    fn drop(&mut self) {
        // Stop new calls and atomically detach the stream callback before SDL's
        // Rust wrapper frees its callback userdata ahead of SDL_DestroyAudioStream.
        let _ = self.0.pause();
        // SAFETY: `self.0.raw()` is a live stream owned by `self.0`. Clearing
        // the get-callback acquires the stream lock, waits for any in-flight
        // callback to finish, and prevents future callbacks from observing freed data.
        unsafe {
            sdl3::sys::audio::SDL_SetAudioStreamGetCallback(
                self.0.raw(),
                None,
                std::ptr::null_mut(),
            );
        }
    }
}

impl AudioCallback<f32> for Sink {
    fn callback(&mut self, stream: &mut AudioStream, requested: i32) {
        let mut block = [0.; 2048];
        let mut remaining = requested.max(0) as usize;
        while remaining > 0 {
            let count = remaining.min(block.len());
            let chunk = &mut block[..count];
            iris_games::audio::try_fill(&self.0, chunk);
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
