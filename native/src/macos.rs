//! Narrow C ABI for the Swift shell. All pointers originate in the host, never in WASM.
//! NSView, UTF-8 strings, input and audio buffers are borrowed for a call. The view
//! must also remain alive through iris_close. A player has one main-thread owner.
use crate::{
    app::{Player, resolve},
    audio::Mixer,
    frame::Frame,
    net::{
        Access, HostOptions, JoinOptions,
        voice::{MAX_VOICE_BYTES, VoicePacket},
    },
    package::Package,
    renderer::Renderer,
};
use anyhow::{Context, Result, bail, ensure};
use raw_window_handle::{AppKitDisplayHandle, AppKitWindowHandle};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    ffi::{CStr, CString, c_char, c_void},
    panic::{AssertUnwindSafe, catch_unwind},
    path::Path,
    ptr::{self, NonNull},
    sync::{Arc, Mutex},
};

struct Window {
    player: Player,
    renderer: Renderer,
    frame: Frame,
    voice_queue: VecDeque<VoicePacket>,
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
            "gallery" => crate::covers::gallery_request(library, input),
            "resolve" => resolve(input, library),
            "resolve-cached" => {
                Ok(crate::app::resolve_cached(input, library)?.unwrap_or_else(|| json!({})))
            }
            "library-play" => {
                let rows = library
                    .parent()
                    .and_then(macos_library_rows)
                    .unwrap_or_default();
                let Some(link) = macos_library_link(&rows, input) else {
                    return Ok(json!({}));
                };
                // Older apps could put a reinstalled older build first.
                // Use the newest local release as the offline fallback.
                let mut id = input;
                let mut fallback = None;
                for row in &rows {
                    if let Some(candidate) = row["id"].as_str()
                        && candidate != id
                        && row["link"]
                            .as_str()
                            .and_then(crate::address::library_game_link)
                            .as_deref()
                            == Some(&link)
                        && crate::game_watch::prefer_install(library, &link, candidate, id)
                        && library.join(candidate).join("game.wasm").is_file()
                    {
                        id = candidate;
                        fallback = Some(row);
                    }
                }
                Ok(crate::app::library_update(library, id, &link, None)?
                    .or_else(|| fallback.cloned())
                    .unwrap_or_else(|| json!({})))
            }
            "inspect" | "import" => {
                let pkg = Package::open_for_library(Path::new(input), library)?;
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
    settings: *const Settings,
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
        let pkg = Package::open_installed(Path::new(root))?;
        ensure!(
            pkg.id == expected,
            "Game files changed. Import the folder again."
        );
        let keys = if mode != "solo"
            && (!mode.is_empty() || crate::net::host_session::has_saved(Path::new(saves), &pkg.id))
            && let Some(s) = unsafe { settings.as_ref() }
        {
            match s.signing_keys() {
                Ok(keys) => keys,
                Err(e) => {
                    eprintln!("iris-games: signing_keys unavailable for session: {e}");
                    None
                }
            }
        } else {
            None
        };
        let voice_enabled = unsafe { settings.as_ref() }
            .is_none_or(|s| s.prefs.voice_listen || s.prefs.voice_speak);
        let game_link = pkg
            .library_root
            .as_deref()
            .and_then(macos_library_rows)
            .and_then(|rows| macos_library_link(&rows, &pkg.id));
        let player = Player::new_with(
            pkg,
            Path::new(saves),
            mode,
            JoinOptions {
                keys,
                game_link,
                voice_enabled,
                ..JoinOptions::default()
            },
        )?;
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
        let mut renderer = Renderer::new(surface, &instance, &font)?;
        renderer.set_shaders(player.shaders());
        Ok(Box::into_raw(Box::new(Window {
            player,
            renderer,
            frame: Frame::default(),
            voice_queue: VecDeque::new(),
        })))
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
    has_audio: *mut bool,
    step_flags: *mut u32,
) -> Text {
    error(guard(|| {
        let win = unsafe { &mut *window };
        let mut inp = unsafe { *input };
        let f =
            u32::from_le_bytes(inp[12..16].try_into().unwrap()) | win.renderer.gpu_input_flags();
        inp[12..16].copy_from_slice(&f.to_le_bytes());
        win.player.step_into(&inp, dt, &mut win.frame)?;
        unsafe {
            *has_audio = !win.frame.cues.is_empty() || !win.frame.pcm.is_empty();
            *step_flags = win.frame.flags;
        }
        if win.frame.flags & 16 != 0 {
            return Ok(());
        }
        win.renderer.render(&win.frame, width, height, scale)
    }))
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_busy_ms(window: *const Window) -> u32 {
    if window.is_null() {
        return 0;
    }
    let win = unsafe { &*window };
    win.player
        .busy_elapsed()
        .map_or(0, |d| d.as_millis().min(u128::from(u32::MAX)) as u32)
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_set_paused(window: *const Window, paused: bool) {
    if window.is_null() {
        return;
    }
    let win = unsafe { &*window };
    win.player.set_paused(paused);
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_cancel(window: *const Window) {
    if window.is_null() {
        return;
    }
    let win = unsafe { &*window };
    win.player.cancel();
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_redraw(window: *mut Window, width: u32, height: u32, scale: f32) -> Text {
    error(guard(|| {
        let win = unsafe { &mut *window };
        if win.frame.flags & 1 == 0 {
            return Ok(());
        }
        win.renderer.render(&win.frame, width, height, scale)
    }))
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_status(window: *const Window, players_mode: u8) -> Text {
    let result = guard(|| {
        ensure!(!window.is_null(), "Missing game window");
        let player = &unsafe { &*window }.player;
        let game_update = player.game_update();
        let status = match player.status() {
            Some(s) => {
                let player_rows = match players_mode {
                    1 => Some(player.hud_players(3)),
                    2 => Some(player.players()),
                    _ => None,
                };
                json!({
                    "connected": s.connected,
                    "peers": s.peer_count,
                    "maxPlayers": s.max_players,
                    "access": s.access,
                    "listed": s.listed,
                    "world": s.world,
                    "worldMode": s.world_mode,
                    "invite": s.invite,
                    "detail": s.detail,
                    "rttMs": s.rtt_ms,
                    "direct": s.direct,
                    "role": s.role,
                    "roster": s.peers,
                    "speakingPeers": s.speaking_peers,
                    "chatSeq": s.chat_seq,
                    "playerRows": player_rows,
                    "gameUpdate": game_update,
                })
            }
            None => match game_update {
                Some(update) => json!({ "gameUpdate": update }),
                None => Value::Null,
            },
        };
        Ok(status)
    });
    owned(result.unwrap_or(Value::Null).to_string())
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_chat_messages(window: *const Window) -> Text {
    let result = guard(|| {
        let win = unsafe { &*window };
        let (seq, messages) = win.player.chat_messages();
        Ok(json!({ "seq": seq, "messages": messages }))
    });
    owned(
        result
            .unwrap_or_else(|e| json!({ "error": e.to_string(), "seq": 0, "messages": [] }))
            .to_string(),
    )
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_send_chat(
    window: *const Window,
    text: *const c_char,
    name: *const c_char,
) -> Text {
    let result = guard(|| {
        let win = unsafe { &*window };
        let text = unsafe { string(text)? };
        let display_name = if name.is_null() {
            None
        } else {
            let s = unsafe { string(name)? };
            (!s.is_empty()).then_some(s)
        };
        match win.player.send_chat(text, display_name) {
            Some(msg) => Ok(json!({ "message": msg })),
            None => Ok(json!({ "error": "Could not send message." })),
        }
    });
    owned(
        result
            .unwrap_or_else(|e| json!({ "error": e.to_string() }))
            .to_string(),
    )
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_set_voice_state(window: *const Window, listen: bool, speak_armed: bool) {
    let _ = guard(|| {
        if window.is_null() {
            return Ok(());
        }
        let player = &unsafe { &*window }.player;
        player.set_voice_listen(listen);
        player.set_voice_speak_armed(speak_armed);
        Ok(())
    });
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_send_voice(
    window: *const Window,
    opus: *const u8,
    len: u32,
    seq: u32,
    ts_ms: u32,
) {
    let _ = guard(|| {
        if window.is_null() || opus.is_null() || len == 0 || len as usize > MAX_VOICE_BYTES {
            return Ok(());
        }
        let bytes = unsafe { std::slice::from_raw_parts(opus, len as usize) };
        unsafe { &*window }.player.send_voice(bytes, seq, ts_ms);
        Ok(())
    });
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_pop_voice(
    window: *mut Window,
    peer_id: *mut u16,
    seq: *mut u32,
    ts_ms: *mut u32,
    buf: *mut u8,
    cap: u32,
) -> i32 {
    guard(|| {
        if window.is_null() || buf.is_null() || cap == 0 {
            return Ok(0);
        }
        let win = unsafe { &mut *window };
        if win.voice_queue.is_empty() {
            for pkt in win.player.drain_voice() {
                win.voice_queue.push_back(pkt);
            }
        }
        let Some(pkt) = win.voice_queue.pop_front() else {
            return Ok(0);
        };
        let len = pkt.bytes.len();
        if len == 0 || len > cap as usize {
            return Ok(0);
        }
        unsafe {
            if !peer_id.is_null() {
                *peer_id = pkt.peer_id;
            }
            if !seq.is_null() {
                *seq = pkt.seq;
            }
            if !ts_ms.is_null() {
                *ts_ms = pkt.timestamp_ms;
            }
            ptr::copy_nonoverlapping(pkt.bytes.as_ptr(), buf, len);
        }
        Ok(len as i32)
    })
    .unwrap_or(0)
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_host(
    window: *mut Window,
    settings: *const Settings,
    access: *const c_char,
    max_players: u16,
    title: *const c_char,
    game_link: *const c_char,
) -> Text {
    error(guard(|| {
        let win = unsafe { &mut *window };
        let access = Access::parse(unsafe { string(access)? })?;
        let title = unsafe { string(title)? }.to_owned();
        let game_link = if game_link.is_null() {
            None
        } else {
            let s = unsafe { string(game_link)? };
            (!s.is_empty()).then(|| s.to_owned())
        };
        let keys = match unsafe { settings.as_ref() } {
            Some(s) if access.requires_auth() => s.signing_keys()?,
            Some(s) => match s.signing_keys() {
                Ok(keys) => keys,
                Err(e) => {
                    eprintln!("iris-games: signing_keys unavailable for host: {e}");
                    None
                }
            },
            None => None,
        };
        let voice_enabled = unsafe { settings.as_ref() }
            .is_none_or(|s| s.prefs.voice_listen || s.prefs.voice_speak);
        win.player.host_live_with(HostOptions {
            access,
            max_players,
            title,
            game_link,
            keys,
            voice_enabled,
            ..HostOptions::default()
        })
    }))
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_set_max_players(window: *mut Window, max_players: u16) -> Text {
    error(guard(|| {
        unsafe { &mut *window }.player.set_max_players(max_players)
    }))
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_kick_peer(window: *mut Window, peer_id: u16) -> Text {
    error(guard(|| unsafe { &mut *window }.player.kick_peer(peer_id)))
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_disconnect(window: *mut Window, restart_solo: bool) -> Text {
    error(guard(|| {
        let player = unsafe { &mut (*window).player };
        if restart_solo {
            player.prepare_solo_restart();
            Ok(())
        } else {
            player.stop_host()
        }
    }))
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_deactivate_host_autostart(window: *mut Window) {
    let _ = guard(|| {
        unsafe { &mut *window }.player.deactivate_host_autostart();
        Ok(())
    });
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_autostart_host(
    saves: *const c_char,
    installed_ids: *const c_char,
    settings: *const Settings,
) -> Text {
    let found = guard(|| {
        let saves = Path::new(unsafe { string(saves)? });
        let installed_raw = unsafe { string(installed_ids)? };
        let installed: std::collections::HashSet<&str> =
            installed_raw.lines().filter(|id| !id.is_empty()).collect();
        Ok(crate::net::host_session::take_autostart_matching(
            saves,
            crate::net::host_session::now_ms(),
            |id| installed.contains(id),
            || {
                unsafe { settings.as_ref() }
                    .is_some_and(|s| s.signing_keys().ok().flatten().is_some())
            },
        ))
    })
    .ok()
    .flatten();
    found.map_or(ptr::null_mut(), owned)
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_parse_invite(input: *const c_char, current_link: *const c_char) -> Text {
    let response = guard(|| {
        let input = unsafe { string(input)? };
        let current = if current_link.is_null() {
            None
        } else {
            Some(unsafe { string(current_link)? })
        };
        let parsed = crate::address::parse_invite(input, current)?;
        Ok(json!({ "token": parsed.token, "sameGame": parsed.same_game }))
    });
    owned(
        response
            .unwrap_or_else(|e| json!({ "error": e.to_string() }))
            .to_string(),
    )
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
    crate::audio::try_fill(unsafe { &*audio }, out);
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_audio_free(audio: *mut Audio) {
    drop(unsafe { Box::from_raw(audio) })
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_voice_dsp_new(
    sample_rate: u32,
) -> *mut crate::net::voice::VoiceCompressor {
    let cfg = crate::net::voice::VoiceCompressorConfig {
        sample_rate,
        ..Default::default()
    };
    Box::into_raw(Box::new(crate::net::voice::VoiceCompressor::new(cfg)))
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_voice_dsp_process(
    dsp: *mut crate::net::voice::VoiceCompressor,
    samples: *mut f32,
    len: u32,
    enabled: bool,
    input_rms: *mut f32,
    output_rms: *mut f32,
    voice_active: *mut bool,
) {
    if dsp.is_null() || samples.is_null() || len == 0 {
        return;
    }
    let comp = unsafe { &mut *dsp };
    comp.set_enabled(enabled);
    comp.set_noise_suppression(enabled);
    let slice = unsafe { std::slice::from_raw_parts_mut(samples, len as usize) };
    let stats = comp.process_in_place(slice);
    if !input_rms.is_null() {
        unsafe { *input_rms = stats.input_rms };
    }
    if !output_rms.is_null() {
        unsafe { *output_rms = stats.output_rms };
    }
    if !voice_active.is_null() {
        unsafe { *voice_active = stats.voice_active };
    }
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_voice_dsp_reset(dsp: *mut crate::net::voice::VoiceCompressor) {
    if !dsp.is_null() {
        unsafe { &mut *dsp }.reset();
    }
}
#[unsafe(no_mangle)]
unsafe extern "C" fn iris_voice_dsp_free(dsp: *mut crate::net::voice::VoiceCompressor) {
    if !dsp.is_null() {
        drop(unsafe { Box::from_raw(dsp) });
    }
}

use crate::settings::Settings;

#[unsafe(no_mangle)]
unsafe extern "C" fn iris_settings_open(root: *const c_char, err: *mut Text) -> *mut Settings {
    match guard(|| {
        Settings::open(
            Path::new(unsafe { string(root)? }),
            std::env::var_os("IRIS_GAMES_TEST_HOME").is_some(),
        )
    }) {
        Ok(settings) => Box::into_raw(Box::new(settings)),
        Err(e) => {
            unsafe { *err = owned(e.to_string()) };
            ptr::null_mut()
        }
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn iris_settings_update(handle: *mut Settings, command: *const c_char) -> Text {
    let result = guard(|| {
        let settings = unsafe { handle.as_mut() }.context("Missing settings")?;
        let command = unsafe { string(command)? };
        settings.poll_profile_names();
        if !command.is_empty() {
            settings.apply(command)?;
        }
        Ok(json!({
            "prefs": settings.prefs,
            "warning": settings.warning,
            "profile_edit": settings.profile_edit,
        }))
    });
    owned(
        result
            .unwrap_or_else(|e| json!({"error":e.to_string()}))
            .to_string(),
    )
}

#[unsafe(no_mangle)]
unsafe extern "C" fn iris_player_apply_profile(window: *mut Window, handle: *mut Settings) -> bool {
    if window.is_null() || handle.is_null() {
        return false;
    }
    let win = unsafe { &*window };
    let settings = unsafe { &mut *handle };
    if let Some((event, avatar)) = settings.take_saved_profile() {
        win.player.apply_local_profile(event, avatar);
        return true;
    }
    false
}

#[unsafe(no_mangle)]
unsafe extern "C" fn iris_settings_close(handle: *mut Settings) {
    drop(unsafe { Box::from_raw(handle) });
}

use crate::lobby::Lobby;

#[unsafe(no_mangle)]
unsafe extern "C" fn iris_lobby_open(handle: *const Settings) -> *mut Lobby {
    let Some(settings) = (unsafe { handle.as_ref() }) else {
        return ptr::null_mut();
    };
    Box::into_raw(Box::new(Lobby::new(&settings.prefs)))
}

#[unsafe(no_mangle)]
unsafe extern "C" fn iris_lobby_update(handle: *mut Lobby, command: *const c_char) -> Text {
    let result = guard(|| {
        let lobby = unsafe { handle.as_mut() }.context("Chat unavailable")?;
        let command = unsafe { string(command)? };
        let changed = lobby.poll();
        match command {
            "poll" if !changed => return Ok(None),
            "read" | "poll" => {}
            "join" => lobby.join()?,
            _ => lobby.send(
                command
                    .strip_prefix("send:")
                    .context("Unknown chat action")?,
            )?,
        }
        Ok(Some(
            json!({"name":lobby.name,"connected":lobby.connected,"active":lobby.active(),"lines":lobby.lines,"error":lobby.error}),
        ))
    });
    let row = result.unwrap_or_else(|e| Some(json!({"error":e.to_string()})));
    row.map_or(ptr::null_mut(), |value| owned(value.to_string()))
}

#[unsafe(no_mangle)]
unsafe extern "C" fn iris_lobby_close(handle: *mut Lobby) {
    drop(unsafe { Box::from_raw(handle) });
}

#[unsafe(no_mangle)]
unsafe extern "C" fn iris_friends_update(handle: *mut Settings, command: *const c_char) -> Text {
    let result = guard(|| {
        let settings = unsafe { handle.as_mut() }.context("Missing settings")?;
        settings.social_command(unsafe { string(command)? })
    });
    match result {
        Ok(Value::Null) => ptr::null_mut(),
        Ok(value) => owned(value.to_string()),
        Err(error) => owned(json!({"error":error.to_string()}).to_string()),
    }
}

use crate::updater::AppUpdater;

#[unsafe(no_mangle)]
unsafe extern "C" fn iris_updater_open(
    root: *const c_char,
    app_path: *const c_char,
) -> *mut AppUpdater {
    let result = guard(|| {
        let root = Path::new(unsafe { string(root)? }).to_path_buf();
        let app = if app_path.is_null() {
            None
        } else {
            let text = unsafe { string(app_path)? }.trim();
            (!text.is_empty()).then(|| Path::new(text).to_path_buf())
        };
        let isolated = std::env::var_os("IRIS_GAMES_TEST_HOME").is_some();
        Ok(AppUpdater::new(root, app, isolated))
    });
    match result {
        Ok(updater) => Box::into_raw(Box::new(updater)),
        Err(_) => ptr::null_mut(),
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn iris_updater_command(
    handle: *mut AppUpdater,
    command: *const c_char,
    settings: *const Settings,
    playing: bool,
) -> Text {
    let result = guard(|| {
        let updater = unsafe { handle.as_ref() }.context("Missing updater")?;
        let command = unsafe { string(command)? };
        let (auto_check, auto_install, use_peers) = match unsafe { settings.as_ref() } {
            Some(s) => (
                s.prefs.auto_check_updates,
                s.prefs.auto_install_updates,
                !s.prefs.disable_peers,
            ),
            None => (true, false, true),
        };
        let view = match command {
            "read" => Some(updater.view()),
            "poll" => {
                let (changed, view) = updater.poll(auto_check, auto_install, use_peers, playing);
                changed.then_some(view)
            }
            "check" => Some(updater.check_now(auto_install, use_peers, playing)),
            "install" => Some(updater.install(use_peers)),
            "action" => Some(updater.perform_action(auto_install, use_peers, playing)),
            "secondary" => Some(updater.perform_secondary_action()),
            "dismiss" => Some(updater.dismiss_banner()),
            _ => bail!("Unknown updater command"),
        };
        Ok(view.map(|v| serde_json::to_string(&v).unwrap_or_default()))
    });
    match result {
        Ok(Some(json_str)) if !json_str.is_empty() => owned(json_str),
        _ => ptr::null_mut(),
    }
}

#[unsafe(no_mangle)]
unsafe extern "C" fn iris_updater_close(handle: *mut AppUpdater) {
    if !handle.is_null() {
        drop(unsafe { Box::from_raw(handle) });
    }
}

fn macos_library_rows(root: &Path) -> Option<Vec<Value>> {
    use std::io::Read;
    let file = std::fs::File::open(root.join("library.json")).ok()?;
    let mut bytes = Vec::new();
    file.take(1024 * 1024).read_to_end(&mut bytes).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn macos_library_link(rows: &[Value], id: &str) -> Option<String> {
    rows.iter().find_map(|row| {
        (row["id"].as_str() == Some(id))
            .then(|| {
                row["link"]
                    .as_str()
                    .and_then(crate::address::normalize_stored_link)
            })
            .flatten()
    })
}
