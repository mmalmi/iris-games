//! JNI bridge for Android. The platform owns an ANativeWindow reference until
//! this renderer drops. Only the game thread calls into a running player.
use crate::{
    app::{Player, resolve},
    frame::Frame,
    package::{MAX_IMAGE, MAX_MODULE, MAX_PACK, MAX_TOTAL, Package, manifest},
    renderer::Renderer,
};
use anyhow::{Context, Result, bail, ensure};
use raw_window_handle::{AndroidDisplayHandle, AndroidNdkWindowHandle};
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString, c_char, c_void},
    io::Read,
    panic::{AssertUnwindSafe, catch_unwind},
    path::Path,
    ptr::{self, NonNull},
};

struct Game {
    player: Player,
    renderer: Renderer,
    frame: Frame,
}
type Text = *mut c_char;

fn guard<T>(f: impl FnOnce() -> Result<T>) -> Result<T> {
    catch_unwind(AssertUnwindSafe(f))
        .unwrap_or_else(|_| bail!("The native player stopped unexpectedly"))
}

unsafe fn string<'a>(s: *const c_char) -> Result<&'a str> {
    ensure!(!s.is_null(), "Missing input");
    Ok(unsafe { CStr::from_ptr(s) }.to_str()?)
}

fn text(s: String) -> Text {
    CString::new(s.replace('\0', "")).unwrap().into_raw()
}

fn error(e: anyhow::Error) -> Text {
    // ThrowNew expects modified UTF-8. Never pass arbitrary package text to it.
    text(
        e.to_string()
            .chars()
            .take(240)
            .filter(char::is_ascii)
            .collect(),
    )
}

fn valid_id(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn library(root: &Path) -> Result<Value> {
    let dir = root.join("Library");
    std::fs::create_dir_all(&dir)?;
    let mut games = Vec::new();
    for entry in std::fs::read_dir(dir)?.take(256).flatten() {
        let id = entry.file_name().to_string_lossy().into_owned();
        if !valid_id(&id) || !entry.file_type()?.is_dir() {
            continue;
        }
        // Listing never loads the WASM or textures. Full content is checked at launch.
        let mut bytes = vec![];
        if let Ok(file) = std::fs::File::open(entry.path().join("game.json"))
            && file.take(4097).read_to_end(&mut bytes).is_ok()
            && let Ok(info) = manifest(&bytes)
        {
            games.push(json!({"id": id, "title": info.title, "manifest": info}));
        }
    }
    games.sort_by(|a, b| a["title"].as_str().cmp(&b["title"].as_str()));
    Ok(json!({"games": games}))
}

#[unsafe(no_mangle)]
unsafe extern "C" fn ig_free(s: Text) {
    if !s.is_null() {
        drop(unsafe { CString::from_raw(s) });
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn ig_request(
    root: *const c_char,
    op: *const c_char,
    input: *const c_char,
) -> Text {
    let result = guard(|| {
        let (root, op, input) = unsafe { (Path::new(string(root)?), string(op)?, string(input)?) };
        match op {
            "library" => library(root),
            "resolve" => resolve(input, &root.join("Library")),
            "manifest" => {
                let mut bytes = vec![];
                std::fs::File::open(root.join("Import/game.json"))?
                    .take(4097)
                    .read_to_end(&mut bytes)?;
                Ok(
                    json!({"spec": manifest(&bytes)?, "total": MAX_TOTAL, "module": MAX_MODULE,
                    "pack": MAX_PACK, "image": MAX_IMAGE}),
                )
            }
            "import" => {
                let pkg = Package::open(&root.join("Import"))?;
                pkg.install(&root.join("Library"))?;
                Ok(json!({"id":pkg.id,"title":pkg.manifest.title,"manifest":pkg.manifest}))
            }
            _ => bail!("Unknown request"),
        }
    });
    text(
        result
            .unwrap_or_else(|e| json!({"error": e.to_string()}))
            .to_string(),
    )
}

#[unsafe(no_mangle)]
unsafe extern "C" fn ig_open(
    window: *mut c_void,
    root: *const c_char,
    id: *const c_char,
    mode: *const c_char,
    err: *mut Text,
) -> *mut Game {
    let result = guard(|| {
        let (root, id, mode) = unsafe { (Path::new(string(root)?), string(id)?, string(mode)?) };
        ensure!(valid_id(id), "Invalid game identifier");
        let pkg = Package::open(&root.join("Library").join(id))?;
        ensure!(
            pkg.id == id,
            "The game files changed. Install this game again."
        );
        let player = Player::new(pkg, &root.join("Saves"), mode)?;
        let font = [
            "/system/fonts/Roboto-Regular.ttf",
            "/system/fonts/RobotoStatic-Regular.ttf",
            "/system/fonts/NotoSans-Regular.ttf",
            "/system/fonts/DroidSans.ttf",
        ]
        .iter()
        .find_map(|p| std::fs::read(p).ok())
        .context("Game font unavailable")?;
        let instance = wgpu::Instance::default();
        let surface = unsafe {
            instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::RawHandle {
                raw_display_handle: AndroidDisplayHandle::new().into(),
                raw_window_handle: AndroidNdkWindowHandle::new(
                    NonNull::new(window).context("Surface unavailable")?,
                )
                .into(),
            })?
        };
        Ok(Box::into_raw(Box::new(Game {
            player,
            renderer: Renderer::new(surface, &instance, &font)?,
            frame: Frame::default(),
        })))
    });
    match result {
        Ok(value) => value,
        Err(e) => {
            unsafe { *err = error(e) };
            ptr::null_mut()
        }
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn ig_frame(
    game: *mut Game,
    input: *const [u8; 128],
    dt: f32,
    width: u32,
    height: u32,
    dpr: f32,
    flags: *mut u32,
) -> Text {
    guard(|| {
        let game = unsafe { &mut *game };
        game.player
            .step_into(unsafe { &*input }, dt, &mut game.frame)?;
        let audio = !game.frame.pcm.is_empty() || !game.frame.cues.is_empty();
        unsafe { *flags = (game.frame.flags & 25) | ((audio as u32) << 1) };
        if game.frame.flags & 16 != 0 {
            return Ok(());
        }
        game.renderer.render(&game.frame, width, height, dpr)
    })
    .err()
    .map_or(ptr::null_mut(), error)
}

#[unsafe(no_mangle)]
unsafe extern "C" fn ig_mix(game: *mut Game, samples: *mut f32, frames: usize) {
    let out = unsafe { std::slice::from_raw_parts_mut(samples, frames * 2) };
    if guard(|| {
        let game = unsafe { &*game };
        game.player
            .mixer
            .lock()
            .map_err(|_| anyhow::anyhow!("Audio unavailable"))?
            .fill(out);
        Ok(())
    })
    .is_err()
    {
        out.fill(0.);
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn ig_status(game: *mut Game) -> Text {
    let status = guard(|| {
        let game = unsafe { &*game };
        Ok(game.player.status().map_or(Value::Null, |s| {
            json!({
                "connected":s.connected,"peers":s.peer_count,"invite":s.invite,"detail":s.detail
            })
        }))
    });
    text(status.unwrap_or(Value::Null).to_string())
}

#[unsafe(no_mangle)]
unsafe extern "C" fn ig_close(game: *mut Game) -> Text {
    guard(|| unsafe { Box::from_raw(game) }.player.save())
        .err()
        .map_or(ptr::null_mut(), error)
}
