//! Host UI drawn after the last game command. This is intentionally outside
//! the guest input, command and networking APIs.
use crate::{Game, icons::Icon, library::Library, menu::Line};
use fontdue::Font;
use iris_games::{
    frame::Hud,
    net::{Access, Status, chat::ChatMessage, roster::PlayerRow},
    package::Control,
    renderer::{HOST_BRAND_TEXTURE, PLAYER_FACE_BASE},
};
use sdl3::{
    event::Event,
    gamepad::Button,
    keyboard::{Mod, Scancode as Key},
    mouse::MouseButton,
};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

#[derive(Default, Clone, Copy)]
pub struct VoiceSnapshot {
    pub capturing: bool,
    pub local_talking: bool,
    pub mic_level: f32,
    pub mic_no_signal: bool,
}

pub struct HudContext<'a> {
    pub status: Option<&'a Status>,
    pub fullscreen: bool,
    pub focused: bool,
    pub locked: bool,
    pub slow_banner: bool,
    pub voice: VoiceSnapshot,
    pub voice_error: Option<&'a str>,
    pub update: Option<&'a iris_games::game_watch::GameUpdateInfo>,
    pub show_floating_update: bool,
    pub updating: bool,
    pub avatars: &'a HashMap<String, u32>,
}

// HUD colors are ABGR.
const LIME: u32 = 0xff78ffd5;
const GOOD: u32 = 0xffa2f5a8;
const WARN: u32 = 0xff24bffb;
const BAD: u32 = 0xff7171f8;
const INK: u32 = 0xff1a0d0b;
const PANEL: u32 = 0xfa2a1816;
const WHITE: u32 = 0xfffffafa;
const MUTED: u32 = 0xffd8c6c2;
const DANGER_FG: u32 = 0xff9386ff;
const DANGER_BG: u32 = 0x2c7171f8;

fn latency_color(rtt_ms: Option<u32>, direct: Option<bool>) -> u32 {
    if let Some(rtt) = rtt_ms {
        if rtt < 50 {
            GOOD
        } else if rtt <= 120 {
            WARN
        } else {
            BAD
        }
    } else if direct == Some(false) {
        WARN
    } else {
        GOOD
    }
}

fn format_link_stat(rtt_ms: Option<u32>, direct: Option<bool>) -> Option<String> {
    match (rtt_ms, direct) {
        (Some(ms), Some(is_direct)) => Some(format!(
            "{ms} ms · {}",
            if is_direct { "Direct" } else { "Relay" }
        )),
        (Some(ms), None) => Some(format!("{ms} ms")),
        (None, Some(is_direct)) => Some(if is_direct { "Direct" } else { "Relay" }.into()),
        (None, None) => None,
    }
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub enum Page {
    #[default]
    Hidden,
    Menu,
    Chat,
    Controls,
    Multiplayer,
    Sessions,
    Profile,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Resume,
    Close,
    Page(Page),
    Copy,
    Messages,
    Sound,
    SocialGraph,
    Fps,
    ToggleSharingPause,
    Fullscreen,
    Browser,
    Library,
    Quit,
    Sensitivity(i8),
    Scroll(i8),
    Access,
    Limit(i8),
    Host,
    World,
    Join,
    Session(usize),
    RefreshSessions,
    Back,
    Pin,
    ShowPlayers,
    ToggleMutePeer(u16),
    KickPeer(u16),
    Leave,
    Solo,
    HudChat,
    OverlayHint,
    VoiceListen,
    VoiceSpeak,
    MicMode,
    CycleMic,
    ChatSend,
    ClickToPlay,
    WaitSlow,
    ApplyUpdate,
    DismissUpdate,
    ProfileField(u8),
    ProfileChooseImage,
    ProfileClearPicture,
    ProfileSave,
    ProfilePasteField,
    ProfileCreate,
    ProfilePasteKey,
    ProfileSwitch,
    ProfileSignOut,
}

pub struct Overlay {
    pub page: Page,
    pub pinned: bool,
    pub players: Vec<PlayerRow>,
    players_updated: Option<Instant>,
    pub chat_messages: Vec<ChatMessage>,
    pub all_chat_messages: Vec<ChatMessage>,
    pub chat_seq: u64,
    pub chat_unread: usize,
    pub chat_draft: String,
    pub profile_loaded_npub: Option<String>,
    pub profile_name_draft: String,
    pub profile_picture_draft: String,
    pub profile_image_path: Option<std::path::PathBuf>,
    pub profile_field: u8,
    pub muted_peers: std::collections::HashSet<u16>,
    pub muted_pubkeys: std::collections::HashSet<String>,
    pub unmuted_peers: std::collections::HashSet<u16>,
    pub unmuted_pubkeys: std::collections::HashSet<String>,
    pub access: Access,
    pub limit: u16,
    pub max: u16,
    controls: Vec<Control>,
    selected: Action,
    hits: Vec<(Action, [f32; 4])>,
    hud_hits: Vec<(Action, [f32; 4])>,
    offset: usize,
    toast: Option<(String, Instant)>,
    slow_snooze_until: Option<Instant>,
    slow_banner_visible: bool,
}

pub fn count(status: &Status) -> usize {
    1 + status.peers.len().max(status.peer_count as usize)
}

pub fn label(status: &Status) -> String {
    if !status.connected {
        return "Connecting…".into();
    }
    let n = count(status);
    if status.world || status.role != 1 {
        let kind = if status.world {
            "Shared world"
        } else {
            "Online"
        };
        format!(
            "{kind}  ·  {n} {}",
            if n == 1 { "player" } else { "players" }
        )
    } else {
        format!("Hosting  ·  {n} / {} players", status.max_players)
    }
}

fn binding(key: &str) -> &str {
    match key {
        "ShiftLeft" | "ShiftRight" => "Shift",
        "ControlLeft" | "ControlRight" => "Ctrl",
        "ArrowUp" => "Up",
        "ArrowDown" => "Down",
        "ArrowLeft" => "Left",
        "ArrowRight" => "Right",
        "Escape" => "Esc",
        "BracketLeft" => "[",
        "BracketRight" => "]",
        "Minus" => "-",
        "Equal" => "=",
        "Backquote" => "`",
        "Period" => ".",
        "Comma" => ",",
        "Slash" => "/",
        _ => key
            .strip_prefix("Digit")
            .or_else(|| key.strip_prefix("Key"))
            .filter(|s| s.len() == 1)
            .unwrap_or(key),
    }
}

impl Overlay {
    pub fn new(manifest: &iris_games::package::Manifest) -> Self {
        let ceiling = if manifest.net_mode == "mesh" { 9 } else { 64 };
        let max = manifest
            .max_players
            .unwrap_or(ceiling)
            .min(ceiling)
            .clamp(2, 64);
        Self {
            page: Page::Hidden,
            pinned: false,
            players: Vec::new(),
            players_updated: None,
            chat_messages: Vec::new(),
            all_chat_messages: Vec::new(),
            chat_seq: 0,
            chat_unread: 0,
            chat_draft: String::new(),
            profile_loaded_npub: None,
            profile_name_draft: String::new(),
            profile_picture_draft: String::new(),
            profile_image_path: None,
            profile_field: 0,
            muted_peers: std::collections::HashSet::new(),
            muted_pubkeys: std::collections::HashSet::new(),
            unmuted_peers: std::collections::HashSet::new(),
            unmuted_pubkeys: std::collections::HashSet::new(),
            access: Access::Link,
            limit: max,
            max,
            controls: manifest.controls.clone(),
            selected: Action::Resume,
            hits: Vec::new(),
            hud_hits: Vec::new(),
            offset: 0,
            toast: None,
            slow_snooze_until: None,
            slow_banner_visible: false,
        }
    }

    pub fn sync_profile_draft(&mut self, prefs: &iris_games::settings::Preferences, force: bool) {
        let Some(acct) = prefs.account() else {
            self.profile_loaded_npub = None;
            self.profile_name_draft.clear();
            self.profile_picture_draft.clear();
            self.profile_image_path = None;
            self.profile_field = 0;
            return;
        };
        if force || self.profile_loaded_npub.as_deref() != Some(acct.npub.as_str()) {
            self.profile_loaded_npub = Some(acct.npub.clone());
            self.profile_name_draft = acct.name.clone();
            self.profile_picture_draft = acct.picture.clone();
            self.profile_image_path = None;
        }
    }

    pub fn set_profile_image_path(&mut self, path: std::path::PathBuf) {
        self.profile_image_path = Some(path);
    }

    pub fn paste_into_profile_field(&mut self, text: &str) {
        let clean: String = text.chars().filter(|c| !c.is_control()).collect();
        if self.profile_field == 0 {
            let rem = iris_games::profile_edit::MAX_PROFILE_NAME_LENGTH
                .saturating_sub(self.profile_name_draft.chars().count());
            self.profile_name_draft.extend(clean.chars().take(rem));
        } else {
            let rem = 2048usize.saturating_sub(self.profile_picture_draft.chars().count());
            if !clean.is_empty() {
                self.profile_image_path = None;
            }
            self.profile_picture_draft.extend(clean.chars().take(rem));
        }
    }

    pub fn snooze_slow(&mut self) {
        self.slow_snooze_until = Some(Instant::now() + Duration::from_secs(15));
    }

    pub fn clear_slow_snooze(&mut self) {
        self.slow_snooze_until = None;
    }

    pub fn show_slow_banner(&self, busy_elapsed: Option<Duration>) -> bool {
        busy_elapsed.is_some_and(|d| d >= Duration::from_secs(4))
            && self
                .slow_snooze_until
                .is_none_or(|until| Instant::now() >= until)
    }

    pub fn sync_slow_banner(&mut self, visible: bool) -> bool {
        if self.slow_banner_visible == visible {
            return false;
        }
        self.slow_banner_visible = visible;
        true
    }

    pub fn open(&self) -> bool {
        self.page != Page::Hidden
    }

    pub fn is_peer_muted(
        &self,
        peer_id: u16,
        pubkey: Option<&str>,
        overmuted: Option<bool>,
        auto_mute_overmuted: bool,
    ) -> bool {
        if self.muted_peers.contains(&peer_id) {
            return true;
        }
        if let Some(pk) = pubkey
            && self.muted_pubkeys.contains(pk)
        {
            return true;
        }
        let is_overmuted = overmuted
            .unwrap_or_else(|| pubkey.is_some_and(iris_games::social::is_overmuted_cached));
        if auto_mute_overmuted && is_overmuted {
            if self.unmuted_peers.contains(&peer_id) {
                return false;
            }
            if let Some(pk) = pubkey
                && self.unmuted_pubkeys.contains(pk)
            {
                return false;
            }
            return true;
        }
        false
    }

    pub fn toggle_mute_peer(&mut self, peer_id: u16, auto_mute_overmuted: bool) -> bool {
        let (pubkey, overmuted) = self
            .players
            .iter()
            .find(|p| !p.is_self && p.peer_id == peer_id)
            .map(|p| (p.pubkey.clone(), p.overmuted))
            .unwrap_or((None, false));
        let currently_muted = self.is_peer_muted(
            peer_id,
            pubkey.as_deref(),
            Some(overmuted),
            auto_mute_overmuted,
        );
        if currently_muted {
            self.muted_peers.remove(&peer_id);
            if let Some(pk) = pubkey.as_deref() {
                self.muted_pubkeys.remove(pk);
            }
            if auto_mute_overmuted && overmuted {
                self.unmuted_peers.insert(peer_id);
                if let Some(pk) = pubkey {
                    self.unmuted_pubkeys.insert(pk);
                }
            }
        } else {
            self.unmuted_peers.remove(&peer_id);
            if let Some(pk) = pubkey.as_deref() {
                self.unmuted_pubkeys.remove(pk);
            }
            self.muted_peers.insert(peer_id);
            if let Some(pk) = pubkey {
                self.muted_pubkeys.insert(pk);
            }
        }
        self.refresh_visible_chat(auto_mute_overmuted);
        !currently_muted
    }

    pub fn refresh_visible_chat(&mut self, auto_mute_overmuted: bool) {
        self.chat_messages = self
            .all_chat_messages
            .iter()
            .filter(|m| {
                m.mine
                    || !self.is_peer_muted(
                        m.peer_id,
                        m.pubkey.as_deref(),
                        None,
                        auto_mute_overmuted,
                    )
            })
            .cloned()
            .collect();
    }

    pub fn clear_peer_mutes(&mut self) {
        self.muted_peers.clear();
        self.muted_pubkeys.clear();
        self.unmuted_peers.clear();
        self.unmuted_pubkeys.clear();
    }

    pub fn show(&mut self, page: Page) {
        self.page = page;
        if page == Page::Chat {
            self.chat_unread = 0;
        }
        self.players.clear();
        self.players_updated = None;
        self.offset = 0;
        self.hits.clear();
        self.selected = Action::Resume;
    }

    /// F1 opens Controls from play or any overlay page, and returns to the game from Controls.
    pub fn controls_key(&self) -> Action {
        if self.page == Page::Controls {
            Action::Resume
        } else {
            Action::Page(Page::Controls)
        }
    }

    pub fn hud_hit(&self, x: f32, y: f32) -> Option<Action> {
        self.hud_hits.iter().rev().find_map(|&(id, [l, t, w, h])| {
            (x >= l && x < l + w && y >= t && y < t + h).then_some(id)
        })
    }

    pub fn toast(&mut self, text: impl Into<String>) {
        self.toast = Some((text.into(), Instant::now() + Duration::from_secs(3)));
    }

    pub fn expire_toast(&mut self) -> bool {
        if self.timeout().is_some_and(|d| d.is_zero()) {
            self.toast = None;
            true
        } else {
            false
        }
    }

    pub fn timeout(&self) -> Option<Duration> {
        self.toast
            .as_ref()
            .map(|(_, end)| end.saturating_duration_since(Instant::now()))
    }

    pub fn event(&mut self, e: &Event) -> Option<Action> {
        use Action::*;
        let hit = |x: f32, y: f32| {
            self.hits.iter().find_map(|&(id, [l, t, w, h])| {
                (x >= l && x < l + w && y >= t && y < t + h).then_some(id)
            })
        };
        let next = match e {
            Event::MouseMotion { x, y, .. } => {
                if let Some(action) = hit(*x, *y) {
                    self.selected = action;
                }
                return None;
            }
            Event::MouseButtonDown {
                x,
                y,
                mouse_btn: MouseButton::Left,
                ..
            } => return hit(*x, *y),
            Event::MouseWheel { y, .. } if y.abs() > 0. => {
                return Some(Scroll(if *y > 0. { -1 } else { 1 }));
            }
            Event::KeyDown {
                scancode: Some(Key::Escape),
                repeat: false,
                ..
            }
            | Event::GamepadButtonDown {
                button: Button::East,
                ..
            } => return Some(Resume),
            Event::KeyDown {
                scancode: Some(Key::Backspace),
                ..
            } if self.page == self::Page::Chat => {
                self.chat_draft.pop();
                return None;
            }
            Event::KeyDown {
                scancode: Some(Key::Backspace),
                ..
            } if self.page == self::Page::Profile => {
                if self.profile_field == 0 {
                    self.profile_name_draft.pop();
                } else {
                    self.profile_picture_draft.pop();
                    self.profile_image_path = None;
                }
                return None;
            }
            Event::KeyDown {
                scancode: Some(Key::Tab),
                keymod,
                repeat: false,
                ..
            } if self.page == self::Page::Profile
                && !keymod.intersects(Mod::LSHIFTMOD | Mod::RSHIFTMOD) =>
            {
                self.profile_field = if self.profile_field == 0 { 1 } else { 0 };
                return None;
            }
            Event::KeyDown {
                scancode: Some(Key::V),
                keymod,
                repeat: false,
                ..
            } if self.page == self::Page::Profile
                && keymod
                    .intersects(Mod::LCTRLMOD | Mod::RCTRLMOD | Mod::LGUIMOD | Mod::RGUIMOD) =>
            {
                return Some(ProfilePasteField);
            }
            Event::KeyDown {
                scancode: Some(Key::Return | Key::KpEnter),
                repeat: false,
                ..
            } if self.page == self::Page::Chat => return Some(ChatSend),
            Event::KeyDown {
                scancode: Some(Key::Return | Key::KpEnter),
                repeat: false,
                ..
            } if self.page == self::Page::Profile => return Some(ProfileSave),
            Event::TextInput { text, .. } if self.page == self::Page::Chat => {
                for ch in text.chars() {
                    if !ch.is_control() && self.chat_draft.chars().count() < 240 {
                        self.chat_draft.push(ch);
                    }
                }
                return None;
            }
            Event::TextInput { text, .. } if self.page == self::Page::Profile => {
                self.paste_into_profile_field(text);
                return None;
            }
            Event::KeyDown {
                scancode: Some(Key::Space),
                ..
            } if matches!(self.page, self::Page::Chat | self::Page::Profile) => return None,
            Event::KeyDown {
                scancode: Some(Key::C),
                keymod,
                repeat: false,
                ..
            } if !matches!(self.page, self::Page::Chat | self::Page::Profile)
                && !keymod.intersects(
                    Mod::LCTRLMOD
                        | Mod::RCTRLMOD
                        | Mod::LALTMOD
                        | Mod::RALTMOD
                        | Mod::LGUIMOD
                        | Mod::RGUIMOD,
                ) =>
            {
                return Some(Page(self::Page::Controls));
            }
            Event::KeyDown {
                scancode: Some(Key::Return | Key::KpEnter | Key::Space),
                repeat: false,
                ..
            }
            | Event::GamepadButtonDown {
                button: Button::South,
                ..
            } => {
                return self
                    .hits
                    .iter()
                    .any(|(a, _)| *a == self.selected)
                    .then_some(self.selected);
            }
            Event::KeyDown {
                scancode: Some(Key::Up | Key::Left),
                ..
            } if !matches!(self.page, self::Page::Chat | self::Page::Profile) => -1,
            Event::GamepadButtonDown {
                button: Button::DPadUp | Button::DPadLeft,
                ..
            } => -1,
            Event::KeyDown {
                scancode: Some(Key::Down | Key::Right | Key::Tab),
                ..
            } if !matches!(self.page, self::Page::Chat | self::Page::Profile) => 1,
            Event::GamepadButtonDown {
                button: Button::DPadDown | Button::DPadRight,
                ..
            } => 1,
            _ => return None,
        };
        if !self.hits.is_empty() {
            let at = self
                .hits
                .iter()
                .position(|(id, _)| *id == self.selected)
                .unwrap_or(0);
            self.selected =
                self.hits[(at as isize + next).rem_euclid(self.hits.len() as isize) as usize].0;
        }
        None
    }

    pub fn refresh_players(&mut self, player: &iris_games::app::Player, full: bool) {
        if self
            .players_updated
            .is_none_or(|t| t.elapsed() >= Duration::from_millis(350))
        {
            self.players = if full {
                player.players()
            } else {
                player.hud_players(3)
            };
            self.players_updated = Some(Instant::now());
        }
    }

    pub fn scroll(&mut self, by: i8) {
        self.offset = self.offset.saturating_add_signed(by as isize);
    }
}

struct Painter<'a, 'b> {
    p: Line<'a>,
    ui: &'b mut Overlay,
}

impl Line<'_> {
    pub(crate) fn portrait(&mut self, index: usize, player: &PlayerRow, x: f32, y: f32, side: f32) {
        let tex =
            (player.avatar.is_some() && index < 64).then_some(PLAYER_FACE_BASE + index as u32);
        self.avatar(tex, x, y, side, player.checked);
    }

    pub(crate) fn pill(&mut self, rect: [f32; 4], color: u32) {
        let r = ((rect[3] * 0.5).floor() as usize).max(1);
        self.card(rect, color, r);
    }

    pub(crate) fn strong(&mut self, x: f32, y: f32, size: f32, color: u32, s: &str, width: f32) {
        self.text(x, y, size, color, s, width);
        if let Some(Hud::Text { flags, .. }) = self.hud.last_mut() {
            *flags = 1;
        }
    }

    pub(crate) fn sprite(&mut self, texture: u32, xywh: [f32; 4], uv: [f32; 4], color: u32) {
        self.hud.push(Hud::Sprite {
            texture,
            xywh,
            uv,
            color,
        });
    }

    pub(crate) fn clip(&mut self, xywh: [f32; 4]) {
        self.hud.push(Hud::Clip { xywh });
    }

    pub(crate) fn clear_clip(&mut self) {
        self.hud.push(Hud::Clip { xywh: [0.; 4] });
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ButtonTone {
    Normal,
    Primary,
    Danger,
}

impl Painter<'_, '_> {
    fn sidebar_button(
        &mut self,
        id: Action,
        rect: [f32; 4],
        text: &str,
        hint: &str,
        primary: bool,
    ) {
        let [x, y, w, h] = rect;
        self.ui.hits.push((id, rect));
        let selected = id == self.ui.selected;
        let active = id == Action::Page(self.ui.page)
            || (id == Action::Page(Page::Multiplayer) && self.ui.page == Page::Sessions);
        let icon = match id {
            Action::Resume => Some(Icon::Play),
            Action::Page(Page::Chat) => Some(Icon::Chat),
            Action::Copy => Some(Icon::Link),
            Action::Page(Page::Multiplayer) => Some(Icon::People),
            Action::Page(Page::Controls) => Some(Icon::Keyboard),
            Action::Messages => Some(Icon::Chat),
            Action::Browser => Some(Icon::Globe),
            Action::Library => Some(Icon::Library),
            Action::Quit => Some(Icon::Quit),
            _ => None,
        };
        if primary || selected || active || icon.is_none() {
            let bg = if primary {
                LIME
            } else if selected {
                0x66544f80
            } else if active {
                0x37ffffff
            } else {
                0x19ffffff
            };
            self.p.pill(rect, bg);
        }
        if selected && !primary {
            self.p.pill([x + 4., y + 8., 4., h - 16.], LIME);
        }
        let xpad = if icon.is_some() { 42. } else { 14. };
        let size = if w < 170. {
            14.
        } else if icon.is_some() && w < 230. {
            15.
        } else {
            16.
        };
        let top = self.p.text_top(y + h * 0.5, size);
        let chevron = hint == ">";
        let hint_w = if hint.is_empty() {
            0.
        } else if chevron {
            24.
        } else {
            self.p.measure(13., hint) + 14.
        };
        let fg = if primary { INK } else { WHITE };
        if let Some(symbol) = icon {
            self.p.center_icon([x + 12., y, 20., h], 20., symbol, fg);
        }
        if id == Action::SocialGraph {
            self.p
                .strong(x + xpad, y + h * 0.5 - 15., 14., fg, text, w - 2. * xpad);
            self.p
                .text(x + xpad, y + h * 0.5, 12., MUTED, hint, w - 2. * xpad);
            return;
        }
        self.p
            .strong(x + xpad, top, size, fg, text, w - xpad - hint_w - 6.);
        if chevron {
            self.p.center_icon(
                [x + w - 28., y, 20., h],
                12.,
                Icon::Forward,
                if primary { INK } else { MUTED },
            );
        } else if !hint.is_empty() {
            self.p.text(
                x + w - hint_w,
                self.p.text_top(y + h * 0.5, 13.),
                13.,
                if primary { INK } else { MUTED },
                hint,
                hint_w,
            );
        }
    }

    fn button(&mut self, id: Action, rect: [f32; 4], text: &str, hint: &str, primary: bool) {
        let tone = if primary {
            ButtonTone::Primary
        } else {
            ButtonTone::Normal
        };
        self.panel_button(id, rect, text, hint, None, tone);
    }

    fn panel_button(
        &mut self,
        id: Action,
        rect: [f32; 4],
        text: &str,
        hint: &str,
        icon: Option<Icon>,
        tone: ButtonTone,
    ) {
        let [x, y, w, h] = rect;
        self.ui.hits.push((id, rect));
        let selected = id == self.ui.selected;
        let bg = match tone {
            ButtonTone::Primary => LIME,
            ButtonTone::Danger => {
                if selected {
                    0x66544f80
                } else {
                    DANGER_BG
                }
            }
            ButtonTone::Normal => {
                if selected {
                    0x66544f80
                } else {
                    0x19ffffff
                }
            }
        };
        self.p.pill(rect, bg);
        if selected && tone != ButtonTone::Primary {
            self.p.pill([x + 4., y + 7., 4., (h - 14.).max(8.)], LIME);
        }
        let fg = match tone {
            ButtonTone::Primary => INK,
            ButtonTone::Danger => DANGER_FG,
            ButtonTone::Normal => WHITE,
        };
        let size = if h <= 30. || w < 150. {
            13.5
        } else if w < 210. {
            14.5
        } else {
            15.
        };
        if hint.is_empty() {
            if let Some(symbol) = icon {
                let icon_size = if h <= 32. { 15. } else { 16. };
                let avail = (w - 36.).max(0.);
                let tw = self.p.measure(size, text).min(avail);
                let left = x + (w - tw - icon_size - 8.) * 0.5;
                self.p
                    .center_icon([left, y, icon_size, h], icon_size, symbol, fg);
                self.p.strong(
                    left + icon_size + 8.,
                    self.p.text_top(y + h * 0.5, size),
                    size,
                    fg,
                    text,
                    avail,
                );
            } else {
                self.p.text_centered(rect, size, fg, text, true);
            }
            return;
        }
        let chevron = hint == ">";
        let xpad = if icon.is_some() { 38. } else { 14. };
        let hint_w = if chevron {
            24.
        } else {
            self.p.measure(13., hint) + 14.
        };
        if let Some(symbol) = icon {
            self.p.center_icon([x + 12., y, 18., h], 16., symbol, fg);
        }
        self.p.strong(
            x + xpad,
            self.p.text_top(y + h * 0.5, size),
            size,
            fg,
            text,
            (w - xpad - hint_w - 6.).max(20.),
        );
        if chevron {
            self.p.center_icon(
                [x + w - 28., y, 20., h],
                12.,
                Icon::Forward,
                if tone == ButtonTone::Primary {
                    INK
                } else {
                    MUTED
                },
            );
        } else {
            self.p.text(
                x + w - hint_w,
                self.p.text_top(y + h * 0.5, 13.),
                13.,
                if tone == ButtonTone::Primary {
                    INK
                } else {
                    MUTED
                },
                hint,
                hint_w,
            );
        }
    }

    fn setting_row(&mut self, id: Action, rect: [f32; 4], label: &str, value: &str) {
        let [x, y, w, h] = rect;
        self.ui.hits.push((id, rect));
        let selected = id == self.ui.selected;
        self.p
            .pill(rect, if selected { 0x66544f80 } else { 0x19ffffff });
        if selected {
            self.p.pill([x + 4., y + 7., 4., (h - 14.).max(8.)], LIME);
        }
        let vw = self.p.measure(14., value).min((w - 130.).max(40.));
        self.p.strong(
            x + 14.,
            self.p.text_top(y + h * 0.5, 14.5),
            14.5,
            WHITE,
            label,
            (w - vw - 52.).max(40.),
        );
        self.p.strong(
            x + w - vw - 30.,
            self.p.text_top(y + h * 0.5, 14.),
            14.,
            LIME,
            value,
            vw + 2.,
        );
        self.p
            .center_icon([x + w - 28., y, 20., h], 12., Icon::Forward, MUTED);
    }

    fn controls(&mut self, [x, y, w, h]: [f32; 4], sensitivity: Option<f32>) {
        self.p.strong(x, y, 22., WHITE, "Controls", w);
        let mut top = y + 42.;
        if let Some(value) = sensitivity {
            self.p
                .text(x, top + 5., 15., WHITE, "Mouse sensitivity", w - 155.);
            self.button(
                Action::Sensitivity(-1),
                [x + w - 152., top, 36., 29.],
                "-",
                "",
                false,
            );
            self.button(
                Action::Sensitivity(0),
                [x + w - 108., top, 69., 29.],
                &format!("{value:.2}×"),
                "",
                false,
            );
            self.button(
                Action::Sensitivity(1),
                [x + w - 34., top, 34., 29.],
                "+",
                "",
                false,
            );
            self.p.rect([x, top + 40., w, 3.], 0x25ffffff);
            self.p
                .rect([x, top + 40., w * (value - 0.1) / 2.9, 3.], LIME);
            top += 61.;
        }
        let bottom = y + h - 45.;
        let columns = if w >= 475. { 2 } else { 1 };
        let rows = ((bottom - top) / 30.).floor().max(1.) as usize;
        let controls = &self.ui.controls;
        let end = controls.len().saturating_sub(rows * columns);
        self.ui.offset = self.ui.offset.min(end);
        let per_col = w / columns as f32;
        for (i, c) in controls
            .iter()
            .skip(self.ui.offset)
            .take(rows * columns)
            .enumerate()
        {
            let column = i / rows;
            let x = x + column as f32 * per_col;
            let y = top + (i % rows) as f32 * 30.;
            let key = binding(&c.key);
            let kw = (key
                .chars()
                .map(|ch| self.p.font.metrics(ch, 13.).advance_width)
                .sum::<f32>()
                + 15.)
                .clamp(28., 100.);
            self.p.pill([x, y, kw, 24.], 0x19ffffff);
            self.p.strong(x + 8., y + 4., 13., WHITE, key, kw - 6.);
            let gap = (kw + 8.).max(63.);
            self.p
                .text(x + gap, y + 4., 14., WHITE, &c.action, per_col - gap);
        }
        self.p.rect([x, bottom, w, 1.], 0x22ffffff);
        let room = w - if end > 0 { 86. } else { 0. };
        let keys = [
            "F1 Controls  ·  Shift+Tab Menu  ·  T Chat  ·  V PTT  ·  F11 Fullscreen",
            "F1 Controls  ·  Shift+Tab Menu  ·  T Chat  ·  V PTT",
            "F1 Controls  ·  Shift+Tab Menu",
        ]
        .into_iter()
        .find(|keys| self.p.measure(13., keys) <= room)
        .unwrap_or("F1 Controls");
        self.p.text(x, bottom + 15., 13., MUTED, keys, room);
        if end > 0 {
            self.button(
                Action::Scroll(-1),
                [x + w - 80., bottom + 9., 36., 30.],
                "↑",
                "",
                false,
            );
            self.button(
                Action::Scroll(1),
                [x + w - 36., bottom + 9., 36., 30.],
                "↓",
                "",
                false,
            );
        }
    }

    fn session_chat(
        &mut self,
        [x, y, w, h]: [f32; 4],
        lib: &Library,
        voice: VoiceSnapshot,
        voice_error: Option<&str>,
    ) {
        let prefs = &lib.settings.prefs;
        self.p.strong(x, y, 21., WHITE, "Session chat", w - 114.);
        self.button(
            Action::HudChat,
            [x + w - 108., y - 3., 108., 28.],
            if prefs.hud_chat {
                "HUD: On"
            } else {
                "HUD: Off"
            },
            "",
            prefs.hud_chat,
        );
        let mut top = y + 34.;
        let gap = 6.;
        let bw = ((w - gap * 2.) / 3.).floor();
        let mic_label = if !prefs.voice_speak {
            "Mic off"
        } else if prefs.mic_mode == "open" {
            "Mic on"
        } else {
            "Mic (V)"
        };
        self.button(
            Action::VoiceSpeak,
            [x, top, bw, 30.],
            mic_label,
            "",
            prefs.voice_speak,
        );
        self.panel_button(
            Action::VoiceListen,
            [x + bw + gap, top, bw, 30.],
            if prefs.voice_listen {
                "Listening"
            } else {
                "Voice muted"
            },
            "",
            None,
            if prefs.voice_listen {
                ButtonTone::Normal
            } else {
                ButtonTone::Danger
            },
        );
        self.button(
            Action::MicMode,
            [x + (bw + gap) * 2., top, w - (bw + gap) * 2., 30.],
            if prefs.mic_mode == "open" {
                "Always on"
            } else {
                "Push to talk"
            },
            "",
            false,
        );
        top += 36.;
        let mic_name = if prefs.mic_device_id.is_empty() {
            "System default"
        } else {
            prefs.mic_device_id.as_str()
        };
        self.button(
            Action::CycleMic,
            [x, top, w, 28.],
            &format!("Mic: {mic_name}"),
            "Change",
            false,
        );
        top += 34.;
        if voice.capturing {
            let level = voice.mic_level.clamp(0.0, 1.0);
            self.p.pill([x, top, w, 6.], 0x26ffffff);
            if level > 0.01 {
                let fill_color = if voice.mic_no_signal {
                    WARN
                } else if voice.local_talking {
                    LIME
                } else {
                    GOOD
                };
                self.p.pill([x, top, (w * level).max(6.), 6.], fill_color);
            }
            top += 10.;
            if voice.mic_no_signal {
                self.p.text(
                    x,
                    top,
                    12.,
                    WARN,
                    "No mic signal — check input device or mute",
                    w,
                );
                top += 16.;
            }
        }
        if let Some(err) = voice_error {
            self.p.text(x, top, 12., BAD, err, w);
            top += 16.;
        }
        let footer_h = 62.;
        let log_h = (y + h - top - footer_h).max(52.);
        self.p.card([x, top, w, log_h], 0x55000000, 14);
        let max_lines = ((log_h - 14.) / 20.).floor().max(1.) as usize;
        if self.ui.chat_messages.is_empty() {
            self.p.text(
                x + 12.,
                top + 12.,
                13.,
                MUTED,
                "Say hello to players in this game.",
                w - 24.,
            );
        } else {
            let total = self.ui.chat_messages.len();
            let start = total.saturating_sub(max_lines);
            for (i, msg) in self.ui.chat_messages[start..].iter().enumerate() {
                let ly = top + 9. + i as f32 * 20.;
                let clock = crate::chat::format_chat_clock(msg.created_at);
                let time_w = clock
                    .as_deref()
                    .map(|t| {
                        t.chars()
                            .map(|ch| self.p.font.metrics(ch, 11.5).advance_width)
                            .sum::<f32>()
                            + 10.
                    })
                    .unwrap_or(0.);
                let body_w = (w - 24. - time_w).max(60.);
                let prefix = if msg.is_host {
                    format!("{} (Host): ", msg.name)
                } else {
                    format!("{}: ", msg.name)
                };
                let pw = prefix
                    .chars()
                    .map(|ch| self.p.font.metrics(ch, 13.).advance_width)
                    .sum::<f32>()
                    .min(body_w * 0.45);
                self.p.strong(
                    x + 12.,
                    ly,
                    13.,
                    if msg.mine { LIME } else { WHITE },
                    &prefix,
                    pw + 2.,
                );
                self.p.text(
                    x + 12. + pw,
                    ly,
                    13.,
                    0xffeef2ff,
                    &msg.text,
                    (body_w - pw).max(20.),
                );
                if let Some(t) = clock {
                    self.p.text(
                        x + w - 12. - (time_w - 10.),
                        ly + 1.,
                        11.5,
                        MUTED,
                        &t,
                        time_w,
                    );
                }
            }
        }
        let input_y = top + log_h + 8.;
        self.p.pill([x, input_y, w - 88., 34.], 0x44000000);
        let placeholder = if self.ui.chat_draft.is_empty() {
            "Message players in this game…"
        } else {
            &self.ui.chat_draft
        };
        self.p.text(
            x + 14.,
            input_y + 9.,
            13.5,
            if self.ui.chat_draft.is_empty() {
                MUTED
            } else {
                WHITE
            },
            placeholder,
            w - 114.,
        );
        self.button(
            Action::ChatSend,
            [x + w - 80., input_y, 80., 34.],
            "Send",
            "",
            !self.ui.chat_draft.trim().is_empty(),
        );
        self.p.text(
            x + 2.,
            input_y + 40.,
            12.,
            MUTED,
            "Only current players can read this chat. It clears on exit.",
            w - 4.,
        );
    }

    fn profile(&mut self, [x, y, w, _h]: [f32; 4], lib: &Library, avatars: &HashMap<String, u32>) {
        use Action::*;
        let Some(acct) = lib.settings.prefs.account() else {
            self.p.strong(x, y, 22., WHITE, "Profile", w);
            self.p.wrap_text(
                x,
                y + 38.,
                14.,
                20.,
                MUTED,
                "Create a profile or sign in with a secret key to set your display name and picture across games.",
                w,
                3,
            );
            self.button(
                ProfileCreate,
                [x, y + 106., 158., 38.],
                "Create profile",
                "",
                true,
            );
            self.button(
                ProfilePasteKey,
                [x + 168., y + 106., 178., 38.],
                "Paste secret key",
                "",
                false,
            );
            return;
        };

        let mut header_right = x + w;
        self.panel_button(
            ProfileSignOut,
            [header_right - 84., y - 3., 84., 30.],
            "Sign out",
            "",
            None,
            ButtonTone::Normal,
        );
        header_right -= 92.;
        if lib.settings.prefs.profiles.len() > 1 {
            self.panel_button(
                ProfileSwitch,
                [header_right - 78., y - 3., 78., 30.],
                "Switch",
                "",
                None,
                ButtonTone::Normal,
            );
            header_right -= 86.;
        }
        self.p.strong(
            x,
            y,
            21.,
            WHITE,
            "Edit profile",
            (header_right - x).max(80.),
        );

        let self_tex = iris_games::net::roster::pubkey_hex(&acct.npub)
            .and_then(|hex| avatars.get(&hex).copied());
        let row_y = y + 38.;
        self.p.avatar(self_tex, x, row_y, 44., false);
        let choose_label = if self.ui.profile_image_path.is_some() {
            "Change image…"
        } else {
            "Choose image…"
        };
        let choose_w = 140.;
        self.button(
            ProfileChooseImage,
            [x + 56., row_y + 1., choose_w, 30.],
            choose_label,
            "",
            false,
        );
        let has_pic = self.ui.profile_image_path.is_some()
            || !self.ui.profile_picture_draft.trim().is_empty();
        if has_pic {
            self.panel_button(
                ProfileClearPicture,
                [x + 56. + choose_w + 8., row_y + 1., 68., 30.],
                "Clear",
                "",
                None,
                ButtonTone::Normal,
            );
        }
        let pic_hint = self
            .ui
            .profile_image_path
            .as_ref()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            .map(|n| format!("Selected: {n}"))
            .unwrap_or_else(|| "PNG, JPEG, WebP, or GIF".to_owned());
        self.p.text(
            x + 56.,
            row_y + 36.,
            12.,
            if self.ui.profile_image_path.is_some() {
                LIME
            } else {
                MUTED
            },
            &pic_hint,
            (w - 56.).max(80.),
        );

        let name_y = y + 98.;
        self.p.strong(x, name_y, 13., MUTED, "Display name", w);
        let name_rect = [x, name_y + 20., w, 34.];
        self.ui.hits.push((ProfileField(0), name_rect));
        self.p.pill(
            name_rect,
            if self.ui.profile_field == 0 {
                0x55393055
            } else {
                0x44000000
            },
        );
        if self.ui.profile_field == 0 {
            self.p.round_outline(name_rect, 0x9978ffd5, 17);
        }
        let name_text = if self.ui.profile_name_draft.is_empty() {
            "Display name"
        } else {
            &self.ui.profile_name_draft
        };
        self.p.text(
            x + 14.,
            name_y + 29.,
            14.,
            if self.ui.profile_name_draft.is_empty() {
                MUTED
            } else {
                WHITE
            },
            name_text,
            (w - 28.).max(60.),
        );

        let pic_y = y + 164.;
        self.p.strong(x, pic_y, 13., MUTED, "Picture URL", w);
        let pic_rect = [x, pic_y + 20., w, 34.];
        self.ui.hits.push((ProfileField(1), pic_rect));
        self.p.pill(
            pic_rect,
            if self.ui.profile_field == 1 {
                0x55393055
            } else {
                0x44000000
            },
        );
        if self.ui.profile_field == 1 {
            self.p.round_outline(pic_rect, 0x9978ffd5, 17);
        }
        let pic_text = if self.ui.profile_picture_draft.is_empty() {
            "https://…   (Ctrl+V to paste)"
        } else {
            &self.ui.profile_picture_draft
        };
        self.p.text(
            x + 14.,
            pic_y + 29.,
            13.5,
            if self.ui.profile_picture_draft.is_empty() {
                MUTED
            } else {
                WHITE
            },
            pic_text,
            (w - 28.).max(60.),
        );

        let save_y = y + 232.;
        let edit = &lib.settings.profile_edit;
        let dirty = self.ui.profile_image_path.is_some()
            || self.ui.profile_name_draft.trim() != acct.name
            || self.ui.profile_picture_draft.trim() != acct.picture;
        self.button(
            ProfileSave,
            [x, save_y, 140., 36.],
            if edit.saving {
                "Saving…"
            } else {
                "Save profile"
            },
            "",
            !edit.saving && dirty,
        );
        if let Some(err) = edit.error.as_deref() {
            self.p
                .text(x + 152., save_y + 10., 13., BAD, err, (w - 152.).max(60.));
        } else if let Some(status) = edit.status.as_deref() {
            self.p.text(
                x + 152.,
                save_y + 10.,
                13.,
                LIME,
                status,
                (w - 152.).max(60.),
            );
        }
    }

    fn multiplayer(
        &mut self,
        [x, y, w, h]: [f32; 4],
        status: Option<&Status>,
        lib: &Library,
        local_talking: bool,
        avatars: &HashMap<String, u32>,
    ) {
        use Action::*;
        let left = x;
        let right = x + w;
        if status.is_none() && self.ui.page == crate::overlay::Page::Sessions {
            let loading = lib.issue.as_ref().is_some_and(|i| i.loading);
            self.p.strong(x, y, 22., WHITE, "Open sessions", w - 108.);
            self.panel_button(
                RefreshSessions,
                [right - 100., y - 3., 100., 32.],
                if loading { "Checking…" } else { "Refresh" },
                "",
                None,
                ButtonTone::Normal,
            );
            let mut top = y + 42.;
            let bottom = y + h - 38.;
            if let Some(issue) = &lib.issue {
                if issue.sessions.is_empty() {
                    self.p.text(
                        x,
                        top + 4.,
                        14.5,
                        MUTED,
                        if issue.loading {
                            "Looking for open sessions…"
                        } else {
                            "No open sessions right now."
                        },
                        w,
                    );
                } else {
                    let max_rows = ((bottom - 8. - top) / 58.).floor().max(1.) as usize;
                    for (i, s) in issue.sessions.iter().take(max_rows).enumerate() {
                        let rect = [x, top, w, 50.];
                        let id = Session(i);
                        self.ui.hits.push((id, rect));
                        let selected = id == self.ui.selected;
                        self.p
                            .card(rect, if selected { 0x66544f80 } else { 0x19ffffff }, 12);
                        if selected {
                            self.p.pill([x + 4., top + 8., 4., 34.], LIME);
                        }
                        let host_tex = s
                            .host_pubkey
                            .as_deref()
                            .and_then(|pk| avatars.get(pk).copied());
                        self.p
                            .avatar(host_tex, x + 12., top + 12., 26., s.host_badge.is_some());
                        self.p
                            .strong(x + 48., top + 8., 14.5, WHITE, &s.host, (w - 140.).max(60.));
                        self.p.text(
                            x + 48.,
                            top + 28.,
                            12.5,
                            MUTED,
                            &s.detail,
                            (w - 140.).max(60.),
                        );
                        let join_r = [right - 84., top + 9., 74., 32.];
                        self.p.pill(join_r, LIME);
                        self.p.text_centered(join_r, 13.5, INK, "Join", true);
                        top += 58.;
                    }
                }
            }
            self.panel_button(
                Back,
                [x, bottom, w, 38.],
                "Back",
                "",
                Some(Icon::Back),
                ButtonTone::Normal,
            );
            return;
        }
        self.p.strong(
            x,
            y,
            if status.is_some() && w < 420. {
                20.
            } else {
                22.
            },
            WHITE,
            "Multiplayer",
            if status.is_some() { w - 258. } else { w },
        );
        let compact_panel = h < 330.;
        let btn_h = if compact_panel { 36. } else { 38. };
        let stride = if compact_panel { 43. } else { 46. };
        let mut top = y + if compact_panel { 34. } else { 42. };
        let row = |y| [left, y, w, btn_h];
        if let Some(status) = status {
            self.button(
                ShowPlayers,
                [right - 252., y - 4., 120., 34.],
                if lib.settings.prefs.show_players {
                    "Hide players"
                } else {
                    "Show players"
                },
                "",
                lib.settings.prefs.show_players,
            );
            self.button(
                Pin,
                [right - 124., y - 4., 124., 34.],
                if self.ui.pinned {
                    "Pinned"
                } else {
                    "Pin session"
                },
                "",
                self.ui.pinned,
            );
            let mode_note = if status.world {
                "Shared world"
            } else if status.role == 1 {
                match status.access.as_str() {
                    "open" => {
                        if status.listed {
                            "Open · Listed"
                        } else {
                            "Open"
                        }
                    }
                    "follows" => {
                        if status.listed {
                            "Follows · Listed"
                        } else {
                            "Follows"
                        }
                    }
                    "fof" => {
                        if status.listed {
                            "Friends of friends · Listed"
                        } else {
                            "Friends of friends"
                        }
                    }
                    _ => "Invite link",
                }
            } else {
                "Connected"
            };
            self.p.text(
                x,
                top,
                14.,
                MUTED,
                &format!("{mode_note}  ·  Play continues while the overlay is open."),
                w,
            );
            top += 30.;
            let hosting = !status.world && status.role == 1;
            if hosting && self.ui.max > 2 {
                self.p
                    .text(x, top + 8., 15., WHITE, "Max players", w - 160.);
                self.button(Limit(-1), [right - 160., top, 36., 34.], "-", "", false);
                self.p.text_centered(
                    [right - 120., top, 80., 34.],
                    15.,
                    WHITE,
                    &format!("{} / {}", status.max_players, self.ui.max),
                    true,
                );
                self.button(Limit(1), [right - 36., top, 36., 34.], "+", "", false);
                top += 46.;
            }
            let rows = ((y + h - top - 46.) / 32.).floor().max(1.) as usize;
            let end = self.ui.players.len().saturating_sub(rows);
            self.ui.offset = self.ui.offset.min(end);
            let start = self.ui.offset;
            let count_visible = self.ui.players.len().saturating_sub(start).min(rows);
            for i in 0..count_visible {
                let idx = start + i;
                let t = top + i as f32 * 32.;
                let (peer_id, is_self, is_host, speaking, overmuted, rtt_ms, direct, name, pubkey) = {
                    let player = &self.ui.players[idx];
                    (
                        player.peer_id,
                        player.is_self,
                        player.is_host,
                        player.speaking,
                        player.overmuted,
                        player.rtt_ms,
                        player.direct,
                        player.name.clone(),
                        player.pubkey.clone(),
                    )
                };
                self.p.portrait(idx, &self.ui.players[idx], x, t, 24.);
                let mut end_x = right - if end > 0 { 44. } else { 0. };
                let peer_muted = !is_self
                    && self.ui.is_peer_muted(
                        peer_id,
                        pubkey.as_deref(),
                        Some(overmuted),
                        lib.settings.prefs.auto_mute_overmuted,
                    );
                if !is_self {
                    if hosting && peer_id > 0 {
                        let kw = 52.;
                        end_x -= kw + 6.;
                        self.panel_button(
                            KickPeer(peer_id),
                            [end_x, t - 2., kw, 28.],
                            "Kick",
                            "",
                            None,
                            ButtonTone::Danger,
                        );
                    }
                    let mw = if peer_muted { 62. } else { 54. };
                    end_x -= mw + 6.;
                    self.panel_button(
                        ToggleMutePeer(peer_id),
                        [end_x, t - 2., mw, 28.],
                        if peer_muted { "Muted" } else { "Mute" },
                        "",
                        None,
                        if peer_muted {
                            ButtonTone::Danger
                        } else {
                            ButtonTone::Normal
                        },
                    );
                }
                if is_host {
                    end_x -= 38.;
                    self.p.text(end_x, t + 5., 13., MUTED, "Host", 38.);
                }
                if let Some(stat) = format_link_stat(rtt_ms, direct) {
                    let stat_w = (stat
                        .chars()
                        .map(|ch| self.p.font.metrics(ch, 12.).advance_width)
                        .sum::<f32>()
                        + 12.)
                        .min(130.);
                    end_x -= stat_w;
                    self.p.text(
                        end_x,
                        t + 5.,
                        12.,
                        latency_color(rtt_ms, direct),
                        &stat,
                        stat_w,
                    );
                }
                if is_self && name != "You" {
                    end_x -= 34.;
                    self.p.text(end_x, t + 5., 13., LIME, "You", 34.);
                }
                if !peer_muted && (speaking || (is_self && local_talking)) {
                    end_x -= 40.;
                    self.p.strong(end_x, t + 5., 12., LIME, "MIC", 38.);
                }
                self.p.text(
                    x + 33.,
                    t + 4.,
                    15.,
                    if peer_muted { MUTED } else { WHITE },
                    &name,
                    (end_x - x - 38.).max(24.),
                );
            }
            if end > 0 {
                self.button(Scroll(-1), [right - 38., top, 38., 32.], "↑", "", false);
                self.button(
                    Scroll(1),
                    [right - 38., top + 38., 38., 32.],
                    "↓",
                    "",
                    false,
                );
            }
            let bottom = y + h - btn_h;
            if hosting {
                let half = (w - 8.) * 0.5;
                self.panel_button(
                    Leave,
                    [x, bottom, half, btn_h],
                    "Stop hosting",
                    "",
                    None,
                    ButtonTone::Danger,
                );
                self.panel_button(
                    Solo,
                    [right - half, bottom, half, btn_h],
                    "Play solo",
                    "",
                    None,
                    ButtonTone::Danger,
                );
            } else {
                self.panel_button(Solo, row(bottom), "Play solo", "", None, ButtonTone::Danger);
            }
            return;
        }
        let access = match self.ui.access {
            iris_games::net::Access::Link => "Invite link",
            iris_games::net::Access::Open => "Open · Listed",
            iris_games::net::Access::Follows => "People you follow",
            iris_games::net::Access::Fof => "Friends of friends",
        };
        self.setting_row(Access, row(top), "Access", access);
        top += stride;
        if self.ui.max > 2 {
            let step_h = if compact_panel { 32. } else { 34. };
            self.p.text(
                x + 14.,
                self.p.text_top(top + step_h * 0.5, 14.5),
                14.5,
                WHITE,
                "Max players",
                w - 176.,
            );
            self.button(Limit(-1), [right - 160., top, 36., step_h], "-", "", false);
            self.p.text_centered(
                [right - 120., top, 80., step_h],
                14.5,
                WHITE,
                &format!("{} / {}", self.ui.limit, self.ui.max),
                true,
            );
            self.button(Limit(1), [right - 36., top, 36., step_h], "+", "", false);
            top += step_h + if compact_panel { 8. } else { 10. };
        }
        self.panel_button(
            Host,
            row(top),
            "Host online",
            "",
            Some(Icon::People),
            ButtonTone::Primary,
        );
        top += stride;
        self.panel_button(
            World,
            row(top),
            "Create shared world",
            "",
            Some(Icon::Globe),
            ButtonTone::Normal,
        );
        top += stride;
        self.panel_button(
            Join,
            row(top),
            "Join from clipboard",
            "",
            Some(Icon::Link),
            ButtonTone::Normal,
        );
        top += stride;
        self.panel_button(
            Page(crate::overlay::Page::Sessions),
            row(top),
            "Open sessions",
            "",
            Some(Icon::People),
            ButtonTone::Normal,
        );
    }
}

/// Append host-only commands after guest commands, then remove them after presentation.
pub fn draw(game: &mut Game, lib: &Library, size: (u32, u32), font: &Font, ctx: HudContext<'_>) {
    let status = ctx.status;
    let fullscreen = ctx.fullscreen;
    let wants_lock = game.wants_pointer_lock();
    let (w, h) = (size.0 as f32, size.1 as f32);
    let mut p = Line {
        font,
        hud: std::mem::take(&mut game.frame.hud),
    };
    // Guest clipping must never hide host controls or player portraits.
    p.clear_clip();
    let ui = &mut game.ui;
    ui.hud_hits.clear();
    let want_full_players = ui.page == Page::Multiplayer && status.is_some_and(|s| s.connected);
    let want_hud_players = !ui.open()
        && lib.settings.prefs.show_players
        && status.is_some_and(|s| s.connected && count(s) > 1);
    if want_full_players || want_hud_players {
        ui.refresh_players(&game.player, want_full_players);
    } else {
        ui.players.clear();
        ui.players_updated = None;
    }
    if ui.open() {
        let compact = h < 595.;
        let margin = if w < 860. || compact { 18. } else { 40. };
        let side = (w * 0.29).clamp(210., 320.);
        for i in 0..96 {
            let t = i as f32 / 96.;
            p.rect(
                [
                    (w * t).floor(),
                    0.,
                    (w * (i + 1) as f32 / 96.).floor() - (w * t).floor(),
                    h,
                ],
                (INK & 0x00ffffff) | (((250. - 165. * t) as u32) << 24),
            );
        }
        let header = if compact { 14. } else { 26. };
        p.sprite(
            HOST_BRAND_TEXTURE,
            [margin, header + 5., 26., 26.],
            [0., 0., 1., 1.],
            0xffffffff,
        );
        p.strong(
            margin + 34.,
            header + 8.,
            17.,
            WHITE,
            "Iris Games",
            side - 30.,
        );
        ui.hits.clear();
        let mut painter = Painter { p, ui };
        let content_top = if let Some(update) = ctx.update {
            let bar_y = header + 42.;
            let bar_h = if compact { 34. } else { 42. };
            let bar_w = w - 2. * margin;
            let bar_rect = [margin, bar_y, bar_w, bar_h];
            painter.p.card(bar_rect, PANEL, 14);
            painter.p.round_outline(bar_rect, 0x5578ffd5, 14);
            painter
                .p
                .center_icon([margin + 10., bar_y, 20., bar_h], 15., Icon::Refresh, LIME);
            let action_label = if ctx.updating {
                "Updating…"
            } else {
                update.label.as_str()
            };
            let btn_w = (painter.p.measure(13.5, action_label) + 28.).clamp(112., 184.);
            let btn_h = bar_h - 10.;
            let btn_rect = [margin + bar_w - btn_w - 6., bar_y + 5., btn_w, btn_h];
            let copy = if ctx.updating {
                "Updating game…"
            } else {
                "New version available"
            };
            painter.p.strong(
                margin + 36.,
                painter.p.text_top(bar_y + bar_h * 0.5, 13.5),
                13.5,
                WHITE,
                copy,
                (bar_w - btn_w - 50.).max(80.),
            );
            painter.button(
                Action::ApplyUpdate,
                btn_rect,
                action_label,
                "",
                !ctx.updating,
            );
            bar_y + bar_h + if compact { 8. } else { 14. }
        } else {
            header + 47.
        };
        let mut actions = vec![(Action::Resume, "Resume", "Esc")];
        if status.is_some() {
            actions.push((
                Action::Page(Page::Chat),
                if painter.ui.chat_unread > 0 {
                    "Session chat •"
                } else {
                    "Session chat"
                },
                "T",
            ));
        }
        if let Some(s) = status.filter(|s| s.shareable_invite().is_some()) {
            actions.push((
                Action::Copy,
                if s.world {
                    "Copy world link"
                } else {
                    "Copy invite"
                },
                "F3",
            ));
        }
        if game.multiplayer {
            actions.push((
                Action::Page(Page::Multiplayer),
                if status.is_some() {
                    "Players & session"
                } else {
                    "Multiplayer"
                },
                ">",
            ));
        }
        if game.player.social_graph_requested {
            let title = if game.player.social_graph_allowed() {
                "Stop sharing graph"
            } else {
                "Share social graph"
            };
            actions.push((Action::SocialGraph, title, "Public keys, names & links"));
        }
        actions.push((Action::Page(Page::Controls), "Controls", "C"));
        actions.push((Action::Messages, "Friends", "F7"));
        if !game.link.is_empty() {
            actions.push((Action::Browser, "Open in browser", ""));
        }
        actions.push((Action::Library, "Back to library", ""));
        actions.push((Action::Quit, "Quit game", ""));
        let stride = if compact {
            if ctx.update.is_some() { 30. } else { 33. }
        } else {
            48.
        };
        let mut top = ((h - stride * actions.len() as f32 - 86.) * 0.5).max(content_top);
        painter.p.strong(
            margin + 4.,
            top,
            if compact { 25. } else { 32. },
            WHITE,
            &game.title,
            side,
        );
        top += if compact { 33. } else { 42. };
        painter.p.card(
            [margin + 5., top + 4., 8., 8.],
            if status.is_some() { LIME } else { MUTED },
            4,
        );
        let subtitle = match status {
            Some(s) => {
                let mut text = label(s);
                if s.connected
                    && let Some(stat) = format_link_stat(s.rtt_ms, s.direct)
                {
                    let with_stat = format!("{text}  ·  {stat}");
                    if painter.p.measure(14., &with_stat) <= side - 21. {
                        text = with_stat;
                    }
                }
                text
            }
            None => "Paused".into(),
        };
        painter
            .p
            .text(margin + 21., top, 14., WHITE, &subtitle, side - 21.);
        top += 29.;
        for (action, title, hint) in actions {
            if action == Action::Library {
                painter.p.rect([margin, top + 2., side, 1.], 0x25ffffff);
                top += if compact { 8. } else { 14. };
            }
            painter.sidebar_button(
                action,
                [margin, top, side, stride - 4.],
                title,
                hint,
                action == Action::Resume,
            );
            top += stride;
        }
        if !compact {
            painter.p.text(
                margin,
                h - 42.,
                14.,
                MUTED,
                "Shift + Tab    Toggle overlay",
                side,
            );
            painter.button(
                Action::OverlayHint,
                [margin + side + 16., h - 48., 162., 30.],
                if lib.settings.prefs.show_overlay_hint {
                    "Hint in game: On"
                } else {
                    "Hint in game: Off"
                },
                "",
                false,
            );
        }
        let right = w - margin;
        let acct = lib.settings.prefs.account();
        let profile_label = acct.map_or("Profile", |a| a.name.as_str());
        let profile_text_w = painter.p.measure(13.5, profile_label).min(116.);
        let max_profile_w = (right - 344. - 8. - (margin + 132.)).max(44.);
        let profile_w = (profile_text_w + 46.).clamp(88., 174.).min(max_profile_w);
        let profile_x = right - 344. - profile_w - 8.;
        if profile_x > margin + 126. {
            let rect = [profile_x, header, profile_w, 35.];
            painter.ui.hits.push((Action::Page(Page::Profile), rect));
            let active = painter.ui.page == Page::Profile;
            let selected = painter.ui.selected == Action::Page(Page::Profile);
            painter.p.pill(
                rect,
                if active {
                    0x4478ffd5
                } else if selected {
                    0x66544f80
                } else {
                    0x19ffffff
                },
            );
            if active {
                painter.p.round_outline(rect, 0x8878ffd5, 17);
            }
            let self_tex = acct
                .and_then(|a| iris_games::net::roster::pubkey_hex(&a.npub))
                .and_then(|hex| ctx.avatars.get(&hex).copied());
            painter
                .p
                .avatar(self_tex, profile_x + 7., header + 6.5, 22., false);
            if profile_w >= 64. {
                painter.p.strong(
                    profile_x + 35.,
                    painter.p.text_top(header + 17.5, 13.5),
                    13.5,
                    if active { LIME } else { WHITE },
                    profile_label,
                    (profile_w - 44.).max(20.),
                );
            }
        }
        let share = iris_games::store::bandwidth::sharing_snapshot();
        if share.high_bandwidth || share.paused || share.total_bps > 0 {
            let share_label = if share.paused {
                "Sharing paused · Resume".to_string()
            } else {
                format!(
                    "Sharing ↑ {} · Pause",
                    iris_games::store::bandwidth::format_rate(share.total_bps)
                )
            };
            let share_w = (share_label
                .chars()
                .map(|ch| font.metrics(ch, 13.).advance_width)
                .sum::<f32>()
                + 28.)
                .clamp(148., 250.);
            let share_x = profile_x - share_w - 8.;
            if share_x > margin + side + 12. {
                painter.button(
                    Action::ToggleSharingPause,
                    [share_x, header, share_w, 35.],
                    &share_label,
                    "",
                    share.high_bandwidth,
                );
            }
        }
        painter.button(
            Action::Fps,
            [right - 344., header, 62., 35.],
            "FPS",
            "",
            lib.settings.prefs.show_fps,
        );
        painter.button(
            Action::Sound,
            [right - 274., header, 86., 35.],
            if lib.settings.prefs.muted {
                "Unmute"
            } else {
                "Mute"
            },
            "",
            false,
        );
        painter.button(
            Action::Fullscreen,
            [right - 179., header, 132., 35.],
            if fullscreen { "Windowed" } else { "Fullscreen" },
            "F11",
            false,
        );
        painter.button(
            Action::Close,
            [right - 38., header, 38., 35.],
            "×",
            "",
            false,
        );

        let page = painter.ui.page;
        if page != Page::Menu {
            let width = (w - 3. * margin - side).min(580.);
            let left = right - width;
            let height = match page {
                Page::Chat => 400.,
                Page::Profile => 328.,
                Page::Controls => {
                    let columns = if width - 32. >= 475. { 2 } else { 1 };
                    125. + (painter.ui.controls.len().div_ceil(columns) as f32) * 30.
                        + if game.capture { 61. } else { 0. }
                }
                Page::Sessions => 340.,
                _ => match status {
                    Some(s) => (228. + count(s) as f32 * 32.).max(260.),
                    None if painter.ui.max > 2 => 372.,
                    None => 328.,
                },
            }
            .min((h - content_top - if compact { 14. } else { 62. }).max(180.));
            let y = ((h - height) * 0.5).max(content_top);
            painter.p.card([left, y, width, height], PANEL, 18);
            let area = [left + 16., y + 16., width - 32., height - 32.];
            if page == Page::Controls {
                painter.controls(
                    area,
                    game.capture.then_some(lib.settings.prefs.mouse_sensitivity),
                );
            } else if page == Page::Chat {
                painter.session_chat(area, lib, ctx.voice, ctx.voice_error);
            } else if page == Page::Profile {
                painter.profile(area, lib, ctx.avatars);
            } else {
                painter.multiplayer(area, status, lib, ctx.voice.local_talking, ctx.avatars);
            }
        }
        p = painter.p;
    } else {
        let mut top_left_y = 10.;
        if lib.settings.prefs.show_fps && game.fps > 0 {
            let fps_label = format!("{} FPS", game.fps);
            let net_stat = status.filter(|s| s.connected).and_then(|s| {
                format_link_stat(s.rtt_ms, s.direct)
                    .map(|text| (text, latency_color(s.rtt_ms, s.direct)))
            });
            let fps_w = fps_label
                .chars()
                .map(|ch| font.metrics(ch, 12.).advance_width)
                .sum::<f32>()
                .max(46.);
            let sep_w = if net_stat.is_some() { 14. } else { 0. };
            let stat_w = net_stat
                .as_ref()
                .map(|(text, _)| {
                    text.chars()
                        .map(|ch| font.metrics(ch, 12.).advance_width)
                        .sum::<f32>()
                })
                .unwrap_or(0.);
            let width = fps_w + sep_w + stat_w + 18.;
            p.pill([10., top_left_y, width, 24.], 0xc9190b08);
            p.strong(19., top_left_y + 5., 12., WHITE, &fps_label, fps_w + 4.);
            if let Some((text, color)) = net_stat {
                p.text(19. + fps_w + 4., top_left_y + 5., 12., MUTED, "·", 10.);
                p.strong(
                    19. + fps_w + sep_w,
                    top_left_y + 5.,
                    12.,
                    color,
                    &text,
                    stat_w + 4.,
                );
            }
            top_left_y += 30.;
        }
        if lib.settings.prefs.show_overlay_hint {
            let prompt = (wants_lock && !ctx.locked) || !ctx.focused;
            let text = if prompt {
                "Click to play  ·  Shift+Tab Overlay  ·  F1 Controls"
            } else {
                "Shift+Tab Overlay  ·  F1 Controls"
            };
            let tw = text
                .chars()
                .map(|ch| font.metrics(ch, 12.).advance_width)
                .sum::<f32>();
            let rect = [10., top_left_y, tw + 22., 26.];
            p.pill(rect, if prompt { 0xe6190b08 } else { 0xa0190b08 });
            p.strong(
                21.,
                top_left_y + 6.,
                12.,
                if prompt { LIME } else { MUTED },
                text,
                tw + 4.,
            );
            if !ctx.locked {
                ui.hud_hits.push((
                    if prompt {
                        Action::ClickToPlay
                    } else {
                        Action::Page(Page::Menu)
                    },
                    rect,
                ));
            }
        }
        let mut top_right_y = 10.;
        let share = iris_games::store::bandwidth::sharing_snapshot();
        if share.high_bandwidth {
            let text = format!(
                "Sharing ↑ {} · {}",
                iris_games::store::bandwidth::format_rate(share.total_bps),
                share.dominant_class.label()
            );
            let tw = text
                .chars()
                .map(|ch| font.metrics(ch, 12.).advance_width)
                .sum::<f32>();
            let pill_w = tw + 22.;
            let rect = [w - pill_w - 10., top_right_y, pill_w, 24.];
            p.pill(rect, 0xd8190b08);
            p.strong(
                rect[0] + 11.,
                top_right_y + 5.,
                12.,
                0xff24bffb,
                &text,
                tw + 4.,
            );
            if !ctx.locked {
                ui.hud_hits.push((Action::ToggleSharingPause, rect));
            }
            top_right_y += 30.;
        }
        if status.is_some() && lib.settings.prefs.hud_chat {
            let recent: &[ChatMessage] = if ui.chat_messages.len() > 3 {
                &ui.chat_messages[ui.chat_messages.len() - 3..]
            } else {
                &ui.chat_messages
            };
            if recent.is_empty() {
                let chip = if ui.chat_unread > 0 {
                    "T  Chat •"
                } else {
                    "T  Chat"
                };
                let cw = chip
                    .chars()
                    .map(|ch| font.metrics(ch, 12.5).advance_width)
                    .sum::<f32>()
                    + 24.;
                let rect = [10., h - 38., cw, 28.];
                p.pill(rect, 0xb8190b08);
                p.strong(22., h - 31., 12.5, WHITE, chip, cw - 16.);
                if !ctx.locked {
                    ui.hud_hits.push((Action::Page(Page::Chat), rect));
                }
            } else {
                let box_w = (w * 0.34).clamp(210., 310.);
                let box_h = 28. + recent.len() as f32 * 19. + 10.;
                let rect = [10., h - box_h - 10., box_w, box_h];
                p.card(rect, 0xc4190b08, 16);
                for (i, msg) in recent.iter().enumerate() {
                    let ly = rect[1] + 9. + i as f32 * 19.;
                    let prefix = format!("{}: ", msg.name);
                    let pw = prefix
                        .chars()
                        .map(|ch| font.metrics(ch, 12.).advance_width)
                        .sum::<f32>()
                        .min((box_w - 22.) * 0.45);
                    p.strong(
                        rect[0] + 11.,
                        ly,
                        12.,
                        if msg.mine { LIME } else { WHITE },
                        &prefix,
                        pw + 2.,
                    );
                    p.text(
                        rect[0] + 11. + pw,
                        ly,
                        12.,
                        0xffe6ecff,
                        &msg.text,
                        (box_w - 22. - pw).max(20.),
                    );
                }
                let foot_y = rect[1] + box_h - 22.;
                let foot = if ui.chat_unread > 0 {
                    "T  Reply •"
                } else {
                    "T  Reply"
                };
                p.strong(rect[0] + 11., foot_y, 11.5, LIME, foot, box_w - 22.);
                if !ctx.locked {
                    ui.hud_hits.push((Action::Page(Page::Chat), rect));
                }
            }
        }
        if let Some(st) = status
            && st.connected
            && lib.settings.prefs.show_players
            && count(st) > 1
        {
            let visible = ui.players.len().min(4);
            let card_w = 158.;
            let row_h = 26.;
            let card_h = 8. + (visible + usize::from(visible < 2)) as f32 * row_h;
            let rect = [w - card_w - 10., top_right_y, card_w, card_h];
            p.card(rect, 0xbc190b08, 12);
            if visible > 0 {
                let total_peers = st.peers.len().max(st.peer_count as usize);
                let visible_peers = visible.saturating_sub(1);
                let hidden = total_peers.saturating_sub(visible_peers);
                for (idx, player) in ui.players.iter().take(visible).enumerate() {
                    let ry = rect[1] + 4. + idx as f32 * row_h;
                    let peer_muted = !player.is_self
                        && ui.is_peer_muted(
                            player.peer_id,
                            player.pubkey.as_deref(),
                            Some(player.overmuted),
                            lib.settings.prefs.auto_mute_overmuted,
                        );
                    let speaking = !peer_muted
                        && (player.speaking || (player.is_self && ctx.voice.local_talking));
                    if speaking {
                        p.card([rect[0] + 4., ry, card_w - 8., row_h - 2.], 0x2678ffd5, 7);
                    }
                    let ax = rect[0] + 8.;
                    let ay = ry + 3.;
                    p.portrait(idx, player, ax, ay, 19.);
                    let mut text_max = card_w - 42.;
                    if idx == 1 && hidden > 0 {
                        let tag = format!("+{hidden}");
                        p.strong(
                            rect[0] + card_w - 28. - if peer_muted || speaking { 18. } else { 0. },
                            ry + 5.,
                            11.,
                            MUTED,
                            &tag,
                            24.,
                        );
                        text_max -= 26.;
                    }
                    if peer_muted {
                        p.icon(rect[0] + card_w - 23., ry + 5., 14., Icon::Muted, BAD);
                        text_max -= 18.;
                    } else if speaking {
                        p.icon(rect[0] + card_w - 23., ry + 5., 14., Icon::Sound, LIME);
                        text_max -= 18.;
                    }
                    p.text(
                        ax + 24.,
                        p.text_top(ay + 9.5, 12.),
                        12.,
                        if peer_muted {
                            MUTED
                        } else if player.is_self {
                            0xfff9e9e5
                        } else {
                            WHITE
                        },
                        &player.name,
                        text_max.max(24.),
                    );
                }
            }
            // The connection count can arrive before peer identities.
            if visible < 2 {
                let top = rect[1] + 4. + visible as f32 * row_h;
                p.placeholder(rect[0] + 8., top + 3., 19.);
                p.strong(
                    rect[0] + 32.,
                    top + 5.,
                    12.,
                    WHITE,
                    &format!("{} players", count(st)),
                    card_w - 40.,
                );
            }
            if !ctx.locked {
                ui.hud_hits.push((Action::Page(Page::Multiplayer), rect));
            }
            top_right_y += card_h + 6.;
        }
        if ctx.show_floating_update
            && let Some(update) = ctx.update
        {
            let pill_text = if ctx.updating {
                "Updating…".to_owned()
            } else if ctx.locked {
                format!("{}  ·  Shift+Tab", update.label)
            } else {
                update.label.clone()
            };
            let show_dismiss = !ctx.updating;
            let dismiss_w = if show_dismiss { 26. } else { 0. };
            let text_w: f32 = pill_text
                .chars()
                .map(|ch| font.metrics(ch, 12.).advance_width)
                .sum();
            let main_w = (text_w + 36.).min((w - 40. - dismiss_w).max(110.));
            let total_w = main_w + if show_dismiss { dismiss_w + 4. } else { 0. };
            let main_rect = [w - total_w - 10., top_right_y, main_w, 26.];
            p.pill(main_rect, 0xde190b08);
            p.round_outline(main_rect, 0x8878ffd5, 13);
            p.center_icon(
                [main_rect[0] + 6., top_right_y, 18., 26.],
                13.,
                Icon::Refresh,
                LIME,
            );
            p.strong(
                main_rect[0] + 25.,
                top_right_y + 6.,
                12.,
                WHITE,
                &pill_text,
                main_w - 32.,
            );
            if !ctx.locked && !ctx.updating {
                ui.hud_hits.push((Action::ApplyUpdate, main_rect));
            }
            if show_dismiss {
                let dismiss_rect = [w - dismiss_w - 10., top_right_y, dismiss_w, 26.];
                p.pill(dismiss_rect, 0xd4190b08);
                p.round_outline(dismiss_rect, 0x5578ffd5, 13);
                p.center_icon(dismiss_rect, 11., Icon::Close, MUTED);
                if !ctx.locked {
                    ui.hud_hits.push((Action::DismissUpdate, dismiss_rect));
                }
            }
            top_right_y += 32.;
        }
        if status.is_some() && ctx.voice.capturing {
            let (label, bg, fg) = if ctx.voice.mic_no_signal {
                ("No mic signal", 0xee1c2b3d, WARN)
            } else if ctx.voice.local_talking {
                ("TALKING", LIME, INK)
            } else if lib.settings.prefs.mic_mode == "open" {
                ("Mic on", 0xcc190b08, WHITE)
            } else {
                ("Mic ready (V)", 0xcc190b08, WHITE)
            };
            let show_bars = !ctx.voice.mic_no_signal;
            let bar_w = if show_bars { 18. } else { 0. };
            let lw = label
                .chars()
                .map(|ch| font.metrics(ch, 12.).advance_width)
                .sum::<f32>()
                + 24.
                + bar_w;
            let rect = [w - lw - 10., top_right_y, lw, 26.];
            p.pill(rect, bg);
            p.strong(
                rect[0] + 12.,
                top_right_y + 6.,
                12.,
                fg,
                label,
                lw - 16. - bar_w,
            );
            if show_bars {
                let lv = ctx.voice.mic_level.clamp(0.0, 1.0);
                let bar_color = if ctx.voice.local_talking {
                    INK
                } else if lv > 0.02 {
                    LIME
                } else {
                    0x8878ffd5
                };
                let bx = rect[0] + rect[2] - 22.;
                for (i, scale) in [1.15_f32, 1.45, 0.95].iter().enumerate() {
                    let bh = (3. + (lv * *scale).min(1.0) * 9.).clamp(3., 12.);
                    p.rect([bx + i as f32 * 5., rect[1] + 19. - bh, 3., bh], bar_color);
                }
            }
            if !ctx.locked {
                ui.hud_hits.push((Action::Page(Page::Chat), rect));
            }
        } else if status.is_some()
            && lib.settings.prefs.voice_speak
            && lib.settings.prefs.mic_mode != "open"
        {
            let label = "Hold V to talk";
            let lw = label
                .chars()
                .map(|ch| font.metrics(ch, 12.).advance_width)
                .sum::<f32>()
                + 22.;
            let rect = [w - lw - 10., top_right_y, lw, 26.];
            p.pill(rect, 0xb8190b08);
            p.strong(rect[0] + 11., top_right_y + 6., 12., MUTED, label, lw - 18.);
            if !ctx.locked {
                ui.hud_hits.push((Action::Page(Page::Chat), rect));
            }
        }
    }
    if ctx.slow_banner && !ui.open() {
        let msg = "Game is taking a while…";
        let wait_lbl = "Wait";
        let stop_lbl = "Stop";
        let msg_w: f32 = msg
            .chars()
            .map(|ch| font.metrics(ch, 13.).advance_width)
            .sum();
        let wait_w: f32 = wait_lbl
            .chars()
            .map(|ch| font.metrics(ch, 12.).advance_width)
            .sum::<f32>()
            + 24.;
        let stop_w: f32 = stop_lbl
            .chars()
            .map(|ch| font.metrics(ch, 12.).advance_width)
            .sum::<f32>()
            + 24.;
        let bar_w = (msg_w + wait_w + stop_w + 46.).min((w - 24.).max(220.));
        let bx = ((w - bar_w) * 0.5).max(12.);
        let by = 12.;
        let bh = 38.;
        p.card([bx, by, bar_w, bh], PANEL, 19);
        p.strong(
            bx + 16.,
            by + 12.,
            13.,
            WHITE,
            msg,
            (bar_w - wait_w - stop_w - 36.).max(40.),
        );
        let stop_rect = [bx + bar_w - stop_w - 8., by + 6., stop_w, 26.];
        let wait_rect = [stop_rect[0] - wait_w - 6., by + 6., wait_w, 26.];
        p.pill(wait_rect, 0x33ffffff);
        p.strong(
            wait_rect[0] + 12.,
            wait_rect[1] + 6.,
            12.,
            WHITE,
            wait_lbl,
            wait_w - 16.,
        );
        p.pill(stop_rect, 0x447171f8);
        p.strong(
            stop_rect[0] + 12.,
            stop_rect[1] + 6.,
            12.,
            BAD,
            stop_lbl,
            stop_w - 16.,
        );
        ui.hud_hits.push((Action::WaitSlow, wait_rect));
        ui.hud_hits.push((Action::Quit, stop_rect));
    }
    if let Some((text, end)) = &ui.toast {
        if *end > Instant::now() {
            let width = text
                .chars()
                .map(|ch| font.metrics(ch, 15.).advance_width)
                .sum::<f32>()
                .clamp(150., (w - 96.).max(150.))
                + 55.;
            p.card([w - width - 20., h - 70., width, 52.], 0xff34211f, 12);
            p.card([w - width - 5., h - 49., 10., 10.], LIME, 5);
            p.strong(w - width + 17., h - 53., 15., WHITE, text, width - 37.);
        } else {
            ui.toast = None;
        }
    }
    game.frame.hud = p.hud;
}

impl Game {
    pub fn overlay(&mut self, page: Page) {
        self.input = crate::Input::default();
        self.input.suppress_pad_until_release();
        self.ui.show(page);
        self.last = Instant::now();
    }

    pub fn copy_invite(&mut self, video: &sdl3::VideoSubsystem) {
        if let Some(link) = self.invite() {
            let world = self.player.status().is_some_and(|s| s.world);
            self.ui
                .toast(if video.clipboard().set_clipboard_text(&link).is_ok() {
                    if world {
                        "World link copied"
                    } else {
                        "Invite copied"
                    }
                } else {
                    "Couldn't copy invite"
                });
        }
    }

    pub fn observe(
        &mut self,
        status: &Status,
        lib: &mut Library,
        focused: bool,
        panel: &mut crate::notices::Panel,
    ) {
        if status.chat_seq != self.ui.chat_seq {
            let old_ids: std::collections::HashSet<String> = self
                .ui
                .all_chat_messages
                .iter()
                .map(|m| m.id.clone())
                .collect();
            let (seq, msgs) = self.player.chat_messages();
            let auto_mute = lib.settings.prefs.auto_mute_overmuted;
            let remote_new = msgs
                .iter()
                .filter(|m| {
                    !m.mine
                        && !old_ids.contains(&m.id)
                        && !self
                            .ui
                            .is_peer_muted(m.peer_id, m.pubkey.as_deref(), None, auto_mute)
                })
                .count();
            self.ui.chat_seq = seq;
            self.ui.all_chat_messages = msgs;
            self.ui.refresh_visible_chat(auto_mute);
            if remote_new > 0 && self.ui.page != Page::Chat {
                self.ui.chat_unread = self.ui.chat_unread.saturating_add(remote_new);
                if focused && !lib.settings.prefs.hud_chat {
                    self.ui.toast("New chat message   ·   Press T");
                }
            }
        }
        if !status.connected
            || self
                .observed_at
                .is_some_and(|t| t.elapsed() < Duration::from_millis(300))
        {
            return;
        }
        let now = Instant::now();
        self.observed_at = Some(now);
        lib.settings.friends.played_with(&status.peers);
        let n = count(status);
        if self
            .last_count
            .replace(n)
            .is_some_and(|previous| n > previous)
            && !lib.settings.prefs.disable_join_notices
            && self
                .last_notice
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(6))
        {
            self.last_notice = Some(now);
            if focused {
                self.ui.toast(format!("A player joined   ·   {n} players"));
            } else {
                panel.join(n);
            }
        }
    }

    pub fn perform(
        &mut self,
        action: Action,
        lib: &mut Library,
        video: &sdl3::VideoSubsystem,
    ) -> anyhow::Result<Option<crate::Launch>> {
        use anyhow::{Context, ensure};
        match action {
            Action::Resume | Action::Close => self.overlay(Page::Hidden),
            Action::Page(page) => {
                if page == Page::Sessions {
                    lib.report_session_issue(
                        self.id.clone(),
                        self.title.clone(),
                        self.link.clone(),
                        String::new(),
                        String::new(),
                    );
                }
                if page == Page::Profile {
                    self.ui.sync_profile_draft(&lib.settings.prefs, false);
                }
                self.ui.show(if self.ui.page == page {
                    Page::Menu
                } else {
                    page
                });
            }
            Action::Back => {
                self.ui.show(Page::Multiplayer);
            }
            Action::RefreshSessions => {
                lib.report_session_issue(
                    self.id.clone(),
                    self.title.clone(),
                    self.link.clone(),
                    String::new(),
                    String::new(),
                );
            }
            Action::Copy => self.copy_invite(video),
            Action::Browser => {
                let url = iris_games::address::normalize_stored_link(&self.link)
                    .context("No game link available")?;
                sdl3::url::open_url(&url)?;
            }
            Action::Pin => self.ui.pinned = !self.ui.pinned,
            Action::ShowPlayers => {
                lib.settings.apply("show_players")?;
            }
            Action::ToggleMutePeer(peer_id) => {
                self.ui
                    .toggle_mute_peer(peer_id, lib.settings.prefs.auto_mute_overmuted);
            }
            Action::KickPeer(peer_id) => {
                self.player.kick_peer(peer_id)?;
                self.ui.toast("Player disconnected.");
            }
            Action::SocialGraph => {
                let was_on = self.player.social_graph_allowed();
                let viewer = lib.settings.prefs.account().map(|p| p.npub.as_str());
                let on = self.player.toggle_social_graph(viewer);
                self.ui.toast(if on {
                    "Sharing public keys, names and follow links for this session."
                } else if was_on {
                    "Stopped sharing your social graph."
                } else {
                    "Social graph unavailable."
                });
            }
            Action::Sound => {
                lib.settings.apply("sound")?;
                if lib.settings.prefs.muted {
                    self.audio = None;
                }
                self.start_audio = !lib.settings.prefs.muted;
            }
            Action::Fps => {
                lib.settings.apply("fps")?;
            }
            Action::ToggleSharingPause => {
                let paused = iris_games::store::bandwidth::toggle_sharing_paused();
                self.ui.toast = Some((
                    if paused {
                        "Paused peer sharing.".into()
                    } else {
                        "Resumed peer sharing.".into()
                    },
                    Instant::now() + Duration::from_secs(3),
                ));
            }
            Action::HudChat => {
                lib.settings.apply("hud_chat")?;
            }
            Action::OverlayHint => {
                lib.settings.apply("overlay_hint")?;
            }
            Action::VoiceListen => {
                lib.settings.apply("voice_listen")?;
            }
            Action::VoiceSpeak => {
                lib.settings.apply("voice_speak")?;
            }
            Action::MicMode => {
                lib.settings.apply("mic_mode")?;
            }
            Action::ChatSend => {
                let text = self.ui.chat_draft.trim().to_owned();
                if !text.is_empty() {
                    let display = lib.settings.prefs.account().map(|a| a.name.as_str());
                    if self.player.send_chat(&text, display).is_some() {
                        let (seq, msgs) = self.player.chat_messages();
                        self.ui.chat_seq = seq;
                        self.ui.all_chat_messages = msgs;
                        self.ui
                            .refresh_visible_chat(lib.settings.prefs.auto_mute_overmuted);
                        self.ui.chat_draft.clear();
                    } else {
                        self.ui.toast("Could not send message.");
                    }
                }
            }
            Action::ProfileField(field) => {
                self.ui.profile_field = field;
            }
            Action::ProfileClearPicture => {
                self.ui.profile_image_path = None;
                self.ui.profile_picture_draft.clear();
            }
            Action::ProfilePasteField => {
                if let Ok(clip) = video.clipboard().clipboard_text() {
                    self.ui.paste_into_profile_field(&clip);
                }
            }
            Action::ProfileCreate => {
                lib.settings.apply("create")?;
                self.ui.sync_profile_draft(&lib.settings.prefs, true);
            }
            Action::ProfilePasteKey => {
                let raw = video.clipboard().clipboard_text()?;
                lib.settings.apply(&format!("import:{raw}"))?;
                self.ui.sync_profile_draft(&lib.settings.prefs, true);
            }
            Action::ProfileSwitch => {
                let prefs = &lib.settings.prefs;
                if prefs.profiles.len() > 1 {
                    let at = prefs
                        .selected
                        .as_deref()
                        .and_then(|s| prefs.profiles.iter().position(|p| p.npub == s));
                    let next_npub = prefs.profiles
                        [at.map_or(0, |i| (i + 1) % prefs.profiles.len())]
                    .npub
                    .clone();
                    lib.settings.apply(&format!("select:{next_npub}"))?;
                    self.ui.sync_profile_draft(&lib.settings.prefs, true);
                }
            }
            Action::ProfileSignOut => {
                lib.settings.apply("signout")?;
                self.ui.sync_profile_draft(&lib.settings.prefs, true);
            }
            Action::ProfileSave => {
                if lib.settings.prefs.account().is_none() {
                    return Ok(None);
                }
                let payload = serde_json::json!({
                    "name": self.ui.profile_name_draft,
                    "picture": self.ui.profile_picture_draft,
                    "image_path": self.ui.profile_image_path.as_ref().and_then(|p| p.to_str()),
                });
                lib.settings.apply(&format!("edit_profile:{payload}"))?;
            }
            Action::CycleMic | Action::ClickToPlay | Action::ProfileChooseImage => {
                unreachable!("window command")
            }
            Action::Scroll(delta) => self.ui.scroll(delta),
            Action::Sensitivity(delta) => {
                let value = if delta == 0 {
                    1.
                } else {
                    lib.settings.prefs.mouse_sensitivity + f32::from(delta) * 0.05
                };
                lib.settings.apply(&format!("sensitivity:{value:.2}"))?;
            }
            Action::Access => {
                self.ui.access = match self.ui.access {
                    Access::Link => Access::Open,
                    Access::Open => Access::Follows,
                    Access::Follows => Access::Fof,
                    Access::Fof => Access::Link,
                }
            }
            Action::Limit(delta) => {
                let live = self.player.status();
                let base = live.as_ref().map_or(self.ui.limit, |s| s.max_players);
                let min = live
                    .as_ref()
                    .map_or(2, |s| (count(s) as u16).clamp(2, self.ui.max));
                self.ui.limit = base
                    .saturating_add_signed(i16::from(delta))
                    .clamp(min, self.ui.max);
                if live.is_some() {
                    self.player.set_max_players(self.ui.limit)?;
                }
            }
            Action::Host => {
                let access = self.ui.access;
                let keys = if access.requires_auth() {
                    lib.settings.signing_keys()?
                } else {
                    iris_games::net::JoinOptions::for_settings(&lib.settings).keys
                };
                ensure!(
                    !access.requires_auth() || keys.is_some(),
                    "Sign in from Profile or Settings first."
                );
                self.player.host_live_with(iris_games::net::HostOptions {
                    access,
                    max_players: self.ui.limit,
                    title: self.title.clone(),
                    game_link: (!self.link.is_empty()).then(|| self.link.clone()),
                    keys,
                    voice_enabled: lib.settings.prefs.voice_listen
                        || lib.settings.prefs.voice_speak,
                    ..iris_games::net::HostOptions::default()
                })?;
                self._sleep_guard = Some(crate::power::SleepGuard::acquire());
                self.last_voice_state = None;
                self.ui.show(Page::Multiplayer);
            }
            Action::Solo => {
                let next = lib.relaunch_installed(&self.id, "solo".into())?;
                self.player.prepare_solo_restart();
                return Ok(Some(next));
            }
            Action::Leave => {
                self.player.stop_host()?;
                self._sleep_guard = None;
                self.last_voice_state = None;
                self.ui.pinned = false;
                self.ui.all_chat_messages.clear();
                self.ui.chat_messages.clear();
                self.ui.chat_unread = 0;
                self.ui.clear_peer_mutes();
                self.ui.chat_seq = 0;
                self.last_count = None;
                self.ui.show(Page::Multiplayer);
            }
            Action::World | Action::Join | Action::Session(_) => {
                let mode = match action {
                    Action::World => "world".into(),
                    Action::Join => {
                        let parsed = iris_games::address::parse_invite(
                            &video.clipboard().clipboard_text()?,
                            Some(&self.link),
                        )
                        .map_err(|_| anyhow::anyhow!("Copy a valid game invitation first."))?;
                        ensure!(
                            parsed.same_game,
                            "Open this game's invitation from the library."
                        );
                        parsed.token
                    }
                    Action::Session(index) => lib
                        .issue
                        .as_ref()
                        .and_then(|i| i.sessions.get(index))
                        .context("Session unavailable")?
                        .token
                        .clone(),
                    _ => unreachable!(),
                };
                return lib.relaunch(&self.id, mode).map(Some);
            }
            Action::WaitSlow => self.ui.snooze_slow(),
            Action::ApplyUpdate
            | Action::DismissUpdate
            | Action::Messages
            | Action::Library
            | Action::Quit
            | Action::Fullscreen => {
                unreachable!("window command")
            }
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::Result;
    use iris_games::{app::Player, frame::Frame};

    #[test]
    fn overlay_targets_fit_and_all_controls_remain_reachable() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut lib = Library::new(home.path().join("library"), true)?;
        let launch = lib.play(0, "")?.unwrap();
        let mut ui = Overlay::new(&launch.package.manifest);
        ui.controls = (1..=24)
            .map(|i| Control {
                action: format!("Move {i}"),
                key: "KeyW".into(),
            })
            .collect();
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
            multiplayer: true,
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
        let font = Font::from_bytes(crate::font()?, Default::default()).unwrap();
        let sample_update = iris_games::game_watch::GameUpdateInfo {
            version: "1.2.3".into(),
            label: "Update v1.2.3".into(),
            release_key: "1.2.3:rel:pay".into(),
            link: "https://games.iris.to/npub1a/game/play".into(),
            path: "npub1a/game".into(),
            title: "Local game".into(),
            objective: "Play".into(),
            updated_at: 1_800_000_000,
        };
        for size in [(680, 460), (950, 510), (1024, 680), (1920, 1080)] {
            for page in [Page::Menu, Page::Chat, Page::Multiplayer, Page::Controls] {
                game.overlay(page);
                game.frame.clear();
                draw(
                    &mut game,
                    &lib,
                    size,
                    &font,
                    HudContext {
                        status: None,
                        fullscreen: false,
                        focused: true,
                        locked: false,
                        slow_banner: false,
                        voice: VoiceSnapshot::default(),
                        voice_error: None,
                        update: Some(&sample_update),
                        show_floating_update: false,
                        updating: false,
                        avatars: &HashMap::new(),
                    },
                );
                assert!(game.ui.hits.iter().any(|(id, _)| *id == Action::Resume));
                assert!(
                    game.ui
                        .hits
                        .iter()
                        .any(|(id, _)| *id == Action::ApplyUpdate)
                );
                if page == Page::Multiplayer {
                    assert!(game.ui.hits.iter().any(|(id, _)| *id == Action::Host));
                }
                if page == Page::Chat {
                    assert!(game.ui.hits.iter().any(|(id, _)| *id == Action::HudChat));
                    assert!(game.ui.hits.iter().any(|(id, _)| *id == Action::VoiceSpeak));
                }
                for (i, &(id, [x, y, w, h])) in game.ui.hits.iter().enumerate() {
                    assert!(
                        x >= 0. && y >= 0. && x + w <= size.0 as f32 && y + h <= size.1 as f32,
                        "{id:?} outside {size:?}"
                    );
                    for &(other, [a, b, c, d]) in &game.ui.hits[..i] {
                        assert!(
                            x >= a + c || y >= b + d || x + w <= a || y + h <= b,
                            "{id:?} overlaps {other:?}"
                        );
                    }
                }
                assert!(
                    game.frame
                        .hud
                        .iter()
                        .any(|h| matches!(h,Hud::Text{text,..} if text=="F7"))
                );
            }
            // The last page drawn is Controls. Its key list must fit beside the scroll buttons.
            let keys = game.frame.hud.iter().find_map(|h| match h {
                Hud::Text { text, .. } if text.starts_with("F1 Controls") => Some(text.as_str()),
                _ => None,
            });
            assert!(
                keys.is_some_and(|k| !k.ends_with('…')),
                "Controls keys are cut off at {size:?}: {keys:?}"
            );
            if size.0 >= 1024 {
                assert!(keys.is_some_and(|k| k.ends_with("Fullscreen")));
            }
            game.ui.scroll(24);
            game.frame.clear();
            draw(
                &mut game,
                &lib,
                size,
                &font,
                HudContext {
                    status: None,
                    fullscreen: false,
                    focused: true,
                    locked: false,
                    slow_banner: false,
                    voice: VoiceSnapshot::default(),
                    voice_error: None,
                    update: None,
                    show_floating_update: false,
                    updating: false,
                    avatars: &HashMap::new(),
                },
            );
            assert!(
                game.frame
                    .hud
                    .iter()
                    .any(|h| matches!(h,Hud::Text{text,..} if text=="Move 24"))
            );
            assert!(
                game.frame
                    .hud
                    .iter()
                    .any(|h| matches!(h,Hud::Text{text,..} if text=="W"))
            );
        }
        let press = |button| Event::GamepadButtonDown {
            timestamp: 0,
            which: sdl3::joystick::JoystickId::new(1),
            button,
        };
        game.ui.event(&press(Button::DPadDown));
        assert_eq!(
            game.ui.event(&press(Button::South)),
            Some(Action::Page(Page::Multiplayer))
        );
        // F1 toggles Controls from play and from every page. C opens it unless text is being typed.
        let c = |keymod| Event::KeyDown {
            timestamp: 0,
            window_id: 0,
            keycode: None,
            scancode: Some(Key::C),
            keymod,
            repeat: false,
            which: 0,
            raw: 0,
        };
        for page in [Page::Hidden, Page::Menu, Page::Chat, Page::Multiplayer] {
            game.overlay(page);
            assert_eq!(game.ui.controls_key(), Action::Page(Page::Controls));
        }
        game.overlay(Page::Controls);
        assert_eq!(game.ui.controls_key(), Action::Resume);
        game.overlay(Page::Menu);
        assert_eq!(
            game.ui.event(&c(Mod::NOMOD)),
            Some(Action::Page(Page::Controls))
        );
        assert_eq!(game.ui.event(&c(Mod::LCTRLMOD)), None);
        game.overlay(Page::Chat);
        assert_eq!(game.ui.event(&c(Mod::NOMOD)), None);
        game.overlay(Page::Menu);
        assert_eq!(game.ui.event(&press(Button::East)), Some(Action::Resume));
        Ok(())
    }

    #[test]
    fn guest_overlay_exposes_copy_invite_only_while_connected() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut lib = Library::new(home.path().join("library"), true)?;
        let launch = lib.play(0, "")?.unwrap();
        let ui = Overlay::new(&launch.package.manifest);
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
            multiplayer: true,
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
        let font = Font::from_bytes(crate::font()?, Default::default()).unwrap();
        let guest_status = Status {
            role: 2,
            peer_id: 1,
            peer_count: 1,
            max_players: 8,
            access: "link".into(),
            listed: false,
            world: false,
            world_mode: String::new(),
            connected: true,
            seed: 42,
            invite: "#join=test-token".into(),
            detail: "Connected".into(),
            rtt_ms: None,
            direct: None,
            peers: Vec::new(),
            speaking_peers: Vec::new(),
            chat_seq: 0,
            error: None,
        };
        game.overlay(Page::Menu);
        game.frame.clear();
        draw(
            &mut game,
            &lib,
            (1024, 680),
            &font,
            HudContext {
                status: Some(&guest_status),
                fullscreen: false,
                focused: true,
                locked: false,
                slow_banner: false,
                voice: VoiceSnapshot::default(),
                voice_error: None,
                update: None,
                show_floating_update: false,
                updating: false,
                avatars: &HashMap::new(),
            },
        );
        assert!(game.ui.hits.iter().any(|(id, _)| *id == Action::Copy));
        assert!(
            game.frame
                .hud
                .iter()
                .any(|h| matches!(h, Hud::Text { text, .. } if text == "Copy invite"))
        );

        let disconnected_guest = Status {
            connected: false,
            ..guest_status.clone()
        };
        game.frame.clear();
        draw(
            &mut game,
            &lib,
            (1024, 680),
            &font,
            HudContext {
                status: Some(&disconnected_guest),
                fullscreen: false,
                focused: true,
                locked: false,
                slow_banner: false,
                voice: VoiceSnapshot::default(),
                voice_error: None,
                update: None,
                show_floating_update: false,
                updating: false,
                avatars: &HashMap::new(),
            },
        );
        assert!(!game.ui.hits.iter().any(|(id, _)| *id == Action::Copy));

        let world_status = Status {
            role: 3,
            world: true,
            invite: "#world=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
            ..guest_status
        };
        game.frame.clear();
        draw(
            &mut game,
            &lib,
            (1024, 680),
            &font,
            HudContext {
                status: Some(&world_status),
                fullscreen: false,
                focused: true,
                locked: false,
                slow_banner: false,
                voice: VoiceSnapshot::default(),
                voice_error: None,
                update: None,
                show_floating_update: false,
                updating: false,
                avatars: &HashMap::new(),
            },
        );
        assert!(game.ui.hits.iter().any(|(id, _)| *id == Action::Copy));
        assert!(
            game.frame
                .hud
                .iter()
                .any(|h| matches!(h, Hud::Text { text, .. } if text == "Copy world link"))
        );

        // A guest may leave its last scissor active. The host roster must
        // still be visible, even before the peer sends a name or portrait.
        game.overlay(Page::Hidden);
        game.frame.clear();
        game.frame.hud.push(Hud::Clip {
            xywh: [0., 0., 1., 1.],
        });
        draw(
            &mut game,
            &lib,
            (680, 460),
            &font,
            HudContext {
                status: Some(&world_status),
                fullscreen: false,
                focused: true,
                locked: false,
                slow_banner: false,
                voice: VoiceSnapshot::default(),
                voice_error: None,
                update: None,
                show_floating_update: false,
                updating: false,
                avatars: &HashMap::new(),
            },
        );
        assert!(matches!(game.frame.hud[1],Hud::Clip {xywh} if xywh==[0.;4]));
        assert!(
            game.frame
                .hud
                .iter()
                .any(|cmd| matches!(cmd,Hud::Text{text,..} if text=="2 players"))
        );
        assert!(
            game.frame
                .hud
                .iter()
                .any(|cmd| matches!(cmd,Hud::Sprite{texture,xywh,..}
            if *texture==iris_games::renderer::HOST_ICON_TEXTURE && xywh[2]==15. && xywh[0]>500.))
        );

        // Floating in-game update pill exposes ApplyUpdate + DismissUpdate when unlocked.
        let sample_update = iris_games::game_watch::GameUpdateInfo {
            version: "1.5.0".into(),
            label: "Update v1.5.0".into(),
            release_key: "1.5.0:rel:pay".into(),
            link: "https://games.iris.to/npub1a/game/play".into(),
            path: "npub1a/game".into(),
            title: "Local game".into(),
            objective: "Play".into(),
            updated_at: 1_800_000_000,
        };
        game.frame.clear();
        draw(
            &mut game,
            &lib,
            (1024, 680),
            &font,
            HudContext {
                status: None,
                fullscreen: false,
                focused: true,
                locked: false,
                slow_banner: false,
                voice: VoiceSnapshot::default(),
                voice_error: None,
                update: Some(&sample_update),
                show_floating_update: true,
                updating: false,
                avatars: &HashMap::new(),
            },
        );
        assert!(
            game.ui
                .hud_hits
                .iter()
                .any(|(id, _)| *id == Action::ApplyUpdate)
        );
        assert!(
            game.ui
                .hud_hits
                .iter()
                .any(|(id, _)| *id == Action::DismissUpdate)
        );

        // Slow-step banner draws Wait and Stop targets while the overlay menu is closed.
        game.overlay(Page::Hidden);
        assert!(game.ui.show_slow_banner(Some(Duration::from_secs(5))));
        game.frame.clear();
        draw(
            &mut game,
            &lib,
            (1024, 680),
            &font,
            HudContext {
                status: None,
                fullscreen: false,
                focused: true,
                locked: false,
                slow_banner: true,
                voice: VoiceSnapshot::default(),
                voice_error: None,
                update: None,
                show_floating_update: false,
                updating: false,
                avatars: &HashMap::new(),
            },
        );
        assert!(
            game.ui
                .hud_hits
                .iter()
                .any(|(id, _)| *id == Action::WaitSlow)
        );
        assert!(game.ui.hud_hits.iter().any(|(id, _)| *id == Action::Quit));
        game.ui.snooze_slow();
        assert!(!game.ui.show_slow_banner(Some(Duration::from_secs(5))));
        game.ui.clear_slow_snooze();
        assert!(game.ui.show_slow_banner(Some(Duration::from_secs(5))));

        // Page::Sessions shows host avatars, Refresh, Join, and distinct Action::Back without overlaps.
        let host_pk = "ef".repeat(32);
        let host_tex = PLAYER_FACE_BASE + 5;
        let mut avatars = HashMap::new();
        avatars.insert(host_pk.clone(), host_tex);
        lib.report_session_issue(
            game.id.clone(),
            game.title.clone(),
            game.link.clone(),
            String::new(),
            String::new(),
        );
        if let Some(issue) = lib.issue.as_mut() {
            issue.loading = false;
            issue.sessions.push(crate::library::OpenSession {
                host: "Sirius".into(),
                host_pubkey: Some(host_pk),
                host_badge: Some("Following".into()),
                host_avatar: None,
                detail: "Open · 1/4 players".into(),
                token: "#join=tok".into(),
            });
        }
        for size in [(680, 460), (1024, 680)] {
            game.overlay(Page::Sessions);
            game.frame.clear();
            draw(
                &mut game,
                &lib,
                size,
                &font,
                HudContext {
                    status: None,
                    fullscreen: false,
                    focused: true,
                    locked: false,
                    slow_banner: false,
                    voice: VoiceSnapshot::default(),
                    voice_error: None,
                    update: None,
                    show_floating_update: false,
                    updating: false,
                    avatars: &avatars,
                },
            );
            assert!(game.ui.hits.iter().any(|(id, _)| *id == Action::Back));
            assert!(
                game.ui
                    .hits
                    .iter()
                    .any(|(id, _)| *id == Action::RefreshSessions)
            );
            assert!(game.ui.hits.iter().any(|(id, _)| *id == Action::Session(0)));
            assert_eq!(
                game.ui
                    .hits
                    .iter()
                    .filter(|(id, _)| *id == Action::Page(Page::Multiplayer))
                    .count(),
                1,
                "Back must not duplicate sidebar Action::Page(Page::Multiplayer)"
            );
            assert!(
                game.frame
                    .hud
                    .iter()
                    .any(|h| matches!(h, Hud::Sprite { texture, .. } if *texture == host_tex)),
                "Overlay Open sessions must draw host avatar texture"
            );
            for (i, &(id, [x, y, w, h])) in game.ui.hits.iter().enumerate() {
                assert!(
                    x >= 0. && y >= 0. && x + w <= size.0 as f32 && y + h <= size.1 as f32,
                    "{id:?} outside {size:?}"
                );
                for &(other, [a, b, c, d]) in &game.ui.hits[..i] {
                    assert!(
                        x >= a + c || y >= b + d || x + w <= a || y + h <= b,
                        "{id:?} overlaps {other:?}"
                    );
                }
            }
        }

        // Page::Profile renders cleanly (guest & signed-in) without overlaps and saves edits.
        for signed_in in [false, true] {
            if signed_in {
                lib.settings.apply("create")?;
                game.ui.sync_profile_draft(&lib.settings.prefs, true);
            }
            for size in [(680, 460), (1024, 680)] {
                game.overlay(Page::Profile);
                game.frame.clear();
                draw(
                    &mut game,
                    &lib,
                    size,
                    &font,
                    HudContext {
                        status: None,
                        fullscreen: false,
                        focused: true,
                        locked: false,
                        slow_banner: false,
                        voice: VoiceSnapshot::default(),
                        voice_error: None,
                        update: None,
                        show_floating_update: false,
                        updating: false,
                        avatars: &avatars,
                    },
                );
                if signed_in {
                    assert!(
                        game.ui
                            .hits
                            .iter()
                            .any(|(id, _)| *id == Action::ProfileSave)
                    );
                    assert!(
                        game.ui
                            .hits
                            .iter()
                            .any(|(id, _)| *id == Action::ProfileChooseImage)
                    );
                } else {
                    assert!(
                        game.ui
                            .hits
                            .iter()
                            .any(|(id, _)| *id == Action::ProfileCreate)
                    );
                }
                for (i, &(id, [x, y, w, h])) in game.ui.hits.iter().enumerate() {
                    assert!(
                        x >= 0. && y >= 0. && x + w <= size.0 as f32 && y + h <= size.1 as f32,
                        "{id:?} outside {size:?} (signed_in={signed_in})"
                    );
                    for &(other, [a, b, c, d]) in &game.ui.hits[..i] {
                        assert!(
                            x >= a + c || y >= b + d || x + w <= a || y + h <= b,
                            "{id:?} overlaps {other:?} (signed_in={signed_in})"
                        );
                    }
                }
            }
        }
        Ok(())
    }

    #[test]
    fn elected_and_mesh_multiplayer_overlays_expose_full_host_options() -> Result<()> {
        let home = tempfile::tempdir()?;
        let mut lib = Library::new(home.path().join("library"), true)?;
        let font = Font::from_bytes(crate::font()?, Default::default()).unwrap();

        for (net_mode, expected_max) in [("elected", 64u16), ("mesh", 9u16)] {
            let mut pkg = lib.play(0, "")?.unwrap().package;
            let pkg_id = pkg.id.clone();
            pkg.manifest.multiplayer = true;
            pkg.manifest.net_mode = net_mode.into();
            pkg.manifest.max_players = Some(64);
            let ui = Overlay::new(&pkg.manifest);
            assert_eq!(ui.max, expected_max);
            assert_eq!(ui.limit, expected_max);

            let mut game = Game {
                id: pkg_id,
                title: "Planet B".into(),
                link: String::new(),
                mode: String::new(),
                player: Player::new(pkg, home.path(), "")?,
                audio: None,
                _sleep_guard: None,
                start_audio: false,
                capture: true,
                multiplayer: true,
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

            for size in [(680, 460), (950, 510), (1024, 680), (1920, 1080)] {
                game.overlay(Page::Multiplayer);
                game.frame.clear();
                draw(
                    &mut game,
                    &lib,
                    size,
                    &font,
                    HudContext {
                        status: None,
                        fullscreen: false,
                        focused: true,
                        locked: false,
                        slow_banner: false,
                        voice: VoiceSnapshot::default(),
                        voice_error: None,
                        update: None,
                        show_floating_update: false,
                        updating: false,
                        avatars: &HashMap::new(),
                    },
                );
                for required in [
                    Action::Access,
                    Action::Limit(-1),
                    Action::Limit(1),
                    Action::Host,
                    Action::World,
                    Action::Join,
                    Action::Page(Page::Sessions),
                ] {
                    assert!(
                        game.ui.hits.iter().any(|(id, _)| *id == required),
                        "{net_mode} missing {required:?} at {size:?}"
                    );
                }
                for (i, &(id, [x, y, w, h])) in game.ui.hits.iter().enumerate() {
                    assert!(
                        x >= 0. && y >= 0. && x + w <= size.0 as f32 && y + h <= size.1 as f32,
                        "{net_mode} {id:?} outside {size:?}"
                    );
                    for &(other, [a, b, c, d]) in &game.ui.hits[..i] {
                        assert!(
                            x >= a + c || y >= b + d || x + w <= a || y + h <= b,
                            "{net_mode} {id:?} overlaps {other:?} at {size:?}"
                        );
                    }
                }
            }

            // Live hosting directly from solo works in place for elected/mesh games too.
            game.player.host_live_with(iris_games::net::HostOptions {
                access: Access::Link,
                max_players: game.ui.limit,
                title: game.title.clone(),
                ..iris_games::net::HostOptions::default()
            })?;
            let status = game.player.status().expect("hosted live");
            assert!(!status.world);
            assert_eq!(status.role, 1);
            assert_eq!(status.max_players, expected_max);
            game.player.stop_host()?;
        }
        Ok(())
    }
}
