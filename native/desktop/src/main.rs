//! Native Linux and Windows launcher. SDL owns the platform window and devices.
//! Graphics, simulation, storage and networking live in the shared player.
mod chat;
mod icons;
mod input;
mod library;
mod menu;
mod notices;
mod overlay;
mod power;
mod presenter;
mod privacy;
mod sound;
mod voice;

use anyhow::{Context, Result, bail, ensure};
use input::Input;
use iris_games::{
    app::Player,
    frame::Frame,
    net::roster::{Avatar, PlayerRow, ProfileCache, pubkey_hex},
    renderer::{HOST_UI_TEXTURE_BASE, PLAYER_FACE_BASE, PreparedShaders, Renderer, ShaderProgress},
    runtime::lighting::GameShaders,
};
use library::{Launch, Library};
use menu::{Hit, Layout, SettingsTab};
use overlay::{Action, Page};
use sdl3::{
    event::{Event, WindowEvent},
    gamepad::Button,
    keyboard::{Mod, Scancode as Key},
    mouse::{Cursor, MouseButton, SystemCursor},
    video::FullscreenType,
};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, TryRecvError},
    },
    time::{Duration, Instant},
};

const MAX_FONT_BYTES: u64 = 32 * 1024 * 1024;

fn read_font(path: &Path) -> Option<Vec<u8>> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_FONT_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    fontdue::Font::from_bytes(bytes.as_slice(), Default::default()).ok()?;
    Some(bytes)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn fontconfig_font() -> Option<Vec<u8>> {
    for query in [
        "sans-serif:fontformat=TrueType",
        "sans-serif:fontformat=CFF",
        "sans-serif",
        "monospace:fontformat=TrueType",
        "monospace",
    ] {
        let output = std::process::Command::new("fc-match")
            .args(["-f", "%{file}\n", query])
            .output()
            .ok()?;
        if !output.status.success() {
            continue;
        }
        let Ok(path) = std::str::from_utf8(&output.stdout) else {
            continue;
        };
        let path = path.trim();
        if !path.is_empty()
            && let Some(bytes) = read_font(Path::new(path))
        {
            return Some(bytes);
        }
    }
    None
}

fn font() -> Result<Vec<u8>> {
    #[cfg(target_os = "windows")]
    let paths = ["C:/Windows/Fonts/segoeui.ttf", "C:/Windows/Fonts/arial.ttf"];
    #[cfg(target_os = "macos")]
    let paths = ["/System/Library/Fonts/Supplemental/Arial.ttf"];
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let paths = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/TTF/DejaVuSans.ttf",
        "/usr/share/fonts/noto/NotoSans-Regular.ttf",
        "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
        "/usr/share/fonts/google-noto/NotoSans-Regular.ttf",
        "/usr/share/fonts/liberation/LiberationSans-Regular.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
        "/usr/share/fonts/liberation-sans-fonts/LiberationSans-Regular.ttf",
        "/usr/share/fonts/Adwaita/AdwaitaSans-Regular.ttf",
        "/usr/share/fonts/TTF/JetBrainsMonoNerdFont-Regular.ttf",
    ];
    let loaded = paths.into_iter().find_map(|p| read_font(Path::new(p)));
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let loaded = loaded.or_else(fontconfig_font);
    loaded.context("Install a system sans serif font")
}

const BACKGROUND_STEP_INTERVAL: Duration = Duration::from_millis(16);

struct Game {
    player: Player,
    audio: Option<sound::Playback>,
    _sleep_guard: Option<power::SleepGuard>,
    start_audio: bool,
    id: String,
    title: String,
    capture: bool,
    multiplayer: bool,
    link: String,
    mode: String,
    input: Input,
    frame: Frame,
    step_frame: Frame,
    step_flags: u32,
    ui: overlay::Overlay,
    observed_at: Option<Instant>,
    last_notice: Option<Instant>,
    last_count: Option<usize>,
    last: Instant,
    elapsed: f64,
    fps_start: Option<Instant>,
    fps_frames: u32,
    fps: u32,
    last_voice_state: Option<(bool, bool)>,
    available_update: Option<iris_games::game_watch::GameUpdateInfo>,
    dismissed_update_key: String,
    update_install: Option<PendingUpdateInstall>,
}

struct PendingUpdateInstall {
    rx: Receiver<Result<serde_json::Value>>,
    control: iris_games::app::LoadControl,
}

impl Drop for PendingUpdateInstall {
    fn drop(&mut self) {
        self.control.cancel();
    }
}

struct StartedPlayer {
    player: Player,
    ui: overlay::Overlay,
    id: String,
    title: String,
    capture: bool,
    multiplayer: bool,
    link: String,
    mode: String,
}

struct PendingStart {
    title: String,
    id: String,
    multiplayer: bool,
    link: String,
    mode: String,
    started: Instant,
    boot: iris_games::app::LoadControl,
    graphics: Arc<AtomicBool>,
    pipelines: Arc<ShaderProgress>,
    cancel: Option<iris_games::runtime::CancelToken>,
    rx: Receiver<Result<(StartedPlayer, PreparedShaders)>>,
}

impl Drop for PendingStart {
    fn drop(&mut self) {
        self.pipelines.cancel();
        if let Some(cancel) = self.cancel.take() {
            cancel.cancel();
        }
    }
}

impl PendingStart {
    fn begin(
        launch: Launch,
        saved: PathBuf,
        join: iris_games::net::JoinOptions,
        compile: impl FnOnce(Option<&GameShaders>, &ShaderProgress) -> PreparedShaders + Send + 'static,
    ) -> Result<Self> {
        let boot = iris_games::app::LoadControl::new("Loading game files…", "");
        boot.set_fraction("Loading game files…", "", 0.);
        let worker_boot = boot.clone();
        let graphics = Arc::new(AtomicBool::new(false));
        let pipelines = Arc::new(ShaderProgress::default());
        let worker_pipelines = pipelines.clone();
        let progress = Arc::downgrade(&graphics);
        let cancel = iris_games::runtime::CancelToken::new();
        let worker_cancel = cancel.clone();
        let id = launch.package.id.clone();
        let title = launch.package.manifest.title.clone();
        let capture = launch.package.manifest.pointer_lock;
        let multiplayer = launch.package.manifest.multiplayer;
        let link = launch.link.clone();
        let mode = launch.mode.clone();
        let ui = overlay::Overlay::new(&launch.package.manifest);
        let worker_id = id.clone();
        let worker_title = title.clone();
        let worker_link = link.clone();
        let worker_mode = mode.clone();
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("games-start".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let res = Player::new_with_progress(
                    launch.package,
                    &saved,
                    &launch.mode,
                    join,
                    worker_cancel,
                    Some(&|label, fraction| worker_boot.set_fraction(label, "", fraction * 0.35)),
                )
                .and_then(|player| {
                    // Dropping the loading screen cancels delivery and skips
                    // expensive compilation if the player was still loading.
                    progress
                        .upgrade()
                        .context("Cancelled")?
                        .store(true, Ordering::Relaxed);
                    let shaders = compile(player.shaders(), &worker_pipelines);
                    Ok((
                        StartedPlayer {
                            player,
                            ui,
                            id: worker_id,
                            title: worker_title,
                            capture,
                            multiplayer,
                            link: worker_link,
                            mode: worker_mode,
                        },
                        shaders,
                    ))
                });
                let _ = tx.send(res);
            })?;
        Ok(Self {
            title,
            id,
            multiplayer,
            link,
            mode,
            started: Instant::now(),
            boot,
            graphics,
            pipelines,
            cancel: Some(cancel),
            rx,
        })
    }

    fn loading_view(&self) -> library::LoadingView {
        let graphics = self.graphics.load(Ordering::Relaxed);
        let boot = self.boot.snapshot();
        let (done, total) = self.pipelines.counts();
        library::LoadingView {
            title: format!("Starting {}…", self.title),
            stage: if graphics {
                "Preparing graphics…".into()
            } else {
                boot.stage
            },
            detail: if graphics && total > 0 {
                format!("{done}/{total} shaders")
            } else {
                String::new()
            },
            fraction: if graphics {
                Some(0.35 + 0.65 * self.pipelines.fraction())
            } else {
                boot.fraction_override
            },
            elapsed_secs: self.started.elapsed().as_secs_f32(),
        }
    }
}

#[derive(Default)]
struct CoverCache {
    generation: u64,
    slots: HashMap<String, u32>,
    next_slot: u32,
    has_gallery: bool,
}

impl CoverCache {
    fn sync(&mut self, lib: &Library, renderer: &mut Renderer) {
        if self.generation == lib.cover_generation() {
            return;
        }
        let needed = lib
            .games
            .iter()
            .filter_map(|g| g.cover.as_ref())
            .chain(&lib.screenshots)
            .filter(|c| !self.slots.contains_key(&c.key))
            .count();
        if self.has_gallery || self.next_slot as usize + needed > 64 {
            self.slots.clear();
            self.next_slot = 0;
            renderer.clear_ui_textures();
        }
        self.has_gallery = !lib.screenshots.is_empty();
        for cover in lib
            .games
            .iter()
            .filter_map(|g| g.cover.as_ref())
            .chain(&lib.screenshots)
        {
            if self.slots.contains_key(&cover.key) || self.next_slot >= 64 {
                continue;
            }
            let slot = self.next_slot;
            self.next_slot += 1;
            renderer.set_ui_texture(slot, cover.width, cover.height, &cover.rgba);
            self.slots
                .insert(cover.key.clone(), HOST_UI_TEXTURE_BASE + slot);
        }
        self.generation = lib.cover_generation();
    }
}

struct PortraitSlots {
    avatars: Vec<Option<Arc<Avatar>>>,
    textures: HashMap<String, u32>,
    names: HashMap<String, String>,
}

impl PortraitSlots {
    fn new() -> Self {
        Self {
            avatars: Vec::new(),
            textures: HashMap::new(),
            names: HashMap::new(),
        }
    }

    fn seed_players(&mut self, players: &[PlayerRow], cache: &ProfileCache) {
        for (idx, player) in players.iter().take(64).enumerate() {
            self.avatars.push(player.avatar.clone());
            if let Some(pk) = player.pubkey.as_deref()
                && let Some(av) = player.avatar.as_ref()
            {
                cache.seed_avatar(pk, av.clone());
                self.textures
                    .entry(pk.to_owned())
                    .or_insert(PLAYER_FACE_BASE + idx as u32);
            }
        }
    }

    fn insert(&mut self, key: &str, avatar: Option<Arc<Avatar>>, name: Option<String>) {
        if let Some(name) = name {
            self.names.entry(key.to_owned()).or_insert(name);
        }
        if self.textures.contains_key(key) || self.avatars.len() >= 64 {
            return;
        }
        if let Some(av) = avatar {
            let slot = self.avatars.len() as u32;
            self.avatars.push(Some(av));
            self.textures
                .insert(key.to_owned(), PLAYER_FACE_BASE + slot);
        }
    }
}

fn collect_portraits(
    lib: &Library,
    cache: &ProfileCache,
    chat_open: bool,
    active_players: &[PlayerRow],
    include_launcher: bool,
) -> PortraitSlots {
    let mut slots = PortraitSlots::new();
    if !active_players.is_empty() {
        slots.seed_players(active_players, cache);
    }
    let mut fetch_keys: Vec<&str> = Vec::new();
    if chat_open {
        for row in &lib.settings.friends.threads {
            fetch_keys.push(&row.key);
            slots.insert(
                &row.key,
                cache.avatar_for(&row.key),
                cache.name_for(&row.key),
            );
        }
        for peer in &lib.settings.friends.lan_peers {
            fetch_keys.push(&peer.key);
            slots.insert(
                &peer.key,
                cache.avatar_for(&peer.key),
                cache.name_for(&peer.key),
            );
        }
    }
    if let Some(issue) = lib.issue.as_ref() {
        for s in &issue.sessions {
            if let Some(pk) = s.host_pubkey.as_deref() {
                if let Some(av) = s.host_avatar.as_ref() {
                    cache.seed_avatar(pk, av.clone());
                } else {
                    fetch_keys.push(pk);
                }
                let av = s.host_avatar.clone().or_else(|| cache.avatar_for(pk));
                slots.insert(pk, av, None);
            }
        }
    }
    if let Some(acct) = lib.settings.prefs.account() {
        fetch_keys.push(&acct.npub);
        if let Some(hex) = pubkey_hex(&acct.npub) {
            slots.insert(&hex, cache.avatar_for(&acct.npub), None);
        }
    }
    if include_launcher {
        if lib.options && lib.settings_tab == SettingsTab::Profiles {
            for prof in &lib.settings.prefs.profiles {
                fetch_keys.push(&prof.npub);
                if let Some(hex) = pubkey_hex(&prof.npub) {
                    slots.insert(&hex, cache.avatar_for(&prof.npub), None);
                }
            }
        }
        if matches!(lib.view, library::ViewKind::Activity(_)) {
            for item in &lib.activity {
                if let Some(pk) = item.host_pubkey.as_deref() {
                    if let Some(av) = item.host_avatar.as_ref() {
                        cache.seed_avatar(pk, av.clone());
                    } else {
                        fetch_keys.push(pk);
                    }
                    let av = item.host_avatar.clone().or_else(|| cache.avatar_for(pk));
                    slots.insert(pk, av, None);
                }
            }
        }
        if matches!(lib.view, library::ViewKind::Listing(_)) {
            for item in &lib.listing_sessions {
                if let Some(pk) = item.host_pubkey.as_deref() {
                    if let Some(av) = item.host_avatar.as_ref() {
                        cache.seed_avatar(pk, av.clone());
                    } else {
                        fetch_keys.push(pk);
                    }
                    let av = item.host_avatar.clone().or_else(|| cache.avatar_for(pk));
                    slots.insert(pk, av, None);
                }
            }
        }
    }
    if !fetch_keys.is_empty() {
        cache.ensure_pubkeys(fetch_keys);
    }
    slots
}

fn open_web_url(url: &str) -> Result<()> {
    ensure!(
        url.starts_with("https://games.iris.to/"),
        "Unsupported browser link"
    );
    sdl3::url::open_url(url).map_err(|e| anyhow::anyhow!("Could not open browser: {e}"))
}

impl Game {
    fn wants_pointer_lock(&self) -> bool {
        self.capture && self.step_flags & 2 != 0 && !self.wants_text_input()
    }
    fn wants_text_input(&self) -> bool {
        self.step_flags & 64 != 0
    }
    fn has_rendered_frame(&self) -> bool {
        self.frame.flags & 1 != 0
    }

    fn show_floating_update(&self) -> bool {
        let Some(update) = self.available_update.as_ref() else {
            return false;
        };
        self.update_install.is_some() || self.dismissed_update_key != update.release_key
    }

    fn start_update_install(&mut self, library_root: &Path) {
        if self.update_install.is_some() {
            return;
        }
        let Some(link) = self.available_update.as_ref().map(|u| u.link.clone()) else {
            return;
        };
        let control = iris_games::app::LoadControl::new("Updating game…", "Downloading release");
        let worker_control = control.clone();
        let root = library_root.to_path_buf();
        let (tx, rx) = mpsc::channel();
        if std::thread::Builder::new()
            .name("games-apply-update".into())
            .stack_size(8 * 1024 * 1024)
            .spawn(move || {
                let res =
                    iris_games::app::resolve_with_progress(&link, &root, Some(worker_control));
                let _ = tx.send(res);
            })
            .is_ok()
        {
            self.update_install = Some(PendingUpdateInstall { rx, control });
        } else {
            self.ui.toast("Couldn’t load update. Try again.");
        }
    }

    fn from_started(
        started: StartedPlayer,
        sdl: &sdl3::Sdl,
        smoke: bool,
        muted: bool,
    ) -> Result<Self> {
        let sleep_guard =
            (!smoke && started.player.status().is_some()).then(power::SleepGuard::acquire);
        let audio = if muted {
            None
        } else if smoke {
            // Exercise the real callback only when explicitly testing against
            // SDL's silent driver. Never play test sounds on the host device.
            if std::env::var("SDL_AUDIO_DRIVER").as_deref() == Ok("dummy") {
                Some(sound::start(sdl, started.player.mixer.clone())?)
            } else {
                None
            }
        } else {
            None
        };
        let available_update = started.player.game_update();
        Ok(Self {
            id: started.id,
            title: started.title,
            capture: started.capture,
            multiplayer: started.multiplayer,
            player: started.player,
            audio,
            _sleep_guard: sleep_guard,
            start_audio: !muted && !smoke,
            link: started.link,
            mode: started.mode,
            input: Input::default(),
            frame: Frame::default(),
            step_frame: Frame::default(),
            step_flags: 0,
            ui: started.ui,
            observed_at: None,
            last_notice: None,
            last_count: None,
            last: Instant::now(),
            elapsed: 0.,
            fps_start: None,
            fps_frames: 0,
            fps: 0,
            last_voice_state: None,
            available_update,
            dismissed_update_key: String::new(),
            update_install: None,
        })
    }

    fn new(
        launch: Launch,
        saved: &Path,
        join: iris_games::net::JoinOptions,
        sdl: &sdl3::Sdl,
        smoke: bool,
        muted: bool,
    ) -> Result<Self> {
        let started = StartedPlayer {
            id: launch.package.id.clone(),
            title: launch.package.manifest.title.clone(),
            capture: launch.package.manifest.pointer_lock,
            multiplayer: launch.package.manifest.multiplayer,
            mode: launch.mode.clone(),
            ui: overlay::Overlay::new(&launch.package.manifest),
            link: launch.link,
            player: Player::new_with(launch.package, saved, &launch.mode, join)?,
        };
        Self::from_started(started, sdl, smoke, muted)
    }

    fn sample_fps(&mut self, now: Instant) {
        let Some(start) = self.fps_start else {
            self.fps_start = Some(now);
            self.fps_frames = 0;
            return;
        };
        let elapsed = now.saturating_duration_since(start).as_secs_f64();
        if elapsed > 2.5 {
            self.fps_start = Some(now);
            self.fps_frames = 0;
            return;
        }
        self.fps_frames = self.fps_frames.saturating_add(1);
        if elapsed >= 1.0 {
            self.fps = ((f64::from(self.fps_frames)) / elapsed).round() as u32;
            self.fps_start = Some(now);
            self.fps_frames = 0;
        }
    }

    fn invite(&self) -> Option<String> {
        let status = self.player.status()?;
        let invite = status.shareable_invite()?;
        Some(iris_games::address::format_share_invite(&self.link, invite))
    }

    fn apply_step_frame(&mut self) {
        self.step_flags = self.step_frame.flags;
        if self.step_frame.flags & 1 != 0 {
            std::mem::swap(&mut self.frame, &mut self.step_frame);
        }
    }

    fn step(
        &mut self,
        size: (u32, u32),
        dpr: f32,
        locked: bool,
        mouse_sensitivity: f32,
        pad: Option<&sdl3::gamepad::Gamepad>,
        skip_render: bool,
    ) -> Result<()> {
        let now = Instant::now();
        let dt = (now.duration_since(self.last).as_secs_f32() * 1000.).clamp(1., 160.);
        self.last = now;
        self.elapsed += f64::from(dt);
        let scale = if self.capture { mouse_sensitivity } else { 1.0 };
        let mut packet = self.input.packet(
            size,
            dpr,
            (self.elapsed, dt),
            locked,
            self.multiplayer,
            scale,
            pad,
        );
        let mut flags = u32::from_le_bytes(packet[12..16].try_into().unwrap());
        if self.ui.open() {
            flags = if self.multiplayer { 16 } else { 0 };
        }
        if skip_render {
            flags |= iris_games::app::INPUT_SKIP_RENDER;
        }
        packet[12..16].copy_from_slice(&flags.to_le_bytes());
        self.player.step_into(&packet, dt, &mut self.step_frame)?;
        self.apply_step_frame();
        Ok(())
    }
}

fn action(lib: &mut Library, hit: Hit) -> Result<Option<Launch>> {
    match hit {
        Hit::CancelLoad => {
            lib.cancel_load();
            lib.notice.clear();
            return Ok(None);
        }
        Hit::BrandHome => {
            lib.open_store(false, true)?;
            return Ok(None);
        }
        Hit::Explore => {
            lib.open_store(false, false)?;
            return Ok(None);
        }
        Hit::Home => {
            lib.home()?;
            return Ok(None);
        }
        Hit::OpenSessions => {
            lib.open_activity("session", false)?;
            return Ok(None);
        }
        Hit::Live => {
            lib.open_activity("live", false)?;
            return Ok(None);
        }
        Hit::Activity => {
            lib.open_activity("", false)?;
            return Ok(None);
        }
        Hit::Refresh => {
            lib.refresh_current()?;
            return Ok(None);
        }
        Hit::ClearSearch => {
            lib.query.clear();
            lib.selected = 0;
            lib.scroll_y = 0.0;
            return Ok(None);
        }
        Hit::Back => {
            if lib.preview.take().is_some() {
                return Ok(None);
            }
            if lib.invite_prompt.take().is_some() {
                return Ok(None);
            }
            if lib.lobby.take().is_some() {
                lib.draft.clear();
                lib.notice.clear();
                return Ok(None);
            }
            if lib.options {
                lib.options = false;
                lib.profile_page = 0;
                lib.notice.clear();
                return Ok(None);
            }
            if lib.issue.is_some() || lib.invitation().is_some() {
                lib.home()?;
                return Ok(None);
            }
            lib.go_back();
            return Ok(None);
        }
        Hit::Forward => {
            lib.go_forward();
            return Ok(None);
        }
        Hit::Settings | Hit::Account => {
            lib.cancel_load();
            lib.options = !lib.options;
            lib.settings_tab = if hit == Hit::Account {
                SettingsTab::Profiles
            } else {
                SettingsTab::Games
            };
            lib.profile_page = 0;
            lib.notice.clear();
            return Ok(None);
        }
        Hit::Chat => {
            lib.cancel_load();
            if lib.lobby.take().is_none() {
                lib.lobby = Some(iris_games::lobby::Lobby::new(&lib.settings.prefs));
            }
            lib.draft.clear();
            lib.notice.clear();
            return Ok(None);
        }
        Hit::Screenshot(i) => {
            lib.preview = (i < lib.screenshots.len()).then_some(i);
            return Ok(None);
        }
        Hit::ClosePreview => {
            lib.preview = None;
            return Ok(None);
        }
        Hit::OpenListing(i) => {
            lib.open_listing(i);
            return Ok(None);
        }
        Hit::OpenPublisher(i) => {
            if let Some(item) = lib.games.get(i).cloned() {
                lib.open_publisher(&item.path, &item.publisher)?;
            }
            return Ok(None);
        }
        Hit::FeaturedDetails => {
            if let Some((index, _)) = lib.current_featured() {
                lib.open_listing(index);
            }
            return Ok(None);
        }
        Hit::FeaturedPrev => {
            lib.step_featured(-1);
            return Ok(None);
        }
        Hit::FeaturedNext => {
            lib.step_featured(1);
            return Ok(None);
        }
        Hit::FeaturedDot(i) => {
            lib.set_featured(i);
            return Ok(None);
        }
        Hit::LocalInvite(i) => {
            lib.open_local_invite(i);
            return Ok(None);
        }
        Hit::LocalInviteSubmit => return lib.submit_local_invite(),
        Hit::LocalInviteCancel => {
            lib.invite_prompt = None;
            return Ok(None);
        }
        Hit::JoinListingSession(i) => {
            if let Some(url) = lib.listing_sessions.get(i).and_then(|s| s.url.clone()) {
                return lib.open_session_link(&url);
            }
            return Ok(None);
        }
        Hit::OpenActivity(i) => {
            if let Some(item) = lib.activity.get(i).cloned()
                && let Some(url) = item.url
            {
                if item.kind == "session" {
                    return lib.open_session_link(&url);
                }
                lib.resolve(url, false)?;
            }
            return Ok(None);
        }
        _ => {}
    }
    match hit {
        Hit::ChatSubmit => {
            let room = lib.lobby.as_mut().context("Open the store lobby first")?;
            lib.notice.clear();
            if room.connected {
                room.send(&lib.draft)?;
                lib.draft.clear();
            } else if !room.active() {
                room.join()?;
            }
        }
        Hit::Messages
        | Hit::AddGame
        | Hit::Fullscreen
        | Hit::CopyListingLink
        | Hit::OpenPageBrowser
        | Hit::OpenItemBrowser(_)
        | Hit::MiniExpand
        | Hit::MiniMute
        | Hit::MiniClose => {
            unreachable!("window hit handled before menu_event")
        }
        Hit::Tab(tab) => {
            lib.settings_tab = tab;
        }
        Hit::ProfilePage(page) => lib.profile_page = page,
        Hit::SelectProfile(index) => {
            if let Some(profile) = lib.settings.prefs.profiles.get(index) {
                lib.settings.apply(&format!("select:{}", profile.npub))?;
            }
        }
        Hit::Players => lib.settings.apply("show_players")?,
        Hit::Fps => lib.settings.apply("fps")?,
        Hit::SetSensitivity(step) => lib
            .settings
            .apply(&format!("sensitivity:{:.2}", f32::from(step) / 20.))?,
        Hit::ResetSensitivity => lib.settings.apply("sensitivity:1.00")?,
        Hit::PrivacyOption(command) => lib.settings.apply(command)?,
        Hit::Create => {
            lib.settings.apply("create")?;
            lib.profile_page = 0;
        }
        Hit::Switch => {
            let prefs = &lib.settings.prefs;
            let at = prefs
                .profiles
                .iter()
                .position(|p| Some(&p.npub) == prefs.selected.as_ref());
            if let Some(profile) = prefs
                .profiles
                .get(at.map_or(0, |i| (i + 1) % prefs.profiles.len()))
            {
                lib.settings.apply(&format!("select:{}", profile.npub))?;
            }
        }
        Hit::Sound => lib.settings.apply("sound")?,
        Hit::Peers => {
            lib.settings.apply("peers")?;
            if !lib.settings.prefs.disable_peers {
                iris_games::store::bandwidth::set_sharing_paused(false);
            }
        }
        Hit::ToggleSharingPause => {
            let paused = iris_games::store::bandwidth::toggle_sharing_paused();
            lib.notice = if paused {
                "Paused peer sharing.".into()
            } else {
                "Resumed peer sharing.".into()
            };
        }
        Hit::HudChat => lib.settings.apply("hud_chat")?,
        Hit::OverlayHint => lib.settings.apply("overlay_hint")?,
        Hit::VoiceListen => lib.settings.apply("voice_listen")?,
        Hit::AutoMuteOvermuted => lib.settings.apply("auto_mute_overmuted")?,
        Hit::VoiceSpeak => lib.settings.apply("voice_speak")?,
        Hit::VoiceCompressor => lib.settings.apply("voice_compressor")?,
        Hit::MicMode => lib.settings.apply("mic_mode")?,
        Hit::CycleMic | Hit::TestMic => unreachable!("mic handled by window"),
        Hit::SensitivityDown => {
            let next = (lib.settings.prefs.mouse_sensitivity - 0.05).max(0.1);
            lib.settings.apply(&format!("sensitivity:{next:.2}"))?;
        }
        Hit::SensitivityUp => {
            let next = (lib.settings.prefs.mouse_sensitivity + 0.05).min(3.0);
            lib.settings.apply(&format!("sensitivity:{next:.2}"))?;
        }
        Hit::LaunchOnStartup => lib.settings.apply("launch_on_startup")?,
        Hit::StartMinimized => lib.settings.apply("start_minimized")?,
        Hit::AutoCheckUpdates => lib.settings.apply("auto_check_updates")?,
        Hit::AutoInstallUpdates => lib.settings.apply("auto_install_updates")?,
        Hit::UpdateCheck => lib.check_updates_now(false),
        Hit::UpdateAction => lib.update_primary_action(false),
        Hit::UpdateSecondary => lib.update_secondary_action(),
        Hit::UpdateDismiss => lib.dismiss_update_banner(),
        Hit::SignOut => lib.settings.apply("signout")?,
        Hit::Paste => bail!("Use Paste secret key in Settings"),
        Hit::Join => return Ok(lib.join()),
        Hit::IssueHost => return lib.issue_launch("host-open".into()),
        Hit::IssueRetry => {
            if let Some(mode) = lib.issue.as_ref().map(|i| i.mode.clone()) {
                return lib.issue_launch(mode);
            }
        }
        Hit::IssueSolo => return lib.issue_launch("solo".into()),
        Hit::IssueSession(i) => {
            if let Some(token) = lib
                .issue
                .as_ref()
                .and_then(|issue| issue.sessions.get(i))
                .map(|s| s.token.clone())
            {
                return lib.issue_launch(token);
            }
        }
        Hit::FeaturedPlay => {
            if let Some((index, _)) = lib.current_featured() {
                return lib.play(index, "");
            }
        }
        Hit::Play(i) => return lib.play(i, ""),
        Hit::Host(i) => return lib.play(i, "host"),
        Hit::Submit => {
            let query = std::mem::take(&mut lib.query);
            let name = query.trim();
            if name.is_empty() {
                if !lib.games.is_empty() {
                    return lib.play(lib.selected.min(lib.games.len() - 1), "");
                }
                return Ok(None);
            }
            if name.starts_with("#join=") || name.starts_with("#world=") {
                return lib.play(lib.selected, name);
            }
            if !library::is_address(name)
                && let Some(i) = lib
                    .games
                    .iter()
                    .position(|g| g.title.eq_ignore_ascii_case(name))
                    .or_else(|| {
                        let lower = name.to_lowercase();
                        lib.games
                            .iter()
                            .position(|g| g.title.to_lowercase().contains(&lower))
                    })
            {
                return lib.play(i, "");
            }
            lib.resolve(query, false)?;
        }
        _ => {}
    }
    Ok(None)
}

fn is_fullscreen_shortcut(e: &Event) -> bool {
    match e {
        Event::KeyDown {
            scancode: Some(Key::F11),
            repeat: false,
            ..
        } => true,
        Event::KeyDown {
            scancode: Some(Key::Return | Key::KpEnter),
            keymod,
            repeat: false,
            ..
        } => keymod.intersects(Mod::LALTMOD | Mod::RALTMOD),
        _ => false,
    }
}

fn escape_exits_fullscreen(
    e: &Event,
    lib: &Library,
    has_loading: bool,
    is_fullscreen: bool,
) -> bool {
    matches!(
        e,
        Event::KeyDown {
            scancode: Some(Key::Escape),
            repeat: false,
            ..
        }
    ) && is_fullscreen
        && !has_loading
        && lib.query.is_empty()
        && !lib.can_go_back()
        && !lib.options
        && lib.lobby.is_none()
        && lib.issue.is_none()
        && lib.invitation().is_none()
        && lib.invite_prompt.is_none()
}

fn is_nav_back(e: &Event) -> bool {
    matches!(
        e,
        Event::MouseButtonDown {
            mouse_btn: MouseButton::X1,
            ..
        }
    ) || matches!(
        e,
        Event::KeyDown {
            scancode: Some(Key::Left),
            keymod,
            repeat: false,
            ..
        } if keymod.intersects(Mod::LALTMOD | Mod::RALTMOD)
    ) || matches!(
        e,
        Event::KeyDown {
            scancode: Some(Key::LeftBracket),
            keymod,
            repeat: false,
            ..
        } if keymod.intersects(Mod::LGUIMOD | Mod::RGUIMOD)
    )
}

fn is_nav_forward(e: &Event) -> bool {
    matches!(
        e,
        Event::MouseButtonDown {
            mouse_btn: MouseButton::X2,
            ..
        }
    ) || matches!(
        e,
        Event::KeyDown {
            scancode: Some(Key::Right),
            keymod,
            repeat: false,
            ..
        } if keymod.intersects(Mod::LALTMOD | Mod::RALTMOD)
    ) || matches!(
        e,
        Event::KeyDown {
            scancode: Some(Key::RightBracket),
            keymod,
            repeat: false,
            ..
        } if keymod.intersects(Mod::LGUIMOD | Mod::RGUIMOD)
    )
}

fn menu_event(
    lib: &mut Library,
    layout: &Layout,
    pending_start: &mut Option<PendingStart>,
    e: &Event,
    video: &sdl3::VideoSubsystem,
) -> Result<Option<Launch>> {
    if let Some(i) = lib.preview {
        let n = lib.screenshots.len();
        let hit = match e {
            _ if is_nav_back(e) => Hit::ClosePreview,
            Event::KeyDown {
                scancode: Some(Key::Escape),
                ..
            }
            | Event::GamepadButtonDown {
                button: Button::East,
                ..
            } => Hit::ClosePreview,
            Event::KeyDown {
                scancode: Some(Key::Left),
                ..
            }
            | Event::GamepadButtonDown {
                button: Button::DPadLeft,
                ..
            } => Hit::Screenshot((i + n - 1) % n),
            Event::KeyDown {
                scancode: Some(Key::Right),
                ..
            }
            | Event::GamepadButtonDown {
                button: Button::DPadRight,
                ..
            } => Hit::Screenshot((i + 1) % n),
            Event::MouseButtonDown {
                mouse_btn: MouseButton::Left,
                x,
                y,
                ..
            } => layout.hit_at(*x, *y).unwrap_or(Hit::ClosePreview),
            _ => return Ok(None),
        };
        return action(lib, hit);
    }
    if let Some(prompt) = lib.invite_prompt.as_mut() {
        let hit = match e {
            _ if is_nav_back(e) => Some(Hit::LocalInviteCancel),
            Event::KeyDown {
                scancode: Some(Key::Escape),
                repeat: false,
                ..
            } => Some(Hit::LocalInviteCancel),
            Event::KeyDown {
                scancode: Some(Key::Return | Key::KpEnter),
                repeat: false,
                ..
            } => Some(Hit::LocalInviteSubmit),
            Event::KeyDown {
                scancode: Some(Key::Backspace),
                ..
            } => {
                prompt.draft.pop();
                prompt.error = None;
                None
            }
            Event::KeyDown {
                scancode: Some(Key::V),
                keymod,
                repeat: false,
                ..
            } if keymod.intersects(Mod::LCTRLMOD | Mod::RCTRLMOD | Mod::LGUIMOD | Mod::RGUIMOD) => {
                let text = video.clipboard().clipboard_text()?;
                if text.len() <= 1024 {
                    prompt.draft = text.trim().to_owned();
                    prompt.error = None;
                }
                None
            }
            Event::TextInput { text, .. } => {
                if prompt.draft.len() + text.len() <= 1024 {
                    prompt.draft.push_str(text);
                    prompt.error = None;
                }
                None
            }
            Event::MouseButtonDown {
                mouse_btn: MouseButton::Left,
                x,
                y,
                ..
            } => layout.hit(*x, *y, lib),
            _ => None,
        };
        return if let Some(hit) = hit {
            action(lib, hit)
        } else {
            Ok(None)
        };
    }
    if let Some(room) = lib.lobby.as_ref() {
        let hit = match e {
            _ if is_nav_back(e) => Some(Hit::Chat),
            Event::KeyDown {
                scancode: Some(Key::Escape | Key::F6),
                repeat: false,
                ..
            }
            | Event::GamepadButtonDown {
                button: Button::East,
                ..
            } => Some(Hit::Chat),
            Event::KeyDown {
                scancode: Some(Key::Return | Key::KpEnter),
                repeat: false,
                ..
            } => Some(Hit::ChatSubmit),
            Event::KeyDown {
                scancode: Some(Key::Backspace),
                ..
            } => {
                lib.draft.pop();
                None
            }
            Event::TextInput { text, .. } if room.connected => {
                if lib.draft.encode_utf16().count() + text.encode_utf16().count() <= 240 {
                    lib.draft.push_str(text)
                }
                None
            }
            Event::MouseButtonDown {
                mouse_btn: MouseButton::Left,
                x,
                y,
                ..
            } => layout.hit(*x, *y, lib),
            _ => None,
        };
        return if let Some(hit) = hit {
            action(lib, hit)
        } else {
            Ok(None)
        };
    }
    if lib.options {
        let hit = match e {
            _ if is_nav_back(e) => Some(Hit::Settings),
            Event::KeyDown {
                scancode: Some(key),
                repeat: false,
                keymod,
                ..
            } => match key {
                Key::Escape | Key::F4 => Some(Hit::Settings),
                Key::Return | Key::KpEnter if lib.settings_tab == SettingsTab::Profiles => {
                    Some(Hit::Switch)
                }
                Key::D => Some(Hit::Tab(SettingsTab::Privacy)),
                Key::_1 | Key::_2 | Key::_3 | Key::_4 | Key::_5
                    if lib.settings_tab == SettingsTab::Privacy =>
                {
                    [Key::_1, Key::_2, Key::_3, Key::_4, Key::_5]
                        .iter()
                        .position(|v| v == key)
                        .and_then(|i| privacy::ROWS.get(i))
                        .map(|row| Hit::PrivacyOption(row.1))
                }
                Key::Tab => {
                    let tabs = SettingsTab::ALL;
                    let current = tabs
                        .iter()
                        .position(|tab| *tab == lib.settings_tab)
                        .unwrap();
                    let delta = if keymod.intersects(Mod::LSHIFTMOD | Mod::RSHIFTMOD) {
                        tabs.len() - 1
                    } else {
                        1
                    };
                    Some(Hit::Tab(tabs[(current + delta) % tabs.len()]))
                }
                Key::S => Some(Hit::Sound),
                Key::P => Some(Hit::Peers),
                Key::Minus | Key::Left
                    if lib.settings_tab == SettingsTab::Games
                        && !keymod.intersects(
                            Mod::LALTMOD
                                | Mod::RALTMOD
                                | Mod::LCTRLMOD
                                | Mod::RCTRLMOD
                                | Mod::LGUIMOD
                                | Mod::RGUIMOD,
                        ) =>
                {
                    Some(Hit::SensitivityDown)
                }
                Key::Equals | Key::Right
                    if lib.settings_tab == SettingsTab::Games
                        && !keymod.intersects(
                            Mod::LALTMOD
                                | Mod::RALTMOD
                                | Mod::LCTRLMOD
                                | Mod::RCTRLMOD
                                | Mod::LGUIMOD
                                | Mod::RGUIMOD,
                        ) =>
                {
                    Some(Hit::SensitivityUp)
                }
                Key::V
                    if keymod.intersects(
                        Mod::LCTRLMOD | Mod::RCTRLMOD | Mod::LGUIMOD | Mod::RGUIMOD,
                    ) =>
                {
                    Some(Hit::Paste)
                }
                _ => None,
            },
            Event::GamepadButtonDown {
                button: Button::East,
                ..
            } => Some(Hit::Settings),
            Event::MouseButtonDown {
                mouse_btn: MouseButton::Left,
                x,
                y,
                ..
            } => layout.hit(*x, *y, lib),
            _ => None,
        };
        let Some(hit) = hit else { return Ok(None) };
        lib.notice.clear();
        if hit == Hit::Paste {
            let mut secret = zeroize::Zeroizing::new(video.clipboard().clipboard_text()?);
            ensure!(
                secret.len() <= 128 && secret.trim().starts_with("nsec1"),
                "Copy a Nostr secret key starting with nsec1"
            );
            secret.insert_str(0, "import:");
            lib.settings.apply(secret.as_str())?;
            lib.profile_page = 0;
            return Ok(None);
        }
        return action(lib, hit);
    }
    if lib.issue.is_some() {
        let hit = match e {
            _ if is_nav_back(e) => Some(Hit::Home),
            Event::KeyDown {
                scancode: Some(Key::H),
                repeat: false,
                ..
            } => Some(Hit::IssueHost),
            Event::KeyDown {
                scancode: Some(Key::R),
                repeat: false,
                ..
            } => Some(Hit::IssueRetry),
            Event::KeyDown {
                scancode: Some(Key::P),
                repeat: false,
                ..
            } => Some(Hit::IssueSolo),
            Event::KeyDown {
                scancode: Some(Key::_1),
                repeat: false,
                ..
            } => Some(Hit::IssueSession(0)),
            Event::KeyDown {
                scancode: Some(Key::_2),
                repeat: false,
                ..
            } => Some(Hit::IssueSession(1)),
            Event::KeyDown {
                scancode: Some(Key::_3),
                repeat: false,
                ..
            } => Some(Hit::IssueSession(2)),
            Event::KeyDown {
                scancode: Some(Key::Escape),
                ..
            }
            | Event::GamepadButtonDown {
                button: Button::East,
                ..
            } => Some(Hit::Home),
            Event::MouseButtonDown {
                mouse_btn: MouseButton::Left,
                x,
                y,
                ..
            } => layout.hit(*x, *y, lib),
            _ => None,
        };
        return match hit {
            Some(hit) => action(lib, hit),
            None => Ok(None),
        };
    }
    if lib.invitation().is_some() {
        let hit = match e {
            _ if is_nav_back(e) => Some(Hit::Home),
            Event::KeyDown {
                scancode: Some(Key::J),
                repeat: false,
                ..
            }
            | Event::GamepadButtonDown {
                button: Button::South,
                ..
            } => Some(Hit::Join),
            Event::KeyDown {
                scancode: Some(Key::Escape),
                ..
            }
            | Event::GamepadButtonDown {
                button: Button::East,
                ..
            } => Some(Hit::Home),
            Event::MouseButtonDown {
                mouse_btn: MouseButton::Left,
                x,
                y,
                ..
            } => layout.hit(*x, *y, lib),
            _ => None,
        };
        return match hit {
            Some(hit) => action(lib, hit),
            None => Ok(None),
        };
    }
    let hit = match e {
        Event::KeyDown {
            scancode: Some(Key::F4),
            repeat: false,
            ..
        } => Some(Hit::Settings),
        Event::KeyDown {
            scancode: Some(Key::F6),
            repeat: false,
            ..
        } => Some(Hit::Chat),
        Event::TextInput { text, .. } => {
            if lib.query.len() + text.len() <= 1024 {
                lib.query.push_str(text)
            }
            lib.notice.clear();
            None
        }
        Event::KeyDown {
            scancode: Some(Key::V),
            keymod,
            repeat: false,
            ..
        } if keymod.intersects(Mod::LCTRLMOD | Mod::RCTRLMOD | Mod::LGUIMOD | Mod::RGUIMOD) => {
            let text = video.clipboard().clipboard_text()?;
            ensure!(
                !text.trim().starts_with("nsec1"),
                "Use Settings to sign in with a key"
            );
            ensure!(text.len() <= 1024, "That link is too long");
            lib.query = text.trim().to_owned();
            None
        }
        Event::KeyDown {
            scancode: Some(Key::Backspace),
            ..
        } => {
            lib.query.pop();
            None
        }
        Event::KeyDown {
            scancode: Some(Key::Up),
            ..
        }
        | Event::GamepadButtonDown {
            button: Button::DPadUp,
            ..
        } => {
            lib.select(-1);
            None
        }
        Event::KeyDown {
            scancode: Some(Key::Down),
            ..
        }
        | Event::GamepadButtonDown {
            button: Button::DPadDown,
            ..
        } => {
            lib.select(1);
            None
        }
        _ if is_nav_back(e) => Some(Hit::Back),
        _ if is_nav_forward(e) => Some(Hit::Forward),
        Event::KeyDown {
            scancode: Some(Key::Escape),
            ..
        }
        | Event::GamepadButtonDown {
            button: Button::East,
            ..
        } => Some(if layout.loading() {
            Hit::CancelLoad
        } else if !lib.query.is_empty() {
            Hit::ClearSearch
        } else if lib.can_go_back() {
            Hit::Back
        } else {
            Hit::Home
        }),
        Event::KeyDown {
            scancode: Some(Key::Return | Key::KpEnter),
            repeat: false,
            ..
        }
        | Event::GamepadButtonDown {
            button: Button::South,
            ..
        } => Some(Hit::Submit),
        Event::KeyDown {
            scancode: Some(Key::F2),
            repeat: false,
            ..
        }
        | Event::GamepadButtonDown {
            button: Button::West,
            ..
        } => Some(Hit::Host(lib.selected)),
        Event::GamepadButtonDown {
            button: Button::North,
            ..
        } => Some(Hit::Explore),
        Event::MouseWheel { y, .. } if *y != 0. => {
            lib.scroll_by(-y * 48.0, layout.max_scroll);
            None
        }
        Event::MouseButtonDown {
            mouse_btn: MouseButton::Left,
            x,
            y,
            ..
        } => layout.hit(*x, *y, lib),
        Event::DropFile { filename, .. } => return lib.import(Path::new(filename)),
        _ => None,
    };
    if let Some(hit) = hit {
        if layout.loading() {
            match hit {
                Hit::Host(_) => return Ok(None),
                Hit::Submit if lib.query.is_empty() => return Ok(None),
                Hit::BrandHome
                | Hit::Explore
                | Hit::Home
                | Hit::OpenSessions
                | Hit::Live
                | Hit::Activity
                | Hit::Back
                | Hit::Forward
                | Hit::Settings
                | Hit::Account
                | Hit::Chat
                | Hit::CancelLoad
                | Hit::Submit
                | Hit::Refresh => *pending_start = None,
                _ => {}
            }
        }
        action(lib, hit)
    } else {
        Ok(None)
    }
}

// Scheme handlers must never enter the filesystem import branch, even if a
// platform forwards a malformed URL, local path, UNC path or option.
fn scheme(value: &str) -> Result<()> {
    ensure!(
        value
            .strip_prefix("iris-games://open/")
            .is_some_and(|s| !s.starts_with('/'))
            && !value.contains(['"', '\'', '\0'])
            && value.trim() == value,
        "Expected an Iris Games app link"
    );
    let address = iris_games::address::Address::parse(value)?;
    ensure!(
        address.author.is_some() || address.pin.is_some(),
        "Empty app link"
    );
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
struct Args {
    smoke: bool,
    smoke_mode: String,
    smoke_wait_peer: bool,
    minimized: bool,
    url: bool,
    argument: Option<std::ffi::OsString>,
}

fn parse_args<I>(args: I) -> Result<Args>
where
    I: IntoIterator<Item = std::ffi::OsString>,
{
    let mut args = args.into_iter().peekable();
    let smoke = args.next_if(|s| s == "--smoke").is_some();
    let mut smoke_mode = String::new();
    let mut smoke_wait_peer = false;
    if smoke {
        if args.next_if(|s| s == "--host").is_some() {
            smoke_mode = "host".into();
            smoke_wait_peer = args.next_if(|s| s == "--wait-peer").is_some();
        } else if args.next_if(|s| s == "--join").is_some() {
            let invite = args
                .next()
                .and_then(|s| s.into_string().ok())
                .context("Missing multiplayer invite after --join")?;
            ensure!(
                invite.starts_with("#join=") || invite.starts_with("#world="),
                "Expected a #join= or #world= invite after --join"
            );
            smoke_mode = invite;
        }
    }
    let minimized = !smoke
        && args
            .next_if(|s| {
                s.to_str()
                    .is_some_and(iris_games::startup::is_minimized_arg)
            })
            .is_some();
    let url = !smoke && !minimized && args.next_if(|s| s == "--url").is_some();
    let argument = args.next();
    if minimized {
        ensure!(
            argument.is_none(),
            "Unexpected argument with minimized startup flag"
        );
    }
    // Haps on Windows passes a single URI. The standalone handler uses --url %u,
    // which expands to no argument when launched from an application menu.
    let url = url
        || argument
            .as_deref()
            .and_then(|a| a.to_str())
            .is_some_and(|s| {
                s.get(..11)
                    .is_some_and(|prefix| prefix.eq_ignore_ascii_case("iris-games:"))
            });
    if url && let Some(arg) = argument.as_deref() {
        let arg = arg.to_str().context("Expected an Iris Games app link")?;
        scheme(arg)?;
    }
    ensure!(args.next().is_none(), "Expected one game folder or link");
    if !smoke_mode.is_empty() {
        ensure!(
            argument.is_some(),
            "Smoke multiplayer mode requires a local game folder"
        );
    }
    Ok(Args {
        smoke,
        smoke_mode,
        smoke_wait_peer,
        minimized,
        url,
        argument,
    })
}

fn main() -> Result<()> {
    let Args {
        smoke,
        smoke_mode,
        smoke_wait_peer,
        minimized,
        url,
        argument,
    } = parse_args(std::env::args_os().skip(1))?;

    let _ = sdl3::set_app_metadata(
        Some("Iris Games"),
        Some(env!("CARGO_PKG_VERSION")),
        Some("to.iris.games"),
    );
    let sdl = sdl3::init()?;
    let video = sdl.video()?;
    let mut builder = video.window("Iris Games", 1024, 680);
    builder.position_centered().resizable().high_pixel_density();
    if smoke {
        builder.hidden();
    } else if minimized {
        builder.minimized();
    }
    let mut window = builder.build()?;
    window.set_minimum_size(680, 460)?;
    if let Ok((iw, ih, mut rgba)) =
        iris_games::covers::decode_png_rgba(include_bytes!("../../../public/icon-192.png"))
        && let Ok(icon_surface) = sdl3::surface::Surface::from_data(
            &mut rgba,
            iw,
            ih,
            iw * 4,
            sdl3::pixels::PixelFormat::RGBA32,
        )
    {
        window.set_icon(&icon_surface);
    }
    let instance = wgpu::Instance::default();
    // SAFETY: SDL owns both raw handles until window drops. The only surface
    // stays in renderer, declared after window and dropped before it.
    let surface = unsafe {
        instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::from_window(&window)?)?
    };
    let bytes = font()?;
    let mut renderer = Renderer::new(surface, &instance, &bytes)?;
    if let Ok((bw, bh, rgba)) = iris_games::covers::decode_png_rgba(include_bytes!("brand.png")) {
        renderer.set_brand_texture(bw, bh, &rgba);
    }
    icons::upload(&mut renderer)?;
    if smoke {
        renderer.set_vsync(false);
    }
    let font = fontdue::Font::from_bytes(bytes, Default::default()).map_err(anyhow::Error::msg)?;
    let test_dir = if smoke {
        Some(tempfile::tempdir()?)
    } else {
        None
    };
    let root = match test_dir.as_ref() {
        Some(dir) => dir.path().to_owned(),
        None => sdl3::filesystem::get_pref_path("Iris", "Games")?,
    };
    renderer.set_cache_dir(root.join("cache").join("pipeline"));
    let mut presenter = presenter::Presenter::new(renderer)?;
    let mut lib = Library::new(root.join("library"), smoke)?;
    let saves = root.join("saves");
    let had_arg = argument.is_some();
    let mut launch = if let Some(arg) = argument {
        let path = Path::new(&arg);
        let uri = arg.to_str().is_some_and(|s| s.contains("://"));
        if !url && !uri && path.is_dir() {
            lib.import(path)?
        } else {
            ensure!(!smoke, "Smoke mode accepts only a local game folder");
            lib.resolve(
                arg.into_string()
                    .map_err(|_| anyhow::anyhow!("Invalid Games link"))?,
                false,
            )?;
            None
        }
    } else {
        None
    };
    if !smoke && launch.is_none() && !lib.busy() {
        let saved_dir = lib.settings.prefs.saves(&saves);
        if let Some(id) = iris_games::net::host_session::take_autostart_matching(
            &saved_dir,
            iris_games::net::host_session::now_ms(),
            |id| lib.has_installed(id),
            || lib.settings.signing_keys().ok().flatten().is_some(),
        ) && let Ok(next) = lib.relaunch_installed(&id, String::new())
        {
            launch = Some(next);
        }
    }
    if !smoke && !had_arg && launch.is_none() && !lib.busy() {
        let _ = lib.open_store(false, false);
    }
    let mut events = sdl.event_pump()?;
    let pads = sdl.gamepad().ok();
    let first_pad = || {
        let pads = pads.as_ref()?;
        pads.gamepads()
            .ok()?
            .into_iter()
            .find_map(|id| pads.open(id).ok())
    };
    let mut pad = first_pad();
    let mut focused = !minimized;
    let mut visible = !minimized;
    let mut surface_occluded = false;
    let mut last_size = (1024, 680);
    let mut last_dpr = 1.0_f32;
    let mut game: Option<Game> = None;
    let mut pending_start: Option<PendingStart> = None;
    let mut folder_rx: Option<Receiver<PathBuf>> = None;
    let mut profile_image_rx: Option<Receiver<PathBuf>> = None;
    let mut cover_cache = CoverCache::default();
    let avatars_cache = ProfileCache::with_blocks_root(smoke, Some(lib.settings.app_data_root()));
    let mut avatar_revision = avatars_cache.revision();
    let mut hover_pos: Option<(f32, f32)> = None;
    let mut hover_hit: Option<Hit> = None;
    let hand_cursor = Cursor::from_system(SystemCursor::Hand).ok();
    let arrow_cursor = Cursor::from_system(SystemCursor::Arrow).ok();
    let mut cursor_is_hand = false;
    let mut docked = false;
    let mut last_update_poll = Instant::now() - Duration::from_secs(10);
    let mut last_update_prefs = (
        lib.settings.prefs.auto_check_updates,
        lib.settings.prefs.auto_install_updates,
    );
    let mut redraw = true;
    let mut next_frame: Option<Instant> = None;
    let mut smoke_frames = 0;
    let mut smoke_time = Duration::ZERO;
    let mut smoke_step_time = Duration::ZERO;
    let mut smoke_render_time = Duration::ZERO;
    let smoke_started = Instant::now();
    let mut smoke_announced = false;
    let mut smoke_budget_checked = false;
    let text = video.text_input();
    if !smoke {
        text.start(&window)
    }
    let mouse = sdl.mouse();
    let mut panel = notices::Panel::default();
    let mut message_sender = None::<String>;
    let mut chat = chat::Chat::default();
    let mut voice = voice::VoiceEngine::new();
    let cycle_mic =
        |sdl: &sdl3::Sdl, lib: &mut Library, voice: &mut voice::VoiceEngine| -> Result<()> {
            let mut choices = vec![String::new()];
            choices.extend(voice::list_mic_devices(sdl));
            let idx = choices
                .iter()
                .position(|d| d == &lib.settings.prefs.mic_device_id)
                .map_or(0, |i| (i + 1) % choices.len());
            let next = choices[idx].clone();
            lib.settings.apply(&format!("mic_device:{next}"))?;
            voice.update_test_device(sdl, &lib.settings.prefs.mic_device_id);
            Ok(())
        };
    'main: loop {
        if let Some(game) = &mut game {
            redraw |= game.ui.expire_toast();
        }
        if voice.is_testing() {
            if !lib.options || lib.settings_tab != SettingsTab::Voice || (game.is_some() && !docked)
            {
                voice.stop_test();
            } else {
                redraw = true;
            }
        }
        panel.sync(&window, &events, &font, game.as_ref(), focused && visible);
        let poll_social = lib.settings.friends.active_transport()
            || chat.opened()
            || panel.pending()
            || avatars_cache.pending();
        let watch_game_updating = game.as_ref().is_some_and(|g| g.update_install.is_some());
        let watch_active =
            lib.has_listing_watch() || game.as_ref().is_some_and(|g| !g.link.is_empty());
        // Block while idle. Catalog work happens off the window thread.
        let fullscreen_game = game.is_some() && !docked;
        let render_visible = visible && !surface_occluded;
        let first =
            if !fullscreen_game && launch.is_none() && (!redraw || (!render_visible && !smoke)) {
                if let Some(active) = game.as_ref().filter(|g| g.player.status().is_some()) {
                    let wait = background_wait_ms(active.last.elapsed());
                    if wait > 0 {
                        events.wait_event_timeout_ms(wait)
                    } else {
                        None
                    }
                } else if lib.busy() || pending_start.is_some() {
                    events.wait_event_timeout_ms(33)
                } else if voice.is_testing() {
                    events.wait_event_timeout_ms(50)
                } else if lib.issue.as_ref().is_some_and(|i| i.loading)
                    || lib.listing_sessions_loading
                    || lib.gallery_loading()
                    || lib.background_refreshing()
                    || folder_rx.is_some()
                    || watch_game_updating
                {
                    events.wait_event_timeout_ms(80)
                } else if poll_social || lib.lobby.as_ref().is_some_and(|room| room.active()) {
                    events.wait_event_timeout_ms(160)
                } else if watch_active {
                    events.wait_event_timeout_ms(400)
                } else {
                    Some(events.wait_event())
                }
            } else if !smoke
                && fullscreen_game
                && let Some(active) = game.as_ref()
                && (!focused
                    || !visible
                    || (active.ui.open() && !redraw && active.player.status().is_none()))
            {
                if active.player.status().is_none() {
                    if lib.issue.as_ref().is_some_and(|i| i.loading)
                        || poll_social
                        || active.ui.timeout().is_some()
                        || !active.link.is_empty()
                    {
                        let base = if active.update_install.is_some() {
                            80
                        } else if poll_social || lib.issue.as_ref().is_some_and(|i| i.loading) {
                            160
                        } else {
                            400
                        };
                        let wait = active
                            .ui
                            .timeout()
                            .map_or(base, |d| (d.as_millis().clamp(1, u128::from(base))) as u32);
                        events.wait_event_timeout_ms(wait)
                    } else {
                        Some(events.wait_event())
                    }
                } else {
                    let wait = background_wait_ms(active.last.elapsed());
                    if wait > 0 {
                        events.wait_event_timeout_ms(wait)
                    } else {
                        None
                    }
                }
            } else {
                None
            };
        let mut leave = false;
        let mut dock_game = false;
        for e in first.into_iter().chain(events.poll_iter().take(256)) {
            if e.get_window_id()
                .is_some_and(|id| id != 0 && id != window.id())
            {
                if let Some(action) = panel.event(&e) {
                    if action == notices::Action::Unpin {
                        if let Some(g) = &mut game {
                            g.ui.pinned = false;
                        }
                        continue;
                    }
                    if window.is_minimized() {
                        window.restore();
                    }
                    window.raise();
                    if action == notices::Action::ReturnToGame {
                        if docked && game.is_some() {
                            docked = false;
                            lib.pause_listing_watch();
                            text.stop(&window);
                            redraw = true;
                        }
                        continue;
                    }
                    if let Some(g) = &mut game {
                        if docked {
                            docked = false;
                            text.stop(&window);
                        }
                        g.overlay(if action == notices::Action::Multiplayer {
                            Page::Multiplayer
                        } else {
                            Page::Menu
                        });
                        mouse.set_relative_mouse_mode(&window, false);
                    }
                    if action == notices::Action::OpenChat {
                        chat.conversation(&mut lib, message_sender.take());
                        text.start(&window);
                    } else if chat.opened() {
                        chat.close();
                        lib.settings.friends.focus(None);
                        text.stop(&window);
                    }
                    redraw = true;
                }
                continue;
            }
            match e {
                Event::Quit { .. }
                | Event::Window {
                    win_event: WindowEvent::CloseRequested,
                    ..
                } => break 'main,
                Event::Window {
                    win_event: WindowEvent::FocusLost,
                    ..
                } => {
                    focused = false;
                    voice.set_ptt_held(false);
                    lib.settings.friends.focus(None);
                    mouse.set_relative_mouse_mode(&window, false);
                    if let Some(g) = &mut game {
                        g.input = Input::default();
                    }
                    redraw = true;
                }
                Event::Window {
                    win_event: WindowEvent::FocusGained,
                    ..
                } => {
                    focused = true;
                    visible = true;
                    surface_occluded = false;
                    if focused && chat.opened() {
                        chat.focus(&mut lib);
                    }
                    redraw = true;
                }
                Event::Window {
                    win_event: WindowEvent::Minimized | WindowEvent::Hidden | WindowEvent::Occluded,
                    ..
                } => {
                    visible = false;
                    surface_occluded = false;
                    voice.set_ptt_held(false);
                    lib.settings.friends.focus(None);
                    mouse.set_relative_mouse_mode(&window, false);
                    if let Some(g) = &mut game {
                        g.input = Input::default();
                    }
                }
                Event::Window {
                    win_event:
                        WindowEvent::Shown
                        | WindowEvent::Exposed
                        | WindowEvent::Restored
                        | WindowEvent::Maximized,
                    ..
                } => {
                    visible = true;
                    surface_occluded = false;
                    if focused && chat.opened() {
                        chat.focus(&mut lib);
                    }
                    redraw = true;
                }
                Event::Window {
                    win_event:
                        WindowEvent::MouseEnter
                        | WindowEvent::Resized(..)
                        | WindowEvent::PixelSizeChanged(..)
                        | WindowEvent::EnterFullscreen
                        | WindowEvent::LeaveFullscreen,
                    ..
                } => {
                    surface_occluded = false;
                    redraw = true;
                }
                Event::GamepadAdded { .. } | Event::GamepadRemoved { .. } => pad = first_pad(),
                Event::Window { .. } => redraw = true,
                _ if is_fullscreen_shortcut(&e) => {
                    window.set_fullscreen(window.fullscreen_state() == FullscreenType::Off)?;
                    redraw = true;
                }
                Event::KeyDown {
                    scancode: Some(Key::Tab),
                    keymod,
                    repeat: false,
                    ..
                } if chat.opened()
                    && game.is_some()
                    && !docked
                    && keymod.intersects(Mod::LSHIFTMOD | Mod::RSHIFTMOD) =>
                {
                    chat.close();
                    lib.settings.friends.focus(None);
                    text.stop(&window);
                    if let Some(g) = &mut game {
                        g.overlay(Page::Hidden);
                    }
                    redraw = true;
                }
                _ if chat.opened() => {
                    if focused && visible {
                        chat.event(&mut lib, &e, window.size(), &video);
                        if !chat.opened() {
                            lib.settings.friends.focus(None);
                            if game.is_some() && !docked {
                                text.stop(&window);
                            }
                        }
                        redraw = true;
                    }
                }
                Event::KeyDown {
                    scancode: Some(Key::F7),
                    repeat: false,
                    ..
                } if focused && visible && !lib.options && lib.lobby.is_none() => {
                    voice.set_ptt_held(false);
                    if !docked
                        && let Some(g) = game.as_mut()
                    {
                        g.overlay(Page::Menu);
                        mouse.set_relative_mouse_mode(&window, false);
                        text.start(&window);
                    }
                    chat.open();
                    redraw = true;
                }
                _ if game.is_some() && !docked && focused && visible => {
                    let g = game.as_mut().unwrap();
                    let in_session = g.player.status().is_some();
                    if let Event::KeyUp {
                        scancode: Some(Key::V),
                        ..
                    } = e
                    {
                        voice.set_ptt_held(false);
                    }
                    if !g.ui.open() {
                        if let Event::KeyDown {
                            scancode: Some(Key::V),
                            keymod,
                            repeat: false,
                            ..
                        } = e
                            && in_session
                            && !g.wants_text_input()
                            && (voice.is_capturing() || lib.settings.prefs.voice_speak)
                            && lib.settings.prefs.mic_mode != "open"
                            && !keymod.intersects(
                                Mod::LCTRLMOD
                                    | Mod::RCTRLMOD
                                    | Mod::LALTMOD
                                    | Mod::RALTMOD
                                    | Mod::LGUIMOD
                                    | Mod::RGUIMOD,
                            )
                        {
                            voice.activate_mic();
                            voice.set_ptt_held(true);
                            redraw = true;
                            continue;
                        }
                        if let Event::KeyDown {
                            scancode: Some(Key::T),
                            keymod,
                            repeat: false,
                            ..
                        } = e
                            && in_session
                            && !g.wants_text_input()
                            && (!g.capture || g.wants_pointer_lock())
                            && !keymod.intersects(
                                Mod::LSHIFTMOD
                                    | Mod::RSHIFTMOD
                                    | Mod::LCTRLMOD
                                    | Mod::RCTRLMOD
                                    | Mod::LALTMOD
                                    | Mod::RALTMOD
                                    | Mod::LGUIMOD
                                    | Mod::RGUIMOD,
                            )
                        {
                            voice.set_ptt_held(false);
                            g.overlay(Page::Chat);
                            mouse.set_relative_mouse_mode(&window, false);
                            text.start(&window);
                            redraw = true;
                            continue;
                        }
                        if let Event::MouseButtonDown {
                            mouse_btn: MouseButton::Left,
                            x,
                            y,
                            ..
                        } = e
                            && !mouse.relative_mouse_mode(&window)
                            && let Some(hud_action) = g.ui.hud_hit(x, y)
                        {
                            match hud_action {
                                Action::ToggleMutePeer(peer_id) => {
                                    if g.ui.toggle_mute_peer(
                                        peer_id,
                                        lib.settings.prefs.auto_mute_overmuted,
                                    ) {
                                        voice.drop_peer(peer_id);
                                    }
                                }
                                Action::KickPeer(peer_id) => {
                                    voice.drop_peer(peer_id);
                                    match g.player.kick_peer(peer_id) {
                                        Ok(()) => g.ui.toast("Player disconnected."),
                                        Err(err) => g.ui.toast(err.to_string()),
                                    }
                                }
                                Action::VoiceSpeak => {
                                    let turning_on = !lib.settings.prefs.voice_speak;
                                    if let Err(err) = lib.settings.apply("voice_speak") {
                                        g.ui.toast(err.to_string());
                                    } else if turning_on {
                                        voice.activate_mic();
                                    }
                                }
                                Action::ClickToPlay => {
                                    if g.wants_pointer_lock() {
                                        mouse.set_relative_mouse_mode(&window, true);
                                    }
                                }
                                Action::WaitSlow => {
                                    g.ui.snooze_slow();
                                }
                                Action::ApplyUpdate => {
                                    g.start_update_install(lib.library_root());
                                }
                                Action::DismissUpdate => {
                                    if let Some(update) = g.available_update.as_ref()
                                        && g.update_install.is_none()
                                    {
                                        g.dismissed_update_key = update.release_key.clone();
                                    }
                                }
                                Action::Quit => {
                                    g.player.cancel();
                                    leave = true;
                                }
                                Action::ToggleSharingPause => {
                                    let paused =
                                        iris_games::store::bandwidth::toggle_sharing_paused();
                                    g.ui.toast(if paused {
                                        "Paused peer sharing."
                                    } else {
                                        "Resumed peer sharing."
                                    });
                                }
                                Action::Page(page) => {
                                    voice.set_ptt_held(false);
                                    if page == Page::Profile {
                                        g.ui.sync_profile_draft(&lib.settings.prefs, false);
                                    }
                                    g.overlay(page);
                                    mouse.set_relative_mouse_mode(&window, false);
                                    if matches!(page, Page::Chat | Page::Profile) {
                                        text.start(&window);
                                    }
                                }
                                _ => {}
                            }
                            redraw = true;
                            if leave {
                                break;
                            }
                            continue;
                        }
                    }
                    let command = match &e {
                        Event::KeyDown {
                            scancode: Some(Key::F1),
                            repeat: false,
                            ..
                        } => Some(g.ui.controls_key()),
                        Event::KeyDown {
                            scancode: Some(Key::F2),
                            repeat: false,
                            ..
                        } if g.multiplayer => Some(Action::Page(Page::Multiplayer)),
                        Event::KeyDown {
                            scancode: Some(Key::F3),
                            repeat: false,
                            ..
                        } => Some(Action::Copy),
                        Event::KeyDown {
                            scancode: Some(Key::Tab),
                            keymod,
                            repeat: false,
                            ..
                        } if keymod.intersects(Mod::LSHIFTMOD | Mod::RSHIFTMOD) => {
                            Some(if g.ui.open() {
                                Action::Resume
                            } else {
                                Action::Page(Page::Menu)
                            })
                        }
                        Event::GamepadButtonDown {
                            button: Button::Start,
                            ..
                        } => Some(if g.ui.open() {
                            Action::Resume
                        } else {
                            Action::Page(Page::Menu)
                        }),
                        _ if g.ui.open() => g.ui.event(&e),
                        _ => None,
                    };
                    if let Some(action) = command {
                        if matches!(action, Action::Page(_)) && !g.ui.open() {
                            g.overlay(Page::Menu);
                        }
                        match action {
                            Action::Library => dock_game = true,
                            Action::Quit => leave = true,
                            Action::Messages => {
                                chat.open();
                                text.start(&window);
                            }
                            Action::Fullscreen => window
                                .set_fullscreen(window.fullscreen_state() == FullscreenType::Off)?,
                            Action::ProfileChooseImage => {
                                let (tx, rx) = mpsc::channel();
                                let filters = [sdl3::dialog::DialogFileFilter {
                                    name: "Images",
                                    pattern: "png;jpg;jpeg;webp;gif;avif",
                                }];
                                match sdl3::dialog::show_open_file_dialog(
                                    &filters,
                                    None::<PathBuf>,
                                    false,
                                    &window,
                                    Box::new(move |res, _| {
                                        if let Ok(paths) = res
                                            && let Some(first) = paths.into_iter().next()
                                        {
                                            let _ = tx.send(first);
                                        }
                                    }),
                                ) {
                                    Ok(()) => profile_image_rx = Some(rx),
                                    Err(err) => g.ui.toast(format!("Could not open picker: {err}")),
                                }
                            }
                            Action::CycleMic => {
                                if let Err(err) = cycle_mic(&sdl, &mut lib, &mut voice) {
                                    g.ui.toast(err.to_string());
                                }
                            }
                            Action::ToggleMutePeer(peer_id) => {
                                if g.ui.toggle_mute_peer(
                                    peer_id,
                                    lib.settings.prefs.auto_mute_overmuted,
                                ) {
                                    voice.drop_peer(peer_id);
                                }
                            }
                            Action::KickPeer(peer_id) => {
                                voice.drop_peer(peer_id);
                                match g.player.kick_peer(peer_id) {
                                    Ok(()) => g.ui.toast("Player disconnected."),
                                    Err(err) => g.ui.toast(err.to_string()),
                                }
                            }
                            Action::VoiceSpeak => {
                                let turning_on = !lib.settings.prefs.voice_speak;
                                if let Err(err) = lib.settings.apply("voice_speak") {
                                    g.ui.toast(err.to_string());
                                } else if turning_on {
                                    voice.activate_mic();
                                }
                            }
                            Action::ClickToPlay => {
                                if g.wants_pointer_lock() {
                                    mouse.set_relative_mouse_mode(&window, true);
                                }
                            }
                            Action::ApplyUpdate => {
                                g.start_update_install(lib.library_root());
                            }
                            Action::DismissUpdate => {
                                if let Some(update) = g.available_update.as_ref()
                                    && g.update_install.is_none()
                                {
                                    g.dismissed_update_key = update.release_key.clone();
                                }
                            }
                            _ => match g.perform(action, &mut lib, &video) {
                                Ok(Some(next)) => {
                                    launch = Some(next);
                                    leave = true;
                                }
                                Ok(None) => {}
                                Err(err) => g.ui.toast(err.to_string()),
                            },
                        }
                        if g.ui.open() {
                            voice.set_ptt_held(false);
                            mouse.set_relative_mouse_mode(&window, false);
                            if matches!(g.ui.page, Page::Chat | Page::Profile) {
                                text.start(&window);
                            } else if !chat.opened() {
                                text.stop(&window);
                            }
                        } else {
                            lib.issue = None;
                            if !chat.opened() {
                                text.stop(&window);
                            }
                        }
                        redraw = true;
                        if leave || dock_game {
                            break;
                        }
                        continue;
                    }
                    if g.ui.open() {
                        redraw = true;
                        continue;
                    }
                    if matches!(
                        e,
                        Event::KeyDown {
                            scancode: Some(Key::F8),
                            repeat: false,
                            ..
                        }
                    ) {
                        presenter.renderer().toggle_studio();
                        continue;
                    }
                    if matches!(
                        e,
                        Event::KeyDown {
                            scancode: Some(Key::Escape),
                            ..
                        }
                    ) {
                        mouse.set_relative_mouse_mode(&window, false);
                    }
                    if g.wants_text_input()
                        && let Event::KeyDown {
                            scancode: Some(Key::V),
                            keymod,
                            repeat: false,
                            ..
                        } = e
                        && keymod
                            .intersects(Mod::LCTRLMOD | Mod::RCTRLMOD | Mod::LGUIMOD | Mod::RGUIMOD)
                    {
                        if let Ok(text) = video.clipboard().clipboard_text() {
                            let clean: String =
                                text.chars().filter(|c| !c.is_control()).take(512).collect();
                            if !clean.is_empty() {
                                g.input.push_text(&clean);
                            }
                        }
                        continue;
                    }
                    let capture_on_click = matches!(e, Event::MouseButtonDown { .. })
                        && g.wants_pointer_lock()
                        && !mouse.relative_mouse_mode(&window);
                    if g.input.event(&e, capture_on_click, g.wants_text_input()) {
                        mouse.set_relative_mouse_mode(&window, true);
                    }
                }
                Event::MouseMotion { x, y, .. }
                    if (game.is_none() || docked) && !chat.opened() && focused =>
                {
                    hover_pos = Some((x, y));
                    let has_loading = lib.busy() || pending_start.is_some();
                    let is_fullscreen = window.fullscreen_state() != FullscreenType::Off;
                    let layout = Layout::with_state(
                        window.size(),
                        &lib,
                        has_loading,
                        docked && game.is_some(),
                        is_fullscreen,
                    );
                    let next_hover = layout.hit_at(x, y);
                    if next_hover != hover_hit {
                        hover_hit = next_hover;
                        redraw = true;
                    }
                    let want_hand = next_hover.is_some();
                    if want_hand != cursor_is_hand {
                        cursor_is_hand = want_hand;
                        if want_hand {
                            if let Some(c) = hand_cursor.as_ref() {
                                c.set();
                            }
                        } else if let Some(c) = arrow_cursor.as_ref() {
                            c.set();
                        }
                    }
                }
                Event::MouseMotion { .. } | Event::GamepadAxisMotion { .. } => {}
                _ if (game.is_none() || docked) && launch.is_none() && focused => {
                    redraw = true;
                    let has_loading = lib.busy() || pending_start.is_some();
                    let has_mini = docked && game.is_some();
                    let is_fullscreen = window.fullscreen_state() != FullscreenType::Off;
                    let layout = Layout::with_state(
                        window.size(),
                        &lib,
                        has_loading,
                        has_mini,
                        is_fullscreen,
                    );
                    if escape_exits_fullscreen(&e, &lib, has_loading, is_fullscreen) {
                        window.set_fullscreen(false)?;
                        continue;
                    }
                    if let Event::KeyDown {
                        scancode: Some(Key::Return | Key::KpEnter),
                        repeat: false,
                        ..
                    } = e
                        && lib.invite_prompt.is_none()
                        && lib.lobby.is_none()
                        && !lib.options
                        && let Some(watch_url) = library::is_watch_url(&lib.query)
                    {
                        lib.query.clear();
                        if let Err(err) = open_web_url(&watch_url) {
                            lib.notice = err.to_string();
                        }
                        continue;
                    }
                    if let Event::MouseButtonDown {
                        mouse_btn: MouseButton::Left,
                        x,
                        y,
                        ..
                    } = e
                    {
                        match layout.hit_at(x, y) {
                            Some(Hit::Messages) => {
                                chat.open();
                                continue;
                            }
                            Some(Hit::Fullscreen) => {
                                window.set_fullscreen(
                                    window.fullscreen_state() == FullscreenType::Off,
                                )?;
                                continue;
                            }
                            Some(Hit::AddGame) => {
                                if folder_rx.is_none() {
                                    let (tx, rx) = mpsc::channel();
                                    folder_rx = Some(rx);
                                    sdl3::dialog::show_open_folder_dialog(
                                        None::<PathBuf>,
                                        false,
                                        Some(&window),
                                        Box::new(move |result, _| {
                                            if let Ok(mut paths) = result
                                                && let Some(path) = paths.drain(..).next()
                                            {
                                                let _ = tx.send(path);
                                            }
                                        }),
                                    );
                                }
                                continue;
                            }
                            Some(Hit::CopyListingLink) => {
                                if let Some(url) = lib.page_web_url() {
                                    lib.notice =
                                        if video.clipboard().set_clipboard_text(&url).is_ok() {
                                            "Game link copied".into()
                                        } else {
                                            "Couldn’t copy game link".into()
                                        };
                                }
                                continue;
                            }
                            Some(Hit::OpenPageBrowser) => {
                                if let Some(url) = lib.page_web_url()
                                    && let Err(err) = open_web_url(&url)
                                {
                                    lib.notice = err.to_string();
                                }
                                continue;
                            }
                            Some(Hit::OpenItemBrowser(i)) => {
                                if let Some(url) =
                                    lib.games.get(i).and_then(|g| g.web_link.as_deref())
                                    && let Err(err) = open_web_url(url)
                                {
                                    lib.notice = err.to_string();
                                }
                                continue;
                            }
                            Some(Hit::OpenActivity(i))
                                if lib
                                    .activity
                                    .get(i)
                                    .and_then(|a| a.url.as_deref())
                                    .is_some_and(|u| u.contains("#watch=")) =>
                            {
                                if let Some(url) =
                                    lib.activity.get(i).and_then(|a| a.url.as_deref())
                                    && let Err(err) = open_web_url(url)
                                {
                                    lib.notice = err.to_string();
                                }
                                continue;
                            }
                            Some(Hit::MiniExpand) => {
                                if let Some(g) = game.as_ref() {
                                    docked = false;
                                    lib.pause_listing_watch();
                                    text.stop(&window);
                                    if cursor_is_hand {
                                        cursor_is_hand = false;
                                        if let Some(c) = arrow_cursor.as_ref() {
                                            c.set();
                                        }
                                    }
                                    window.set_title(&format!(
                                        "{}   ·   Shift+Tab   Game menu",
                                        g.title
                                    ))?;
                                }
                                continue;
                            }
                            Some(Hit::MiniMute) => {
                                if let Err(err) = lib.settings.apply("sound") {
                                    lib.notice = err.to_string();
                                } else if let Some(g) = game.as_mut() {
                                    if lib.settings.prefs.muted {
                                        g.audio = None;
                                    }
                                    g.start_audio = !lib.settings.prefs.muted;
                                }
                                continue;
                            }
                            Some(Hit::MiniClose) => {
                                leave = true;
                                break;
                            }
                            Some(Hit::CycleMic) => {
                                if let Err(err) = cycle_mic(&sdl, &mut lib, &mut voice) {
                                    lib.notice = err.to_string();
                                }
                                continue;
                            }
                            Some(Hit::TestMic) => {
                                voice.toggle_test(&sdl, smoke, &lib.settings.prefs.mic_device_id);
                                continue;
                            }
                            _ => {}
                        }
                    }
                    let prev_muted = lib.settings.prefs.muted;
                    match menu_event(&mut lib, &layout, &mut pending_start, &e, &video) {
                        Ok(next) => launch = next,
                        Err(err) => lib.notice = err.to_string(),
                    }
                    if lib.settings.prefs.muted != prev_muted
                        && let Some(g) = game.as_mut()
                    {
                        if lib.settings.prefs.muted {
                            g.audio = None;
                        }
                        g.start_audio = !lib.settings.prefs.muted;
                    }
                }
                _ => {}
            }
        }
        if dock_game && let Some(g) = game.as_mut() {
            docked = true;
            lib.resume_listing_watch();
            voice.set_ptt_held(false);
            g.overlay(Page::Hidden);
            g.input = Input::default();
            chat.close();
            lib.settings.friends.focus(None);
            window.set_title("Iris Games")?;
            mouse.set_relative_mouse_mode(&window, false);
            text.start(&window);
            redraw = true;
        }
        if leave {
            docked = false;
            voice.stop_all();
            if let Some(mut g) = game.take() {
                g.audio = None;
                g.player.deactivate_host_autostart();
                let result = g.player.save();
                if let Err(e) = result {
                    lib.notice = e.to_string()
                }
            }
            lib.resume_listing_watch();
            chat.close();
            lib.settings.friends.focus(None);
            window.set_title("Iris Games")?;
            mouse.set_relative_mouse_mode(&window, false);
            text.start(&window);
            presenter.renderer().clear_game();
            redraw = true;
        }
        redraw |= lib.settings.poll_profile_names();
        if let Some((event, avatar)) = lib.settings.take_saved_profile() {
            avatars_cache.apply_profile_event(event.clone(), avatar.clone());
            if let Some(g) = game.as_mut() {
                g.player.apply_local_profile(event, avatar);
                g.ui.sync_profile_draft(&lib.settings.prefs, true);
            }
            redraw = true;
        }
        if let Some(rx) = profile_image_rx.as_ref() {
            match rx.try_recv() {
                Ok(path) => {
                    profile_image_rx = None;
                    if let Some(g) = game.as_mut() {
                        g.ui.set_profile_image_path(path);
                    }
                    redraw = true;
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    profile_image_rx = None;
                }
                Err(mpsc::TryRecvError::Empty) => {}
            }
        }
        lib.settings.friends.set_browsing(chat.opened());
        redraw |= lib.settings.friends.poll();
        let next_avatar_revision = avatars_cache.revision();
        if next_avatar_revision != avatar_revision {
            avatar_revision = next_avatar_revision;
            redraw = true;
        }
        if lib.poll_listing_watch() {
            redraw = true;
        }
        if let Some(g) = game.as_mut() {
            let next_update = g.player.game_update();
            if g.available_update != next_update {
                let prev_key = g.available_update.as_ref().map(|u| u.release_key.clone());
                if let Some(ref info) = next_update {
                    if !g.dismissed_update_key.is_empty()
                        && g.dismissed_update_key != info.release_key
                    {
                        g.dismissed_update_key.clear();
                    }
                    if prev_key.as_deref() != Some(info.release_key.as_str()) {
                        lib.apply_listing_update(&iris_games::game_watch::ListingUpdate {
                            images: None,
                            path: info.path.clone(),
                            removed: false,
                            title: info.title.clone(),
                            objective: info.objective.clone(),
                            version: info.version.clone(),
                            updated_at: info.updated_at,
                            head_id: String::new(),
                            release_id: String::new(),
                            payload: String::new(),
                        });
                    }
                } else {
                    g.dismissed_update_key.clear();
                }
                g.available_update = next_update;
                redraw = true;
            }
            if let Some(pending) = g.update_install.as_ref() {
                match pending.rx.try_recv() {
                    Ok(Ok(data)) => {
                        g.update_install = None;
                        let next_mode = if g.mode.starts_with("#join=")
                            || g.mode.starts_with("#world=")
                            || g.mode == "solo"
                        {
                            g.mode.clone()
                        } else {
                            String::new()
                        };
                        match lib.open_resolved_update(data, next_mode) {
                            Ok(next_launch) => {
                                launch = Some(next_launch);
                                docked = false;
                                voice.stop_all();
                                if let Some(mut old) = game.take() {
                                    old.audio = None;
                                    old.player.deactivate_host_autostart();
                                    let _ = old.player.save();
                                }
                                mouse.set_relative_mouse_mode(&window, false);
                                text.start(&window);
                                window.set_title("Iris Games")?;
                                presenter.renderer().clear_game();
                            }
                            Err(err) => {
                                g.ui.toast(err.to_string());
                            }
                        }
                        redraw = true;
                    }
                    Ok(Err(_)) | Err(TryRecvError::Disconnected) => {
                        g.update_install = None;
                        g.ui.toast("Couldn’t load update. Try again.");
                        redraw = true;
                    }
                    Err(TryRecvError::Empty) => {}
                }
            }
        }
        if !smoke {
            let cur_update_prefs = (
                lib.settings.prefs.auto_check_updates,
                lib.settings.prefs.auto_install_updates,
            );
            let prefs_changed = cur_update_prefs != last_update_prefs;
            last_update_prefs = cur_update_prefs;
            let poll_interval = if lib.update_view.busy {
                Duration::from_millis(250)
            } else {
                Duration::from_secs(2)
            };
            if prefs_changed || last_update_poll.elapsed() >= poll_interval {
                last_update_poll = Instant::now();
                if lib.poll_updates(game.is_some()) {
                    redraw = true;
                }
            }
            if lib.update_view.quit_to_finish {
                break 'main;
            }
        }
        if let Some(sender) = lib.settings.friends.incoming() {
            if !focused || !visible {
                if panel.message(Instant::now()) {
                    message_sender = Some(sender);
                }
            } else if let Some(g) = game.as_mut() {
                g.ui.toast("New message   ·   F7 to open");
            } else if !chat.opened() {
                lib.notice = "New message   ·   F7 to open".into();
            }
            redraw = true;
        }
        if let Some(room) = lib.lobby.as_mut() {
            redraw |= room.poll();
        }
        if let Some(rx) = folder_rx.as_ref() {
            match rx.try_recv() {
                Ok(path) => {
                    folder_rx = None;
                    match lib.import(&path) {
                        Ok(imported) => launch = imported,
                        Err(err) => lib.notice = err.to_string(),
                    }
                    redraw = true;
                }
                Err(TryRecvError::Disconnected) => {
                    folder_rx = None;
                }
                Err(TryRecvError::Empty) => {}
            }
        }
        if lib.poll_issue() {
            redraw = true;
        }
        if lib.poll_listing_sessions() | lib.poll_gallery() | lib.poll_background_refresh() {
            redraw = true;
        }
        if lib.busy() {
            pending_start = None;
            match lib.poll() {
                Ok(Some(mut next)) => {
                    if smoke && !smoke_mode.is_empty() {
                        next.mode = smoke_mode.clone();
                    }
                    launch = Some(next);
                }
                Ok(None) => {}
                Err(err) if smoke => return Err(err),
                Err(err) => lib.notice = err.to_string(),
            }
            redraw = true;
        }
        if let Some(pending) = pending_start.as_ref() {
            match pending.rx.try_recv() {
                Ok(result) => {
                    let mut meta = pending_start.take().unwrap();
                    meta.cancel.take();
                    match result.and_then(|(started, shaders)| {
                        Game::from_started(started, &sdl, smoke, lib.settings.prefs.muted)
                            .map(|game| (game, shaders))
                    }) {
                        Ok((mut started, shaders)) => {
                            started.player.set_social_graph_account(
                                lib.settings.prefs.account().map(|p| p.npub.as_str()),
                            );
                            lib.pause_listing_watch();
                            chat.close();
                            lib.settings.friends.focus(None);
                            text.stop(&window);
                            if cursor_is_hand {
                                cursor_is_hand = false;
                                if let Some(c) = arrow_cursor.as_ref() {
                                    c.set();
                                }
                            }
                            window.set_title(&format!(
                                "{}   ·   Shift+Tab   Game menu",
                                started.title
                            ))?;
                            presenter.renderer().clear_game();
                            presenter.renderer().install_shaders(shaders);
                            docked = false;
                            game = Some(started);
                        }
                        Err(err) => {
                            if meta.multiplayer
                                && (meta.mode.starts_with("#join=")
                                    || meta.mode.starts_with("#world="))
                            {
                                lib.report_session_issue(
                                    meta.id.clone(),
                                    meta.title.clone(),
                                    meta.link.clone(),
                                    meta.mode.clone(),
                                    err.to_string(),
                                );
                            } else {
                                lib.notice = err.to_string();
                            }
                        }
                    }
                    redraw = true;
                }
                Err(TryRecvError::Disconnected) => {
                    pending_start = None;
                    lib.notice = "Game startup interrupted.".into();
                    redraw = true;
                }
                Err(TryRecvError::Empty) => {
                    redraw = true;
                }
            }
        }
        if let Some(next) = launch.take() {
            if docked
                && let Some(existing) = game.as_ref()
                && existing.id == next.package.id
                && next.mode.is_empty()
            {
                docked = false;
                lib.pause_listing_watch();
                chat.close();
                lib.settings.friends.focus(None);
                text.stop(&window);
                if cursor_is_hand {
                    cursor_is_hand = false;
                    if let Some(c) = arrow_cursor.as_ref() {
                        c.set();
                    }
                }
                window.set_title(&format!("{}   ·   Shift+Tab   Game menu", existing.title))?;
                redraw = true;
            } else {
                voice.stop_all();
                if docked && let Some(mut prev) = game.take() {
                    prev.audio = None;
                    prev.player.deactivate_host_autostart();
                    let _ = prev.player.save();
                    docked = false;
                }
                let saved_dir = lib.settings.prefs.saves(&saves);
                let mut join = if next.mode != "solo"
                    && (!next.mode.is_empty()
                        || iris_games::net::host_session::has_saved(&saved_dir, &next.package.id))
                {
                    iris_games::net::JoinOptions::for_settings(&lib.settings)
                } else {
                    Default::default()
                };
                if !next.link.is_empty() {
                    join.game_link = Some(next.link.clone());
                }
                if !smoke {
                    match PendingStart::begin(
                        next,
                        saved_dir,
                        join,
                        presenter.renderer().shader_compiler(),
                    ) {
                        Ok(ps) => {
                            pending_start = Some(ps);
                            redraw = true;
                        }
                        Err(err) => {
                            lib.notice = err.to_string();
                            redraw = true;
                        }
                    }
                } else {
                    let started = Game::new(
                        next,
                        &saved_dir,
                        join,
                        &sdl,
                        smoke,
                        lib.settings.prefs.muted,
                    )?;
                    let mut started = started;
                    started.player.set_social_graph_account(
                        lib.settings.prefs.account().map(|p| p.npub.as_str()),
                    );
                    lib.pause_listing_watch();
                    chat.close();
                    lib.settings.friends.focus(None);
                    text.stop(&window);
                    window.set_title(&format!("{}   ·   Shift+Tab   Game menu", started.title))?;
                    presenter.renderer().clear_game();
                    presenter.renderer().set_shaders(started.player.shaders());
                    docked = false;
                    game = Some(started);
                }
            }
        }
        let size = window.size();
        let (w, h) = window.size_in_pixels();
        if size.0 > 0 && size.1 > 0 && w > 0 && h > 0 {
            last_size = size;
            last_dpr = w as f32 / size.0 as f32;
        }
        let render_visible = visible && !surface_occluded;
        let mut quit_game = false;

        if let Some(active) = game.as_mut()
            && !docked
        {
            let status = active.player.status();
            let online = status.is_some();
            voice.sync_session(&sdl, smoke, online, &lib.settings.prefs);
            if online && !smoke {
                let voice_listen = lib.settings.prefs.voice_listen;
                let voice_speak_armed = lib.settings.prefs.voice_speak
                    && (voice.is_capturing() || lib.settings.prefs.mic_mode != "open");
                if active.last_voice_state != Some((voice_listen, voice_speak_armed)) {
                    active.last_voice_state = Some((voice_listen, voice_speak_armed));
                    active.player.set_voice_listen(voice_listen);
                    active.player.set_voice_speak_armed(voice_speak_armed);
                }
                for (bytes, seq, ts_ms) in voice.drain_outbound() {
                    active.player.send_voice(&bytes, seq, ts_ms);
                }
                let auto_mute = lib.settings.prefs.auto_mute_overmuted;
                let incoming: Vec<_> = active
                    .player
                    .drain_voice()
                    .into_iter()
                    .filter(|pkt| {
                        let pk = status
                            .as_ref()
                            .and_then(|s| s.peers.iter().find(|p| p.peer_id == pkt.peer_id))
                            .and_then(|p| p.pubkey.as_deref());
                        !active.ui.is_peer_muted(pkt.peer_id, pk, None, auto_mute)
                    })
                    .collect();
                voice.receive_packets(incoming);
            } else {
                active.last_voice_state = None;
            }
            if let Some(s) = status.as_ref() {
                active.observe(s, &mut lib, focused && visible, &mut panel);
            }
            let solo_backgrounded = !should_step_game(focused, visible, online, smoke);
            let paused = (active.ui.open() && !online) || solo_backgrounded;
            active.player.set_paused(paused);
            redraw |= active.ui.expire_toast();
            if paused && !redraw {
                continue;
            }
            // Startup can finish while another window has focus. Replace the
            // last shader progress frame without advancing a paused game.
            let waiting_focus = show_startup_pause(
                solo_backgrounded,
                render_visible,
                active.has_rendered_frame(),
                redraw,
            );
            if solo_backgrounded && !waiting_focus {
                continue;
            }
            if online
                && !smoke
                && (!focused || !visible)
                && background_wait_ms(active.last.elapsed()) > 0
            {
                continue;
            }
            let (render_w, render_h) = render_extent(render_visible, (w, h), smoke);
            let step_size = if size.0 > 0 && size.1 > 0 {
                size
            } else {
                last_size
            };
            let step_dpr = if size.0 > 0 && w > 0 {
                w as f32 / size.0 as f32
            } else {
                last_dpr
            };
            let start = Instant::now();
            let step = if paused {
                Ok(())
            } else {
                if focused && visible && !smoke && !active.ui.open() && !chat.opened() {
                    let kb = events.keyboard_state();
                    // SAFETY: `SDL_GetModState` is safe to call on the SDL event thread.
                    let mod_state = Mod::from_bits_truncate(unsafe {
                        sdl3::sys::keyboard::SDL_GetModState().0
                    });
                    active.input.sync_live_modifiers(
                        kb.is_scancode_pressed(Key::LShift),
                        kb.is_scancode_pressed(Key::RShift),
                        kb.is_scancode_pressed(Key::LCtrl),
                        kb.is_scancode_pressed(Key::RCtrl),
                        mod_state,
                    );
                }
                active.step(
                    step_size,
                    step_dpr,
                    focused && visible && mouse.relative_mouse_mode(&window),
                    lib.settings.prefs.mouse_sensitivity,
                    pad.as_ref()
                        .filter(|_| focused && visible && !active.ui.open()),
                    render_w == 0 || render_h == 0,
                )
            };
            let busy_elapsed = active.player.busy_elapsed();
            if busy_elapsed.is_none() {
                active.ui.clear_slow_snooze();
            }
            let slow_banner = !smoke && !paused && active.ui.show_slow_banner(busy_elapsed);
            if active.ui.sync_slow_banner(slow_banner) {
                redraw = true;
                if slow_banner && mouse.relative_mouse_mode(&window) {
                    mouse.set_relative_mouse_mode(&window, false);
                }
            }
            let step_elapsed = start.elapsed();
            let mut render_elapsed = Duration::ZERO;
            let mut waiting = false;
            let result = step.and_then(|()| {
                if (!active.wants_pointer_lock() || slow_banner)
                    && mouse.relative_mouse_mode(&window)
                {
                    mouse.set_relative_mouse_mode(&window, false);
                }
                if !active.ui.open() && !chat.opened() {
                    if active.wants_text_input() {
                        text.start(&window);
                    } else {
                        text.stop(&window);
                    }
                }
                if focused && visible && !smoke && !active.ui.open() && active.step_flags & 16 != 0
                {
                    quit_game = true;
                    return Ok(());
                }
                if focused
                    && visible
                    && !smoke
                    && !active.ui.open()
                    && active.multiplayer
                    && active.step_flags & 8 != 0
                {
                    mouse.set_relative_mouse_mode(&window, false);
                    active.overlay(Page::Multiplayer);
                }
                let rendered_tick = !paused && active.step_flags & 1 != 0;
                if active.start_audio {
                    let latest = if rendered_tick {
                        &active.frame
                    } else {
                        &active.step_frame
                    };
                    if !latest.cues.is_empty() || !latest.pcm.is_empty() {
                        active.start_audio = false;
                        active.audio = sound::start(&sdl, active.player.mixer.clone())
                            .map_err(|e| eprintln!("Audio unavailable: {e}"))
                            .ok();
                    }
                }
                if !paused
                    && !rendered_tick
                    && (!active.step_frame.meshes.is_empty()
                        || !active.step_frame.textures.is_empty())
                {
                    presenter.present(&mut events, &mut active.step_frame, 0, 0, step_dpr)?;
                    active.step_frame.recycle_uploads();
                }
                let has_retained_scene = active.has_rendered_frame();
                let starting_runtime = active.player.is_starting();
                let waiting_connect = !rendered_tick
                    && !has_retained_scene
                    && (starting_runtime || status.as_ref().is_some_and(|s| !s.connected));
                waiting = waiting_connect;
                let plan = plan_game_present(
                    render_w > 0 && render_h > 0,
                    rendered_tick,
                    has_retained_scene,
                    paused,
                    waiting_connect,
                    chat.opened() || active.ui.open() || slow_banner,
                    redraw,
                );
                if plan == PresentPlan::Skip {
                    if rendered_tick
                        && (!active.frame.meshes.is_empty() || !active.frame.textures.is_empty())
                    {
                        presenter.present(&mut events, &mut active.frame, 0, 0, step_dpr)?;
                    }
                    active.frame.recycle_uploads();
                    return Ok(());
                }
                let base = active.frame.hud.len();
                let flags = active.frame.flags;
                if waiting_focus || waiting_connect {
                    let message = if waiting_focus {
                        "Game paused. Focus this window to start."
                    } else if starting_runtime {
                        "Starting game…"
                    } else {
                        "Connecting to players…"
                    };
                    active
                        .frame
                        .hud
                        .extend(menu::waiting(step_size, &font, &active.title, message).hud);
                }
                if rendered_tick {
                    active.sample_fps(start);
                }
                let mut portraits = PortraitSlots::new();
                if chat.opened() {
                    active
                        .frame
                        .hud
                        .push(iris_games::frame::Hud::Clip { xywh: [0.; 4] });
                    active.ui.refresh_players(&active.player, true);
                    portraits =
                        collect_portraits(&lib, &avatars_cache, true, &active.ui.players, false);
                    active.frame.hud.extend(
                        chat.frame(
                            &lib,
                            step_size,
                            &font,
                            &portraits.textures,
                            &portraits.names,
                        )
                        .hud,
                    );
                } else if active.ui.open()
                    || slow_banner
                    || active.show_floating_update()
                    || active.ui.timeout().is_some()
                    || (lib.settings.prefs.show_fps && active.fps > 0)
                    || lib.settings.prefs.show_overlay_hint
                    || iris_games::store::bandwidth::sharing_snapshot().high_bandwidth
                    || (online
                        && (lib.settings.prefs.hud_chat
                            || voice.is_capturing()
                            || (lib.settings.prefs.voice_speak
                                && lib.settings.prefs.mic_mode != "open")
                            || (lib.settings.prefs.show_players
                                && status
                                    .as_ref()
                                    .is_some_and(|s| s.connected && overlay::count(s) > 1))))
                {
                    let update_snapshot = active.available_update.clone();
                    let show_floating_update = active.show_floating_update();
                    let updating = active.update_install.is_some();
                    if active.ui.open() {
                        portraits = collect_portraits(
                            &lib,
                            &avatars_cache,
                            false,
                            &active.ui.players,
                            false,
                        );
                    }
                    overlay::draw(
                        active,
                        &lib,
                        step_size,
                        &font,
                        overlay::HudContext {
                            status: status.as_ref(),
                            fullscreen: window.fullscreen_state() != FullscreenType::Off,
                            focused: focused && visible,
                            locked: focused && visible && mouse.relative_mouse_mode(&window),
                            slow_banner,
                            voice: overlay::VoiceSnapshot {
                                capturing: voice.is_capturing(),
                                local_talking: voice.local_talking(),
                                mic_level: voice.mic_level(),
                                mic_no_signal: voice.mic_no_signal(),
                            },
                            voice_error: voice.error.as_deref(),
                            update: update_snapshot.as_ref(),
                            show_floating_update,
                            updating,
                            avatars: &portraits.textures,
                        },
                    );
                    if !active.ui.open() {
                        portraits.seed_players(&active.ui.players, &avatars_cache);
                    }
                }
                if plan == PresentPlan::HostOnly {
                    active.frame.flags |= 1;
                }
                if portraits.avatars.is_empty() && !active.ui.players.is_empty() {
                    presenter.renderer().set_players(&active.ui.players);
                } else {
                    presenter.renderer().set_avatars(&portraits.avatars);
                }
                let render_start = Instant::now();
                let result =
                    presenter.present(&mut events, &mut active.frame, render_w, render_h, step_dpr);
                render_elapsed = render_start.elapsed();
                if result.is_ok() {
                    surface_occluded = update_surface_occluded(
                        focused,
                        presenter.renderer().surface_timed_out(),
                        surface_occluded,
                    );
                }
                active.frame.hud.truncate(base);
                active.frame.flags = flags;
                // The GPU already owns these uploads. Recycle buffers so dynamic
                // uploads avoid per-frame reallocations, and solo pause redraws only
                // the retained scene and HUD as overlay state changes.
                active.frame.recycle_uploads();
                redraw = false;
                result
            });
            if let Err(err) = result {
                if smoke {
                    return Err(err);
                }
                chat.close();
                voice.stop_all();
                lib.settings.friends.focus(None);
                lib.issue = None;
                let failed = game.take();
                presenter.renderer().clear_game();
                mouse.set_relative_mouse_mode(&window, false);
                text.start(&window);
                window.set_title("Iris Games")?;
                if let Some(failed) = failed
                    && failed.multiplayer
                    && (failed.mode.starts_with("#join=") || failed.mode.starts_with("#world="))
                {
                    if failed.mode.starts_with("#join=")
                        && err.to_string() == iris_games::net::HOST_RESTARTED_MSG
                        && let Ok(rejoined) = lib.relaunch(&failed.id, failed.mode.clone())
                    {
                        launch = Some(rejoined);
                    } else {
                        lib.report_session_issue(
                            failed.id,
                            failed.title,
                            failed.link,
                            failed.mode,
                            err.to_string(),
                        );
                    }
                } else {
                    lib.notice = format!("Game stopped. {err}");
                }
                redraw = true;
                continue;
            }
            if !quit_game {
                if let Some(s) = status.as_ref() {
                    let title = format!(
                        "{}   ·   {}   ·   Shift+Tab   Game menu",
                        active.title,
                        overlay::label(s)
                    );
                    if window.title() != title {
                        window.set_title(&title)?;
                    }
                } else if active.ui.open() {
                    let title = format!("{}   ·   Shift+Tab   Game menu", active.title);
                    if window.title() != title {
                        window.set_title(&title)?;
                    }
                }
                if smoke {
                    let net_status = active.player.status();
                    if let Some(status) = net_status.as_ref() {
                        if !status.connected {
                            if smoke_started.elapsed() > Duration::from_secs(30) {
                                bail!("Multiplayer smoke timed out: {}", status.detail);
                            }
                            std::thread::sleep(Duration::from_millis(40));
                            continue;
                        }
                        if !smoke_announced {
                            smoke_announced = true;
                            if !status.invite.is_empty() {
                                println!("SMOKE_INVITE={}", status.invite);
                            }
                            println!(
                                "Multiplayer connected (role={}, peer_id={}, detail={})",
                                status.role, status.peer_id, status.detail
                            );
                            let _ = std::io::Write::flush(&mut std::io::stdout());
                        }
                        if smoke_wait_peer && !smoke_budget_checked && status.peer_count == 0 {
                            if smoke_started.elapsed() > Duration::from_secs(30) {
                                bail!("Timed out waiting for multiplayer peer to join");
                            }
                            std::thread::sleep(
                                Duration::from_micros(16_667).saturating_sub(start.elapsed()),
                            );
                            continue;
                        }
                        if active.player.is_starting() {
                            if smoke_started.elapsed() > Duration::from_secs(30) {
                                bail!("Multiplayer startup timed out");
                            }
                            std::thread::sleep(Duration::from_millis(16));
                            continue;
                        }
                    }
                    // Exclude the first five complete frames for pipeline setup.
                    // Count time spent on a suspended frame until it finishes.
                    if (5..15).contains(&smoke_frames) {
                        smoke_time += start.elapsed();
                        smoke_step_time += step_elapsed;
                        smoke_render_time += render_elapsed;
                    }
                    if !active.player.is_stepping() && smoke_frames < 15 {
                        smoke_frames += 1;
                    }
                    if smoke_frames == 15 {
                        if !smoke_budget_checked {
                            smoke_budget_checked = true;
                            if let Some(status) = net_status.as_ref() {
                                println!(
                                    "Multiplayer smoke frames complete (role={}, peers={})",
                                    status.role, status.peer_count
                                );
                            }
                            println!(
                                "10 warm frames (step + render): {smoke_time:?} (step={smoke_step_time:?}, render={smoke_render_time:?})"
                            );
                            if smoke_time > Duration::from_secs(1) {
                                bail!("Smoke test exceeded the 100 ms average frame budget")
                            }
                        }
                        if !smoke_wait_peer
                            || net_status.as_ref().is_none_or(|s| s.peer_count == 0)
                            || smoke_started.elapsed() > Duration::from_secs(30)
                        {
                            // Exercise the real paused-overlay quit path (pause -> save -> drop ->
                            // clear_game -> Library frame) on solo smoke runs so quit hangs regress loudly.
                            if smoke_mode.is_empty() && !smoke_wait_peer && net_status.is_none() {
                                active.overlay(Page::Menu);
                                active.player.set_paused(true);
                                voice.stop_all();
                                if let Some(mut g) = game.take() {
                                    g.audio = None;
                                    g.player.deactivate_host_autostart();
                                    g.player.save()?;
                                }
                                window.set_title("Iris Games")?;
                                mouse.set_relative_mouse_mode(&window, false);
                                presenter.renderer().clear_game();
                                let (rw, rh) = render_extent(true, (w, h), true);
                                if size.0 > 0 && size.1 > 0 && rw > 0 && rh > 0 {
                                    let layout =
                                        Layout::with_state(size, &lib, false, false, false);
                                    let mut lib_frame = layout.frame(
                                        &lib,
                                        &font,
                                        &menu::MenuState {
                                            mini: None,
                                            loading: None,
                                            mic_test: menu::MicTestInfo {
                                                active: false,
                                                level: 0.0,
                                                no_signal: false,
                                                error: None,
                                            },
                                            covers: &cover_cache.slots,
                                            avatars: &HashMap::new(),
                                            hover: None,
                                            fullscreen: false,
                                        },
                                    );
                                    presenter.present(
                                        &mut events,
                                        &mut lib_frame,
                                        rw,
                                        rh,
                                        last_dpr,
                                    )?;
                                }
                            }
                            break;
                        }
                    }
                }
                if (focused && visible) || smoke {
                    if waiting {
                        next_frame = None;
                        let interval = if active.player.is_starting() {
                            Duration::from_millis(16)
                        } else {
                            Duration::from_millis(80)
                        };
                        std::thread::sleep(interval.saturating_sub(start.elapsed()));
                    } else if smoke || !presenter.renderer().is_vsync_blocking() {
                        // In normal gameplay with blocking Fifo vsync, let hardware vblank
                        // pace frames cleanly without double-sleeping or capping >60 Hz displays.
                        // Keep deadline-tracked 60 Hz pacing for non-blocking surfaces and --smoke
                        // so sub-millisecond timer overshoot does not drift below 60 fps.
                        const FRAME_60HZ: Duration = Duration::from_nanos(16_666_667);
                        let now = Instant::now();
                        let target = match next_frame {
                            Some(prev) if now <= prev + FRAME_60HZ => prev,
                            _ => start + FRAME_60HZ,
                        };
                        if let Some(rem) = target.checked_duration_since(now) {
                            std::thread::sleep(rem);
                        }
                        next_frame = Some(target + FRAME_60HZ);
                    } else if start.elapsed() < Duration::from_micros(2_000) {
                        next_frame = None;
                        // Guard against virtual/software drivers whose Fifo never blocks.
                        std::thread::sleep(Duration::from_micros(4_000) - start.elapsed());
                    } else {
                        next_frame = None;
                    }
                } else {
                    next_frame = None;
                }
            }
        } else {
            if let Some(active) = game.as_mut()
                && docked
            {
                let status = active.player.status();
                let online = status.is_some();
                voice.sync_session(&sdl, smoke, online, &lib.settings.prefs);
                if online && !smoke {
                    let voice_listen = lib.settings.prefs.voice_listen;
                    let voice_speak_armed = lib.settings.prefs.voice_speak
                        && (voice.is_capturing() || lib.settings.prefs.mic_mode != "open");
                    if active.last_voice_state != Some((voice_listen, voice_speak_armed)) {
                        active.last_voice_state = Some((voice_listen, voice_speak_armed));
                        active.player.set_voice_listen(voice_listen);
                        active.player.set_voice_speak_armed(voice_speak_armed);
                    }
                    for (bytes, seq, ts_ms) in voice.drain_outbound() {
                        active.player.send_voice(&bytes, seq, ts_ms);
                    }
                    let auto_mute = lib.settings.prefs.auto_mute_overmuted;
                    let incoming: Vec<_> = active
                        .player
                        .drain_voice()
                        .into_iter()
                        .filter(|pkt| {
                            let pk = status
                                .as_ref()
                                .and_then(|s| s.peers.iter().find(|p| p.peer_id == pkt.peer_id))
                                .and_then(|p| p.pubkey.as_deref());
                            !active.ui.is_peer_muted(pkt.peer_id, pk, None, auto_mute)
                        })
                        .collect();
                    voice.receive_packets(incoming);
                } else {
                    active.last_voice_state = None;
                }
                if let Some(s) = status.as_ref() {
                    active.observe(s, &mut lib, focused && visible, &mut panel);
                    if background_wait_ms(active.last.elapsed()) == 0 {
                        let step_size = if size.0 > 0 && size.1 > 0 {
                            size
                        } else {
                            last_size
                        };
                        let step_dpr = if size.0 > 0 && w > 0 {
                            w as f32 / size.0 as f32
                        } else {
                            last_dpr
                        };
                        let docked_err = match active.step(
                            step_size,
                            step_dpr,
                            false,
                            lib.settings.prefs.mouse_sensitivity,
                            None,
                            true,
                        ) {
                            Ok(()) => {
                                let upload_frame = if active.step_flags & 1 != 0 {
                                    &mut active.frame
                                } else {
                                    &mut active.step_frame
                                };
                                if !upload_frame.meshes.is_empty()
                                    || !upload_frame.textures.is_empty()
                                {
                                    match presenter.present(
                                        &mut events,
                                        upload_frame,
                                        0,
                                        0,
                                        step_dpr,
                                    ) {
                                        Ok(()) => {
                                            upload_frame.recycle_uploads();
                                            None
                                        }
                                        Err(err) => Some(err),
                                    }
                                } else {
                                    None
                                }
                            }
                            Err(err) => Some(err),
                        };
                        if let Some(err) = docked_err {
                            voice.stop_all();
                            if let Some(mut stopped) = game.take() {
                                stopped.audio = None;
                                stopped.player.deactivate_host_autostart();
                                let _ = stopped.player.save();
                            }
                            docked = false;
                            presenter.renderer().clear_game();
                            lib.notice = format!("Game stopped. {err}");
                        }
                        redraw = true;
                    }
                }
            }
            if redraw {
                let (render_w, render_h) = render_extent(render_visible, (w, h), smoke);
                if size.0 == 0 || size.1 == 0 || render_w == 0 || render_h == 0 {
                    if render_visible {
                        std::thread::sleep(Duration::from_millis(100));
                    }
                    continue;
                }
                let portraits =
                    collect_portraits(&lib, &avatars_cache, chat.opened(), &[], !chat.opened());
                presenter.renderer().set_avatars(&portraits.avatars);
                let mut frame = if chat.opened() {
                    chat.frame(&lib, size, &font, &portraits.textures, &portraits.names)
                } else {
                    cover_cache.sync(&lib, presenter.renderer());
                    let mini_sub;
                    let mini = if docked && let Some(active) = game.as_ref() {
                        let st = active.player.status();
                        mini_sub = if let Some(update) = active.available_update.as_ref() {
                            if active.update_install.is_some() {
                                "Updating game…".into()
                            } else {
                                format!("{}  ·  Click to resume", update.label)
                            }
                        } else {
                            match st.as_ref() {
                                Some(s) => overlay::label(s),
                                None => "Paused  ·  Click to resume".into(),
                            }
                        };
                        Some(menu::MiniPlayerInfo {
                            title: &active.title,
                            subtitle: &mini_sub,
                            online: st.as_ref().is_some_and(|s| s.connected),
                            muted: lib.settings.prefs.muted,
                        })
                    } else {
                        None
                    };
                    let loading_status = pending_start
                        .as_ref()
                        .map(PendingStart::loading_view)
                        .or_else(|| lib.loading_status());
                    let is_fullscreen = window.fullscreen_state() != FullscreenType::Off;
                    let layout = Layout::with_state(
                        size,
                        &lib,
                        loading_status.is_some(),
                        mini.is_some(),
                        is_fullscreen,
                    );
                    if let Some((hx, hy)) = hover_pos {
                        hover_hit = layout.hit_at(hx, hy);
                    }
                    layout.frame(
                        &lib,
                        &font,
                        &menu::MenuState {
                            mini: mini.as_ref(),
                            loading: loading_status.as_ref(),
                            mic_test: menu::MicTestInfo {
                                active: voice.is_testing(),
                                level: voice.mic_level(),
                                no_signal: voice.mic_no_signal(),
                                error: voice.error.as_deref(),
                            },
                            covers: &cover_cache.slots,
                            avatars: &portraits.textures,
                            hover: hover_hit,
                            fullscreen: is_fullscreen,
                        },
                    )
                };
                presenter.present(&mut events, &mut frame, render_w, render_h, last_dpr)?;
                surface_occluded = update_surface_occluded(
                    focused,
                    presenter.renderer().surface_timed_out(),
                    surface_occluded,
                );
                redraw = false;
                if smoke && !lib.busy() {
                    launch = lib.play(0, "")?;
                }
            }
        }
        if quit_game {
            voice.stop_all();
            if let Some(mut g) = game.take() {
                g.audio = None;
                g.player.deactivate_host_autostart();
                let result = g.player.save();
                lib.home()?;
                if let Err(e) = result {
                    lib.notice = e.to_string()
                }
            }
            window.set_title("Iris Games")?;
            mouse.set_relative_mouse_mode(&window, false);
            text.start(&window);
            presenter.renderer().clear_game();
            redraw = true;
        }
    }
    if let Some(mut game) = game {
        game.audio = None;
        let _ = game.player.save();
    }
    if smoke && smoke_frames != 15 {
        bail!("Incomplete game smoke test")
    }
    Ok(())
}

fn should_step_game(focused: bool, visible: bool, online: bool, smoke: bool) -> bool {
    smoke || online || (focused && visible)
}

fn show_startup_pause(background_solo: bool, visible: bool, has_scene: bool, redraw: bool) -> bool {
    background_solo && visible && !has_scene && redraw
}

fn background_wait_ms(elapsed: Duration) -> u32 {
    let remaining = BACKGROUND_STEP_INTERVAL.saturating_sub(elapsed);
    if remaining.is_zero() {
        0
    } else {
        remaining.as_millis().max(1) as u32
    }
}

fn render_extent(visible: bool, pixels: (u32, u32), smoke: bool) -> (u32, u32) {
    if smoke || (visible && pixels.0 > 0 && pixels.1 > 0) {
        pixels
    } else {
        (0, 0)
    }
}

/// On Wayland compositors (e.g. Hyprland), switching workspaces drops focus
/// without sending `Hidden`/`Occluded` while stopping `wl_surface.frame`
/// callbacks, causing `get_current_texture()` to block for 1+ s per frame.
/// Latch occlusion after an unfocused swapchain timeout until focus/visibility
/// returns, while never latching during a transient focused timeout.
fn update_surface_occluded(focused: bool, timed_out: bool, current: bool) -> bool {
    if focused {
        false
    } else if timed_out {
        true
    } else {
        current
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PresentPlan {
    /// Leave the previous swapchain image on screen (flush any non-render uploads only).
    Skip,
    /// Present `active.frame` (freshly rendered this tick, or retained while paused/resizing).
    Scene,
    /// Present host-only UI (multiplayer connecting screen, or Shift+Tab/chat before frame 0).
    HostOnly,
}

fn plan_game_present(
    render_visible: bool,
    rendered_tick: bool,
    has_retained_scene: bool,
    paused: bool,
    waiting: bool,
    modal_open: bool,
    redraw: bool,
) -> PresentPlan {
    if !render_visible {
        return PresentPlan::Skip;
    }
    if rendered_tick {
        return PresentPlan::Scene;
    }
    if waiting {
        return PresentPlan::HostOnly;
    }
    if paused {
        return if has_retained_scene {
            PresentPlan::Scene
        } else {
            PresentPlan::HostOnly
        };
    }
    if !redraw {
        return PresentPlan::Skip;
    }
    if has_retained_scene {
        PresentPlan::Scene
    } else if modal_open {
        PresentPlan::HostOnly
    } else {
        PresentPlan::Skip
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const PIN: &str = "nhash1qqs2n2qtfmv9rm9qr389pnthsn4xmwajw6y56hd8zmg5sf3zll4vt3g9yyqngfg9t0ytv5z6ttz9tznq8grp4v487tvhn3l3lkc45ehu7y398pgtaekvn";

    #[test]
    fn listing_preview_wraps_and_closes_without_leaving_the_game_page() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let mut lib = Library::new(temp.path().join("library"), true)?;
        lib.view = library::ViewKind::Listing("publisher/game".into());
        for i in 0..3 {
            lib.screenshots.push(library::CoverImage {
                key: i.to_string(),
                width: 1,
                height: 1,
                rgba: std::sync::Arc::new(vec![255; 4]),
            });
        }
        let size = (1200, 900);
        let page = Layout::new(size, &lib);
        assert!(page.hit_rect(Hit::Screenshot(0)).is_some());
        assert!(page.hit_rect(Hit::CopyListingLink).is_some());
        assert!(page.hit_rect(Hit::OpenPageBrowser).is_some());
        action(&mut lib, Hit::Screenshot(0))?;
        let preview = Layout::new(size, &lib);
        assert_eq!(preview.hit_at(30., 450.), Some(Hit::Screenshot(2)));
        assert_eq!(preview.hit_at(1170., 450.), Some(Hit::Screenshot(1)));
        assert!(preview.hit_rect(Hit::Play(0)).is_none());
        action(&mut lib, Hit::ClosePreview)?;
        assert!(lib.preview.is_none());
        assert!(matches!(lib.view, library::ViewKind::Listing(_)));
        Ok(())
    }

    #[test]
    fn graphics_preparation_keeps_the_window_thread_free() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let mut lib = Library::new(temp.path().join("library"), true)?;
        let launch = lib.play(0, "")?.context("offline game")?;
        let window_thread = std::thread::current().id();
        let (entered, started) = mpsc::channel();
        let (release, wait) = mpsc::channel();
        let timeout = Duration::from_secs(10);
        let pending = PendingStart::begin(
            launch,
            temp.path().join("saves"),
            Default::default(),
            move |_, _| {
                entered.send(std::thread::current().id()).unwrap();
                wait.recv_timeout(timeout).unwrap();
                PreparedShaders::default()
            },
        )?;
        assert_ne!(started.recv_timeout(timeout)?, window_thread);
        assert!(matches!(pending.rx.try_recv(), Err(TryRecvError::Empty)));
        assert_eq!(pending.loading_view().stage, "Preparing graphics…");
        assert_eq!(pending.loading_view().fraction, Some(0.35));
        release.send(())?;
        let _ = pending.rx.recv_timeout(timeout)??;
        Ok(())
    }

    #[test]
    fn unfocused_startup_replaces_shader_progress_without_stepping() {
        assert!(!should_step_game(false, true, false, false));
        assert!(show_startup_pause(true, true, false, true));
        assert_eq!(
            plan_game_present(true, false, false, true, false, false, true),
            PresentPlan::HostOnly
        );
        assert!(!show_startup_pause(true, false, false, true));
        assert!(!show_startup_pause(true, true, true, true));
        assert!(!show_startup_pause(true, true, false, false));
        assert!(!show_startup_pause(false, true, false, true));
    }

    #[test]
    fn minimized_online_sessions_keep_stepping_without_rendering() {
        assert!(!should_step_game(false, true, false, false));
        assert!(!should_step_game(true, false, false, false));
        assert!(should_step_game(true, true, false, false));
        assert!(should_step_game(false, false, true, false));
        assert!(should_step_game(false, false, false, true));

        assert_eq!(background_wait_ms(Duration::ZERO), 16);
        assert_eq!(background_wait_ms(Duration::from_millis(15)), 1);
        assert_eq!(background_wait_ms(Duration::from_micros(15_900)), 1);
        assert_eq!(background_wait_ms(Duration::from_millis(16)), 0);
        assert_eq!(background_wait_ms(Duration::from_millis(50)), 0);

        assert_eq!(render_extent(false, (1024, 680), false), (0, 0));
        assert_eq!(render_extent(true, (0, 0), false), (0, 0));
        assert_eq!(render_extent(true, (1024, 680), false), (1024, 680));
        assert_eq!(render_extent(false, (1024, 680), true), (1024, 680));

        // Unfocused swapchain timeout latches occlusion so off-workspace online
        // games stop stalling 1 s per frame in `get_current_texture()`; focused
        // timeouts never latch and focus regain clears it.
        assert!(!update_surface_occluded(false, false, false));
        assert!(update_surface_occluded(false, true, false));
        assert!(update_surface_occluded(false, false, true));
        assert!(!update_surface_occluded(true, true, false));
        assert!(!update_surface_occluded(true, false, true));
    }

    #[test]
    fn non_render_and_yielded_ticks_never_flash_empty_black_frames() {
        // Yielded (>50 ms) or skipped tick during gameplay: never force-present even with
        // always-on HUD (FPS counter / Shift+Tab hint).
        assert_eq!(
            plan_game_present(true, false, true, false, false, false, false),
            PresentPlan::Skip
        );
        // Startup frame 0 still stepping with `redraw == true` from PendingStart: keep loading
        // screen instead of flashing black.
        assert_eq!(
            plan_game_present(true, false, false, false, false, false, true),
            PresentPlan::Skip
        );
        // Normal rendered tick always presents the new scene.
        assert_eq!(
            plan_game_present(true, true, true, false, false, false, false),
            PresentPlan::Scene
        );
        // Window resize/expose during a yielded tick re-presents the retained 3D scene.
        assert_eq!(
            plan_game_present(true, false, true, false, false, false, true),
            PresentPlan::Scene
        );
        // Solo pause (Shift+Tab) re-presents the retained 3D scene, or host-only before frame 0.
        assert_eq!(
            plan_game_present(true, false, true, true, false, true, true),
            PresentPlan::Scene
        );
        assert_eq!(
            plan_game_present(true, false, false, true, false, true, true),
            PresentPlan::HostOnly
        );
        // Online Shift+Tab/chat during a slow step skips redundant presents until UI changes,
        // then composites over the retained scene (or host-only before frame 0).
        assert_eq!(
            plan_game_present(true, false, true, false, false, true, false),
            PresentPlan::Skip
        );
        assert_eq!(
            plan_game_present(true, false, true, false, false, true, true),
            PresentPlan::Scene
        );
        assert_eq!(
            plan_game_present(true, false, false, false, false, true, true),
            PresentPlan::HostOnly
        );
        // Connecting to multiplayer before the game starts draws the waiting screen.
        assert_eq!(
            plan_game_present(true, false, false, false, true, false, false),
            PresentPlan::HostOnly
        );
        // Minimized/occluded window never presents.
        assert_eq!(
            plan_game_present(false, true, true, false, false, false, true),
            PresentPlan::Skip
        );
    }

    #[test]
    fn non_render_step_retains_last_rendered_scene_and_updates_live_flags() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut lib = Library::new(home.path().join("library"), true)?;
        let launch = lib.play(0, "")?.context("offline game")?;
        let ui = overlay::Overlay::new(&launch.package.manifest);
        let mut game = Game {
            id: launch.package.id.clone(),
            title: "Local game".into(),
            link: "https://games.iris.to/".into(),
            mode: String::new(),
            player: Player::new(launch.package, home.path(), "")?,
            audio: None,
            _sleep_guard: None,
            start_audio: false,
            capture: true,
            multiplayer: false,
            input: Default::default(),
            frame: Frame::default(),
            step_frame: Frame::default(),
            step_flags: 0,
            ui,
            observed_at: None,
            last_notice: None,
            last_count: None,
            last_voice_state: None,
            last: Instant::now(),
            elapsed: 0.,
            fps_start: None,
            fps_frames: 0,
            fps: 0,
            available_update: None,
            dismissed_update_key: String::new(),
            update_install: None,
        };
        assert!(!game.has_rendered_frame());

        // Rendered tick populates `game.frame` with the 3D scene and control flags.
        game.step_frame.clear();
        game.step_frame.flags = 3; // render + pointer lock
        game.step_frame.scene[19] = 256;
        game.step_frame.draws.push([1; 20]);
        game.step_frame.uniforms.extend_from_slice(&[7; 64]);
        game.apply_step_frame();
        assert!(game.has_rendered_frame());
        assert!(game.wants_pointer_lock());
        assert_eq!(game.frame.draws.len(), 1);
        assert_eq!(game.frame.scene[19], 256);

        // Yielded (>50 ms) or non-render step clears `step_frame` (bit 0 = 0), but must
        // keep the retained 3D scene intact while updating live control flags.
        game.step_frame.clear();
        game.step_frame.flags = 2;
        game.apply_step_frame();
        assert_eq!(game.step_flags, 2);
        assert!(game.wants_pointer_lock());
        assert!(game.has_rendered_frame());
        assert_eq!(game.frame.draws.len(), 1);
        assert_eq!(game.frame.scene[19], 256);
        assert_eq!(
            plan_game_present(
                true,
                game.step_flags & 1 != 0,
                game.has_rendered_frame(),
                false,
                false,
                false,
                false
            ),
            PresentPlan::Skip
        );

        // Releasing pointer lock on a non-render tick propagates without wiping the scene.
        game.step_frame.clear();
        game.step_frame.flags = 0;
        game.apply_step_frame();
        assert!(!game.wants_pointer_lock());
        assert!(game.has_rendered_frame());
        assert_eq!(game.frame.draws.len(), 1);
        Ok(())
    }

    #[test]
    fn docked_mini_player_card_handles_expand_mute_and_close_hits() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let lib = Library::new(temp.path().join("library"), true)?;
        let layout = Layout::new((1024, 680), &lib);
        let [mx, my, mw, mh] = layout.mini_rect();
        assert_eq!(
            layout.hit_with_mini(mx + 20., my + mh / 2., &lib, false),
            None
        );
        assert_eq!(
            layout.hit_with_mini(mx + 20., my + mh / 2., &lib, true),
            Some(Hit::MiniExpand)
        );
        let bx = mx + mw - 102.;
        let by = my + 10.;
        assert_eq!(
            layout.hit_with_mini(bx + 10., by + 10., &lib, true),
            Some(Hit::MiniMute)
        );
        assert_eq!(
            layout.hit_with_mini(bx + 42., by + 10., &lib, true),
            Some(Hit::MiniExpand)
        );
        assert_eq!(
            layout.hit_with_mini(bx + 74., by + 10., &lib, true),
            Some(Hit::MiniClose)
        );
        // Logo click navigates to Store top (macOS toolbar parity).
        let brand = layout.hit_rect(Hit::BrandHome).unwrap();
        assert_eq!(
            layout.hit(brand[0] + 16., brand[1] + 16., &lib),
            Some(Hit::BrandHome)
        );
        // Top bar destinations & actions are all reachable.
        for expected in [
            Hit::Explore,
            Hit::Home,
            Hit::OpenSessions,
            Hit::Live,
            Hit::Activity,
            Hit::AddGame,
            Hit::Fullscreen,
            Hit::Messages,
            Hit::Chat,
            Hit::Settings,
        ] {
            let r = layout
                .hit_rect(expected)
                .unwrap_or_else(|| panic!("missing hit rect for {expected:?}"));
            assert_eq!(
                layout.hit(r[0] + r[2] * 0.5, r[1] + r[3] * 0.5, &lib),
                Some(expected)
            );
        }
        Ok(())
    }

    #[test]
    fn handler_only_accepts_games_addresses() -> Result<()> {
        let url = format!("iris-games://open/#/{PIN}");
        assert!(scheme(&url).is_ok());
        for v in [
            "iris-games://open/",
            "https://games.iris.to/",
            "file:///tmp",
            "iris-games://other/",
            "--smoke",
            "C:\\Games",
            "iris-games://open/../../games",
            "iris-games://open/%2e%2e",
            "iris-games://open//server/share",
            "iris-games://open/https://example.org",
        ] {
            assert!(scheme(v).is_err(), "{v}");
        }
        assert!(scheme(&format!("iris-games://open//{PIN}")).is_err());
        assert!(scheme(&format!("{url}?relay=wss://example.org")).is_err());

        let os = |items: &[&str]| {
            items
                .iter()
                .map(std::ffi::OsString::from)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            parse_args(os(&[]))?,
            Args {
                smoke: false,
                smoke_mode: String::new(),
                smoke_wait_peer: false,
                minimized: false,
                url: false,
                argument: None,
            }
        );
        for flag in ["--minimized", "--hidden", "--background"] {
            assert_eq!(
                parse_args(os(&[flag]))?,
                Args {
                    smoke: false,
                    smoke_mode: String::new(),
                    smoke_wait_peer: false,
                    minimized: true,
                    url: false,
                    argument: None,
                }
            );
            assert!(parse_args(os(&[flag, "/tmp"])).is_err());
        }
        assert_eq!(
            parse_args(os(&["--url"]))?,
            Args {
                smoke: false,
                smoke_mode: String::new(),
                smoke_wait_peer: false,
                minimized: false,
                url: true,
                argument: None,
            }
        );
        assert!(parse_args(os(&["--url", ""])).is_err());
        assert!(parse_args(os(&["--url", "/tmp"])).is_err());
        assert_eq!(
            parse_args(os(&["--url", &url]))?,
            Args {
                smoke: false,
                smoke_mode: String::new(),
                smoke_wait_peer: false,
                minimized: false,
                url: true,
                argument: Some(url.into()),
            }
        );
        assert!(parse_args(os(&["--smoke", "--host"])).is_err());
        assert_eq!(
            parse_args(os(&["--smoke", "--host", "--wait-peer", "/tmp/quake"]))?,
            Args {
                smoke: true,
                smoke_mode: "host".into(),
                smoke_wait_peer: true,
                minimized: false,
                url: false,
                argument: Some("/tmp/quake".into()),
            }
        );
        let invite = format!(
            "#join={}",
            iris_games::address::encode_join_token(
                &format!("02{}", "ab".repeat(32)),
                &"cd".repeat(24),
            )
            .unwrap()
        );
        assert_eq!(
            parse_args(os(&["--smoke", "--join", &invite, "/tmp/quake"]))?,
            Args {
                smoke: true,
                smoke_mode: invite,
                smoke_wait_peer: false,
                minimized: false,
                url: false,
                argument: Some("/tmp/quake".into()),
            }
        );
        assert!(parse_args(os(&["--smoke", "--join", "bad", "/tmp/quake"])).is_err());
        Ok(())
    }

    #[test]
    fn read_font_rejects_invalid_and_empty_files() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let empty = dir.path().join("empty.ttf");
        std::fs::write(&empty, b"")?;
        assert!(read_font(&empty).is_none());
        let invalid = dir.path().join("invalid.ttf");
        std::fs::write(&invalid, b"not a font")?;
        assert!(read_font(&invalid).is_none());
        assert!(!font()?.is_empty());
        Ok(())
    }

    #[test]
    fn launcher_starts_offline_and_ignores_invalid_links() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut lib = Library::new(dir.path().join("library"), true)?;
        assert_eq!(lib.games[0].title, "Star Catch");
        lib.query = "https://games.iris.to/#/invalid".into();
        assert!(action(&mut lib, Hit::Submit).is_err());
        assert!(!lib.busy());
        let demo = action(&mut lib, Hit::Play(0))?.unwrap();
        assert_eq!(demo.package.manifest.engine, "wasm-v1");
        assert!(demo.mode.is_empty());
        assert_eq!(std::fs::read_dir(dir.path())?.count(), 0);
        Ok(())
    }
    #[test]
    fn settings_can_switch_profiles_and_toggle_game_preferences_without_network() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut lib = Library::new(dir.path().join("library"), true)?;
        let layout = Layout::new((680, 460), &lib);
        assert!(lib.settings.prefs.account().is_none());
        let settings_btn = layout.hit_rect(Hit::Settings).unwrap();
        assert_eq!(
            layout.hit(
                settings_btn[0] + settings_btn[2] * 0.5,
                settings_btn[1] + settings_btn[3] * 0.5,
                &lib
            ),
            Some(Hit::Settings)
        );
        for hit in [Hit::Settings, Hit::Sound, Hit::Peers, Hit::Create] {
            action(&mut lib, hit)?;
        }
        assert!(dir.path().join("settings.json").is_file());
        let id = lib.settings.prefs.selected.clone().unwrap();
        action(&mut lib, Hit::Create)?;
        assert!(lib.options && lib.settings.prefs.muted && lib.settings.prefs.disable_peers);
        assert_ne!(lib.settings.prefs.selected.as_ref(), Some(&id));
        action(&mut lib, Hit::Switch)?;
        assert_eq!(lib.settings.prefs.selected.as_ref(), Some(&id));
        action(&mut lib, Hit::SignOut)?;
        assert!(lib.settings.prefs.account().is_none() && !lib.busy());
        action(&mut lib, Hit::Settings)?;
        action(&mut lib, Hit::Chat)?;
        let room = lib.lobby.as_mut().unwrap();
        assert!(!room.active() && room.send("offline").is_err());
        action(&mut lib, Hit::Chat)?;
        assert!(lib.lobby.is_none());
        Ok(())
    }

    #[test]
    fn settings_toggle_update_lookups_and_autoinstall_and_banner_hits_work() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut lib = Library::new(dir.path().join("library"), true)?;
        assert!(lib.settings.prefs.auto_check_updates);
        assert!(!lib.settings.prefs.auto_install_updates);
        assert!(!lib.settings.prefs.launch_on_startup);
        assert!(lib.settings.prefs.start_minimized);

        action(&mut lib, Hit::Settings)?;
        action(&mut lib, Hit::Tab(SettingsTab::System))?;
        let settings_layout = Layout::new((1024, 680), &lib);
        for expected in [
            Hit::LaunchOnStartup,
            Hit::StartMinimized,
            Hit::AutoCheckUpdates,
            Hit::AutoInstallUpdates,
            Hit::UpdateCheck,
        ] {
            let r = settings_layout.hit_rect(expected).unwrap();
            assert_eq!(
                settings_layout.hit(r[0] + r[2] * 0.5, r[1] + r[3] * 0.5, &lib),
                Some(expected)
            );
        }

        action(&mut lib, Hit::LaunchOnStartup)?;
        action(&mut lib, Hit::StartMinimized)?;
        action(&mut lib, Hit::AutoCheckUpdates)?;
        action(&mut lib, Hit::AutoInstallUpdates)?;
        assert!(lib.settings.prefs.launch_on_startup);
        assert!(!lib.settings.prefs.start_minimized);
        assert!(!lib.settings.prefs.auto_check_updates);
        assert!(lib.settings.prefs.auto_install_updates);

        // Return to library and simulate an available update banner.
        action(&mut lib, Hit::Settings)?;
        lib.update_view = iris_games::updater::UpdateView {
            step: iris_games::updater::UpdateStep::Available,
            current_version: "0.1.8".into(),
            version: "v0.1.9".into(),
            status: "Update v0.1.9 available".into(),
            detail: None,
            progress: None,
            busy: false,
            show_banner: true,
            can_check: true,
            can_dismiss: true,
            action_label: Some("Install".into()),
            secondary_action_label: None,
            quit_to_finish: false,
            last_checked_secs: None,
            diagnostic: None,
            haps_managed: false,
        };
        let layout = Layout::new((1024, 680), &lib);
        for expected in [
            Hit::UpdateDismiss,
            Hit::UpdateAction,
            Hit::AutoInstallUpdates,
            Hit::Play(0),
        ] {
            let r = layout.hit_rect(expected).unwrap();
            assert_eq!(
                layout.hit(r[0] + r[2] * 0.5, r[1] + r[3] * 0.5, &lib),
                Some(expected)
            );
        }

        // High-bandwidth sharing pill appears and supports one-click pause/resume.
        iris_games::store::bandwidth::set_sharing_paused(false);
        iris_games::store::bandwidth::record_upload(
            iris_games::store::bandwidth::PeerClass::LocalOrLan,
            3 * 1024 * 1024,
        );
        assert!(iris_games::store::bandwidth::sharing_snapshot().high_bandwidth);
        let share_layout = Layout::new((1024, 680), &lib);
        let sr = share_layout.hit_rect(Hit::ToggleSharingPause).unwrap();
        assert_eq!(
            share_layout.hit(sr[0] + sr[2] * 0.5, sr[1] + sr[3] * 0.5, &lib),
            Some(Hit::ToggleSharingPause)
        );
        action(&mut lib, Hit::ToggleSharingPause)?;
        assert!(iris_games::store::bandwidth::is_sharing_paused());
        action(&mut lib, Hit::ToggleSharingPause)?;
        assert!(!iris_games::store::bandwidth::is_sharing_paused());

        // Featured hero card + loading cancel banner work cleanly on Store view.
        lib.update_view.show_banner = false;
        lib.view = library::ViewKind::Store;
        lib.featured = vec![0];
        let featured_layout = Layout::with_state((1024, 680), &lib, true, false, false);
        assert!(featured_layout.hit_rect(Hit::CancelLoad).is_some());
        assert!(featured_layout.hit_rect(Hit::Play(0)).is_none());
        let featured_layout = Layout::new((1024, 680), &lib);
        for expected in [
            Hit::FeaturedPlay,
            Hit::FeaturedDetails,
            Hit::OpenListing(0),
            Hit::Play(0),
        ] {
            let r = featured_layout.hit_rect(expected).unwrap();
            assert_eq!(
                featured_layout.hit(r[0] + r[2] * 0.5, r[1] + r[3] * 0.5, &lib),
                Some(expected)
            );
        }
        Ok(())
    }

    #[test]
    fn fullscreen_shortcuts_and_home_escape_behave_cleanly() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut lib = Library::new(dir.path().join("library"), true)?;
        let key_event = |scancode: Key, keymod: Mod, repeat: bool| Event::KeyDown {
            timestamp: 0,
            window_id: 0,
            keycode: None,
            scancode: Some(scancode),
            keymod,
            repeat,
            which: 0,
            raw: 0,
        };
        assert!(is_fullscreen_shortcut(&key_event(
            Key::F11,
            Mod::NOMOD,
            false
        )));
        assert!(!is_fullscreen_shortcut(&key_event(
            Key::F11,
            Mod::NOMOD,
            true
        )));
        assert!(is_fullscreen_shortcut(&key_event(
            Key::Return,
            Mod::LALTMOD,
            false
        )));
        assert!(is_fullscreen_shortcut(&key_event(
            Key::KpEnter,
            Mod::RALTMOD,
            false
        )));
        assert!(!is_fullscreen_shortcut(&key_event(
            Key::Return,
            Mod::NOMOD,
            false
        )));

        let esc = key_event(Key::Escape, Mod::NOMOD, false);
        assert!(!escape_exits_fullscreen(&esc, &lib, false, false));
        assert!(escape_exits_fullscreen(&esc, &lib, false, true));
        assert!(!escape_exits_fullscreen(&esc, &lib, true, true));

        // Escape still clears search or closes Settings before exiting fullscreen.
        lib.query = "planet".into();
        assert!(!escape_exits_fullscreen(&esc, &lib, false, true));
        lib.query.clear();
        lib.options = true;
        assert!(!escape_exits_fullscreen(&esc, &lib, false, true));
        lib.options = false;
        assert!(escape_exits_fullscreen(&esc, &lib, false, true));
        Ok(())
    }

    #[test]
    fn mouse_and_toolbar_back_work_in_settings_and_sub_views() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut lib = Library::new(dir.path().join("library"), true)?;
        let mouse_event = |mouse_btn: MouseButton| Event::MouseButtonDown {
            timestamp: 0,
            window_id: 0,
            which: 0,
            mouse_btn,
            clicks: 1,
            x: 0.0,
            y: 0.0,
        };
        assert!(is_nav_back(&mouse_event(MouseButton::X1)));
        assert!(!is_nav_back(&mouse_event(MouseButton::X2)));
        assert!(is_nav_forward(&mouse_event(MouseButton::X2)));
        assert!(!is_nav_forward(&mouse_event(MouseButton::X1)));

        // Settings exposes a clickable Back button in the top bar and closes on Hit::Back.
        lib.options = true;
        let layout = Layout::new((1024, 680), &lib);
        assert!(layout.hit_rect(Hit::Back).is_some());
        action(&mut lib, Hit::Back)?;
        assert!(!lib.options);

        // Lobby also exposes Back in the top bar and closes on Hit::Back.
        lib.lobby = Some(iris_games::lobby::Lobby::new(&lib.settings.prefs));
        let lobby_layout = Layout::new((1024, 680), &lib);
        assert!(lobby_layout.hit_rect(Hit::Back).is_some());
        action(&mut lib, Hit::Back)?;
        assert!(lib.lobby.is_none());

        // Preview closes on Hit::Back.
        lib.preview = Some(0);
        action(&mut lib, Hit::Back)?;
        assert!(lib.preview.is_none());
        Ok(())
    }
}
