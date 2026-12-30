//! JNI bridge for Android. The platform owns an ANativeWindow reference until
//! this renderer drops. Only the game thread calls into a running player.
use crate::{
    address::{format_share_invite, normalize_stored_link, parse_invite},
    app::{Player, resolve},
    frame::Frame,
    net::{
        Access, HostOptions, JoinOptions,
        voice::{MAX_VOICE_BYTES, VoicePacket},
    },
    package::{MAX_IMAGE, MAX_MANIFEST, MAX_MODULE, MAX_PACK, MAX_TOTAL, Package, manifest},
    renderer::Renderer,
};
use anyhow::{Context, Result, bail, ensure};
use raw_window_handle::{AndroidDisplayHandle, AndroidNdkWindowHandle};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    ffi::{CStr, CString, c_char, c_void},
    io::Read,
    panic::{AssertUnwindSafe, catch_unwind},
    path::Path,
    ptr::{self, NonNull},
};

struct Game {
    player: Player,
    link: Option<String>,
    title: String,
    renderer: Renderer,
    frame: Frame,
    voice_queue: VecDeque<VoicePacket>,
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

// Keep only the verified catalog route, never an invitation or a URL supplied by a game.
fn game_link(root: &Path, id: &str) -> Option<String> {
    let mut link = String::new();
    std::fs::File::open(root.join("Links").join(id))
        .ok()?
        .take(1025)
        .read_to_string(&mut link)
        .ok()?;
    normalize_stored_link(&link)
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
            && file
                .take((MAX_MANIFEST + 1) as u64)
                .read_to_end(&mut bytes)
                .is_ok()
            && let Ok(info) = manifest(&bytes)
        {
            games.push(json!({"id": id, "title": info.title, "manifest": info,"link":game_link(root, &id)}));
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
            "friends" => crate::android_friends::command(root, input),
            "profile" => crate::android_friends::profile_command(root, input),
            "library" => library(root),
            "autostart" => {
                let id = crate::net::host_session::take_autostart_matching(
                    &root.join("Saves"),
                    crate::net::host_session::now_ms(),
                    |id| valid_id(id) && root.join("Library").join(id).join("game.json").is_file(),
                    || crate::android_friends::signing_keys().is_some(),
                );
                Ok(json!({"id": id}))
            }
            "gallery" => crate::covers::gallery_request(&root.join("Library"), input),
            "resolve" => {
                let result = resolve(input, &root.join("Library"))?;
                if let Some(id) = result["id"].as_str().filter(|id| valid_id(id))
                    && let Some(link) = result["link"].as_str().and_then(normalize_stored_link)
                {
                    let links = root.join("Links");
                    std::fs::create_dir_all(&links)?;
                    std::fs::write(links.join(id), link)?;
                }
                Ok(result)
            }
            "invite" => {
                let (id, value) = input.split_once('\n').context("Missing invitation")?;
                ensure!(valid_id(id), "Invalid game identifier");
                let invite = parse_invite(value, game_link(root, id).as_deref())?;
                ensure!(invite.same_game, "This invite is for another game");
                Ok(json!({"token": invite.token}))
            }
            "manifest" => {
                let mut bytes = vec![];
                std::fs::File::open(root.join("Import/game.json"))?
                    .take((MAX_MANIFEST + 1) as u64)
                    .read_to_end(&mut bytes)?;
                Ok(
                    json!({"spec": manifest(&bytes)?, "manifest": MAX_MANIFEST, "total": MAX_TOTAL, "module": MAX_MODULE,
                    "pack": MAX_PACK, "image": MAX_IMAGE}),
                )
            }
            "import" => {
                let pkg = Package::open_for_library(&root.join("Import"), &root.join("Library"))?;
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
        let pkg = Package::open_installed(&root.join("Library").join(id))?;
        ensure!(
            pkg.id == id,
            "The game files changed. Install this game again."
        );
        let link = game_link(root, id);
        let title = pkg.manifest.title.clone();
        let saves = root.join("Saves");
        let options = JoinOptions {
            game_link: link.clone(),
            keys: (mode != "solo"
                && (!mode.is_empty() || crate::net::host_session::has_saved(&saves, id)))
            .then(crate::android_friends::signing_keys)
            .flatten(),
            ..JoinOptions::default()
        };
        let player = Player::new_with(pkg, &saves, mode, options)?;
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
        let mut renderer = Renderer::new(surface, &instance, &font)?;
        renderer.set_cache_dir(root.join("Cache").join("pipeline"));
        renderer.set_shaders(player.shaders());
        Ok(Box::into_raw(Box::new(Game {
            player,
            title,
            link,
            renderer,
            frame: Frame::default(),
            voice_queue: VecDeque::new(),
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
unsafe extern "C" fn ig_host(game: *mut Game, action: *const c_char, limit: u16) -> Text {
    guard(|| {
        let game = unsafe { &mut *game };
        match unsafe { string(action)? } {
            "stop" => game.player.stop_host(),
            "solo" => {
                game.player.prepare_solo_restart();
                Ok(())
            }
            "deactivate" => {
                game.player.deactivate_host_autostart();
                Ok(())
            }
            "limit" => game.player.set_max_players(limit),
            action => {
                let access = Access::parse(action)?;
                ensure!(
                    access == Access::Link || game.link.is_some(),
                    "No catalog listing for this game"
                );
                game.player.host_live_with(HostOptions {
                    access,
                    max_players: limit,
                    title: game.title.clone(),
                    game_link: game.link.clone(),
                    keys: crate::android_friends::signing_keys(),
                    ..HostOptions::default()
                })
            }
        }
    })
    .err()
    .map_or(ptr::null_mut(), error)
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
        let mut inp = unsafe { *input };
        let f =
            u32::from_le_bytes(inp[12..16].try_into().unwrap()) | game.renderer.gpu_input_flags();
        inp[12..16].copy_from_slice(&f.to_le_bytes());
        game.player.step_into(&inp, dt, &mut game.frame)?;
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
unsafe extern "C" fn ig_busy_ms(game: *const Game) -> u32 {
    if game.is_null() {
        return 0;
    }
    let game = unsafe { &*game };
    game.player
        .busy_elapsed()
        .map_or(0, |d| d.as_millis().min(u128::from(u32::MAX)) as u32)
}

#[unsafe(no_mangle)]
unsafe extern "C" fn ig_set_paused(game: *const Game, paused: bool) {
    if game.is_null() {
        return;
    }
    let game = unsafe { &*game };
    game.player.set_paused(paused);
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
unsafe extern "C" fn ig_status(game: *mut Game, players: bool) -> Text {
    let status = guard(|| {
        let game = unsafe { &*game };
        if let Some((event, avatar)) = crate::android_friends::take_saved_profile() {
            game.player.apply_local_profile(event, avatar);
        }
        let game_update = game.player.game_update();
        Ok(match game.player.status() {
            Some(s) => {
                let invite = s
                    .shareable_invite()
                    .map(|inv| format_share_invite(game.link.as_deref().unwrap_or_default(), inv));
                json!({
                    "connected":s.connected, "players":1 + s.peer_count.max(s.peers.len() as u32),
                    "playerRows":players.then(|| game.player.players()),
                    "roster":s.peers, "invite":invite, "maxPlayers":s.max_players,
                    "world":s.world, "hosting":s.role == 1 && !s.world, "listed":s.listed,
                    "rttMs":s.rtt_ms, "direct":s.direct,
                    "speakingPeers":s.speaking_peers, "chatSeq":s.chat_seq,
                    "gameUpdate":game_update
                })
            }
            None => match game_update {
                Some(update) => json!({ "gameUpdate": update }),
                None => Value::Null,
            },
        })
    });
    text(status.unwrap_or(Value::Null).to_string())
}

#[unsafe(no_mangle)]
unsafe extern "C" fn ig_chat_messages(game: *const Game) -> Text {
    let result = guard(|| {
        let game = unsafe { &*game };
        let (seq, messages) = game.player.chat_messages();
        Ok(json!({ "seq": seq, "messages": messages }))
    });
    text(
        result
            .unwrap_or_else(|e| json!({ "error": e.to_string(), "seq": 0, "messages": [] }))
            .to_string(),
    )
}

#[unsafe(no_mangle)]
unsafe extern "C" fn ig_send_chat(
    game: *const Game,
    body: *const c_char,
    name: *const c_char,
) -> Text {
    let result = guard(|| {
        let game = unsafe { &*game };
        let body = unsafe { string(body)? };
        let display = if name.is_null() {
            None
        } else {
            let s = unsafe { string(name)? };
            (!s.is_empty()).then_some(s)
        };
        match game.player.send_chat(body, display) {
            Some(msg) => Ok(json!({ "message": msg })),
            None => Ok(json!({ "error": "Could not send message." })),
        }
    });
    text(
        result
            .unwrap_or_else(|e| json!({ "error": e.to_string() }))
            .to_string(),
    )
}

#[unsafe(no_mangle)]
unsafe extern "C" fn ig_send_voice(
    game: *const Game,
    opus: *const u8,
    len: u32,
    seq: u32,
    ts_ms: u32,
) {
    let _ = guard(|| {
        if game.is_null() || opus.is_null() || len == 0 || len as usize > MAX_VOICE_BYTES {
            return Ok(());
        }
        let bytes = unsafe { std::slice::from_raw_parts(opus, len as usize) };
        unsafe { &*game }.player.send_voice(bytes, seq, ts_ms);
        Ok(())
    });
}

#[unsafe(no_mangle)]
unsafe extern "C" fn ig_pop_voice(game: *mut Game, meta: *mut i32, buf: *mut u8, cap: u32) -> i32 {
    guard(|| {
        if game.is_null() || meta.is_null() || buf.is_null() || cap == 0 {
            return Ok(0);
        }
        let game = unsafe { &mut *game };
        if game.voice_queue.is_empty() {
            for pkt in game.player.drain_voice() {
                game.voice_queue.push_back(pkt);
            }
        }
        let Some(pkt) = game.voice_queue.pop_front() else {
            return Ok(0);
        };
        let len = pkt.bytes.len();
        if len == 0 || len > cap as usize {
            return Ok(0);
        }
        unsafe {
            let header = std::slice::from_raw_parts_mut(meta, 3);
            header[0] = i32::from(pkt.peer_id);
            header[1] = pkt.seq as i32;
            header[2] = pkt.timestamp_ms as i32;
            ptr::copy_nonoverlapping(pkt.bytes.as_ptr(), buf, len);
        }
        Ok(len as i32)
    })
    .unwrap_or(0)
}

#[unsafe(no_mangle)]
unsafe extern "C" fn ig_close(game: *mut Game) -> Text {
    guard(|| unsafe { Box::from_raw(game) }.player.save())
        .err()
        .map_or(ptr::null_mut(), error)
}
