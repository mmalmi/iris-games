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
const WARN: u32 = 0xff24bffb;
const BAD: u32 = 0xff7171f8;

#[derive(Default, Clone, Copy)]
pub struct MicTestInfo<'a> {
    pub active: bool,
    pub level: f32,
    pub no_signal: bool,
    pub error: Option<&'a str>,
}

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
    ToggleSharingPause,
    HudChat,
    OverlayHint,
    VoiceListen,
    AutoMuteOvermuted,
    VoiceSpeak,
    VoiceCompressor,
    MicMode,
    CycleMic,
    TestMic,
    SensitivityDown,
    SensitivityUp,
    LaunchOnStartup,
    StartMinimized,
    AutoCheckUpdates,
    AutoInstallUpdates,
    UpdateCheck,
    UpdateAction,
    UpdateSecondary,
    UpdateDismiss,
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
    FeaturedPlay,
    FeaturedPrev,
    FeaturedNext,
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
    let view = &lib.update_view;
    let half = ((width - 12.) * 0.5).floor();
    let right_col = half + 12.;
    let mut rows = vec![
        (Hit::Privacy, [width - 244., 24., 120., 38.], "Privacy"),
        (Hit::Settings, [width - 112., 24., 112., 38.], "Done"),
        (Hit::Create, [0., 120., 150., 32.], "Create profile"),
        (Hit::Paste, [160., 120., 162., 32.], "Paste secret key"),
        (Hit::Sound, [0., 160., half, 32.], "Game sound"),
        (
            Hit::Peers,
            [right_col, 160., width - right_col, 32.],
            "Store peers",
        ),
        (Hit::HudChat, [0., 197., half, 32.], "In-game chat HUD"),
        (
            Hit::OverlayHint,
            [right_col, 197., width - right_col, 32.],
            "Shift+Tab hint",
        ),
        (Hit::VoiceListen, [0., 234., half, 32.], "Listen to voice"),
        (
            Hit::VoiceSpeak,
            [right_col, 234., width - right_col, 32.],
            "Mic in multiplayer",
        ),
        (Hit::MicMode, [0., 271., half, 32.], "Mic mode"),
        (Hit::SensitivityDown, [width - 144., 273., 34., 28.], "-"),
        (Hit::SensitivityUp, [width - 38., 273., 34., 28.], "+"),
        (Hit::CycleMic, [0., 308., width - 134., 32.], "Microphone"),
        (Hit::TestMic, [width - 124., 308., 124., 32.], "Test mic"),
        (
            Hit::AutoMuteOvermuted,
            [0., 345., half, 32.],
            "Auto-mute overmuted",
        ),
        (
            Hit::VoiceCompressor,
            [right_col, 345., width - right_col, 32.],
            "Voice cleanup",
        ),
        (
            Hit::LaunchOnStartup,
            [0., 382., half, 32.],
            "Start on startup",
        ),
        (
            Hit::StartMinimized,
            [right_col, 382., width - right_col, 32.],
            "Start minimized",
        ),
        (
            Hit::AutoCheckUpdates,
            [0., 419., half, 32.],
            "Auto-check updates",
        ),
        (
            Hit::AutoInstallUpdates,
            [right_col, 419., width - right_col, 32.],
            "Auto-install updates",
        ),
    ];
    if view.can_check {
        rows.push((
            Hit::UpdateCheck,
            [width - 112., 456., 112., 32.],
            "Check now",
        ));
    }
    if !view.busy && view.action_label.is_some() {
        let action_x = if view.can_check {
            width - 210.
        } else {
            width - 112.
        };
        rows.push((Hit::UpdateAction, [action_x, 456., 90., 32.], "Install"));
    }
    if prefs.profiles.len() > 1 || (prefs.account().is_none() && !prefs.profiles.is_empty()) {
        rows.push((
            Hit::Switch,
            [332., 120., 134., 32.],
            if prefs.account().is_some() {
                "Switch profile"
            } else {
                "Sign in"
            },
        ));
    }
    if prefs.account().is_some() {
        rows.push((Hit::SignOut, [width - 102., 120., 102., 32.], "Sign out"));
    }
    rows
}

pub struct Layout {
    left: f32,
    width: f32,
    bottom: f32,
    banner_offset: f32,
    featured_offset: f32,
    list_top: f32,
    start: usize,
    end: usize,
}

const BANNER_Y: f32 = 152.;
const BANNER_H: f32 = 42.;
const HERO_H: f32 = 122.;
const LIST: f32 = 194.;
const ROW: f32 = 76.;

impl Layout {
    pub fn new((w, h): (u32, u32), library: &Library) -> Self {
        let width = (w as f32 - 88.).min(940.);
        let banner_offset = if library.update_view.show_banner {
            50.
        } else {
            0.
        };
        let has_featured = !library.options
            && library.lobby.is_none()
            && library.issue.is_none()
            && library.invitation().is_none()
            && library.current_featured().is_some();
        let featured_offset = if has_featured { HERO_H + 16. } else { 0. };
        let list_top = LIST + banner_offset + featured_offset;
        let count = ((h as f32 - list_top - 70.) / ROW).floor().max(1.) as usize;
        let start = library.selected.saturating_sub(count - 1);
        Self {
            left: (w as f32 - width) / 2.,
            width,
            bottom: h as f32,
            banner_offset,
            featured_offset,
            list_top,
            start,
            end: (start + count).min(library.games.len()),
        }
    }

    fn featured_rect(&self) -> [f32; 4] {
        [0., BANNER_Y + self.banner_offset, self.width, HERO_H]
    }

    fn banner_buttons(
        &self,
        lib: &Library,
    ) -> (
        Option<[f32; 4]>,
        Option<[f32; 4]>,
        Option<[f32; 4]>,
        Option<[f32; 4]>,
    ) {
        let view = &lib.update_view;
        if !view.show_banner || view.busy {
            return (None, None, None, None);
        }
        let mut cursor = self.width - 8.;
        let dismiss = if view.can_dismiss {
            cursor -= 28.;
            let rect = [cursor, BANNER_Y + 7., 28., 28.];
            cursor -= 8.;
            Some(rect)
        } else {
            None
        };
        let action = if view.action_label.is_some() {
            let bw = 88.;
            cursor -= bw;
            let rect = [cursor, BANNER_Y + 7., bw, 28.];
            cursor -= 8.;
            Some(rect)
        } else {
            None
        };
        let secondary = if view.secondary_action_label.is_some() {
            let bw = 128.;
            cursor -= bw;
            let rect = [cursor, BANNER_Y + 7., bw, 28.];
            cursor -= 8.;
            Some(rect)
        } else {
            None
        };
        let auto_install =
            if view.step == iris_games::updater::UpdateStep::Available && cursor >= 340. {
                let bw = 166.;
                cursor -= bw;
                Some([cursor, BANNER_Y + 7., bw, 28.])
            } else {
                None
            };
        (auto_install, secondary, action, dismiss)
    }

    fn sharing_pill_rect(&self, has_mini: bool) -> [f32; 4] {
        let pill_w = 248.0_f32.min(self.width * 0.48);
        let right_edge = if has_mini {
            self.mini_rect()[0] - 12.
        } else {
            self.left + self.width
        };
        [right_edge - pill_w, self.bottom - 52., pill_w, 30.]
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
        if !lib.options && lib.lobby.is_none() {
            let share = iris_games::store::bandwidth::sharing_snapshot();
            if share.high_bandwidth || share.paused {
                let [sx, sy, sw, sh] = self.sharing_pill_rect(has_mini);
                if (sx..sx + sw).contains(&x) && (sy..sy + sh).contains(&y) {
                    return Some(Hit::ToggleSharingPause);
                }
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
        if lib.update_view.show_banner && (BANNER_Y..BANNER_Y + BANNER_H).contains(&y) {
            let (auto_install, secondary, action, dismiss) = self.banner_buttons(lib);
            if let Some([l, t, w, h]) = dismiss
                && (l..l + w).contains(&xx)
                && (t..t + h).contains(&y)
            {
                return Some(Hit::UpdateDismiss);
            }
            if let Some([l, t, w, h]) = action
                && (l..l + w).contains(&xx)
                && (t..t + h).contains(&y)
            {
                return Some(Hit::UpdateAction);
            }
            if let Some([l, t, w, h]) = secondary
                && (l..l + w).contains(&xx)
                && (t..t + h).contains(&y)
            {
                return Some(Hit::UpdateSecondary);
            }
            if let Some([l, t, w, h]) = auto_install
                && (l..l + w).contains(&xx)
                && (t..t + h).contains(&y)
            {
                return Some(Hit::AutoInstallUpdates);
            }
            return None;
        }
        if self.featured_offset > 0. {
            let [_, hy, hw, hh] = self.featured_rect();
            if (hy..hy + hh).contains(&y) {
                if lib.featured.len() > 1 && (hy + 10. ..hy + 38.).contains(&y) {
                    if (hw - 42. ..hw - 14.).contains(&xx) {
                        return Some(Hit::FeaturedNext);
                    }
                    if (hw - 114. ..hw - 86.).contains(&xx) {
                        return Some(Hit::FeaturedPrev);
                    }
                }
                return Some(Hit::FeaturedPlay);
            }
        }
        if y >= self.list_top {
            let i = self.start + ((y - self.list_top) / ROW) as usize;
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
        mic_test: MicTestInfo<'_>,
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
                    let ly = 133. + i as f32 * 32.;
                    let clock = crate::chat::format_chat_clock(line.created_at);
                    let time_w = clock
                        .as_deref()
                        .map(|t| {
                            t.chars()
                                .map(|ch| font.metrics(ch, 13.).advance_width)
                                .sum::<f32>()
                                + 12.
                        })
                        .unwrap_or(0.);
                    p.text(
                        x,
                        ly,
                        16.,
                        WHITE,
                        &format!("{}   {}", line.name, line.text),
                        (w - time_w).max(80.),
                    );
                    if let Some(t) = clock {
                        p.text(x + w - (time_w - 12.), ly + 2., 13., MUTED, &t, time_w);
                    }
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
                    "Create a local profile or sign in with your secret key.",
                ),
            };
            p.text(x, 72., 20., WHITE, name, w);
            p.text(x, 99., 13.5, MUTED, detail, w);
            let half = ((w - 12.) * 0.5).floor();
            let right_col = half + 12.;
            p.pill([x + right_col, 271., w - right_col, 32.], PANEL);
            p.text(
                x + right_col + 16.,
                279.,
                14.5,
                WHITE,
                "Sensitivity",
                (w - right_col - 160.).max(40.),
            );
            p.text(
                right - 104.,
                279.,
                14.5,
                MINT,
                &format!("{:.2}×", prefs.mouse_sensitivity),
                64.,
            );
            let view = &lib.update_view;
            let right_btns_w = if !view.busy && view.action_label.is_some() && view.can_check {
                220.
            } else if view.can_check || (!view.busy && view.action_label.is_some()) {
                122.
            } else {
                0.
            };
            let status_w = (w - right_btns_w).max(120.);
            p.pill([x, 456., status_w, 32.], PANEL);
            let status_line = if !view.status.is_empty() {
                format!("v{}  ·  {}", view.current_version, view.status)
            } else {
                format!(
                    "Iris Games v{}  ·  {}",
                    view.current_version,
                    if prefs.auto_check_updates {
                        "Auto-check on"
                    } else {
                        "Auto-check off"
                    }
                )
            };
            let status_color = match view.step {
                iris_games::updater::UpdateStep::Available
                | iris_games::updater::UpdateStep::Updated => MINT,
                iris_games::updater::UpdateStep::Failed => WARN,
                _ => WHITE,
            };
            p.text(
                x + 16.,
                464.,
                14.,
                status_color,
                &status_line,
                status_w - 28.,
            );
            for (hit, [l, t, width, height], label) in actions(lib, w) {
                let primary = hit == Hit::Switch
                    || (hit == Hit::Create && prefs.account().is_none())
                    || (hit == Hit::TestMic && mic_test.active)
                    || (hit == Hit::UpdateAction
                        && view.step == iris_games::updater::UpdateStep::Available);
                let is_step = matches!(hit, Hit::SensitivityDown | Hit::SensitivityUp);
                let bg = if primary {
                    MINT
                } else if is_step {
                    INK
                } else {
                    PANEL
                };
                p.pill([x + l, t, width, height], bg);
                let display = match hit {
                    Hit::TestMic if mic_test.active => "Stop test",
                    Hit::UpdateAction => view.action_label.as_deref().unwrap_or(label),
                    _ => label,
                };
                let text_pad = if is_step { 13. } else { 16. };
                let value_pad = match hit {
                    Hit::Sound
                    | Hit::Peers
                    | Hit::HudChat
                    | Hit::OverlayHint
                    | Hit::VoiceListen
                    | Hit::AutoMuteOvermuted
                    | Hit::VoiceSpeak
                    | Hit::VoiceCompressor
                    | Hit::LaunchOnStartup
                    | Hit::StartMinimized
                    | Hit::AutoCheckUpdates
                    | Hit::AutoInstallUpdates => 52.,
                    Hit::MicMode => 106.,
                    Hit::CycleMic => width * 0.58,
                    _ => 18.,
                };
                p.text(
                    x + l + text_pad,
                    t + (height - 17.) / 2.,
                    14.5,
                    if primary { INK } else { WHITE },
                    display,
                    if is_step {
                        20.
                    } else {
                        (width - text_pad - value_pad).max(32.)
                    },
                );
                let right_x = x + l + width;
                match hit {
                    Hit::Sound
                    | Hit::Peers
                    | Hit::HudChat
                    | Hit::OverlayHint
                    | Hit::VoiceListen
                    | Hit::AutoMuteOvermuted
                    | Hit::VoiceSpeak
                    | Hit::VoiceCompressor
                    | Hit::LaunchOnStartup
                    | Hit::StartMinimized
                    | Hit::AutoCheckUpdates
                    | Hit::AutoInstallUpdates => {
                        let on = match hit {
                            Hit::Sound => !prefs.muted,
                            Hit::Peers => !prefs.disable_peers,
                            Hit::HudChat => prefs.hud_chat,
                            Hit::OverlayHint => prefs.show_overlay_hint,
                            Hit::VoiceListen => prefs.voice_listen,
                            Hit::AutoMuteOvermuted => prefs.auto_mute_overmuted,
                            Hit::VoiceSpeak => prefs.voice_speak,
                            Hit::VoiceCompressor => prefs.voice_compressor,
                            Hit::LaunchOnStartup => prefs.launch_on_startup,
                            Hit::StartMinimized => prefs.start_minimized,
                            Hit::AutoCheckUpdates => prefs.auto_check_updates,
                            Hit::AutoInstallUpdates => prefs.auto_install_updates,
                            _ => false,
                        };
                        let share = iris_games::store::bandwidth::sharing_snapshot();
                        let (status_text, status_color) = if hit == Hit::Peers && on && share.paused
                        {
                            ("Paused", WARN)
                        } else if on {
                            ("On", MINT)
                        } else {
                            ("Off", MUTED)
                        };
                        let status_x = if status_text == "Paused" {
                            right_x - 62.
                        } else {
                            right_x - 42.
                        };
                        p.text(
                            status_x,
                            t + (height - 17.) / 2.,
                            14.5,
                            status_color,
                            status_text,
                            56.,
                        );
                    }
                    Hit::MicMode => {
                        let mode_label = if prefs.mic_mode == "open" {
                            "Voice auto"
                        } else {
                            "Push to talk"
                        };
                        p.text(
                            right_x - 98.,
                            t + (height - 17.) / 2.,
                            14.,
                            MINT,
                            mode_label,
                            92.,
                        );
                    }
                    Hit::CycleMic => {
                        let mic_name = if prefs.mic_device_id.is_empty() {
                            "System default"
                        } else {
                            prefs.mic_device_id.as_str()
                        };
                        p.text(
                            x + l + 116.,
                            t + (height - 17.) / 2.,
                            14.,
                            MINT,
                            mic_name,
                            (width - 130.).max(40.),
                        );
                    }
                    _ => {}
                }
            }
            if mic_test.active {
                let meter_y = 496.;
                p.pill([x, meter_y, w, 7.], 0x26ffffff);
                let lv = mic_test.level.clamp(0.0, 1.0);
                if lv > 0.01 {
                    p.pill(
                        [x, meter_y, (w * lv).max(7.), 7.],
                        if mic_test.no_signal { WARN } else { MINT },
                    );
                }
                if mic_test.no_signal {
                    p.text(
                        x,
                        meter_y + 11.,
                        13.,
                        WARN,
                        "No mic signal — check input device or system mute",
                        w,
                    );
                }
            } else if let Some(err) = mic_test.error {
                p.text(x, 496., 13., BAD, err, w);
            } else if let Some(detail) = view.detail.as_deref() {
                p.text(x, 496., 13., MUTED, detail, w);
            }
            let hint = if lib.notice.is_empty() {
                lib.settings
                    .warning
                    .as_deref()
                    .unwrap_or("Press T in multiplayer games for chat and voice controls.")
            } else {
                &lib.notice
            };
            p.text(x, self.bottom - 34., 14., LILAC, hint, w);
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
            if lib.can_go_forward() {
                PANEL
            } else {
                0xff301d17
            },
        );
        p.text(
            x + 256.,
            34.,
            18.,
            if lib.can_go_forward() {
                WHITE
            } else {
                0xff6e5b58
            },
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
        if lib.update_view.show_banner {
            let view = &lib.update_view;
            let (bg, accent) = match view.step {
                iris_games::updater::UpdateStep::Failed => (0xff3c2c1f, WARN),
                iris_games::updater::UpdateStep::Updated => (0xff23382c, MINT),
                _ => (0xff3a2b25, MINT),
            };
            p.rect([x, BANNER_Y, w, BANNER_H], bg);
            p.rect([x, BANNER_Y, 4., BANNER_H], accent);
            let (auto_install, secondary, action, dismiss) = self.banner_buttons(lib);
            let right_edge = if view.busy {
                w - 160.
            } else {
                auto_install
                    .or(secondary)
                    .or(action)
                    .or(dismiss)
                    .map_or(w - 14., |[l, _, _, _]| l - 12.)
            };
            let banner_text = match view.detail.as_deref() {
                Some(detail) if !detail.is_empty() => format!("{}  ·  {detail}", view.status),
                _ => view.status.clone(),
            };
            p.text(
                x + 16.,
                BANNER_Y + 12.,
                14.5,
                WHITE,
                &banner_text,
                (right_edge - 16.).max(80.),
            );
            if view.busy {
                let bar_x = right - 148.;
                let bar_y = BANNER_Y + 17.;
                p.pill([bar_x, bar_y, 136., 8.], 0x33ffffff);
                let frac = view.progress.unwrap_or(0.35).clamp(0.05, 1.0) as f32;
                p.pill([bar_x, bar_y, (136. * frac).max(8.), 8.], MINT);
            } else {
                if let Some([l, t, bw, bh]) = auto_install {
                    let checked = lib.settings.prefs.auto_install_updates;
                    let bx = x + l + 4.;
                    let by = t + (bh - 14.) * 0.5;
                    p.rect([bx, by, 14., 14.], if checked { MINT } else { PANEL });
                    if checked {
                        p.pixel(
                            bx + 1.,
                            by + 2.,
                            1.7,
                            [0, 1, 3, 6, 76, 56, 16],
                            INK,
                        );
                    } else {
                        p.rect([bx + 2., by + 2., 10., 10.], bg);
                    }
                    p.text(
                        bx + 20.,
                        t + 6.,
                        13.,
                        if checked { WHITE } else { MUTED },
                        "Install automatically",
                        bw - 24.,
                    );
                }
                if let Some([l, t, bw, bh]) = secondary
                    && let Some(label) = view.secondary_action_label.as_deref()
                {
                    p.pill([x + l, t, bw, bh], PANEL);
                    p.text(x + l + 12., t + 6., 13., WHITE, label, bw - 20.);
                }
                if let Some([l, t, bw, bh]) = action
                    && let Some(label) = view.action_label.as_deref()
                {
                    let is_failed = view.step == iris_games::updater::UpdateStep::Failed;
                    p.pill([x + l, t, bw, bh], if is_failed { PANEL } else { MINT });
                    p.text(
                        x + l + 18.,
                        t + 6.,
                        13.5,
                        if is_failed { WHITE } else { INK },
                        label,
                        bw - 24.,
                    );
                }
                if let Some([l, t, bw, bh]) = dismiss {
                    p.pill([x + l, t, bw, bh], PANEL);
                    p.text(x + l + 9., t + 5., 14., MUTED, "x", 16.);
                }
            }
        }
        if self.featured_offset > 0.
            && let Some((_, feat)) = lib.current_featured()
        {
            let [_, hy, hw, hh] = self.featured_rect();
            p.rect([x, hy, hw, hh], 0xff472d25);
            p.rect([x, hy, 4., hh], MINT);
            p.text(x + 18., hy + 14., 12.5, MINT, "★  FEATURED GAME", 180.);
            if lib.featured.len() > 1 {
                let count = lib.featured.len();
                let pos = (lib.featured_index % count) + 1;
                let prev_x = x + hw - 114.;
                let next_x = x + hw - 42.;
                p.pill([prev_x, hy + 10., 28., 26.], PANEL);
                p.text(prev_x + 10., hy + 15., 14., WHITE, "<", 14.);
                p.text(
                    prev_x + 34.,
                    hy + 15.,
                    13.,
                    MUTED,
                    &format!("{pos}/{count}"),
                    36.,
                );
                p.pill([next_x, hy + 10., 28., 26.], PANEL);
                p.text(next_x + 10., hy + 15., 14., WHITE, ">", 14.);
            }
            p.text(x + 18., hy + 38., 23., WHITE, &feat.title, hw - 168.);
            p.text(x + 18., hy + 72., 14.5, MUTED, &feat.detail, hw - 168.);
            p.rect([right - 122., hy + 56., 104., 42.], MINT);
            p.text(right - 103., hy + 68., 15.5, INK, "Play now", 86.);
        }
        p.text(
            x,
            157. + self.banner_offset + self.featured_offset,
            18.,
            WHITE,
            &lib.title,
            w - 100.,
        );
        if self.end - self.start < lib.games.len() && !lib.busy() {
            p.text(
                right - 96.,
                159. + self.banner_offset + self.featured_offset,
                15.,
                MUTED,
                &format!("{} / {}", lib.selected + 1, lib.games.len()),
                96.,
            );
        }
        if lib.busy() {
            p.text(x, self.list_top + 16., 20., LILAC, "Loading games…", w);
        } else if lib.games.is_empty() {
            p.text(x, self.list_top + 16., 20., MUTED, "No games found", w);
        } else {
            for i in self.start..self.end {
                let item = &lib.games[i];
                let y = self.list_top + (i - self.start) as f32 * ROW;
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
        let share = iris_games::store::bandwidth::sharing_snapshot();
        let show_share_pill = share.high_bandwidth || share.paused;
        let help = "Drop a game folder   ·   F11 fullscreen   ·   F1 returns to the library";
        let (hint, color) = if lib.notice.is_empty() {
            (help, MUTED)
        } else {
            (lib.notice.as_str(), 0xff9ca6ff)
        };
        let pill_reserve = if show_share_pill { 262. } else { 0. };
        let hint_width = if mini.is_some() {
            (w - 316. - pill_reserve).max(120.)
        } else {
            (w - pill_reserve).max(120.)
        };
        p.text(x, self.bottom - 45., 15., color, hint, hint_width);
        if show_share_pill {
            let [sx, sy, sw, sh] = self.sharing_pill_rect(mini.is_some());
            let (bg, fg, label) = if share.paused {
                (PANEL, MUTED, "Sharing paused  ·  Resume".to_string())
            } else {
                (
                    0xff3c2c1f,
                    WARN,
                    format!(
                        "Sharing ↑ {} · {} · Pause",
                        iris_games::store::bandwidth::format_rate(share.total_bps),
                        share.dominant_class.label()
                    ),
                )
            };
            p.pill([sx, sy, sw, sh], bg);
            p.text(sx + 12., sy + 7., 13., fg, &label, sw - 24.);
        }
        if let Some(m) = mini {
            let [mx, my, mw, mh] = self.mini_rect();
            p.rect([mx - 1., my - 1., mw + 2., mh + 2.], MINT);
            p.rect([mx, my, mw, mh], 0xff2b1812);
            p.rect(
                [mx + 14., my + 20., 8., 8.],
                if m.online { MINT } else { MUTED },
            );
            p.text(mx + 28., my + 14., 16., WHITE, m.title, mw - 140.);
            p.text(mx + 14., my + 44., 13., MUTED, m.subtitle, mw - 28.);
            let bx = mx + mw - 102.;
            let by = my + 10.;
            for (i, label) in [if m.muted { "U" } else { "M" }, "^", "x"]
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
