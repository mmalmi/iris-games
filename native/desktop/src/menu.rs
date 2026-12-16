use crate::library::Library;
use fontdue::Font;
use iris_games::frame::{Frame, Hud};

// Colors are packed ABGR to match the game HUD command format.
const INK: u32 = 0xff29150e;
const PANEL: u32 = 0xff402821;
const WHITE: u32 = 0xfffff8f6;
const LILAC: u32 = 0xffffb4c3;
const MUTED: u32 = 0xffd0b4b1;
const MINT: u32 = 0xffb5fb98;

#[derive(Copy, Clone, PartialEq, Debug)]
pub enum Hit {
    Messages,
    Privacy,
    PrivacyOption(&'static str),
    Chat,
    ChatSubmit,
    Settings,
    Create,
    Switch,
    Paste,
    SignOut,
    Sound,
    Peers,
    SensitivityDown,
    SensitivityUp,
    Join,
    IssueHost,
    IssueRetry,
    IssueSolo,
    IssueSession(usize),
    Explore,
    Home,
    Back,
    Forward,
    Submit,
    Play(usize),
    Host(usize),
    MiniExpand,
    MiniMute,
    MiniClose,
}

pub struct MiniPlayerInfo<'a> {
    pub title: &'a str,
    pub subtitle: &'a str,
    pub online: bool,
    pub muted: bool,
}

pub(crate) struct Line<'a> {
    pub hud: Vec<Hud>,
    pub font: &'a Font,
}

impl Line<'_> {
    pub fn rect(&mut self, xywh: [f32; 4], color: u32) {
        self.hud.push(Hud::Rect { xywh, color });
    }
    pub fn text(&mut self, x: f32, y: f32, size: f32, color: u32, s: &str, mut width: f32) {
        let mut text = String::new();
        for c in s.chars() {
            if c.is_control() {
                continue;
            }
            let advance = self.font.metrics(c, size).advance_width;
            if advance > width {
                let dots = self.font.metrics('…', size).advance_width;
                while width < dots {
                    let Some(last) = text.pop() else { break };
                    width += self.font.metrics(last, size).advance_width;
                }
                if width >= dots {
                    text.push('…');
                }
                break;
            }
            width -= advance;
            text.push(c);
        }
        self.hud.push(Hud::Text {
            x,
            y,
            size,
            color,
            text,
            align: 0,
            flags: 0,
        });
    }
    pub fn pixel(&mut self, x: f32, y: f32, p: f32, rows: [u8; 7], color: u32) {
        for (r, mask) in rows.into_iter().enumerate() {
            for c in 0..7 {
                if mask & (1 << (6 - c)) != 0 {
                    self.rect([x + c as f32 * p, y + r as f32 * p, p, p], color);
                }
            }
        }
    }
}

pub fn waiting((w, h): (u32, u32), font: &Font, title: &str, detail: &str) -> Frame {
    let mut p = Line {
        font,
        hud: Vec::new(),
    };
    let (w, h) = (w as f32, h as f32);
    let x = 44.;
    p.rect([0., 0., w, h], INK);
    p.text(x, 56., 28., WHITE, title, w - 2. * x);
    p.text(x, 114., 18., LILAC, detail, w - 2. * x);
    p.text(
        x,
        h - 45.,
        15.,
        MUTED,
        "F1 returns to the library",
        w - 2. * x,
    );
    Frame {
        flags: 1,
        hud: p.hud,
        ..Default::default()
    }
}

// Shared geometry for drawing and hit testing the launcher settings.
fn actions(lib: &Library, width: f32) -> Vec<(Hit, [f32; 4], &'static str)> {
    if lib.privacy {
        let mut rows = vec![(Hit::Privacy, [width - 112., 24., 112., 42.], "Back")];
        for (i, (name, _, command)) in crate::privacy::rows(lib).into_iter().enumerate() {
            rows.push((
                Hit::PrivacyOption(command),
                [0., 105. + i as f32 * 67., width, 54.],
                name,
            ));
        }
        return rows;
    }
    let prefs = &lib.settings.prefs;
    let mut rows = vec![
        (Hit::Privacy, [width - 275., 24., 150., 42.], "Privacy"),
        (Hit::Settings, [width - 112., 24., 112., 42.], "Done"),
        (Hit::Create, [0., 167., 154., 42.], "Create profile"),
        (Hit::Paste, [164., 167., 166., 42.], "Paste secret key"),
        (Hit::Sound, [0., 239., width, 50.], "Game sound"),
        (
            Hit::Peers,
            [0., 297., width, 50.],
            "Use peers for store downloads",
        ),
        (Hit::SensitivityDown, [width - 182., 361., 44., 38.], "-"),
        (Hit::SensitivityUp, [width - 48., 361., 44., 38.], "+"),
    ];
    if prefs.profiles.len() > 1 || (prefs.account().is_none() && !prefs.profiles.is_empty()) {
        rows.push((
            Hit::Switch,
            [340., 167., 137., 42.],
            if prefs.account().is_some() {
                "Switch profile"
            } else {
                "Sign in"
            },
        ));
    }
    if prefs.account().is_some() {
        rows.push((Hit::SignOut, [width - 105., 167., 105., 42.], "Sign out"));
    }
    rows
}

pub struct Layout {
    left: f32,
    width: f32,
    bottom: f32,
    start: usize,
    end: usize,
}

const LIST: f32 = 194.;
const ROW: f32 = 76.;

impl Layout {
    pub fn new((w, h): (u32, u32), library: &Library) -> Self {
        let width = (w as f32 - 88.).min(940.);
        let count = ((h as f32 - LIST - 70.) / ROW).floor().max(1.) as usize;
        let start = library.selected.saturating_sub(count - 1);
        Self {
            left: (w as f32 - width) / 2.,
            width,
            bottom: h as f32,
            start,
            end: (start + count).min(library.games.len()),
        }
    }

    pub fn hit(&self, x: f32, y: f32, lib: &Library) -> Option<Hit> {
        self.hit_with_mini(x, y, lib, false)
    }

    pub fn hit_with_mini(&self, x: f32, y: f32, lib: &Library, has_mini: bool) -> Option<Hit> {
        if has_mini {
            let [mx, my, mw, mh] = self.mini_rect();
            if (mx..mx + mw).contains(&x) && (my..my + mh).contains(&y) {
                let bx = mx + mw - 102.;
                let by = my + 10.;
                if (by..by + 28.).contains(&y) {
                    if (bx..bx + 28.).contains(&x) {
                        return Some(Hit::MiniMute);
                    }
                    if (bx + 32. ..bx + 60.).contains(&x) {
                        return Some(Hit::MiniExpand);
                    }
                    if (bx + 64. ..bx + 92.).contains(&x) {
                        return Some(Hit::MiniClose);
                    }
                }
                return Some(Hit::MiniExpand);
            }
        }
        let xx = x - self.left;
        if xx < 0. || xx >= self.width {
            return None;
        }
        if lib.lobby.is_some() {
            return if (24.0..69.).contains(&y) && xx > self.width - 110. {
                Some(Hit::Chat)
            } else if (self.bottom - 109. ..self.bottom - 61.).contains(&y)
                && xx > self.width - 136.
            {
                Some(Hit::ChatSubmit)
            } else {
                None
            };
        }
        if lib.options {
            return actions(lib, self.width)
                .into_iter()
                .find_map(|(hit, [l, t, w, h], _)| {
                    ((l..l + w).contains(&xx) && (t..t + h).contains(&y)).then_some(hit)
                });
        }
        if let Some(issue) = lib.issue.as_ref() {
            for i in 0..issue.sessions.len() {
                let top = 212. + i as f32 * 56.;
                if (top..top + 48.).contains(&y) {
                    return Some(Hit::IssueSession(i));
                }
            }
            let bar_y = if issue.sessions.is_empty() {
                252.
            } else {
                224. + issue.sessions.len() as f32 * 56.
            };
            if (bar_y..=bar_y + 48.).contains(&y) {
                return match xx {
                    0.0..=210. => Some(Hit::IssueHost),
                    224.0..=364. => Some(Hit::IssueRetry),
                    378.0..=518. => Some(Hit::IssueSolo),
                    532.0..=662. => Some(Hit::Home),
                    _ => None,
                };
            }
            return None;
        }
        if lib.invitation().is_some() {
            return match (xx, y) {
                (0.0..=180., 255.0..=303.) => Some(Hit::Join),
                (200.0..=340., 255.0..=303.) => Some(Hit::Home),
                _ => None,
            };
        }
        if (24.0..69.).contains(&y) && xx < 200. {
            return Some(Hit::Home);
        }
        if (24.0..69.).contains(&y) && (204.0..240.).contains(&xx) && lib.can_go_back() {
            return Some(Hit::Back);
        }
        if (24.0..69.).contains(&y) && (244.0..280.).contains(&xx) && lib.can_go_forward() {
            return Some(Hit::Forward);
        }
        if (24.0..69.).contains(&y) && xx > self.width - 405. {
            return Some(match ((self.width - xx) / 81.) as usize {
                0 => Hit::Settings,
                1 => Hit::Messages,
                2 => Hit::Chat,
                3 => Hit::Explore,
                _ => Hit::Home,
            });
        }
        if (86.0..140.).contains(&y) && xx > self.width - 84. {
            return Some(Hit::Submit);
        }
        if y >= LIST {
            let i = self.start + ((y - LIST) / ROW) as usize;
            if i < self.end {
                return Some(
                    if lib.games[i].can_host && xx > self.width - 178. && xx <= self.width - 98. {
                        Hit::Host(i)
                    } else {
                        Hit::Play(i)
                    },
                );
            }
        }
        None
    }

    pub fn mini_rect(&self) -> [f32; 4] {
        let w = 296.0_f32.min(self.width);
        let h = 76.0;
        let total_w = self.left * 2. + self.width;
        [
            (total_w - w - 18.).max(18.),
            (self.bottom - h - 18.).max(18.),
            w,
            h,
        ]
    }

    pub fn frame_with_mini(
        &self,
        lib: &Library,
        font: &Font,
        mini: Option<&MiniPlayerInfo<'_>>,
    ) -> Frame {
        let mut p = Line {
            font,
            hud: Vec::new(),
        };
        let (x, w) = (self.left, self.width);
        let right = x + w;
        p.rect([0., 0., x * 2. + w, self.bottom], INK);
        p.pixel(x, 28., 5., [28, 54, 99, 65, 99, 54, 28], LILAC);
        p.pixel(x + 10., 38., 2., [8, 8, 28, 127, 28, 8, 8], MINT);
        p.text(
            x + 48.,
            25.,
            30.,
            WHITE,
            if lib.privacy {
                "Privacy"
            } else if lib.options {
                "Settings"
            } else {
                "Iris Games"
            },
            w - 410.,
        );
        if let Some(room) = &lib.lobby {
            let end = self.bottom - 109.;
            p.rect([right - 110., 24., 110., 42.], PANEL);
            p.text(
                right - 85.,
                35.,
                16.,
                WHITE,
                if room.active() { "Leave" } else { "Done" },
                78.,
            );
            p.text(
                x,
                89.,
                18.,
                LILAC,
                &format!("Store lobby   ·   Public chat as {}", room.name),
                w,
            );
            if room.connected {
                let count = ((end - 135.) / 32.) as usize;
                for (i, line) in room
                    .lines
                    .iter()
                    .skip(room.lines.len().saturating_sub(count))
                    .enumerate()
                {
                    p.text(
                        x,
                        133. + i as f32 * 32.,
                        16.,
                        WHITE,
                        &format!("{}   {}", line.name, line.text),
                        w,
                    );
                }
                p.rect([x, end, w - 146., 48.], PANEL);
                p.text(
                    x + 16.,
                    end + 14.,
                    16.,
                    WHITE,
                    if lib.draft.is_empty() {
                        "Message"
                    } else {
                        &lib.draft
                    },
                    w - 178.,
                );
            } else {
                p.text(
                    x,
                    137.,
                    16.,
                    MUTED,
                    "Everyone can read your messages. Chat uses a temporary key.",
                    w,
                );
            }
            p.rect([right - 136., end, 136., 48.], MINT);
            p.text(
                right - 118.,
                end + 14.,
                16.,
                INK,
                if room.connected {
                    "Send"
                } else if room.active() {
                    "Connecting…"
                } else {
                    "Join online"
                },
                115.,
            );
            p.text(
                x,
                self.bottom - 42.,
                15.,
                LILAC,
                if lib.notice.is_empty() {
                    room.error.as_deref().unwrap_or("Esc to return")
                } else {
                    &lib.notice
                },
                w,
            );
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        if lib.privacy {
            let options = crate::privacy::rows(lib);
            for (hit, [l, t, width, height], label) in actions(lib, w) {
                p.rect([x + l, t, width, height], PANEL);
                let top = t + (height - 20.) / 2.;
                if let Hit::PrivacyOption(command) = hit {
                    if let Some((idx, (_, value, _))) = options
                        .iter()
                        .enumerate()
                        .find(|(_, (_, _, c))| *c == command)
                    {
                        p.text(
                            x + 18.,
                            top,
                            16.,
                            WHITE,
                            &format!("{}   {label}", idx + 1),
                            w * 0.57 - 24.,
                        );
                        p.text(x + w * 0.57, top, 16., MINT, value, w * 0.43 - 10.);
                    }
                } else {
                    p.text(x + l + 18., top, 16., WHITE, label, width - 18.);
                }
            }
            if self.bottom >= 490. {
                let help = match lib.settings.prefs.requests {
                    iris_games::friends::Requests::Friends => {
                        "Only people you follow can send messages."
                    }
                    iris_games::friends::Requests::Recent => {
                        "Players from the last 7 days can send up to 10 silent requests in total."
                    }
                    iris_games::friends::Requests::Everyone => {
                        "Anyone can request a chat. Up to 10 silent requests, one per player."
                    }
                };
                p.text(x, 382., 15., LILAC, help, w);
            }
            p.text(
                x,
                self.bottom - 49.,
                15.,
                LILAC,
                if lib.notice.is_empty() {
                    "Click an option or press its number to change it.  Esc to go back."
                } else {
                    &lib.notice
                },
                w,
            );
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        if lib.options {
            let prefs = &lib.settings.prefs;
            let (name, detail) = match prefs.account() {
                Some(profile) => (
                    profile.name.as_str(),
                    "Your solo saves are separate for each profile.",
                ),
                None => (
                    "Playing as guest",
                    "Create a local profile or sign in with your Nostr secret key.",
                ),
            };
            p.text(x, 89., 22., WHITE, name, w);
            p.text(x, 124., 15., MUTED, detail, w);
            p.rect([x, 355., w, 50.], PANEL);
            p.text(x + 18., 370., 16., WHITE, "Mouse sensitivity", w - 220.);
            p.text(
                right - 126.,
                370.,
                16.,
                MINT,
                &format!("{:.2}×", prefs.mouse_sensitivity),
                74.,
            );
            for (hit, [l, t, width, height], label) in actions(lib, w) {
                let primary =
                    hit == Hit::Switch || (hit == Hit::Create && prefs.account().is_none());
                let is_step = matches!(hit, Hit::SensitivityDown | Hit::SensitivityUp);
                let bg = if primary {
                    MINT
                } else if is_step {
                    INK
                } else {
                    PANEL
                };
                p.rect([x + l, t, width, height], bg);
                p.text(
                    x + l + if is_step { 16. } else { 18. },
                    t + (height - 20.) / 2.,
                    16.,
                    if primary { INK } else { WHITE },
                    label,
                    if is_step { 48. } else { width - 22. },
                );
                let on = match hit {
                    Hit::Sound => !prefs.muted,
                    Hit::Peers => !prefs.disable_peers,
                    _ => continue,
                };
                p.text(
                    right - 60.,
                    t + 15.,
                    16.,
                    if on { MINT } else { MUTED },
                    if on { "On" } else { "Off" },
                    60.,
                );
            }
            if self.bottom >= 510. {
                p.text(
                x,
                417.,
                15.,
                MUTED,
                "With peers off, the store uses only relays and mirrors. Use - / + to tune sensitivity.",
                w,
            );
            }
            let hint = if lib.notice.is_empty() {
                lib.settings.warning.as_deref().unwrap_or(
                    "Profiles stay on this device. Keys are saved in the system keychain.",
                )
            } else {
                &lib.notice
            };
            p.text(x, self.bottom - 45., 15., LILAC, hint, w);
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        if let Some(issue) = lib.issue.as_ref() {
            p.text(x, 102., 26., WHITE, &issue.title, w);
            p.text(x, 142., 16., LILAC, &issue.error, w);
            p.text(x, 182., 15., MUTED, "Open sessions", w);
            if issue.loading && issue.sessions.is_empty() {
                p.text(x, 212., 15., MUTED, "Looking for open sessions…", w);
            } else if issue.sessions.is_empty() {
                p.text(x, 212., 15., MUTED, "No other open sessions right now.", w);
            } else {
                for (i, s) in issue.sessions.iter().enumerate() {
                    let top = 212. + i as f32 * 56.;
                    p.rect([x, top, w, 48.], PANEL);
                    p.text(
                        x + 16.,
                        top + 14.,
                        16.,
                        WHITE,
                        &format!("[{}] {}  ·  {}", i + 1, s.host, s.detail),
                        w - 110.,
                    );
                    p.text(right - 72., top + 14., 15., MINT, "Join", 60.);
                }
            }
            let bar_y = if issue.sessions.is_empty() {
                252.
            } else {
                224. + issue.sessions.len() as f32 * 56.
            };
            p.rect([x, bar_y, 210., 48.], MINT);
            p.text(x + 18., bar_y + 13., 16., INK, "Host open game  (H)", 184.);
            p.rect([x + 224., bar_y, 140., 48.], PANEL);
            p.text(x + 242., bar_y + 13., 16., WHITE, "Try again  (R)", 116.);
            p.rect([x + 378., bar_y, 140., 48.], PANEL);
            p.text(x + 396., bar_y + 13., 16., WHITE, "Play solo  (P)", 116.);
            p.rect([x + 532., bar_y, 130., 48.], PANEL);
            p.text(x + 550., bar_y + 13., 16., WHITE, "Library  (Esc)", 106.);
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        if let Some(title) = lib.invitation() {
            p.text(x, 108., 17., LILAC, "Multiplayer invitation", w);
            p.text(x, 142., 28., WHITE, title, w);
            p.text(
                x,
                194.,
                16.,
                MUTED,
                "Other players may see your IP address when you connect.",
                w,
            );
            p.rect([x, 255., 180., 48.], MINT);
            p.text(x + 20., 268., 17., INK, "Join game   (J)", 160.);
            p.rect([x + 200., 255., 140., 48.], PANEL);
            p.text(x + 220., 268., 16., WHITE, "Cancel   (Esc)", 120.);
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        p.rect(
            [x + 204., 28., 34., 34.],
            if lib.can_go_back() { PANEL } else { 0xff301d17 },
        );
        p.text(
            x + 215.,
            34.,
            18.,
            if lib.can_go_back() { WHITE } else { 0xff6e5b58 },
            "<",
            20.,
        );
        p.rect(
            [x + 244., 28., 34., 34.],
            if lib.can_go_forward() { PANEL } else { 0xff301d17 },
        );
        p.text(
            x + 256.,
            34.,
            18.,
            if lib.can_go_forward() { WHITE } else { 0xff6e5b58 },
            ">",
            20.,
        );
        for (i, name) in ["Library", "Explore", "Lobby", "Messages", "Settings"]
            .iter()
            .enumerate()
        {
            let l = right - 405. + i as f32 * 81.;
            let current = lib.title == *name;
            if current {
                p.rect([l, 24., 81., 42.], PANEL)
            }
            p.text(
                l + 6.,
                35.,
                14.,
                if current { MINT } else { MUTED },
                name,
                98.,
            );
        }
        p.rect([x, 86., w, 54.], PANEL);
        let hint = if lib.query.is_empty() {
            "Search games or paste a link"
        } else if lib.query.contains("join=")
            || lib.query.contains("world=")
            || lib.query.contains("save=")
            || lib.query.contains('%')
        {
            "Private game invite"
        } else if crate::library::is_address(&lib.query) {
            "Game link · Enter to open"
        } else {
            &lib.query
        };
        p.text(
            x + 18.,
            102.,
            17.,
            if lib.query.is_empty() { MUTED } else { WHITE },
            hint,
            w - 120.,
        );
        p.rect([right - 84., 86., 84., 54.], LILAC);
        p.text(right - 66., 102., 17., INK, "Open", 66.);
        p.text(x, 157., 18., WHITE, &lib.title, w - 100.);
        if self.end - self.start < lib.games.len() && !lib.busy() {
            p.text(
                right - 96.,
                159.,
                15.,
                MUTED,
                &format!("{} / {}", lib.selected + 1, lib.games.len()),
                96.,
            );
        }
        if lib.busy() {
            p.text(x, LIST + 16., 20., LILAC, "Loading games…", w);
        } else if lib.games.is_empty() {
            p.text(x, LIST + 16., 20., MUTED, "No games found", w);
        } else {
            for i in self.start..self.end {
                let item = &lib.games[i];
                let y = LIST + (i - self.start) as f32 * ROW;
                let active = i == lib.selected;
                let hue = [MINT, LILAC, 0xff85c4ff, 0xffffd383][i % 4];
                p.rect([x, y, w, 68.], if active { 0xff53362c } else { 0xff37211b });
                if active {
                    p.rect([x, y, 4., 68.], MINT)
                }
                p.rect([x + 18., y + 12., 44., 44.], hue);
                let sprite = if item.path.is_empty() {
                    [34, 119, 85, 127, 62, 107, 99]
                } else {
                    [28, 62, 107, 127, 85, 34, 65]
                };
                p.pixel(x + 26., y + 20., 4., sprite, INK);
                let label = w - if item.can_host { 272. } else { 184. };
                p.text(x + 78., y + 10., 18., WHITE, &item.title, label);
                p.text(x + 78., y + 36., 14., MUTED, &item.detail, label);
                if item.can_host {
                    p.text(right - 160., y + 24., 15., LILAC, "Host", 70.);
                }
                p.rect(
                    [right - 94., y + 14., 78., 40.],
                    if active { MINT } else { PANEL },
                );
                p.text(
                    right - 73.,
                    y + 24.,
                    16.,
                    if active { INK } else { WHITE },
                    "Play",
                    63.,
                );
            }
        }
        let help = "Drop a game folder   ·   F11 fullscreen   ·   F1 returns to the library";
        let (hint, color) = if lib.notice.is_empty() {
            (help, MUTED)
        } else {
            (lib.notice.as_str(), 0xff9ca6ff)
        };
        let hint_width = if mini.is_some() { (w - 316.).max(120.) } else { w };
        p.text(x, self.bottom - 45., 15., color, hint, hint_width);
        if let Some(m) = mini {
            let [mx, my, mw, mh] = self.mini_rect();
            p.rect([mx - 1., my - 1., mw + 2., mh + 2.], MINT);
            p.rect([mx, my, mw, mh], 0xff2b1812);
            p.rect([mx + 14., my + 20., 8., 8.], if m.online { MINT } else { MUTED });
            p.text(mx + 28., my + 14., 16., WHITE, m.title, mw - 140.);
            p.text(mx + 14., my + 44., 13., MUTED, m.subtitle, mw - 28.);
            let bx = mx + mw - 102.;
            let by = my + 10.;
            for (i, label) in [
                if m.muted { "U" } else { "M" },
                "^",
                "x",
            ]
            .into_iter()
            .enumerate()
            {
                let rx = bx + i as f32 * 32.;
                p.rect([rx, by, 28., 28.], PANEL);
                p.text(rx + 9., by + 6., 14., WHITE, label, 16.);
            }
        }
        Frame {
            flags: 1,
            hud: p.hud,
            ..Default::default()
        }
    }
}
