//! Host UI drawn after the last game command. This is intentionally outside
//! the guest input, command and networking APIs.
use crate::{Game, library::Library, menu::Line};
use fontdue::Font;
use iris_games::{
    frame::Hud,
    net::{Access, Status, roster::PlayerRow},
    package::Control,
    renderer::PLAYER_FACE_BASE,
};
use sdl3::{event::Event, gamepad::Button, keyboard::Scancode as Key, mouse::MouseButton};
use std::time::{Duration, Instant};

// HUD colors are ABGR.
const LIME: u32 = 0xff78ffd5;
const GOOD: u32 = 0xffa2f5a8;
const WARN: u32 = 0xff24bffb;
const BAD: u32 = 0xff7171f8;
const INK: u32 = 0xff1a0d0b;
const PANEL: u32 = 0xfa2a1816;
const WHITE: u32 = 0xfffffafa;
const MUTED: u32 = 0xffd8c6c2;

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
        (Some(ms), Some(is_direct)) => {
            Some(format!("{ms} ms · {}", if is_direct { "Direct" } else { "Relay" }))
        }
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
    Controls,
    Multiplayer,
    Sessions,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Resume,
    Close,
    Page(Page),
    Copy,
    Messages,
    Sound,
    Fps,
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
    Pin,
    Leave,
}

pub struct Overlay {
    pub page: Page,
    pub pinned: bool,
    pub players: Vec<PlayerRow>,
    players_updated: Option<Instant>,
    pub access: Access,
    pub limit: u16,
    pub max: u16,
    pub host: bool,
    controls: Vec<Control>,
    selected: Action,
    hits: Vec<(Action, [f32; 4])>,
    offset: usize,
    toast: Option<(String, Instant)>,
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
        let max = manifest.max_players.unwrap_or(64).clamp(2, 64);
        Self {
            page: Page::Hidden,
            pinned: false,
            players: Vec::new(),
            players_updated: None,
            access: Access::Link,
            limit: max,
            max,
            host: manifest.net_mode == "host",
            controls: manifest.controls.clone(),
            selected: Action::Resume,
            hits: Vec::new(),
            offset: 0,
            toast: None,
        }
    }

    pub fn open(&self) -> bool {
        self.page != Page::Hidden
    }

    pub fn show(&mut self, page: Page) {
        self.page = page;
        self.players.clear();
        self.players_updated = None;
        self.offset = 0;
        self.hits.clear();
        self.selected = Action::Resume;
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
        let next = match *e {
            Event::MouseMotion { x, y, .. } => {
                if let Some(action) = hit(x, y) {
                    self.selected = action;
                }
                return None;
            }
            Event::MouseButtonDown {
                x,
                y,
                mouse_btn: MouseButton::Left,
                ..
            } => return hit(x, y),
            Event::MouseWheel { y, .. } if y.abs() > 0. => {
                return Some(Scroll(if y > 0. { -1 } else { 1 }));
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
            }
            | Event::GamepadButtonDown {
                button: Button::DPadUp | Button::DPadLeft,
                ..
            } => -1,
            Event::KeyDown {
                scancode: Some(Key::Down | Key::Right | Key::Tab),
                ..
            }
            | Event::GamepadButtonDown {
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

    pub fn scroll(&mut self, by: i8) {
        self.offset = self.offset.saturating_add_signed(by as isize);
    }
}

struct Painter<'a, 'b> {
    p: Line<'a>,
    ui: &'b mut Overlay,
}

impl Line<'_> {
    // Rounded corners use a bounded number of spans, with no image assets.
    fn card(&mut self, [x, y, w, h]: [f32; 4], color: u32, r: usize) {
        let radius = r as f32;
        self.rect([x, y + radius, w, h - 2. * radius], color);
        for i in 0..r {
            let inset = radius - (radius.powi(2) - (radius - i as f32 - 0.5).powi(2)).sqrt();
            for yy in [y + i as f32, y + h - 1. - i as f32] {
                self.rect([x + inset, yy, w - inset * 2., 1.], color);
            }
        }
    }

    fn strong(&mut self, x: f32, y: f32, size: f32, color: u32, s: &str, width: f32) {
        self.text(x, y, size, color, s, width);
        if let Some(Hud::Text { flags, .. }) = self.hud.last_mut() {
            *flags = 1;
        }
    }
}

impl Painter<'_, '_> {
    fn button(&mut self, id: Action, rect: [f32; 4], text: &str, hint: &str, primary: bool) {
        let [x, y, w, h] = rect;
        self.ui.hits.push((id, rect));
        let selected = id == self.ui.selected;
        let active = id == Action::Page(self.ui.page);
        let icon = match id {
            Action::Resume => Some([32, 48, 56, 60, 56, 48, 32]),
            Action::Copy => Some([14, 17, 21, 42, 84, 68, 56]),
            Action::Page(Page::Multiplayer) => Some([0, 36, 36, 0, 54, 127, 127]),
            Action::Page(Page::Controls) => Some([0, 127, 85, 127, 65, 127, 0]),
            Action::Messages => Some([0, 127, 127, 127, 127, 48, 32]),
            Action::Browser => Some([28, 34, 73, 93, 73, 34, 28]),
            Action::Library => Some([0, 28, 62, 127, 0, 127, 127]),
            Action::Quit => Some([120, 68, 68, 79, 68, 68, 120]),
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
            self.p.card(rect, bg, 8);
        }
        if selected && !primary {
            self.p.rect([x + 1., y + 9., 3., h - 18.], LIME);
        }
        let xpad = if icon.is_some() {
            42.
        } else if w <= 42. {
            (w - 9.) * 0.5
        } else {
            14.
        };
        let size = if w < 170. { 14. } else { 16. };
        let top = y + (h - size) / 2. - 1.;
        let hint_w = if hint.is_empty() {
            0.
        } else {
            hint.chars().count() as f32 * 8. + 12.
        };
        let fg = if primary {
            INK
        } else if id == Action::Leave {
            0xff9386ff
        } else {
            WHITE
        };
        if let Some(bitmap) = icon {
            self.p
                .pixel(x + 15., (y + h * 0.5 - 7.).round(), 2., bitmap, fg);
        }
        self.p
            .strong(x + xpad, top, size, fg, text, w - xpad - hint_w);
        if !hint.is_empty() {
            self.p.text(
                x + w - hint_w,
                top + 2.,
                13.,
                if primary { INK } else { MUTED },
                hint,
                hint_w,
            );
        }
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
            self.p.card([x, y, kw, 24.], 0x19ffffff, 5);
            self.p.strong(x + 7., y + 4., 13., WHITE, key, kw - 4.);
            let gap = (kw + 8.).max(63.);
            self.p
                .text(x + gap, y + 4., 14., WHITE, &c.action, per_col - gap);
        }
        self.p.rect([x, bottom, w, 1.], 0x22ffffff);
        self.p.text(
            x,
            bottom + 15.,
            13.,
            MUTED,
            "Shift+Tab   Menu    ·    F11   Fullscreen",
            w - if end > 0 { 86. } else { 0. },
        );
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

    fn multiplayer(&mut self, [x, y, w, h]: [f32; 4], status: Option<&Status>, lib: &Library) {
        use Action::*;
        let left = x;
        let right = x + w;
        self.p.strong(x, y, 22., WHITE, "Multiplayer", w);
        let mut top = y + 42.;
        let row = |y| [left, y, w, 38.];
        if let Some(status) = status {
            self.button(
                Pin,
                [right - 127., y - 4., 127., 35.],
                if self.ui.pinned {
                    "Unpin session"
                } else {
                    "Pin session"
                },
                "",
                false,
            );
            self.p.text(
                x,
                top,
                14.,
                MUTED,
                "Play continues while the overlay is open.",
                w,
            );
            top += 32.;
            let hosting = !status.world && status.role == 1;
            if hosting {
                self.p
                    .text(x, top + 8., 15., WHITE, "Max players", w - 160.);
                self.button(Limit(-1), [right - 164., top, 38., 34.], "-", "", false);
                self.p.strong(
                    right - 111.,
                    top + 8.,
                    15.,
                    WHITE,
                    &format!("{} / {}", status.max_players, self.ui.max),
                    72.,
                );
                self.button(Limit(1), [right - 38., top, 38., 34.], "+", "", false);
                top += 50.;
            }
            let rows = ((y + h - top - 48.) / 32.).floor().max(1.) as usize;
            let end = self.ui.players.len().saturating_sub(rows);
            self.ui.offset = self.ui.offset.min(end);
            for (i, player) in self
                .ui
                .players
                .iter()
                .skip(self.ui.offset)
                .take(rows)
                .enumerate()
            {
                let t = top + i as f32 * 32.;
                if player.avatar.is_some() {
                    self.p.hud.push(Hud::Sprite {
                        texture: PLAYER_FACE_BASE + (self.ui.offset + i) as u32,
                        xywh: [x, t, 24., 24.],
                        uv: [0., 0., 1., 1.],
                        color: WHITE,
                    });
                } else {
                    self.p.card([x, t, 24., 24.], 0xff51443d, 12);
                    self.p.card([x + 9., t + 5., 6., 6.], MUTED, 3);
                    self.p.card([x + 5., t + 13., 14., 6.], MUTED, 3);
                }
                if player.checked {
                    self.p.card([x + 13., t + 13., 13., 13.], 0xffed7629, 6);
                    for j in 0..6 {
                        let dy = if j < 2 { j } else { 4 - j };
                        self.p
                            .rect([x + 16. + j as f32, t + 18. + dy as f32, 2., 2.], WHITE);
                    }
                }
                let mut end_x = right - if end > 0 { 44. } else { 0. };
                if player.is_host {
                    end_x -= 38.;
                    self.p.text(end_x, t + 5., 13., MUTED, "Host", 38.);
                }
                if let Some(stat) = format_link_stat(player.rtt_ms, player.direct) {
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
                        latency_color(player.rtt_ms, player.direct),
                        &stat,
                        stat_w,
                    );
                }
                if player.is_self && player.name != "You" {
                    end_x -= 34.;
                    self.p.text(end_x, t + 5., 13., LIME, "You", 34.);
                }
                self.p
                    .text(x + 33., t + 4., 15., WHITE, &player.name, end_x - x - 38.);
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
            self.button(
                Leave,
                row(y + h - 40.),
                if hosting {
                    "Stop hosting"
                } else if status.world {
                    "Leave world"
                } else {
                    "Disconnect"
                },
                "",
                false,
            );
            return;
        }
        self.p.text(
            x,
            top,
            13.,
            MUTED,
            "Direct connections may reveal your IP to other players.",
            w,
        );
        top += 32.;
        if self.ui.page == crate::overlay::Page::Sessions {
            if let Some(issue) = &lib.issue {
                if issue.sessions.is_empty() {
                    self.p.text(
                        x,
                        top,
                        15.,
                        MUTED,
                        if issue.loading {
                            "Looking for sessions…"
                        } else {
                            "No open sessions right now."
                        },
                        w,
                    );
                }
                for (i, s) in issue.sessions.iter().enumerate() {
                    self.button(Session(i), row(top), &s.host, "Join", false);
                    top += 46.;
                }
            }
            self.button(
                Page(crate::overlay::Page::Multiplayer),
                row(y + h - 40.),
                "Back",
                "",
                false,
            );
            return;
        }
        if self.ui.host {
            let access = match self.ui.access {
                iris_games::net::Access::Link => "Invite link",
                iris_games::net::Access::Open => "Open · Listed",
                iris_games::net::Access::Follows => "People you follow",
                iris_games::net::Access::Fof => "Friends of friends",
            };
            self.button(
                Access,
                row(top),
                &format!("Access    ·    {access}"),
                "Change",
                false,
            );
            top += 48.;
            self.p
                .text(x + 12., top + 8., 15., WHITE, "Max players", w - 160.);
            self.button(Limit(-1), [right - 164., top, 38., 34.], "-", "", false);
            self.p.strong(
                right - 111.,
                top + 8.,
                15.,
                WHITE,
                &format!("{} / {}", self.ui.limit, self.ui.max),
                72.,
            );
            self.button(Limit(1), [right - 38., top, 38., 34.], "+", "", false);
            top += 47.;
            self.button(Host, row(top), "Host online", "", true);
            top += 46.;
        }
        self.button(World, row(top), "Create shared world", "", !self.ui.host);
        top += 46.;
        self.button(Join, row(top), "Join from clipboard", "", false);
        top += 46.;
        self.button(
            Page(crate::overlay::Page::Sessions),
            row(top),
            "Open sessions",
            ">",
            false,
        );
    }
}

/// Append host-only commands after guest commands, then remove them after presentation.
pub fn draw(
    game: &mut Game,
    lib: &Library,
    size: (u32, u32),
    font: &Font,
    status: Option<&Status>,
    fullscreen: bool,
) {
    let (w, h) = (size.0 as f32, size.1 as f32);
    let mut p = Line {
        font,
        hud: std::mem::take(&mut game.frame.hud),
    };
    let ui = &mut game.ui;
    if ui.page == Page::Multiplayer && status.is_some_and(|s| s.connected) {
        if ui
            .players_updated
            .is_none_or(|t| t.elapsed() >= Duration::from_millis(350))
        {
            ui.players = game.player.players();
            ui.players_updated = Some(Instant::now());
        }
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
        p.pixel(margin, header + 9., 3., [0, 62, 107, 81, 107, 99, 65], LIME);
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
        let mut actions = vec![(Action::Resume, "Resume", "Esc")];
        if status.is_some_and(|s| s.connected && (s.world || s.role == 1)) {
            actions.push((Action::Copy, "Copy invite", "F3"));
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
        actions.push((Action::Page(Page::Controls), "Controls", ">"));
        actions.push((Action::Messages, "Messages", "F7"));
        if !game.link.is_empty() {
            actions.push((Action::Browser, "Open in browser", ""));
        }
        actions.push((Action::Library, "Back to library", "F1"));
        actions.push((Action::Quit, "Quit game", ""));
        let stride = if compact { 39. } else { 51. };
        let mut top = ((h - stride * actions.len() as f32 - 86.) * 0.5).max(header + 47.);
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
                    text.push_str("  ·  ");
                    text.push_str(&stat);
                }
                text
            }
            None => "Paused".into(),
        };
        painter.p.text(margin + 21., top, 14., WHITE, &subtitle, side - 13.);
        top += 29.;
        for (action, title, hint) in actions {
            if action == Action::Library {
                painter.p.rect([margin, top + 2., side, 1.], 0x25ffffff);
                top += if compact { 8. } else { 14. };
            }
            painter.button(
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
                h - 43.,
                14.,
                MUTED,
                "Shift + Tab    Toggle overlay",
                side,
            );
        }
        let right = w - margin;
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
                Page::Controls => {
                    let columns = if width - 32. >= 475. { 2 } else { 1 };
                    125. + (painter.ui.controls.len().div_ceil(columns) as f32) * 30.
                        + if game.capture { 61. } else { 0. }
                }
                Page::Sessions => 300.,
                _ => match status {
                    Some(s) => (228. + count(s) as f32 * 32.).max(260.),
                    None if painter.ui.host => 382.,
                    _ => 270.,
                },
            }
            .min(h - if compact { 76. } else { 142. });
            let y = ((h - height) * 0.5).max(header + 47.);
            painter.p.card([left, y, width, height], PANEL, 16);
            let area = [left + 16., y + 16., width - 32., height - 32.];
            if page == Page::Controls {
                painter.controls(
                    area,
                    game.capture.then_some(lib.settings.prefs.mouse_sensitivity),
                );
            } else {
                painter.multiplayer(area, status, lib);
            }
        }
        p = painter.p;
    } else if lib.settings.prefs.show_fps && game.fps > 0 {
        let fps_label = format!("{} FPS", game.fps);
        let net_stat = status
            .filter(|s| s.connected)
            .and_then(|s| format_link_stat(s.rtt_ms, s.direct).map(|text| (text, latency_color(s.rtt_ms, s.direct))));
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
        let width = fps_w + sep_w + stat_w + 14.;
        p.card([8., 8., width, 22.], 0xc9190b08, 6);
        p.strong(15., 12., 12., WHITE, &fps_label, fps_w + 4.);
        if let Some((text, color)) = net_stat {
            p.text(15. + fps_w + 4., 12., 12., MUTED, "·", 10.);
            p.strong(15. + fps_w + sep_w, 12., 12., color, &text, stat_w + 4.);
        }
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
            self.ui
                .toast(if video.clipboard().set_clipboard_text(&link).is_ok() {
                    "Invite copied"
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
                self.ui.show(if self.ui.page == page {
                    Page::Menu
                } else {
                    page
                });
            }
            Action::Copy => self.copy_invite(video),
            Action::Browser => {
                let url = iris_games::address::normalize_stored_link(&self.link)
                    .context("No game link available")?;
                sdl3::url::open_url(&url)?;
            }
            Action::Pin => self.ui.pinned = !self.ui.pinned,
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
                ensure!(
                    access != Access::Open || !self.link.is_empty(),
                    "Only store games can be listed. Use an invite link."
                );
                let keys = if access.requires_auth() {
                    lib.settings.signing_keys()?
                } else {
                    iris_games::net::JoinOptions::for_settings(&lib.settings).keys
                };
                ensure!(
                    !access.requires_auth() || keys.is_some(),
                    "Sign in from Settings first."
                );
                self.player.host_live_with(iris_games::net::HostOptions {
                    access,
                    max_players: self.ui.limit,
                    title: self.title.clone(),
                    game_link: (!self.link.is_empty()).then(|| self.link.clone()),
                    keys,
                })?;
                self._sleep_guard = Some(crate::power::SleepGuard::acquire());
                self.ui.show(Page::Multiplayer);
            }
            Action::Leave
                if self
                    .player
                    .status()
                    .is_some_and(|s| !s.world && s.role == 1) =>
            {
                self.player.stop_host()?;
                self._sleep_guard = None;
                self.ui.pinned = false;
                self.last_count = None;
                self.ui.show(Page::Multiplayer);
            }
            Action::World | Action::Join | Action::Session(_) | Action::Leave => {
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
                    _ => String::new(),
                };
                return lib.relaunch(&self.id, mode).map(Some);
            }
            Action::Messages | Action::Library | Action::Quit | Action::Fullscreen => {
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
            ui,
            observed_at: None,
            last_notice: None,
            last_count: None,
            last: Instant::now(),
            elapsed: 0.,
            fps_start: None,
            fps_frames: 0,
            fps: 0,
        };
        let font = Font::from_bytes(crate::font()?, Default::default()).unwrap();
        for size in [(680, 460), (950, 510), (1024, 680), (1920, 1080)] {
            for page in [Page::Menu, Page::Multiplayer, Page::Controls] {
                game.overlay(page);
                game.frame.clear();
                draw(&mut game, &lib, size, &font, None, false);
                assert!(game.ui.hits.iter().any(|(id, _)| *id == Action::Resume));
                if page == Page::Multiplayer {
                    assert!(game.ui.hits.iter().any(|(id, _)| *id == Action::Host));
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
            game.ui.scroll(24);
            game.frame.clear();
            draw(&mut game, &lib, size, &font, None, false);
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
        assert_eq!(game.ui.event(&press(Button::East)), Some(Action::Resume));
        Ok(())
    }
}
