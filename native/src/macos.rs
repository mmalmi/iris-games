//! Narrow C ABI for the Swift shell. All pointers originate in the host, never in WASM.
//! NSView, UTF-8 strings, input and audio buffers are borrowed for a call. The view
//! must also remain alive through iris_close. A player has one main-thread owner.
use crate::{
    app::{Player, resolve},
    audio::Mixer,
    package::Package,
    renderer::Renderer,
};
use anyhow::{Context, Result, bail, ensure};
use raw_window_handle::{AppKitDisplayHandle, AppKitWindowHandle};
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString, c_char, c_void},
    panic::{AssertUnwindSafe, catch_unwind},
    path::Path,
    ptr::{self, NonNull},
    sync::{Arc, Mutex},
};

struct Window {
    player: Player,
    renderer: Renderer,
}
type Audio = Arc<Mutex<Mixer>>;
type Text = *mut c_char;
fn owned(s: String) -> Text {
    CString::new(s.replace('\0', "")).unwrap().into_raw()
}
fn guard<T>(op: impl FnOnce() -> Result<T>) -> Result<T> {
    catch_unwind(AssertUnwindSafe(op))
        .unwrap_or_else(|_| anyhow::bail!("The native player stopped unexpectedly"))
}
fn error(result: Result<()>) -> Text {
    match result {
        Ok(()) => ptr::null_mut(),
        Err(e) => owned(e.to_string()),
    }
}
unsafe fn string<'a>(s: *const c_char) -> Result<&'a str> {
    ensure!(!s.is_null(), "Missing parameter");
    Ok(unsafe { CStr::from_ptr(s) }.to_str()?)
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_string_free(s: Text) {
    if !s.is_null() {
        drop(unsafe { CString::from_raw(s) })
    }
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_request(
    action: *const c_char,
    input: *const c_char,
    library: *const c_char,
) -> Text {
    let response = guard(|| {
        let (action, input, library) =
            unsafe { (string(action)?, string(input)?, Path::new(string(library)?)) };
        match action {
            "resolve" => resolve(input, library),
            "inspect" | "import" => {
                let pkg = Package::open(Path::new(input))?;
                if action == "import" {
                    pkg.install(library)?
                }
                Ok(
                    json!({"title":pkg.manifest.title,"id":pkg.id,"manifest":pkg.manifest,"games":[]}),
                )
            }
            _ => bail!("Unknown library action"),
        }
    });
    owned(
        response
            .unwrap_or_else(|e| json!({"error":e.to_string()}))
            .to_string(),
    )
}

#[unsafe(no_mangle)]
unsafe extern "C" fn iris_open(
    view: *mut c_void,
    path: *const c_char,
    saves: *const c_char,
    mode: *const c_char,
    font: *const c_char,
    expected: *const c_char,
    err: *mut Text,
) -> *mut Window {
    let result = guard(|| {
        let (root, saves, mode, font, expected) = unsafe {
            (
                string(path)?,
                string(saves)?,
                string(mode)?,
                string(font)?,
                string(expected)?,
            )
        };
        let pkg = Package::open(Path::new(root))?;
        ensure!(
            pkg.id == expected,
            "Game files changed. Import the folder again."
        );
        let player = Player::new(pkg, Path::new(saves), mode)?;
        let font = std::fs::read(font).context("Could not load the game font")?;
        let instance = wgpu::Instance::default();
        let surface = unsafe {
            instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::RawHandle {
                raw_display_handle: AppKitDisplayHandle::new().into(),
                raw_window_handle: AppKitWindowHandle::new(
                    NonNull::new(view).context("Missing game view")?,
                )
                .into(),
            })?
        };
        let renderer = Renderer::new(surface, &instance, &font)?;
        Ok(Box::into_raw(Box::new(Window { player, renderer })))
    });
    match result {
        Ok(p) => p,
        Err(e) => {
            unsafe { *err = owned(e.to_string()) };
            ptr::null_mut()
        }
    }
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_frame(
    window: *mut Window,
    input: *const [u8; 128],
    dt: f32,
    width: u32,
    height: u32,
    scale: f32,
) -> Text {
    error(guard(|| {
        let win = unsafe { &mut *window };
        let frame = win.player.step(unsafe { &*input }, dt)?;
        win.renderer.render(&frame, width, height, scale)
    }))
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_status(window: *const Window) -> Text {
    let status=unsafe{&*window}.player.status().map_or(Value::Null,|s|json!({
        "connected":s.connected,"peers":s.peer_count,"invite":s.invite,"detail":s.detail,"role":s.role
    }));
    owned(status.to_string())
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_close(window: *mut Window) -> Text {
    error(guard(|| unsafe { Box::from_raw(window) }.player.save()))
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_audio(window: *const Window) -> *mut Audio {
    Box::into_raw(Box::new(unsafe { &*window }.player.mixer.clone()))
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_mix(audio: *const Audio, pcm: *mut f32, frames: u32) {
    let out = unsafe { std::slice::from_raw_parts_mut(pcm, frames as usize * 2) };
    if let Ok(mut mixer) = unsafe { &*audio }.try_lock() {
        mixer.fill(out)
    } else {
        out.fill(0.)
    }
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_audio_free(audio: *mut Audio) {
    drop(unsafe { Box::from_raw(audio) })
}
