use crate::library::{Library, LoadingView, ViewKind, now_unix_sec};
use fontdue::Font;
use iris_games::{
    frame::{Frame, Hud},
    renderer::HOST_BRAND_TEXTURE,
};
use std::collections::HashMap;

// Colors are packed ABGR (0xAABBGGRR) to match the game HUD command format.
const NIGHT: u32 = 0xff1b0c0b;
const BAR_BG: u32 = 0xff22100f;
const PILL_BG: u32 = 0xff2c1917;
const CARD_BG: u32 = 0xff2b1b19;
const CARD_HOVER: u32 = 0xff372422;
const SURFACE: u32 = 0xff34211f;
const SURFACE_HOVER: u32 = 0xff422c29;
const BORDER: u32 = 0x1effffff;
const BORDER_SUBTLE: u32 = 0x12ffffff;
const LIME: u32 = 0xff78ffd5;
const LIME_HOVER: u32 = 0xff99ffe1;
const LIME_BG: u32 = 0x2478ffd5;
const PINK: u32 = 0xff965aff;
const PINK_BG: u32 = 0x28965aff;
const CYAN: u32 = 0xfff0d85a;
const CYAN_BG: u32 = 0x26f0d85a;
const INDIGO: u32 = 0xffa8454b;
const INDIGO_DEEP: u32 = 0xff5a2227;
const WHITE: u32 = 0xfffcf8f7;
const TEXT_SUB: u32 = 0xffd8ccc8;
const MUTED: u32 = 0xffb09a95;
const DIM: u32 = 0xff78625d;
const WARN: u32 = 0xff24bffb;
const BAD: u32 = 0xff7171f8;
const GOLD: u32 = 0xff44d4ff;
const ORANGE: u32 = 0xff268eff;

const TOP_BAR_H: f32 = 56.;
const SUBHEADER_H: f32 = 46.;
const FOOTER_H: f32 = 40.;
const BANNER_H: f32 = 44.;
const LOADING_CARD_H: f32 = 76.;

#[derive(Default, Clone, Copy)]
pub struct MicTestInfo<'a> {
    pub active: bool,
    pub level: f32,
    pub no_signal: bool,
    pub error: Option<&'a str>,
}

#[derive(Copy, Clone, PartialEq, Debug)]
pub enum Hit {
    BrandHome,
    Back,
    Forward,
    Explore,
    Home,
    OpenSessions,
    Live,
    ClearSearch,
    Activity,
    AddGame,
    OpenPageBrowser,
    Messages,
    Chat,
    Settings,
    Refresh,
    CancelLoad,
    Privacy,
    PrivacyOption(&'static str),
    ChatSubmit,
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
    LocalInvite(usize),
    LocalInviteSubmit,
    LocalInviteCancel,
    IssueHost,
    IssueRetry,
    IssueSolo,
    IssueSession(usize),
    Submit,
    FeaturedPlay,
    FeaturedDetails,
    FeaturedPrev,
    FeaturedNext,
    FeaturedDot(usize),
    OpenListing(usize),
    OpenPublisher(usize),
    OpenItemBrowser(usize),
    Play(usize),
    Host(usize),
    JoinListingSession(usize),
    OpenActivity(usize),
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

pub struct MenuState<'a> {
    pub mini: Option<&'a MiniPlayerInfo<'a>>,
    pub loading: Option<&'a LoadingView>,
    pub mic_test: MicTestInfo<'a>,
    pub covers: &'a HashMap<String, u32>,
    pub hover: Option<Hit>,
}

pub(crate) struct Line<'a> {
    pub hud: Vec<Hud>,
    pub font: &'a Font,
}

fn lerp_abgr(a: u32, b: u32, t: f32) -> u32 {
    let t = t.clamp(0.0, 1.0);
    let mix = |shift: u32| -> u32 {
        let ca = ((a >> shift) & 0xff) as f32;
        let cb = ((b >> shift) & 0xff) as f32;
        (ca + (cb - ca) * t).round().clamp(0.0, 255.0) as u32
    };
    (mix(24) << 24) | (mix(16) << 16) | (mix(8) << 8) | mix(0)
}

fn aspect_fill_uv(tex_w: u32, tex_h: u32, dst_w: f32, dst_h: f32) -> [f32; 4] {
    if tex_w == 0 || tex_h == 0 || dst_w <= 0. || dst_h <= 0. {
        return [0., 0., 1., 1.];
    }
    let src_ar = tex_w as f32 / tex_h as f32;
    let dst_ar = dst_w / dst_h;
    if (src_ar - dst_ar).abs() < 0.01 {
        [0., 0., 1., 1.]
    } else if src_ar > dst_ar {
        let keep = (dst_ar / src_ar).clamp(0.05, 1.0);
        let pad = (1.0 - keep) * 0.5;
        [pad, 0., 1.0 - pad, 1.]
    } else {
        let keep = (src_ar / dst_ar).clamp(0.05, 1.0);
        let pad = (1.0 - keep) * 0.5;
        [0., pad, 1., 1.0 - pad]
    }
}

impl Line<'_> {
    pub fn rect(&mut self, xywh: [f32; 4], color: u32) {
        self.hud.push(Hud::Rect { xywh, color });
    }

    pub fn measure(&self, size: f32, s: &str) -> f32 {
        s.chars()
            .filter(|c| !c.is_control())
            .map(|c| self.font.metrics(c, size).advance_width)
            .sum()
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

    pub fn text_centered(
        &mut self,
        [x, y, w, h]: [f32; 4],
        size: f32,
        color: u32,
        s: &str,
        bold: bool,
    ) {
        let tw = self.measure(size, s).min(w - 8.).max(0.);
        let tx = (x + (w - tw) * 0.5).floor();
        let ty = (y + (h - size) * 0.5 - 1.).floor();
        if bold {
            self.strong(tx, ty, size, color, s, (w - 8.).max(8.));
        } else {
            self.text(tx, ty, size, color, s, (w - 8.).max(8.));
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn wrap_text(
        &mut self,
        x: f32,
        y: f32,
        size: f32,
        line_h: f32,
        color: u32,
        s: &str,
        max_w: f32,
        max_lines: usize,
    ) {
        if max_lines == 0 || max_w <= 8. || s.is_empty() {
            return;
        }
        let words: Vec<&str> = s.split_whitespace().collect();
        if words.is_empty() {
            return;
        }
        let mut lines: Vec<String> = Vec::with_capacity(max_lines);
        let mut cur = String::new();
        let mut idx = 0;
        while idx < words.len() {
            let word = words[idx];
            if lines.len() + 1 == max_lines {
                let mut rest = cur;
                for w in &words[idx..] {
                    if !rest.is_empty() {
                        rest.push(' ');
                    }
                    rest.push_str(w);
                }
                lines.push(rest);
                cur = String::new();
                break;
            }
            let candidate = if cur.is_empty() {
                word.to_owned()
            } else {
                format!("{cur} {word}")
            };
            if self.measure(size, &candidate) <= max_w || cur.is_empty() {
                cur = candidate;
                idx += 1;
            } else {
                lines.push(std::mem::take(&mut cur));
            }
        }
        if !cur.is_empty() && lines.len() < max_lines {
            lines.push(cur);
        }
        for (i, line) in lines.into_iter().enumerate() {
            self.text(x, y + i as f32 * line_h, size, color, &line, max_w);
        }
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

    fn round_mask(&mut self, [x, y, w, h]: [f32; 4], bg: u32, r: usize) {
        let r = r.min(((w.min(h) * 0.5).floor() as usize).max(1));
        let radius = r as f32;
        for i in 0..r {
            let inset = radius - (radius.powi(2) - (radius - i as f32 - 0.5).powi(2)).sqrt();
            if inset > 0.25 {
                let top_y = y + i as f32;
                let bot_y = y + h - 1. - i as f32;
                self.rect([x, top_y, inset, 1.], bg);
                self.rect([x + w - inset, top_y, inset, 1.], bg);
                self.rect([x, bot_y, inset, 1.], bg);
                self.rect([x + w - inset, bot_y, inset, 1.], bg);
            }
        }
    }

    fn round_outline(&mut self, [x, y, w, h]: [f32; 4], color: u32, r: usize) {
        let r = r.min(((w.min(h) * 0.5).floor() as usize).max(1));
        let rf = r as f32;
        if w > 2. * rf {
            self.rect([x + rf, y, w - 2. * rf, 1.], color);
            self.rect([x + rf, y + h - 1., w - 2. * rf, 1.], color);
        }
        if h > 2. * rf {
            self.rect([x, y + rf, 1., h - 2. * rf], color);
            self.rect([x + w - 1., y + rf, 1., h - 2. * rf], color);
        }
        for i in 0..r {
            let inset0 = rf - (rf.powi(2) - (rf - i as f32 - 0.5).powi(2)).sqrt();
            let inset1 = if i + 1 < r {
                rf - (rf.powi(2) - (rf - (i + 1) as f32 - 0.5).powi(2)).sqrt()
            } else {
                0.
            };
            let span = (inset0 - inset1).abs().max(1.2);
            let lx = x + inset0.min(inset1);
            let rx = x + w - inset0.max(inset1) - 1.;
            for yy in [y + i as f32, y + h - 1. - i as f32] {
                self.rect([lx, yy, span, 1.], color);
                self.rect([rx, yy, span, 1.], color);
            }
        }
    }

    fn gradient_h(&mut self, [x, y, w, h]: [f32; 4], left: u32, right: u32, steps: usize) {
        let steps = steps.max(1);
        for i in 0..steps {
            let t0 = i as f32 / steps as f32;
            let t1 = (i + 1) as f32 / steps as f32;
            let sx = (x + w * t0).floor();
            let ex = (x + w * t1).floor();
            if ex > sx {
                self.rect(
                    [sx, y, ex - sx, h],
                    lerp_abgr(left, right, (i as f32 + 0.5) / steps as f32),
                );
            }
        }
    }

    fn gradient_v(&mut self, [x, y, w, h]: [f32; 4], top: u32, bottom: u32, steps: usize) {
        let steps = steps.max(1);
        for i in 0..steps {
            let t0 = i as f32 / steps as f32;
            let t1 = (i + 1) as f32 / steps as f32;
            let sy = (y + h * t0).floor();
            let ey = (y + h * t1).floor();
            if ey > sy {
                self.rect(
                    [x, sy, w, ey - sy],
                    lerp_abgr(top, bottom, (i as f32 + 0.5) / steps as f32),
                );
            }
        }
    }

    fn play_pill(&mut self, rect: [f32; 4], label: &str, hovered: bool) {
        let bg = if hovered { LIME_HOVER } else { LIME };
        self.pill(rect, bg);
        let icon_w = 10.;
        let gap = 7.;
        let tw = self.measure(14.5, label);
        let total = icon_w + gap + tw;
        let sx = (rect[0] + (rect[2] - total) * 0.5).max(rect[0] + 10.);
        let cy = rect[1] + rect[3] * 0.5;
        self.pixel(sx, (cy - 5.5).floor(), 1.6, ICON_PLAY, NIGHT);
        self.strong(
            sx + icon_w + gap,
            (cy - 8.).floor(),
            14.5,
            NIGHT,
            label,
            (rect[2] - (sx - rect[0]) - icon_w - gap - 8.).max(24.),
        );
    }

    /// Smooth scanline-rendered 4-point star (no blocky enlarged pixel art).
    fn star_burst(&mut self, cx: f32, cy: f32, radius: f32, color: u32) {
        let r = radius.round() as i32;
        if r <= 0 {
            return;
        }
        let rf = r as f32;
        for dy in -r..=r {
            let ay = (dy as f32).abs() / rf;
            // Concave astroid curve: (|x|/r)^0.55 + (|y|/r)^0.55 <= 1
            let rem = (1.0 - ay.powf(0.55)).max(0.0);
            let half_w = rf * rem.powf(1.0 / 0.55);
            if half_w >= 0.4 {
                self.rect([cx - half_w, cy + dy as f32, half_w * 2.0, 1.0], color);
            }
        }
    }

    /// Tilted elliptical orbital ring drawn with smooth 1.5px segments.
    fn orbit_ring(&mut self, cx: f32, cy: f32, rx: f32, ry: f32, tilt_rad: f32, color: u32) {
        let (sin_t, cos_t) = tilt_rad.sin_cos();
        let steps = 96;
        for i in 0..steps {
            let a = (i as f32 / steps as f32) * std::f32::consts::TAU;
            let px = a.cos() * rx;
            let py = a.sin() * ry;
            let x = cx + px * cos_t - py * sin_t;
            let y = cy + px * sin_t + py * cos_t;
            self.rect([x, y, 1.8, 1.8], color);
        }
    }

    fn cover_tile(
        &mut self,
        rect: [f32; 4],
        radius: usize,
        enclosing_bg: u32,
        tex: Option<(u32, u32, u32)>,
        fallback_mark_size: f32,
    ) {
        if let Some((slot, tw, th)) = tex {
            let uv = aspect_fill_uv(tw, th, rect[2], rect[3]);
            self.sprite(slot, rect, uv, 0xffffffff);
            self.round_mask(rect, enclosing_bg, radius);
            self.round_outline(rect, BORDER_SUBTLE, radius);
        } else {
            self.gradient_v(rect, INDIGO, INDIGO_DEEP, 14);
            self.round_mask(rect, enclosing_bg, radius);
            let mx = (rect[0] + (rect[2] - fallback_mark_size) * 0.5).floor();
            let my = (rect[1] + (rect[3] - fallback_mark_size) * 0.5).floor();
            self.sprite(
                HOST_BRAND_TEXTURE,
                [mx, my, fallback_mark_size, fallback_mark_size],
                [0., 0., 1., 1.],
                0xffffffff,
            );
            self.round_outline(rect, BORDER_SUBTLE, radius);
        }
    }
}

// 7x7 crisp pixel glyphs for top bar, buttons, and metadata badges.
const ICON_PLAY: [u8; 7] = [96, 120, 126, 127, 126, 120, 96];
const ICON_STORE: [u8; 7] = [28, 34, 127, 127, 127, 127, 62];
const ICON_LIBRARY: [u8; 7] = [28, 62, 127, 0, 127, 0, 127];
const ICON_PEOPLE: [u8; 7] = [24, 24, 0, 60, 126, 126, 0];
const ICON_SEARCH: [u8; 7] = [28, 34, 34, 28, 8, 4, 2];
const ICON_ACTIVITY: [u8; 7] = [0, 16, 40, 108, 69, 4, 0];
const ICON_PLUS: [u8; 7] = [8, 8, 8, 127, 8, 8, 8];
const ICON_USER: [u8; 7] = [28, 28, 28, 0, 62, 127, 127];
const ICON_CHAT: [u8; 7] = [0, 62, 127, 127, 127, 62, 16];
const ICON_GEAR: [u8; 7] = [28, 62, 119, 107, 119, 62, 28];
const ICON_REFRESH: [u8; 7] = [28, 35, 65, 64, 65, 34, 28];
const ICON_GLOBE: [u8; 7] = [28, 42, 73, 127, 73, 42, 28];
const ICON_STAR: [u8; 7] = [8, 28, 127, 62, 28, 54, 65];
const ICON_CHECK: [u8; 7] = [0, 1, 3, 6, 76, 56, 16];

pub fn waiting((w, h): (u32, u32), font: &Font, title: &str, detail: &str) -> Frame {
    let mut p = Line {
        font,
        hud: Vec::new(),
    };
    let (w, h) = (w as f32, h as f32);
    let x = 44.;
    p.rect([0., 0., w, h], NIGHT);
    p.sprite(
        HOST_BRAND_TEXTURE,
        [x, 42., 30., 30.],
        [0., 0., 1., 1.],
        0xffffffff,
    );
    p.strong(x + 42., 43., 26., WHITE, title, w - 2. * x - 42.);
    p.text(x, 104., 17., LIME, detail, w - 2. * x);
    p.text(
        x,
        h - 44.,
        14.,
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
fn settings_actions(lib: &Library, width: f32) -> Vec<(Hit, [f32; 4], &'static str)> {
    if lib.privacy {
        let mut rows = vec![(Hit::Privacy, [width - 112., 70., 112., 38.], "Back")];
        for (i, (name, _, command)) in crate::privacy::rows(lib).into_iter().enumerate() {
            rows.push((
                Hit::PrivacyOption(command),
                [0., 130. + i as f32 * 64., width, 52.],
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
        (Hit::Privacy, [width - 236., 70., 112., 36.], "Privacy"),
        (Hit::Settings, [width - 112., 70., 112., 36.], "Done"),
        (Hit::Create, [0., 162., 150., 32.], "Create profile"),
        (Hit::Paste, [160., 162., 162., 32.], "Paste secret key"),
        (Hit::Sound, [0., 202., half, 32.], "Game sound"),
        (
            Hit::Peers,
            [right_col, 202., width - right_col, 32.],
            "Store peers",
        ),
        (Hit::HudChat, [0., 239., half, 32.], "In-game chat HUD"),
        (
            Hit::OverlayHint,
            [right_col, 239., width - right_col, 32.],
            "Shift+Tab hint",
        ),
        (Hit::VoiceListen, [0., 276., half, 32.], "Listen to voice"),
        (
            Hit::VoiceSpeak,
            [right_col, 276., width - right_col, 32.],
            "Mic in multiplayer",
        ),
        (Hit::MicMode, [0., 313., half, 32.], "Mic mode"),
        (Hit::SensitivityDown, [width - 144., 315., 34., 28.], "-"),
        (Hit::SensitivityUp, [width - 38., 315., 34., 28.], "+"),
        (Hit::CycleMic, [0., 350., width - 134., 32.], "Microphone"),
        (Hit::TestMic, [width - 124., 350., 124., 32.], "Test mic"),
        (
            Hit::AutoMuteOvermuted,
            [0., 387., half, 32.],
            "Auto-mute overmuted",
        ),
        (
            Hit::VoiceCompressor,
            [right_col, 387., width - right_col, 32.],
            "Voice cleanup",
        ),
        (
            Hit::LaunchOnStartup,
            [0., 424., half, 32.],
            "Start on startup",
        ),
        (
            Hit::StartMinimized,
            [right_col, 424., width - right_col, 32.],
            "Start minimized",
        ),
        (
            Hit::AutoCheckUpdates,
            [0., 461., half, 32.],
            "Auto-check updates",
        ),
        (
            Hit::AutoInstallUpdates,
            [right_col, 461., width - right_col, 32.],
            "Auto-install updates",
        ),
    ];
    if view.can_check {
        rows.push((
            Hit::UpdateCheck,
            [width - 112., 498., 112., 32.],
            "Check now",
        ));
    }
    if !view.busy && view.action_label.is_some() {
        let action_x = if view.can_check {
            width - 210.
        } else {
            width - 112.
        };
        rows.push((Hit::UpdateAction, [action_x, 498., 90., 32.], "Install"));
    }
    if prefs.profiles.len() > 1 || (prefs.account().is_none() && !prefs.profiles.is_empty()) {
        rows.push((
            Hit::Switch,
            [332., 162., 134., 32.],
            if prefs.account().is_some() {
                "Switch profile"
            } else {
                "Sign in"
            },
        ));
    }
    if prefs.account().is_some() {
        rows.push((Hit::SignOut, [width - 102., 162., 102., 32.], "Sign out"));
    }
    rows
}

fn contains(r: [f32; 4], x: f32, y: f32) -> bool {
    x >= r[0] && x < r[0] + r[2] && y >= r[1] && y < r[1] + r[3]
}

fn clip_rect(r: [f32; 4], clip: [f32; 4]) -> Option<[f32; 4]> {
    let x0 = r[0].max(clip[0]);
    let y0 = r[1].max(clip[1]);
    let x1 = (r[0] + r[2]).min(clip[0] + clip[2]);
    let y1 = (r[1] + r[3]).min(clip[1] + clip[3]);
    (x1 > x0 && y1 > y0).then_some([x0, y0, x1 - x0, y1 - y0])
}

#[derive(Clone, Copy)]
struct TopBarRects {
    compact: bool,
    brand: [f32; 4],
    back: [f32; 4],
    forward: [f32; 4],
    capsule: [f32; 4],
    tab_store: [f32; 4],
    tab_library: [f32; 4],
    tab_sessions: [f32; 4],
    tab_live: [f32; 4],
    search: [f32; 4],
    clear_search: Option<[f32; 4]>,
    activity: [f32; 4],
    add: [f32; 4],
}

#[derive(Clone, Copy)]
struct SubheaderRects {
    browser: Option<[f32; 4]>,
    friends: [f32; 4],
    lobby: [f32; 4],
    account: [f32; 4],
    settings: [f32; 4],
    refresh: Option<[f32; 4]>,
}

#[derive(Clone, Copy)]
struct BannerRects {
    bar: [f32; 4],
    auto_install: Option<[f32; 4]>,
    secondary: Option<[f32; 4]>,
    action: Option<[f32; 4]>,
    dismiss: Option<[f32; 4]>,
}

#[derive(Clone, Copy)]
struct LoadingRects {
    card: [f32; 4],
    cancel: [f32; 4],
}

pub struct Layout {
    win_w: f32,
    win_h: f32,
    left: f32,
    width: f32,
    bottom: f32,
    top_bar: TopBarRects,
    subheader: SubheaderRects,
    banner: Option<BannerRects>,
    loading: Option<LoadingRects>,
    content_top: f32,
    content_bottom: f32,
    content_height: f32,
    scroll_y: f32,
    pub max_scroll: f32,
    has_mini: bool,
    hits: Vec<(Hit, [f32; 4])>,
}

impl Layout {
    #[cfg(test)]
    pub fn new(size: (u32, u32), library: &Library) -> Self {
        Self::with_state(size, library, library.loading_status().is_some(), false)
    }

    pub fn with_state(
        (w, h): (u32, u32),
        lib: &Library,
        has_loading: bool,
        has_mini: bool,
    ) -> Self {
        let win_w = w as f32;
        let win_h = h as f32;
        let width = (win_w - 56.).clamp(320., 1040.);
        let left = ((win_w - width) * 0.5).floor();
        let right = left + width;

        // Top navigation bar geometry (macOS Toolbar parity).
        let compact = win_w < 860.;
        let pad = if compact { 12. } else { 18. };
        let brand_w = if compact { 40. } else { 140. };
        let brand = [pad, 10., brand_w, 36.];
        let nav_w = if compact { 26. } else { 28. };
        let back = [brand[0] + brand[2] + 8., 14., nav_w, 28.];
        let forward = [back[0] + nav_w + 3., 14., nav_w, 28.];

        let icon_btn = if compact { 32. } else { 34. };
        let add = [win_w - pad - icon_btn, 11., icon_btn, icon_btn];
        let activity = [add[0] - 6. - icon_btn, 11., icon_btn, icon_btn];
        let search_w = if compact {
            (win_w * 0.21).clamp(112., 156.)
        } else {
            (win_w * 0.20).clamp(176., 230.)
        };
        let search = [activity[0] - 8. - search_w, 11., search_w, 34.];
        let clear_search = (!lib.query.is_empty()).then_some([
            search[0] + search[2] - 28.,
            search[1] + 5.,
            24.,
            24.,
        ]);

        let (w_store, w_lib, w_sess, w_live) = if compact {
            (66., 70., 84., 56.)
        } else {
            (78., 86., 130., 68.)
        };
        let tab_gap = 3.;
        let cap_pad = 4.;
        let cap_w = cap_pad * 2. + w_store + w_lib + w_sess + w_live + tab_gap * 3.;
        let avail_l = forward[0] + forward[2] + 8.;
        let avail_r = search[0] - 8.;
        let cap_x = (avail_l + ((avail_r - avail_l) - cap_w) * 0.5)
            .max(avail_l)
            .floor();
        let capsule = [cap_x, 10., cap_w, 36.];
        let mut tx = cap_x + cap_pad;
        let tab_store = [tx, 13., w_store, 30.];
        tx += w_store + tab_gap;
        let tab_library = [tx, 13., w_lib, 30.];
        tx += w_lib + tab_gap;
        let tab_sessions = [tx, 13., w_sess, 30.];
        tx += w_sess + tab_gap;
        let tab_live = [tx, 13., w_live, 30.];

        let top_bar = TopBarRects {
            compact,
            brand,
            back,
            forward,
            capsule,
            tab_store,
            tab_library,
            tab_sessions,
            tab_live,
            search,
            clear_search,
            activity,
            add,
        };

        // Subheader bar geometry (macOS LibraryView header parity).
        let sub_y = TOP_BAR_H + 10.;
        let mut rx = right;
        let refresh = if lib.can_refresh() {
            rx -= 30.;
            let r = [rx, sub_y, 30., 30.];
            rx -= 6.;
            Some(r)
        } else {
            None
        };
        rx -= 30.;
        let settings = [rx, sub_y, 30., 30.];
        rx -= 6.;
        let acct_w = if compact { 82. } else { 110. };
        rx -= acct_w;
        let account = [rx, sub_y, acct_w, 30.];
        rx -= 6.;
        let lobby_w = if compact { 64. } else { 76. };
        rx -= lobby_w;
        let lobby = [rx, sub_y, lobby_w, 30.];
        rx -= 6.;
        let friends_w = if compact { 76. } else { 92. };
        rx -= friends_w;
        let friends = [rx, sub_y, friends_w, 30.];

        let browser = lib.page_web_url().map(|_| {
            let bx = (rx - 94.).min(left + 280.).max(left + 120.);
            [bx, sub_y + 1., 84., 28.]
        });

        let subheader = SubheaderRects {
            browser,
            friends,
            lobby,
            account,
            settings,
            refresh,
        };

        let mut cursor_y = TOP_BAR_H + SUBHEADER_H + 12.;

        // Optional Update Banner.
        let modal_open = lib.options
            || lib.privacy
            || lib.lobby.is_some()
            || lib.issue.is_some()
            || lib.invitation().is_some()
            || lib.invite_prompt.is_some();

        let banner = if !modal_open && lib.update_view.show_banner {
            let bar = [left, cursor_y, width, BANNER_H];
            let view = &lib.update_view;
            let (auto_install, secondary, action, dismiss) = if view.busy {
                (None, None, None, None)
            } else {
                let mut cx = right - 10.;
                let dismiss = if view.can_dismiss {
                    cx -= 28.;
                    let r = [cx, cursor_y + 8., 28., 28.];
                    cx -= 8.;
                    Some(r)
                } else {
                    None
                };
                let action = if view.action_label.is_some() {
                    let bw = 88.;
                    cx -= bw;
                    let r = [cx, cursor_y + 8., bw, 28.];
                    cx -= 8.;
                    Some(r)
                } else {
                    None
                };
                let secondary = if view.secondary_action_label.is_some() {
                    let bw = 128.;
                    cx -= bw;
                    let r = [cx, cursor_y + 8., bw, 28.];
                    cx -= 8.;
                    Some(r)
                } else {
                    None
                };
                let auto_install = if view.step == iris_games::updater::UpdateStep::Available
                    && cx - left >= 340.
                {
                    let bw = 166.;
                    cx -= bw;
                    Some([cx, cursor_y + 8., bw, 28.])
                } else {
                    None
                };
                (auto_install, secondary, action, dismiss)
            };
            cursor_y += BANNER_H + 10.;
            Some(BannerRects {
                bar,
                auto_install,
                secondary,
                action,
                dismiss,
            })
        } else {
            None
        };

        // Optional Live Loading / Starting Status Banner.
        let loading = if !modal_open && has_loading {
            let card = [left, cursor_y, width, LOADING_CARD_H];
            let cancel = [right - 92., cursor_y + 12., 78., 30.];
            cursor_y += LOADING_CARD_H + 12.;
            Some(LoadingRects { card, cancel })
        } else {
            None
        };

        let content_top = cursor_y;
        let content_bottom = (win_h - FOOTER_H).max(content_top + 60.);
        let viewport_h = (content_bottom - content_top).max(1.);

        let mut layout = Self {
            win_w,
            win_h,
            left,
            width,
            bottom: win_h,
            top_bar,
            subheader,
            banner,
            loading,
            content_top,
            content_bottom,
            content_height: 0.,
            scroll_y: 0.,
            max_scroll: 0.,
            has_mini,
            hits: Vec::with_capacity(64),
        };
        layout.build_hits(lib, viewport_h);
        layout
    }

    fn push_hit(&mut self, hit: Hit, rect: [f32; 4]) {
        self.hits.push((hit, rect));
    }

    fn push_clipped_hit(&mut self, hit: Hit, rect: [f32; 4]) {
        let clip = [
            self.left - 4.,
            self.content_top,
            self.width + 8.,
            self.content_bottom - self.content_top,
        ];
        if let Some(clipped) = clip_rect(rect, clip) {
            self.hits.push((hit, clipped));
        }
    }

    fn hero_height(&self) -> f32 {
        if self.win_h < 580. { 218. } else { 266. }
    }

    fn star_banner_height(&self) -> f32 {
        if self.win_h < 580. { 196. } else { 236. }
    }

    fn build_hits(&mut self, lib: &Library, viewport_h: f32) {
        let x = self.left;
        let w = self.width;
        let right = x + w;

        // Modal / Full-screen sub-pages.
        if let Some(_room) = lib.lobby.as_ref() {
            self.push_hit(Hit::BrandHome, self.top_bar.brand);
            self.push_hit(Hit::Chat, [right - 110., 68., 110., 38.]);
            let end = self.bottom - 104.;
            self.push_hit(Hit::ChatSubmit, [right - 136., end, 136., 46.]);
            return;
        }
        if lib.privacy || lib.options {
            self.push_hit(Hit::BrandHome, self.top_bar.brand);
            for (hit, [l, t, bw, bh], _) in settings_actions(lib, w) {
                self.push_hit(hit, [x + l, t, bw, bh]);
            }
            return;
        }
        if let Some(issue) = lib.issue.as_ref() {
            self.push_hit(Hit::BrandHome, self.top_bar.brand);
            for i in 0..issue.sessions.len() {
                let top = 216. + i as f32 * 58.;
                self.push_hit(Hit::IssueSession(i), [x, top, w, 48.]);
            }
            let bar_y = if issue.sessions.is_empty() {
                258.
            } else {
                228. + issue.sessions.len() as f32 * 58.
            };
            self.push_hit(Hit::IssueHost, [x, bar_y, 210., 44.]);
            self.push_hit(Hit::IssueRetry, [x + 222., bar_y, 140., 44.]);
            self.push_hit(Hit::IssueSolo, [x + 374., bar_y, 140., 44.]);
            self.push_hit(Hit::Home, [x + 526., bar_y, 130., 44.]);
            return;
        }
        if lib.invitation().is_some() {
            self.push_hit(Hit::BrandHome, self.top_bar.brand);
            self.push_hit(Hit::Join, [x + 24., 264., 180., 44.]);
            self.push_hit(Hit::Home, [x + 218., 264., 140., 44.]);
            return;
        }
        if lib.invite_prompt.is_some() {
            self.push_hit(Hit::BrandHome, self.top_bar.brand);
            let card_w = w.min(540.);
            let cx = (self.win_w - card_w) * 0.5;
            let cy = 156.;
            self.push_hit(Hit::LocalInviteSubmit, [cx + 24., cy + 178., 150., 40.]);
            self.push_hit(Hit::LocalInviteCancel, [cx + 188., cy + 178., 118., 40.]);
            return;
        }

        // First compute total scrollable content height so we can clamp scroll_y accurately.
        let now = now_unix_sec();
        let visible_games = lib.visible_game_indices();
        let visible_activity = lib.visible_activity_indices(now);
        let bottom_pad = if self.has_mini { 112. } else { 20. };

        let content_h = match &lib.view {
            ViewKind::Store => {
                let mut h = 0.0_f32;
                if lib.current_featured().is_some() {
                    h += self.hero_height() + 16.;
                }
                if visible_games.is_empty() {
                    h += 48.;
                } else {
                    h += visible_games.len() as f32 * 130.;
                }
                h + bottom_pad
            }
            ViewKind::Listing(_) => {
                let mut h = 252. + 16.;
                let sessions_h = if lib.listing_sessions.is_empty() {
                    92.
                } else {
                    62. + lib.listing_sessions.len() as f32 * 66.
                };
                h += sessions_h;
                h + bottom_pad
            }
            ViewKind::Publisher(_) => {
                let h = if visible_games.is_empty() {
                    48.
                } else {
                    visible_games.len() as f32 * 130.
                };
                h + bottom_pad
            }
            ViewKind::Library => {
                let mut h = 0.0_f32;
                if visible_games.is_empty() {
                    h += 48.;
                } else {
                    for &idx in &visible_games {
                        if lib.games[idx].builtin && lib.query.trim().is_empty() {
                            h += self.star_banner_height() + 16.;
                        } else {
                            h += 110.;
                        }
                    }
                }
                h + bottom_pad
            }
            ViewKind::Activity(_) => {
                let mut h = 0.0_f32;
                if visible_activity.is_empty() {
                    h += 48.;
                } else {
                    for &idx in &visible_activity {
                        let card_h = if lib.activity[idx].kind == "session" {
                            112.
                        } else {
                            96.
                        };
                        h += card_h + 12.;
                    }
                }
                h + bottom_pad
            }
        };

        self.content_height = content_h;
        self.max_scroll = (content_h - viewport_h).max(0.);
        self.scroll_y = lib.scroll_y.clamp(0., self.max_scroll);

        // Register scrolled content hits FIRST (clipped to scroll viewport).
        if !lib.is_loading_new_destination() {
            let mut y = self.content_top - self.scroll_y;
            match &lib.view {
                ViewKind::Store => {
                    if lib.current_featured().is_some() {
                        let hh = self.hero_height();
                        self.push_clipped_hit(Hit::FeaturedDetails, [x, y, w, hh]);
                        if lib.featured.len() > 1 {
                            self.push_clipped_hit(
                                Hit::FeaturedPrev,
                                [right - 92., y + 18., 32., 32.],
                            );
                            self.push_clipped_hit(
                                Hit::FeaturedNext,
                                [right - 52., y + 18., 32., 32.],
                            );
                            let count = lib.featured.len();
                            let active = lib.featured_index % count;
                            let mut dx = right - 22.;
                            for dot in (0..count).rev() {
                                let dw = if dot == active { 20. } else { 10. };
                                dx -= dw;
                                self.push_clipped_hit(
                                    Hit::FeaturedDot(dot),
                                    [dx - 2., y + hh - 36., dw + 4., 20.],
                                );
                                dx -= 6.;
                            }
                        }
                        self.push_clipped_hit(
                            Hit::FeaturedPlay,
                            [x + 24., y + hh - 56., 128., 38.],
                        );
                        self.push_clipped_hit(
                            Hit::FeaturedDetails,
                            [x + 162., y + hh - 56., 88., 38.],
                        );
                        y += hh + 16.;
                    }
                    for &idx in &visible_games {
                        let item = &lib.games[idx];
                        self.push_clipped_hit(Hit::OpenListing(idx), [x, y, w, 116.]);
                        let pub_w = (item.publisher.len() as f32 * 8.5 + 34.).clamp(70., 260.);
                        self.push_clipped_hit(
                            Hit::OpenPublisher(idx),
                            [x + 138., y + 40., pub_w, 22.],
                        );
                        self.push_clipped_hit(Hit::Play(idx), [right - 112., y + 38., 96., 40.]);
                        y += 130.;
                    }
                }
                ViewKind::Listing(_) => {
                    if let Some(item) = lib.games.first() {
                        let cover_w = if self.top_bar.compact { 172. } else { 236. };
                        let info_x = x + 22. + cover_w + 22.;
                        let pub_w = (item.publisher.len() as f32 * 8.5 + 34.).clamp(70., 240.);
                        self.push_clipped_hit(Hit::OpenPublisher(0), [info_x, y + 60., pub_w, 24.]);
                        self.push_clipped_hit(Hit::Play(0), [info_x, y + 188., 116., 40.]);
                        if lib.page_web_url().is_some() {
                            self.push_clipped_hit(
                                Hit::OpenPageBrowser,
                                [info_x + 128., y + 188., 146., 40.],
                            );
                        }
                    }
                    y += 252. + 16.;
                    if !lib.listing_sessions.is_empty() {
                        let mut sy = y + 52.;
                        for i in 0..lib.listing_sessions.len() {
                            self.push_clipped_hit(
                                Hit::JoinListingSession(i),
                                [x + 16., sy, w - 32., 56.],
                            );
                            sy += 66.;
                        }
                    }
                }
                ViewKind::Publisher(_) => {
                    for &idx in &visible_games {
                        self.push_clipped_hit(Hit::OpenListing(idx), [x, y, w, 116.]);
                        self.push_clipped_hit(Hit::Play(idx), [right - 112., y + 38., 96., 40.]);
                        y += 130.;
                    }
                }
                ViewKind::Library => {
                    for &idx in &visible_games {
                        let item = &lib.games[idx];
                        if item.builtin && lib.query.trim().is_empty() {
                            let bh = self.star_banner_height();
                            self.push_clipped_hit(Hit::Play(idx), [x, y, w, bh]);
                            self.push_clipped_hit(
                                Hit::Play(idx),
                                [x + 28., y + bh - 62., 112., 40.],
                            );
                            self.push_clipped_hit(
                                Hit::Explore,
                                [x + 152., y + bh - 62., 134., 40.],
                            );
                            y += bh + 16.;
                        } else {
                            self.push_clipped_hit(Hit::Play(idx), [x, y, w, 98.]);
                            let mut bx = right - 16.;
                            bx -= 94.;
                            self.push_clipped_hit(Hit::Play(idx), [bx, y + 30., 94., 38.]);
                            if item.web_link.is_some() {
                                bx -= 66.;
                                self.push_clipped_hit(
                                    Hit::OpenItemBrowser(idx),
                                    [bx, y + 32., 58., 34.],
                                );
                            }
                            if item.can_host {
                                let host_w = if item.net_mode == "host" { 74. } else { 104. };
                                bx -= host_w + 8.;
                                self.push_clipped_hit(Hit::Host(idx), [bx, y + 32., host_w, 34.]);
                                bx -= 68.;
                                self.push_clipped_hit(
                                    Hit::LocalInvite(idx),
                                    [bx, y + 32., 60., 34.],
                                );
                            }
                            y += 110.;
                        }
                    }
                }
                ViewKind::Activity(_) => {
                    for &idx in &visible_activity {
                        let item = &lib.activity[idx];
                        let card_h = if item.kind == "session" { 112. } else { 96. };
                        if item.url.is_some() {
                            self.push_clipped_hit(Hit::OpenActivity(idx), [x, y, w, card_h]);
                        }
                        y += card_h + 12.;
                    }
                }
            }
        }

        // Banners (above scroll viewport).
        if let Some(b) = self.banner {
            if let Some(r) = b.auto_install {
                self.push_hit(Hit::AutoInstallUpdates, r);
            }
            if let Some(r) = b.secondary {
                self.push_hit(Hit::UpdateSecondary, r);
            }
            if let Some(r) = b.action {
                self.push_hit(Hit::UpdateAction, r);
            }
            if let Some(r) = b.dismiss {
                self.push_hit(Hit::UpdateDismiss, r);
            }
        }
        if let Some(l) = self.loading {
            self.push_hit(Hit::CancelLoad, l.cancel);
        }

        // Subheader controls.
        if let Some(r) = self.subheader.browser {
            self.push_hit(Hit::OpenPageBrowser, r);
        }
        self.push_hit(Hit::Messages, self.subheader.friends);
        self.push_hit(Hit::Chat, self.subheader.lobby);
        self.push_hit(Hit::Settings, self.subheader.account);
        self.push_hit(Hit::Settings, self.subheader.settings);
        if let Some(r) = self.subheader.refresh {
            self.push_hit(Hit::Refresh, r);
        }

        // Top Navigation Bar (always accessible even while loading!).
        self.push_hit(Hit::BrandHome, self.top_bar.brand);
        if lib.can_go_back() {
            self.push_hit(Hit::Back, self.top_bar.back);
        }
        if lib.can_go_forward() {
            self.push_hit(Hit::Forward, self.top_bar.forward);
        }
        self.push_hit(Hit::Explore, self.top_bar.tab_store);
        self.push_hit(Hit::Home, self.top_bar.tab_library);
        self.push_hit(Hit::OpenSessions, self.top_bar.tab_sessions);
        self.push_hit(Hit::Live, self.top_bar.tab_live);
        self.push_hit(Hit::Submit, self.top_bar.search);
        if let Some(r) = self.top_bar.clear_search {
            self.push_hit(Hit::ClearSearch, r);
        }
        self.push_hit(Hit::Activity, self.top_bar.activity);
        self.push_hit(Hit::AddGame, self.top_bar.add);

        // Footer sharing pill.
        let share = iris_games::store::bandwidth::sharing_snapshot();
        if share.high_bandwidth || share.paused {
            self.push_hit(
                Hit::ToggleSharingPause,
                self.sharing_pill_rect(self.has_mini),
            );
        }

        // Docked Mini-Player (highest z-order).
        if self.has_mini {
            let [mx, my, mw, mh] = self.mini_rect();
            self.push_hit(Hit::MiniExpand, [mx, my, mw, mh]);
            let bx = mx + mw - 102.;
            let by = my + 10.;
            self.push_hit(Hit::MiniMute, [bx, by, 28., 28.]);
            self.push_hit(Hit::MiniExpand, [bx + 32., by, 28., 28.]);
            self.push_hit(Hit::MiniClose, [bx + 64., by, 28., 28.]);
        }
    }

    fn sharing_pill_rect(&self, has_mini: bool) -> [f32; 4] {
        let pill_w = 248.0_f32.min(self.width * 0.48);
        let right_edge = if has_mini {
            self.mini_rect()[0] - 12.
        } else {
            self.left + self.width
        };
        [right_edge - pill_w, self.bottom - 34., pill_w, 26.]
    }

    pub fn mini_rect(&self) -> [f32; 4] {
        let w = 296.0_f32.min(self.width);
        let h = 76.0;
        [
            (self.win_w - w - 18.).max(18.),
            (self.bottom - h - 18.).max(18.),
            w,
            h,
        ]
    }

    pub fn hit_at(&self, x: f32, y: f32) -> Option<Hit> {
        self.hits
            .iter()
            .rev()
            .find_map(|&(hit, rect)| contains(rect, x, y).then_some(hit))
    }

    pub fn hit(&self, x: f32, y: f32, _lib: &Library) -> Option<Hit> {
        self.hit_at(x, y)
    }

    #[cfg(test)]
    pub fn hit_with_mini(&self, x: f32, y: f32, lib: &Library, has_mini: bool) -> Option<Hit> {
        if has_mini == self.has_mini {
            return self.hit_at(x, y);
        }
        Self::with_state(
            (self.win_w as u32, self.win_h as u32),
            lib,
            self.loading.is_some(),
            has_mini,
        )
        .hit_at(x, y)
    }

    #[cfg(test)]
    pub fn hit_rect(&self, target: Hit) -> Option<[f32; 4]> {
        self.hits
            .iter()
            .rev()
            .find_map(|&(hit, rect)| (hit == target).then_some(rect))
    }

    pub fn frame(&self, lib: &Library, font: &Font, state: &MenuState<'_>) -> Frame {
        let mut p = Line {
            font,
            hud: Vec::new(),
        };
        let (x, w) = (self.left, self.width);
        let right = x + w;
        let hover = state.hover;
        p.rect([0., 0., self.win_w, self.win_h], NIGHT);

        // Draw top chrome bar on every screen.
        self.draw_top_bar(&mut p, lib, hover);

        // Modal / secondary full views.
        if let Some(room) = &lib.lobby {
            self.draw_lobby(&mut p, lib, room, hover);
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        if lib.privacy {
            self.draw_privacy(&mut p, lib, hover);
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        if lib.options {
            self.draw_settings(&mut p, lib, state.mic_test, hover);
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        if let Some(issue) = lib.issue.as_ref() {
            self.draw_issue(&mut p, issue, hover);
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        if let Some(title) = lib.invitation() {
            self.draw_invitation(&mut p, title, hover);
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        if let Some(prompt) = lib.invite_prompt.as_ref() {
            self.draw_local_invite(&mut p, prompt, hover);
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }

        // Subheader (title, browser link, Friends with unread dot, Lobby, Account, Settings, Refresh).
        self.draw_subheader(&mut p, lib, hover);

        // Update banner.
        if let Some(b) = self.banner {
            self.draw_update_banner(&mut p, lib, b, hover);
        }

        // Live loading / game startup status banner.
        if let (Some(l), Some(status)) = (self.loading, state.loading) {
            self.draw_loading_banner(&mut p, l, status, hover);
        }

        // Clipped scrollable content region.
        let clip_rect = [
            0.,
            self.content_top,
            self.win_w,
            (self.content_bottom - self.content_top).max(1.),
        ];
        p.clip(clip_rect);
        let mut y = self.content_top - self.scroll_y;
        let now = now_unix_sec();
        if lib.is_loading_new_destination() {
            // Avoid flashing the previous tab's content while switching to a new uncached destination.
            for i in 0..3 {
                let sy = y + i as f32 * 130.;
                if sy + 116. >= self.content_top && sy <= self.content_bottom {
                    p.card([x, sy, w, 116.], 0x802b1b19, 20);
                    p.card([x + 14., sy + 11., 108., 94.], 0x8034211f, 14);
                    p.pill([x + 138., sy + 20., 190., 18.], 0x8034211f);
                    p.pill([x + 138., sy + 48., 110., 12.], 0x6034211f);
                    p.pill([x + 138., sy + 72., (w - 300.).max(120.), 12.], 0x5034211f);
                }
            }
        } else {
            match &lib.view {
                ViewKind::Store => {
                    if let Some((_feat_idx, feat)) = lib.current_featured() {
                        let hh = self.hero_height();
                        if y + hh >= self.content_top && y <= self.content_bottom {
                            self.draw_featured_hero(&mut p, lib, feat, y, hh, state);
                        }
                        y += hh + 16.;
                    }
                    let visible = lib.visible_game_indices();
                    if visible.is_empty() {
                        if state.loading.is_none() {
                            p.text(
                            x,
                            y + 12.,
                            16.,
                            MUTED,
                            if lib.query.trim().is_empty() {
                                "No games found. Try refreshing the store."
                            } else {
                                "No matching games in the store. Press Enter to open an address."
                            },
                            w,
                        );
                        }
                    } else {
                        for &idx in &visible {
                            if y + 116. >= self.content_top && y <= self.content_bottom {
                                self.draw_store_card(&mut p, lib, idx, y, state);
                            }
                            y += 130.;
                        }
                    }
                }
                ViewKind::Listing(_) => {
                    if let Some(item) = lib.games.first() {
                        if y + 252. >= self.content_top && y <= self.content_bottom {
                            self.draw_listing_detail(&mut p, lib, item, y, state);
                        }
                        y += 268.;
                        self.draw_listing_sessions(&mut p, lib, y, hover);
                    }
                }
                ViewKind::Publisher(_) => {
                    let visible = lib.visible_game_indices();
                    if visible.is_empty() && state.loading.is_none() {
                        p.text(x, y + 12., 16., MUTED, "No games published yet.", w);
                    } else {
                        for &idx in &visible {
                            if y + 116. >= self.content_top && y <= self.content_bottom {
                                self.draw_store_card(&mut p, lib, idx, y, state);
                            }
                            y += 130.;
                        }
                    }
                }
                ViewKind::Library => {
                    let visible = lib.visible_game_indices();
                    if visible.is_empty() {
                        let msg = if lib.query.contains("npub1") || lib.query.contains("nhash1") {
                            "Press Return to open this address."
                        } else {
                            "No matching games in your library."
                        };
                        p.text(x, y + 12., 16., MUTED, msg, w);
                    } else {
                        for &idx in &visible {
                            let item = &lib.games[idx];
                            if item.builtin && lib.query.trim().is_empty() {
                                let bh = self.star_banner_height();
                                if y + bh >= self.content_top && y <= self.content_bottom {
                                    self.draw_star_catch_hero(&mut p, item, idx, y, bh, hover);
                                }
                                y += bh + 16.;
                            } else {
                                if y + 98. >= self.content_top && y <= self.content_bottom {
                                    self.draw_library_card(&mut p, lib, idx, y, hover);
                                }
                                y += 110.;
                            }
                        }
                    }
                }
                ViewKind::Activity(sec) => {
                    let visible = lib.visible_activity_indices(now);
                    if visible.is_empty() {
                        if state.loading.is_none() {
                            let msg = match sec.as_str() {
                                "session" => "No open sessions right now.",
                                "live" => "No live streams right now.",
                                _ => "No recent public activity.",
                            };
                            p.text(x, y + 12., 16., MUTED, msg, w);
                        }
                    } else {
                        for &idx in &visible {
                            let item = &lib.activity[idx];
                            let card_h = if item.kind == "session" { 112. } else { 96. };
                            if y + card_h >= self.content_top && y <= self.content_bottom {
                                self.draw_activity_card(&mut p, idx, item, y, card_h, hover);
                            }
                            y += card_h + 12.;
                        }
                    }
                }
            }
        }
        p.clear_clip();

        // Thin scrollbar when scrollable.
        if self.max_scroll > 1. {
            let track_h = (self.content_bottom - self.content_top - 8.).max(20.);
            let ratio = ((self.content_bottom - self.content_top) / self.content_height.max(1.))
                .clamp(0.08, 1.0);
            let thumb_h = (track_h * ratio).max(28.);
            let frac = (self.scroll_y / self.max_scroll).clamp(0.0, 1.0);
            let thumb_y = self.content_top + 4. + (track_h - thumb_h) * frac;
            let sx = (right + 10.).min(self.win_w - 8.);
            p.pill([sx, thumb_y, 5., thumb_h], 0x38ffffff);
        }

        // Subtle footer strip + sharing pill + docked mini-player.
        p.rect([0., self.content_bottom, self.win_w, FOOTER_H], NIGHT);
        p.rect([0., self.content_bottom, self.win_w, 1.], BORDER_SUBTLE);
        let share = iris_games::store::bandwidth::sharing_snapshot();
        let show_share_pill = share.high_bandwidth || share.paused;
        let help =
            "Drop a game folder or click +   ·   F11 fullscreen   ·   Shift+Tab in-game menu";
        let (hint, color) = if lib.notice.is_empty() {
            (help, DIM)
        } else {
            (lib.notice.as_str(), LIME)
        };
        let pill_reserve = if show_share_pill { 262. } else { 0. };
        let hint_width = if state.mini.is_some() {
            (w - 316. - pill_reserve).max(120.)
        } else {
            (w - pill_reserve).max(120.)
        };
        p.text(x, self.bottom - 28., 13., color, hint, hint_width);
        if show_share_pill {
            let [sx, sy, sw, sh] = self.sharing_pill_rect(state.mini.is_some());
            let (bg, fg, label) = if share.paused {
                (SURFACE, MUTED, "Sharing paused  ·  Resume".to_string())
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
            p.text(sx + 12., sy + 6., 12.5, fg, &label, sw - 24.);
        }
        if let Some(m) = state.mini {
            self.draw_mini_player(&mut p, m, hover);
        }

        Frame {
            flags: 1,
            hud: p.hud,
            ..Default::default()
        }
    }

    fn draw_top_bar(&self, p: &mut Line<'_>, lib: &Library, hover: Option<Hit>) {
        let tb = self.top_bar;
        p.rect([0., 0., self.win_w, TOP_BAR_H], BAR_BG);
        p.rect([0., TOP_BAR_H - 1., self.win_w, 1.], BORDER_SUBTLE);

        // Brand pill (exact web logo!).
        let brand_bg = if hover == Some(Hit::BrandHome) {
            SURFACE
        } else {
            PILL_BG
        };
        p.pill(tb.brand, brand_bg);
        p.round_outline(tb.brand, BORDER_SUBTLE, 18);
        let mark_x = if tb.compact {
            tb.brand[0] + 8.
        } else {
            tb.brand[0] + 12.
        };
        p.sprite(
            HOST_BRAND_TEXTURE,
            [mark_x, tb.brand[1] + 6., 24., 24.],
            [0., 0., 1., 1.],
            0xffffffff,
        );
        if !tb.compact {
            p.strong(
                tb.brand[0] + 43.,
                tb.brand[1] + 9.,
                16.,
                WHITE,
                "Iris Games",
                94.,
            );
        }

        // Back & Forward buttons.
        for (hit, rect, enabled, glyph) in [
            (Hit::Back, tb.back, lib.can_go_back(), "<"),
            (Hit::Forward, tb.forward, lib.can_go_forward(), ">"),
        ] {
            if enabled && hover == Some(hit) {
                p.pill(rect, SURFACE);
            }
            p.text_centered(rect, 15., if enabled { WHITE } else { DIM }, glyph, true);
        }

        // Centered destination capsule (Store | Library | Open sessions | Live).
        let in_main = !lib.options
            && !lib.privacy
            && lib.lobby.is_none()
            && lib.issue.is_none()
            && lib.invitation().is_none()
            && lib.invite_prompt.is_none();
        p.pill(tb.capsule, PILL_BG);
        p.round_outline(tb.capsule, BORDER_SUBTLE, 18);

        let active_view = lib.active_view();
        let store_sel = in_main && lib.is_store_section();
        let lib_sel = in_main && *active_view == ViewKind::Library;
        let sess_sel = in_main && *active_view == ViewKind::Activity("session".into());
        let live_sel = in_main && *active_view == ViewKind::Activity("live".into());

        let tabs = [
            (
                Hit::Explore,
                tb.tab_store,
                "Store",
                Some(ICON_STORE),
                store_sel,
                false,
            ),
            (
                Hit::Home,
                tb.tab_library,
                "Library",
                Some(ICON_LIBRARY),
                lib_sel,
                false,
            ),
            (
                Hit::OpenSessions,
                tb.tab_sessions,
                if tb.compact {
                    "Sessions"
                } else {
                    "Open sessions"
                },
                Some(ICON_PEOPLE),
                sess_sel,
                false,
            ),
            (Hit::Live, tb.tab_live, "Live", None, live_sel, true),
        ];
        for (hit, rect, label, icon, selected, is_live) in tabs {
            if selected {
                p.pill(rect, LIME_BG);
            } else if hover == Some(hit) {
                p.pill(rect, 0x14ffffff);
            }
            let fg = if selected {
                LIME
            } else if hover == Some(hit) {
                WHITE
            } else {
                TEXT_SUB
            };
            let icon_x = rect[0] + 10.;
            let icon_y = rect[1] + 9.;
            if is_live {
                p.pill([icon_x + 2., rect[1] + 11., 8., 8.], PINK);
            } else if let Some(glyph) = icon {
                let icon_col = if selected { LIME } else { MUTED };
                p.pixel(icon_x, icon_y, 1.7, glyph, icon_col);
            }
            p.strong(icon_x + 17., rect[1] + 8., 13., fg, label, rect[2] - 24.);
        }

        // Rounded Search pill.
        let search_bg = if !lib.query.is_empty() {
            SURFACE
        } else {
            PILL_BG
        };
        p.pill(tb.search, search_bg);
        p.round_outline(
            tb.search,
            if !lib.query.is_empty() {
                0x36ffffff
            } else {
                BORDER_SUBTLE
            },
            17,
        );
        p.pixel(
            tb.search[0] + 12.,
            tb.search[1] + 11.,
            1.7,
            ICON_SEARCH,
            MUTED,
        );
        let hint = if lib.query.is_empty() {
            "Search games"
        } else if lib.query.contains("join=")
            || lib.query.contains("world=")
            || lib.query.contains("save=")
            || lib.query.contains('%')
        {
            "Private game invite"
        } else if crate::library::is_address(&lib.query) {
            "Link · Enter to open"
        } else {
            &lib.query
        };
        let search_text_w = tb.search[2] - if tb.clear_search.is_some() { 58. } else { 36. };
        p.text(
            tb.search[0] + 30.,
            tb.search[1] + 9.,
            13.5,
            if lib.query.is_empty() { MUTED } else { WHITE },
            hint,
            search_text_w.max(40.),
        );
        if let Some(cr) = tb.clear_search {
            if hover == Some(Hit::ClearSearch) {
                p.pill(cr, 0x22ffffff);
            }
            p.text_centered(cr, 13., MUTED, "×", true);
        }

        // Activity & Add Game (+) circular buttons.
        let act_sel = in_main && *active_view == ViewKind::Activity(String::new());
        let act_bg = if act_sel {
            LIME_BG
        } else if hover == Some(Hit::Activity) {
            SURFACE
        } else {
            PILL_BG
        };
        p.pill(tb.activity, act_bg);
        p.round_outline(tb.activity, BORDER_SUBTLE, 17);
        p.pixel(
            tb.activity[0] + (tb.activity[2] - 12.) * 0.5,
            tb.activity[1] + (tb.activity[3] - 12.) * 0.5,
            1.7,
            ICON_ACTIVITY,
            if act_sel { LIME } else { TEXT_SUB },
        );

        let add_bg = if hover == Some(Hit::AddGame) {
            SURFACE
        } else {
            PILL_BG
        };
        p.pill(tb.add, add_bg);
        p.round_outline(tb.add, BORDER_SUBTLE, 17);
        p.pixel(
            tb.add[0] + (tb.add[2] - 12.) * 0.5,
            tb.add[1] + (tb.add[3] - 12.) * 0.5,
            1.7,
            ICON_PLUS,
            WHITE,
        );
    }

    fn draw_subheader(&self, p: &mut Line<'_>, lib: &Library, hover: Option<Hit>) {
        let sh = self.subheader;
        let sub_y = TOP_BAR_H + 10.;
        let title_max_w = (sh.friends[0] - self.left - 16.).max(80.);
        p.strong(
            self.left,
            sub_y + 3.,
            21.,
            WHITE,
            lib.heading(),
            title_max_w,
        );

        if let Some(br) = sh.browser {
            let bg = if hover == Some(Hit::OpenPageBrowser) {
                SURFACE_HOVER
            } else {
                SURFACE
            };
            p.pill(br, bg);
            p.pixel(br[0] + 10., br[1] + 8., 1.6, ICON_GLOBE, MUTED);
            p.text(
                br[0] + 26.,
                br[1] + 7.,
                12.5,
                TEXT_SUB,
                "Browser",
                br[2] - 32.,
            );
        }

        // Friends button with lime unread dot.
        let has_unread = lib.settings.friends.threads.iter().any(|t| t.unread > 0);
        if hover == Some(Hit::Messages) {
            p.pill(sh.friends, SURFACE);
        }
        p.pixel(
            sh.friends[0] + 9.,
            sh.friends[1] + 9.,
            1.7,
            ICON_PEOPLE,
            TEXT_SUB,
        );
        p.text(
            sh.friends[0] + 26.,
            sh.friends[1] + 7.,
            13.,
            WHITE,
            "Friends",
            sh.friends[2] - 34.,
        );
        if has_unread {
            p.pill(
                [
                    sh.friends[0] + sh.friends[2] - 12.,
                    sh.friends[1] + 11.,
                    7.,
                    7.,
                ],
                LIME,
            );
        }

        // Store Lobby / Chat button.
        if hover == Some(Hit::Chat) {
            p.pill(sh.lobby, SURFACE);
        }
        p.pixel(sh.lobby[0] + 9., sh.lobby[1] + 9., 1.6, ICON_CHAT, TEXT_SUB);
        p.text(
            sh.lobby[0] + 26.,
            sh.lobby[1] + 7.,
            13.,
            WHITE,
            "Chat",
            sh.lobby[2] - 30.,
        );

        // Account / Sign in button.
        let acct_name = lib
            .settings
            .prefs
            .account()
            .map_or("Sign in", |prof| prof.name.as_str());
        if hover == Some(Hit::Settings) {
            p.pill(sh.account, SURFACE);
        }
        p.pixel(
            sh.account[0] + 9.,
            sh.account[1] + 9.,
            1.6,
            ICON_USER,
            TEXT_SUB,
        );
        p.text(
            sh.account[0] + 25.,
            sh.account[1] + 7.,
            13.,
            WHITE,
            acct_name,
            sh.account[2] - 30.,
        );

        // Settings gear icon button.
        if hover == Some(Hit::Settings) {
            p.pill(sh.settings, SURFACE);
        }
        p.pixel(
            sh.settings[0] + 9.,
            sh.settings[1] + 9.,
            1.7,
            ICON_GEAR,
            TEXT_SUB,
        );

        // Refresh button on Store / Activity.
        if let Some(rr) = sh.refresh {
            if hover == Some(Hit::Refresh) {
                p.pill(rr, SURFACE);
            }
            p.pixel(rr[0] + 9., rr[1] + 9., 1.7, ICON_REFRESH, TEXT_SUB);
        }

        // Subtle divider line below subheader (matches mac-store.png).
        p.rect(
            [self.left, TOP_BAR_H + SUBHEADER_H + 3., self.width, 1.],
            BORDER_SUBTLE,
        );
    }

    fn draw_update_banner(
        &self,
        p: &mut Line<'_>,
        lib: &Library,
        b: BannerRects,
        hover: Option<Hit>,
    ) {
        let view = &lib.update_view;
        let (bg, accent) = match view.step {
            iris_games::updater::UpdateStep::Failed => (0xff3c2820, WARN),
            iris_games::updater::UpdateStep::Updated => (0xff23362a, LIME),
            _ => (CARD_BG, LIME),
        };
        p.card(b.bar, bg, 12);
        p.round_outline(b.bar, BORDER, 12);
        p.pill([b.bar[0] + 6., b.bar[1] + 8., 4., b.bar[3] - 16.], accent);

        let right_edge = if view.busy {
            b.bar[0] + b.bar[2] - 164.
        } else {
            b.auto_install
                .or(b.secondary)
                .or(b.action)
                .or(b.dismiss)
                .map_or(b.bar[0] + b.bar[2] - 14., |[l, _, _, _]| l - 12.)
        };
        let banner_text = match view.detail.as_deref() {
            Some(detail) if !detail.is_empty() => format!("{}  ·  {detail}", view.status),
            _ => view.status.clone(),
        };
        p.text(
            b.bar[0] + 20.,
            b.bar[1] + 14.,
            14.,
            WHITE,
            &banner_text,
            (right_edge - b.bar[0] - 20.).max(80.),
        );
        if view.busy {
            let bar_x = b.bar[0] + b.bar[2] - 150.;
            let bar_y = b.bar[1] + 18.;
            p.pill([bar_x, bar_y, 136., 8.], 0x26ffffff);
            let frac = view.progress.unwrap_or(0.35).clamp(0.05, 1.0) as f32;
            p.pill([bar_x, bar_y, (136. * frac).max(8.), 8.], LIME);
        } else {
            if let Some([l, t, bw, bh]) = b.auto_install {
                let checked = lib.settings.prefs.auto_install_updates;
                let bx = l + 4.;
                let by = t + (bh - 14.) * 0.5;
                p.card([bx, by, 14., 14.], if checked { LIME } else { SURFACE }, 4);
                if checked {
                    p.pixel(bx + 1., by + 2., 1.7, ICON_CHECK, NIGHT);
                } else {
                    p.card([bx + 2., by + 2., 10., 10.], bg, 3);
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
            if let Some(r) = b.secondary
                && let Some(label) = view.secondary_action_label.as_deref()
            {
                p.pill(
                    r,
                    if hover == Some(Hit::UpdateSecondary) {
                        SURFACE_HOVER
                    } else {
                        SURFACE
                    },
                );
                p.text_centered(r, 13., WHITE, label, false);
            }
            if let Some(r) = b.action
                && let Some(label) = view.action_label.as_deref()
            {
                let is_failed = view.step == iris_games::updater::UpdateStep::Failed;
                let btn_bg = if is_failed {
                    if hover == Some(Hit::UpdateAction) {
                        SURFACE_HOVER
                    } else {
                        SURFACE
                    }
                } else if hover == Some(Hit::UpdateAction) {
                    LIME_HOVER
                } else {
                    LIME
                };
                p.pill(r, btn_bg);
                p.text_centered(r, 13., if is_failed { WHITE } else { NIGHT }, label, true);
            }
            if let Some(r) = b.dismiss {
                p.pill(
                    r,
                    if hover == Some(Hit::UpdateDismiss) {
                        SURFACE_HOVER
                    } else {
                        SURFACE
                    },
                );
                p.text_centered(r, 13., MUTED, "×", true);
            }
        }
    }

    fn draw_loading_banner(
        &self,
        p: &mut Line<'_>,
        l: LoadingRects,
        status: &LoadingView,
        hover: Option<Hit>,
    ) {
        let [cx, cy, cw, ch] = l.card;
        p.card(l.card, CARD_BG, 14);
        p.round_outline(l.card, 0x3878ffd5, 14);

        let elapsed = if status.elapsed_secs >= 0.5 {
            format!("{:.1}s", status.elapsed_secs)
        } else {
            String::new()
        };
        let cancel_left = l.cancel[0] - 12.;
        let title_w = (cancel_left - cx - 72.).max(100.);
        p.strong(cx + 18., cy + 12., 15.5, WHITE, &status.title, title_w);
        if !elapsed.is_empty() {
            let ew = p.measure(12.5, &elapsed);
            p.text(cancel_left - ew, cy + 14., 12.5, MUTED, &elapsed, ew + 4.);
        }

        // Cancel button.
        let cancel_bg = if hover == Some(Hit::CancelLoad) {
            SURFACE_HOVER
        } else {
            SURFACE
        };
        p.pill(l.cancel, cancel_bg);
        p.round_outline(l.cancel, BORDER, 15);
        p.text_centered(l.cancel, 13., WHITE, "Cancel", false);

        // Stage + byte/file detail line (avoid repeating identical title/stage).
        let subtitle = if status.stage == status.title {
            status.detail.clone()
        } else if status.detail.is_empty() {
            status.stage.clone()
        } else {
            format!("{}  ·  {}", status.stage, status.detail)
        };
        p.text(
            cx + 18.,
            cy + 36.,
            13.,
            TEXT_SUB,
            &subtitle,
            (cancel_left - cx - 18.).max(120.),
        );

        // Progress bar track (determinate fill or smooth indeterminate glider).
        let bar_x = cx + 18.;
        let bar_y = cy + ch - 16.;
        let bar_w = (cw - 36. - if status.fraction.is_some() { 44. } else { 0. }).max(80.);
        p.pill([bar_x, bar_y, bar_w, 6.], 0x22ffffff);
        if let Some(frac) = status.fraction {
            let clamped = frac.clamp(0.02, 1.0);
            p.pill([bar_x, bar_y, (bar_w * clamped).max(10.), 6.], LIME);
            let pct = format!("{}%", (frac.clamp(0.0, 1.0) * 100.0).round() as u32);
            p.strong(bar_x + bar_w + 10., bar_y - 4., 12., LIME, &pct, 36.);
        } else {
            let seg_w = (bar_w * 0.28).clamp(48., 180.);
            let travel = (bar_w - seg_w).max(1.);
            let phase = (status.elapsed_secs * 1.15) % 2.0;
            let t = if phase <= 1.0 { phase } else { 2.0 - phase };
            // Smooth ease-in-out cubic.
            let eased = t * t * (3.0 - 2.0 * t);
            p.pill([bar_x + travel * eased, bar_y, seg_w, 6.], LIME);
        }
    }

    fn draw_featured_hero(
        &self,
        p: &mut Line<'_>,
        lib: &Library,
        feat: &crate::library::Item,
        y: f32,
        hh: f32,
        state: &MenuState<'_>,
    ) {
        let rect = [self.left, y, self.width, hh];
        let right = self.left + self.width;
        let tex = feat.cover.as_ref().and_then(|c| {
            state
                .covers
                .get(&c.key)
                .map(|&slot| (slot, c.width, c.height))
        });

        if let Some((slot, tw, th)) = tex {
            let uv = aspect_fill_uv(tw, th, rect[2], rect[3]);
            p.sprite(slot, rect, uv, 0xffffffff);
            // Dark left-to-right & bottom scrims matching macOS featuredHero.
            p.gradient_h(rect, 0xeb1b0c0b, 0x381b0c0b, 28);
            p.gradient_v(
                [rect[0], rect[1] + hh * 0.35, rect[2], hh * 0.65],
                0x001b0c0b,
                0xe61b0c0b,
                18,
            );
            p.round_mask(rect, NIGHT, 20);
        } else {
            p.gradient_h(rect, 0xff5e2832, NIGHT, 24);
            p.round_mask(rect, NIGHT, 20);
        }
        p.round_outline(
            rect,
            if state.hover == Some(Hit::FeaturedDetails) {
                0x36ffffff
            } else {
                BORDER
            },
            20,
        );

        // Top badge: ★ FEATURED GAME
        let badge = [self.left + 24., y + 20., 146., 26.];
        p.pill(badge, 0xb81b0c0b);
        p.pixel(badge[0] + 10., badge[1] + 7., 1.6, ICON_STAR, LIME);
        p.strong(
            badge[0] + 27.,
            badge[1] + 6.,
            11.5,
            LIME,
            "FEATURED GAME",
            114.,
        );

        // Prev / Next circle arrows.
        if lib.featured.len() > 1 {
            let prev = [right - 92., y + 18., 32., 32.];
            let next = [right - 52., y + 18., 32., 32.];
            p.pill(
                prev,
                if state.hover == Some(Hit::FeaturedPrev) {
                    0xd034211f
                } else {
                    0xb81b0c0b
                },
            );
            p.text_centered(prev, 15., WHITE, "<", true);
            p.pill(
                next,
                if state.hover == Some(Hit::FeaturedNext) {
                    0xd034211f
                } else {
                    0xb81b0c0b
                },
            );
            p.text_centered(next, 15., WHITE, ">", true);
        }

        // Bottom content: Title + 2-line objective + Play now + Details + dots.
        let title_y = y + hh - 150.;
        p.strong(
            self.left + 24.,
            title_y,
            30.,
            WHITE,
            &feat.title,
            self.width - 48.,
        );
        let obj = if feat.objective.is_empty() {
            &feat.detail
        } else {
            &feat.objective
        };
        p.wrap_text(
            self.left + 24.,
            title_y + 40.,
            14.5,
            20.,
            TEXT_SUB,
            obj,
            (self.width - 64.).min(520.),
            2,
        );

        let play_r = [self.left + 24., y + hh - 56., 128., 38.];
        p.play_pill(play_r, "Play now", state.hover == Some(Hit::FeaturedPlay));

        let details_r = [self.left + 162., y + hh - 56., 88., 38.];
        p.pill(
            details_r,
            if state.hover == Some(Hit::FeaturedDetails) {
                0x38ffffff
            } else {
                0x24ffffff
            },
        );
        p.text_centered(details_r, 14., WHITE, "Details", true);

        if lib.featured.len() > 1 {
            let count = lib.featured.len();
            let active = lib.featured_index % count;
            let mut dx = right - 22.;
            for dot in (0..count).rev() {
                let dw = if dot == active { 20. } else { 8. };
                dx -= dw;
                p.pill(
                    [dx, y + hh - 30., dw, 7.],
                    if dot == active { LIME } else { 0x5cffffff },
                );
                dx -= 6.;
            }
        }
    }

    fn draw_store_card(
        &self,
        p: &mut Line<'_>,
        lib: &Library,
        idx: usize,
        y: f32,
        state: &MenuState<'_>,
    ) {
        let item = &lib.games[idx];
        let rect = [self.left, y, self.width, 116.];
        let hovered = matches!(
            state.hover,
            Some(Hit::OpenListing(i) | Hit::OpenPublisher(i) | Hit::Play(i)) if i == idx
        );
        let selected = idx == lib.selected && !lib.query.is_empty();
        let card_bg = if hovered { CARD_HOVER } else { CARD_BG };
        p.card(rect, card_bg, 20);
        p.round_outline(rect, if selected { LIME } else { BORDER_SUBTLE }, 20);

        let cover_rect = [self.left + 14., y + 11., 108., 94.];
        let tex = item.cover.as_ref().and_then(|c| {
            state
                .covers
                .get(&c.key)
                .map(|&slot| (slot, c.width, c.height))
        });
        p.cover_tile(cover_rect, 14, card_bg, tex, 42.);

        let text_x = self.left + 138.;
        let text_w = (self.width - 266.).max(100.);
        p.strong(text_x, y + 14., 20., WHITE, &item.title, text_w);

        let pub_hover = state.hover == Some(Hit::OpenPublisher(idx));
        p.pixel(
            text_x,
            y + 44.,
            1.6,
            ICON_USER,
            if pub_hover { WHITE } else { MUTED },
        );
        p.text(
            text_x + 17.,
            y + 42.,
            13.5,
            if pub_hover { WHITE } else { MUTED },
            &item.publisher,
            text_w - 20.,
        );

        let desc = if item.objective.is_empty() {
            &item.detail
        } else {
            &item.objective
        };
        p.wrap_text(text_x, y + 66., 14., 19., TEXT_SUB, desc, text_w, 2);

        let play_r = [self.left + self.width - 112., y + 38., 96., 40.];
        p.play_pill(play_r, "Play", state.hover == Some(Hit::Play(idx)));
    }

    fn draw_listing_detail(
        &self,
        p: &mut Line<'_>,
        lib: &Library,
        item: &crate::library::Item,
        y: f32,
        state: &MenuState<'_>,
    ) {
        let rect = [self.left, y, self.width, 252.];
        p.card(rect, CARD_BG, 22);
        p.round_outline(rect, BORDER_SUBTLE, 22);

        let cover_w = if self.top_bar.compact { 172. } else { 236. };
        let cover_h = 208.;
        let cover_rect = [self.left + 22., y + 22., cover_w, cover_h];
        let tex = item.cover.as_ref().and_then(|c| {
            state
                .covers
                .get(&c.key)
                .map(|&slot| (slot, c.width, c.height))
        });
        p.cover_tile(cover_rect, 16, CARD_BG, tex, 72.);

        let info_x = self.left + 22. + cover_w + 22.;
        let info_w = (self.left + self.width - info_x - 22.).max(140.);
        p.strong(info_x, y + 20., 28., WHITE, &item.title, info_w);

        let pub_hover = state.hover == Some(Hit::OpenPublisher(0));
        p.pixel(
            info_x,
            y + 64.,
            1.7,
            ICON_USER,
            if pub_hover { WHITE } else { MUTED },
        );
        let pub_w = p.measure(14., &item.publisher);
        p.text(
            info_x + 18.,
            y + 62.,
            14.,
            if pub_hover { WHITE } else { MUTED },
            &item.publisher,
            info_w - 20.,
        );
        let mut meta = String::new();
        if !item.version.is_empty() {
            meta.push_str(&format!("  ·  v{}", item.version));
        }
        if let Some(updated) = item.updated_label.as_deref() {
            meta.push_str(&format!("  ·  {updated}"));
        }
        if !meta.is_empty() {
            p.text(
                info_x + 18. + pub_w,
                y + 62.,
                14.,
                MUTED,
                &meta,
                (info_w - 22. - pub_w).max(40.),
            );
        }

        let desc = if item.objective.is_empty() {
            &item.detail
        } else {
            &item.objective
        };
        p.wrap_text(info_x, y + 94., 15.5, 21., TEXT_SUB, desc, info_w, 4);

        let play_r = [info_x, y + 188., 116., 40.];
        p.play_pill(play_r, "Play", state.hover == Some(Hit::Play(0)));

        if lib.page_web_url().is_some() {
            let web_r = [info_x + 128., y + 188., 146., 40.];
            p.pill(
                web_r,
                if state.hover == Some(Hit::OpenPageBrowser) {
                    SURFACE_HOVER
                } else {
                    SURFACE
                },
            );
            p.pixel(web_r[0] + 14., web_r[1] + 14., 1.7, ICON_GLOBE, TEXT_SUB);
            p.text(
                web_r[0] + 32.,
                web_r[1] + 12.,
                13.5,
                WHITE,
                "Open in browser",
                108.,
            );
        }
    }

    fn draw_listing_sessions(&self, p: &mut Line<'_>, lib: &Library, y: f32, hover: Option<Hit>) {
        let card_h = if lib.listing_sessions.is_empty() {
            92.
        } else {
            62. + lib.listing_sessions.len() as f32 * 66.
        };
        let rect = [self.left, y, self.width, card_h];
        p.card(rect, CARD_BG, 18);
        p.round_outline(rect, BORDER_SUBTLE, 18);

        p.pixel(self.left + 18., y + 19., 1.8, ICON_PEOPLE, LIME);
        p.strong(self.left + 38., y + 16., 16., WHITE, "Open sessions", 180.);
        if !lib.listing_sessions.is_empty() {
            let count_r = [self.left + 164., y + 15., 30., 22.];
            p.pill(count_r, LIME_BG);
            p.text_centered(
                count_r,
                12.,
                LIME,
                &lib.listing_sessions.len().to_string(),
                true,
            );
        }

        if lib.listing_sessions.is_empty() {
            let msg = if lib.listing_sessions_loading {
                "Looking for open sessions…"
            } else {
                "No open sessions right now."
            };
            p.text(self.left + 18., y + 52., 14., MUTED, msg, self.width - 36.);
            return;
        }

        let mut sy = y + 52.;
        for (i, item) in lib.listing_sessions.iter().enumerate() {
            let row = [self.left + 16., sy, self.width - 32., 56.];
            let hovered = hover == Some(Hit::JoinListingSession(i));
            p.card(row, if hovered { SURFACE_HOVER } else { SURFACE }, 12);
            let host = item.host.as_deref().unwrap_or(&item.title);
            let initial = host
                .chars()
                .next()
                .map(|c| c.to_uppercase().to_string())
                .unwrap_or_else(|| "?".into());
            let av = [row[0] + 12., row[1] + 15., 26., 26.];
            p.pill(av, LIME_BG);
            p.text_centered(av, 13., LIME, &initial, true);

            let mut host_label = host.to_owned();
            if item.host_badge.is_some() {
                host_label.push_str(" ✓");
            }
            p.strong(
                row[0] + 48.,
                row[1] + 10.,
                14.5,
                WHITE,
                &host_label,
                row[2] - 220.,
            );
            if let Some(acc) = item.access.as_deref() {
                let hw = p.measure(14.5, &host_label).min(row[2] - 240.);
                let acc_w = (p.measure(11.5, acc) + 18.).max(48.);
                let acc_r = [row[0] + 58. + hw, row[1] + 9., acc_w, 20.];
                let (abg, afg) = if acc == "Open" {
                    (LIME_BG, LIME)
                } else {
                    (CYAN_BG, CYAN)
                };
                p.pill(acc_r, abg);
                p.text_centered(acc_r, 11.5, afg, acc, true);
            }
            let sub = match (item.players, item.max_players) {
                (Some(cur), Some(max)) => format!("{cur} / {max} players"),
                _ => item.detail.clone(),
            };
            p.text(row[0] + 48., row[1] + 32., 12.5, MUTED, &sub, row[2] - 160.);

            let join_r = [row[0] + row[2] - 88., row[1] + 13., 76., 30.];
            p.pill(join_r, if hovered { LIME_HOVER } else { LIME });
            p.text_centered(join_r, 13.5, NIGHT, "Join", true);
            sy += 66.;
        }
    }

    fn draw_star_catch_hero(
        &self,
        p: &mut Line<'_>,
        item: &crate::library::Item,
        idx: usize,
        y: f32,
        bh: f32,
        hover: Option<Hit>,
    ) {
        let rect = [self.left, y, self.width, bh];
        p.gradient_h(rect, 0xff462328, 0xff702c3d, 26);
        p.gradient_v(rect, 0x20a8454b, 0xb81b0c0b, 16);
        p.round_mask(rect, NIGHT, 20);
        p.round_outline(rect, BORDER, 20);

        // Twinkling starfield dots matching macOS Star Catch banner.
        for i in 1..=54 {
            let sx = self.left + 14. + (self.width - 28.) * ((i * 971) % 317) as f32 / 317.;
            let sy = y + 14. + (bh - 28.) * ((i * i * 827) % 281) as f32 / 281.;
            let sz = (i % 3 + 1) as f32;
            let alpha = if sx < self.left + 320. { 0x22 } else { 0x78 };
            p.rect([sx, sy, sz, sz], (alpha << 24) | 0x00ffffff);
        }
        // Smooth concentric orbital rings + smooth golden 4-point star emblem (matches macOS).
        let star_cx = self.left + self.width * 0.77;
        let star_cy = y + bh * 0.49;
        let tilt = -17.0_f32.to_radians();
        for (i, rx) in [96.0_f32, 132.0, 168.0].into_iter().enumerate() {
            let alpha = 0x38_u32.saturating_sub(i as u32 * 0x0e);
            p.orbit_ring(
                star_cx,
                star_cy,
                rx,
                rx * 0.36,
                tilt,
                (alpha << 24) | 0x00ffffff,
            );
        }
        p.star_burst(star_cx, star_cy + 5., 46., ORANGE);
        p.star_burst(star_cx, star_cy, 44., GOLD);
        for (dx, dy, sr) in [(-78., -44., 11.), (88., 22., 12.), (62., 64., 9.)] {
            p.star_burst(star_cx + dx, star_cy + dy, sr, 0xdcffffff);
        }

        // Left copy & actions.
        p.pixel(self.left + 28., y + 24., 1.7, ICON_STAR, LIME);
        p.strong(self.left + 46., y + 23., 12., LIME, "OFFLINE GAME", 150.);
        p.strong(
            self.left + 28.,
            y + 48.,
            34.,
            WHITE,
            &item.title,
            self.width * 0.56,
        );
        p.wrap_text(
            self.left + 28.,
            y + 96.,
            15.5,
            21.,
            TEXT_SUB,
            &item.objective,
            (self.width * 0.52).min(380.),
            2,
        );

        let play_r = [self.left + 28., y + bh - 62., 112., 40.];
        p.play_pill(play_r, "Play", hover == Some(Hit::Play(idx)));

        let browse_r = [self.left + 152., y + bh - 62., 134., 40.];
        p.pill(
            browse_r,
            if hover == Some(Hit::Explore) {
                0x36ffffff
            } else {
                0x20ffffff
            },
        );
        p.text_centered(browse_r, 14., WHITE, "Browse store", true);
    }

    fn draw_library_card(
        &self,
        p: &mut Line<'_>,
        lib: &Library,
        idx: usize,
        y: f32,
        hover: Option<Hit>,
    ) {
        let item = &lib.games[idx];
        let rect = [self.left, y, self.width, 98.];
        let hovered = matches!(
            hover,
            Some(
                Hit::Play(i) | Hit::Host(i) | Hit::LocalInvite(i) | Hit::OpenItemBrowser(i)
            ) if i == idx
        );
        let card_bg = if hovered { CARD_HOVER } else { CARD_BG };
        p.card(rect, card_bg, 18);
        p.round_outline(
            rect,
            if idx == lib.selected && !lib.query.is_empty() {
                LIME
            } else {
                BORDER_SUBTLE
            },
            18,
        );

        let icon_rect = [self.left + 14., y + 14., 70., 70.];
        p.cover_tile(icon_rect, 14, card_bg, None, 38.);

        // Right-aligned action buttons.
        let mut bx = self.left + self.width - 16.;
        bx -= 94.;
        let play_r = [bx, y + 30., 94., 38.];
        p.play_pill(play_r, "Play", hover == Some(Hit::Play(idx)));

        if item.web_link.is_some() {
            bx -= 66.;
            let wr = [bx, y + 32., 58., 34.];
            p.pill(
                wr,
                if hover == Some(Hit::OpenItemBrowser(idx)) {
                    SURFACE_HOVER
                } else {
                    SURFACE
                },
            );
            p.text_centered(wr, 13., TEXT_SUB, "Web", false);
        }
        if item.can_host {
            let host_label = if item.net_mode == "host" {
                "Host"
            } else {
                "Start world"
            };
            let host_w = if item.net_mode == "host" { 74. } else { 104. };
            bx -= host_w + 8.;
            let hr = [bx, y + 32., host_w, 34.];
            p.pill(
                hr,
                if hover == Some(Hit::Host(idx)) {
                    SURFACE_HOVER
                } else {
                    SURFACE
                },
            );
            p.text_centered(hr, 13., WHITE, host_label, false);

            bx -= 68.;
            let jr = [bx, y + 32., 60., 34.];
            p.pill(
                jr,
                if hover == Some(Hit::LocalInvite(idx)) {
                    SURFACE_HOVER
                } else {
                    SURFACE
                },
            );
            p.text_centered(jr, 13., LIME, "Join", false);
        }

        let text_x = self.left + 100.;
        let text_w = (bx - text_x - 14.).max(80.);
        p.strong(text_x, y + 16., 19., WHITE, &item.title, text_w);
        p.wrap_text(text_x, y + 44., 14., 19., MUTED, &item.objective, text_w, 2);
    }

    fn draw_activity_card(
        &self,
        p: &mut Line<'_>,
        idx: usize,
        item: &crate::library::ActivityItem,
        y: f32,
        card_h: f32,
        hover: Option<Hit>,
    ) {
        let rect = [self.left, y, self.width, card_h];
        let hovered = hover == Some(Hit::OpenActivity(idx)) && item.url.is_some();
        p.card(rect, if hovered { CARD_HOVER } else { CARD_BG }, 16);
        p.round_outline(rect, BORDER_SUBTLE, 16);

        let (badge_text, badge_fg, badge_bg) = match item.kind.as_str() {
            "session" => ("Session", LIME, LIME_BG),
            "live" | "stream" => ("Live", PINK, PINK_BG),
            "presence" => ("Playing now", CYAN, CYAN_BG),
            _ => ("Activity", LIME, LIME_BG),
        };
        let bw = (p.measure(11.5, badge_text) + 18.).max(56.);
        p.pill([self.left + 16., y + 14., bw, 20.], badge_bg);
        p.text_centered(
            [self.left + 16., y + 14., bw, 20.],
            11.5,
            badge_fg,
            badge_text,
            true,
        );

        let action_w = if item.url.as_deref().is_some_and(|u| u.contains("#watch=")) {
            142.
        } else if item.url.is_some() {
            84.
        } else {
            0.
        };
        let text_w = (self.width - 36. - action_w).max(120.);
        p.strong(self.left + 16., y + 40., 17., WHITE, &item.title, text_w);

        if item.kind == "session" {
            let host = item.host.as_deref().unwrap_or("Host");
            let mut host_line = host.to_owned();
            if item.host_badge.is_some() {
                host_line.push_str(" ✓");
            }
            if let Some(acc) = item.access.as_deref() {
                host_line.push_str(&format!("  ·  {acc}"));
            }
            p.text(self.left + 16., y + 65., 13., LIME, &host_line, text_w);
            p.text(self.left + 16., y + 85., 13., MUTED, &item.detail, text_w);
        } else {
            p.text(self.left + 16., y + 66., 13.5, MUTED, &item.detail, text_w);
        }

        if let Some(url) = item.url.as_deref() {
            let is_watch = url.contains("#watch=");
            let label = if is_watch {
                "Watch in browser"
            } else if item.kind == "session" {
                "Join"
            } else {
                "Open"
            };
            let btn = [
                self.left + self.width - action_w - 14.,
                y + (card_h - 34.) * 0.5,
                action_w,
                34.,
            ];
            let primary = item.kind == "session" && !is_watch;
            p.pill(
                btn,
                if primary {
                    if hovered { LIME_HOVER } else { LIME }
                } else if hovered {
                    SURFACE_HOVER
                } else {
                    SURFACE
                },
            );
            p.text_centered(
                btn,
                13.5,
                if primary { NIGHT } else { WHITE },
                label,
                primary,
            );
        }
    }

    fn draw_mini_player(&self, p: &mut Line<'_>, m: &MiniPlayerInfo<'_>, hover: Option<Hit>) {
        let [mx, my, mw, mh] = self.mini_rect();
        p.card([mx, my, mw, mh], CARD_BG, 16);
        p.round_outline([mx, my, mw, mh], LIME, 16);
        p.pill(
            [mx + 14., my + 20., 8., 8.],
            if m.online { LIME } else { MUTED },
        );
        p.strong(mx + 28., my + 14., 15.5, WHITE, m.title, mw - 140.);
        p.text(mx + 14., my + 44., 13., MUTED, m.subtitle, mw - 28.);
        let bx = mx + mw - 102.;
        let by = my + 10.;
        for (i, (hit, label)) in [
            (Hit::MiniMute, if m.muted { "U" } else { "M" }),
            (Hit::MiniExpand, "^"),
            (Hit::MiniClose, "×"),
        ]
        .into_iter()
        .enumerate()
        {
            let rx = bx + i as f32 * 32.;
            p.pill(
                [rx, by, 28., 28.],
                if hover == Some(hit) {
                    SURFACE_HOVER
                } else {
                    SURFACE
                },
            );
            p.text_centered([rx, by, 28., 28.], 13.5, WHITE, label, true);
        }
    }

    fn draw_lobby(
        &self,
        p: &mut Line<'_>,
        lib: &Library,
        room: &iris_games::lobby::Lobby,
        hover: Option<Hit>,
    ) {
        let (x, w) = (self.left, self.width);
        let right = x + w;
        let end = self.bottom - 104.;
        p.strong(x, 73., 21., WHITE, "Store lobby", w - 130.);
        let leave_r = [right - 110., 68., 110., 38.];
        p.pill(
            leave_r,
            if hover == Some(Hit::Chat) {
                SURFACE_HOVER
            } else {
                SURFACE
            },
        );
        p.text_centered(
            leave_r,
            14.5,
            WHITE,
            if room.active() { "Leave" } else { "Done" },
            false,
        );
        p.text(
            x,
            116.,
            15.,
            LIME,
            &format!("Public chat as {}", room.name),
            w,
        );
        if room.connected {
            let count = ((end - 154.) / 30.) as usize;
            for (i, line) in room
                .lines
                .iter()
                .skip(room.lines.len().saturating_sub(count))
                .enumerate()
            {
                let ly = 152. + i as f32 * 30.;
                let clock = crate::chat::format_chat_clock(line.created_at);
                let time_w = clock
                    .as_deref()
                    .map(|t| p.measure(12.5, t) + 12.)
                    .unwrap_or(0.);
                p.text(
                    x,
                    ly,
                    15.,
                    WHITE,
                    &format!("{}   {}", line.name, line.text),
                    (w - time_w).max(80.),
                );
                if let Some(t) = clock {
                    p.text(x + w - (time_w - 12.), ly + 2., 12.5, MUTED, &t, time_w);
                }
            }
            p.card([x, end, w - 146., 46.], CARD_BG, 14);
            p.round_outline([x, end, w - 146., 46.], BORDER, 14);
            p.text(
                x + 16.,
                end + 14.,
                15.,
                if lib.draft.is_empty() { MUTED } else { WHITE },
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
                156.,
                15.,
                MUTED,
                "Everyone can read your messages. Chat uses a temporary key.",
                w,
            );
        }
        let send_r = [right - 136., end, 136., 46.];
        p.pill(
            send_r,
            if hover == Some(Hit::ChatSubmit) {
                LIME_HOVER
            } else {
                LIME
            },
        );
        p.text_centered(
            send_r,
            15.,
            NIGHT,
            if room.connected {
                "Send"
            } else if room.active() {
                "Connecting…"
            } else {
                "Join online"
            },
            true,
        );
        p.text(
            x,
            self.bottom - 38.,
            14.,
            MUTED,
            if lib.notice.is_empty() {
                room.error.as_deref().unwrap_or("Esc to return")
            } else {
                &lib.notice
            },
            w,
        );
    }

    fn draw_privacy(&self, p: &mut Line<'_>, lib: &Library, hover: Option<Hit>) {
        let (x, w) = (self.left, self.width);
        p.strong(x, 73., 21., WHITE, "Privacy", w - 130.);
        let options = crate::privacy::rows(lib);
        for (hit, [l, t, width, height], label) in settings_actions(lib, w) {
            let rect = [x + l, t, width, height];
            let bg = if hover == Some(hit) {
                CARD_HOVER
            } else {
                CARD_BG
            };
            p.card(rect, bg, 12);
            p.round_outline(rect, BORDER_SUBTLE, 12);
            let top = t + (height - 18.) / 2.;
            if let Hit::PrivacyOption(command) = hit {
                if let Some((idx, (_, value, _))) = options
                    .iter()
                    .enumerate()
                    .find(|(_, (_, _, c))| *c == command)
                {
                    p.text(
                        x + 18.,
                        top,
                        15.5,
                        WHITE,
                        &format!("{}   {label}", idx + 1),
                        w * 0.57 - 24.,
                    );
                    p.strong(x + w * 0.57, top, 15.5, LIME, value, w * 0.43 - 10.);
                }
            } else {
                p.text_centered(rect, 15., WHITE, label, false);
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
            p.text(x, 404., 14.5, TEXT_SUB, help, w);
        }
        p.text(
            x,
            self.bottom - 38.,
            14.,
            LIME,
            if lib.notice.is_empty() {
                "Click an option or press its number to change it.  Esc to go back."
            } else {
                &lib.notice
            },
            w,
        );
    }

    fn draw_settings(
        &self,
        p: &mut Line<'_>,
        lib: &Library,
        mic_test: MicTestInfo<'_>,
        hover: Option<Hit>,
    ) {
        let (x, w) = (self.left, self.width);
        let right = x + w;
        p.strong(x, 73., 21., WHITE, "Settings", w - 260.);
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
        p.strong(x, 114., 18., WHITE, name, w);
        p.text(x, 138., 13.5, MUTED, detail, w);
        let half = ((w - 12.) * 0.5).floor();
        let right_col = half + 12.;
        p.pill([x + right_col, 313., w - right_col, 32.], CARD_BG);
        p.text(
            x + right_col + 16.,
            321.,
            14.,
            WHITE,
            "Sensitivity",
            (w - right_col - 160.).max(40.),
        );
        p.strong(
            right - 104.,
            321.,
            14.,
            LIME,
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
        p.pill([x, 498., status_w, 32.], CARD_BG);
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
            | iris_games::updater::UpdateStep::Updated => LIME,
            iris_games::updater::UpdateStep::Failed => WARN,
            _ => WHITE,
        };
        p.text(
            x + 16.,
            506.,
            13.5,
            status_color,
            &status_line,
            status_w - 28.,
        );
        for (hit, [l, t, width, height], label) in settings_actions(lib, w) {
            let primary = hit == Hit::Switch
                || (hit == Hit::Create && prefs.account().is_none())
                || (hit == Hit::TestMic && mic_test.active)
                || (hit == Hit::UpdateAction
                    && view.step == iris_games::updater::UpdateStep::Available);
            let is_step = matches!(hit, Hit::SensitivityDown | Hit::SensitivityUp);
            let is_hover = hover == Some(hit);
            let bg = if primary {
                if is_hover { LIME_HOVER } else { LIME }
            } else if is_step {
                if is_hover { SURFACE_HOVER } else { SURFACE }
            } else if is_hover {
                CARD_HOVER
            } else {
                CARD_BG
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
            let is_action_btn = matches!(
                hit,
                Hit::Privacy
                    | Hit::Settings
                    | Hit::Create
                    | Hit::Paste
                    | Hit::Switch
                    | Hit::SignOut
                    | Hit::TestMic
                    | Hit::UpdateCheck
                    | Hit::UpdateAction
                    | Hit::SensitivityDown
                    | Hit::SensitivityUp
            );
            if is_action_btn {
                p.text_centered(
                    [x + l, t, width, height],
                    14.,
                    if primary { NIGHT } else { WHITE },
                    display,
                    primary || is_step,
                );
            } else {
                p.text(
                    x + l + text_pad,
                    t + (height - 17.) / 2.,
                    14.,
                    if primary { NIGHT } else { WHITE },
                    display,
                    (width - text_pad - value_pad).max(32.),
                );
            }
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
                    let (status_text, status_color) = if hit == Hit::Peers && on && share.paused {
                        ("Paused", WARN)
                    } else if on {
                        ("On", LIME)
                    } else {
                        ("Off", MUTED)
                    };
                    let status_x = if status_text == "Paused" {
                        right_x - 62.
                    } else {
                        right_x - 42.
                    };
                    p.strong(
                        status_x,
                        t + (height - 17.) / 2.,
                        14.,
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
                    p.strong(
                        right_x - 98.,
                        t + (height - 17.) / 2.,
                        13.5,
                        LIME,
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
                        13.5,
                        LIME,
                        mic_name,
                        (width - 130.).max(40.),
                    );
                }
                _ => {}
            }
        }
        if mic_test.active {
            let meter_y = 538.;
            p.pill([x, meter_y, w, 7.], 0x26ffffff);
            let lv = mic_test.level.clamp(0.0, 1.0);
            if lv > 0.01 {
                p.pill(
                    [x, meter_y, (w * lv).max(7.), 7.],
                    if mic_test.no_signal { WARN } else { LIME },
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
            p.text(x, 538., 13., BAD, err, w);
        } else if let Some(detail) = view.detail.as_deref() {
            p.text(x, 538., 13., MUTED, detail, w);
        }
        let hint = if lib.notice.is_empty() {
            lib.settings
                .warning
                .as_deref()
                .unwrap_or("Press T in multiplayer games for chat and voice controls.")
        } else {
            &lib.notice
        };
        p.text(x, self.bottom - 34., 13.5, TEXT_SUB, hint, w);
    }

    fn draw_issue(
        &self,
        p: &mut Line<'_>,
        issue: &crate::library::SessionIssue,
        hover: Option<Hit>,
    ) {
        let (x, w) = (self.left, self.width);
        let right = x + w;
        p.strong(x, 96., 26., WHITE, &issue.title, w);
        p.text(x, 136., 15.5, WARN, &issue.error, w);
        p.strong(x, 178., 15., MUTED, "Open sessions", w);
        if issue.loading && issue.sessions.is_empty() {
            p.text(x, 212., 15., MUTED, "Looking for open sessions…", w);
        } else if issue.sessions.is_empty() {
            p.text(x, 212., 15., MUTED, "No other open sessions right now.", w);
        } else {
            for (i, s) in issue.sessions.iter().enumerate() {
                let top = 216. + i as f32 * 58.;
                let row = [x, top, w, 48.];
                p.card(
                    row,
                    if hover == Some(Hit::IssueSession(i)) {
                        CARD_HOVER
                    } else {
                        CARD_BG
                    },
                    12,
                );
                p.text(
                    x + 16.,
                    top + 14.,
                    15.5,
                    WHITE,
                    &format!("[{}] {}  ·  {}", i + 1, s.host, s.detail),
                    w - 110.,
                );
                p.strong(right - 72., top + 14., 14.5, LIME, "Join", 60.);
            }
        }
        let bar_y = if issue.sessions.is_empty() {
            258.
        } else {
            228. + issue.sessions.len() as f32 * 58.
        };
        for (hit, rect, label, primary) in [
            (
                Hit::IssueHost,
                [x, bar_y, 210., 44.],
                "Host open game  (H)",
                true,
            ),
            (
                Hit::IssueRetry,
                [x + 222., bar_y, 140., 44.],
                "Try again  (R)",
                false,
            ),
            (
                Hit::IssueSolo,
                [x + 374., bar_y, 140., 44.],
                "Play solo  (P)",
                false,
            ),
            (
                Hit::Home,
                [x + 526., bar_y, 130., 44.],
                "Library  (Esc)",
                false,
            ),
        ] {
            let bg = if primary {
                if hover == Some(hit) { LIME_HOVER } else { LIME }
            } else if hover == Some(hit) {
                SURFACE_HOVER
            } else {
                SURFACE
            };
            p.pill(rect, bg);
            p.text_centered(
                rect,
                14.5,
                if primary { NIGHT } else { WHITE },
                label,
                primary,
            );
        }
    }

    fn draw_invitation(&self, p: &mut Line<'_>, title: &str, hover: Option<Hit>) {
        let (x, w) = (self.left, self.width);
        let card = [x, 100., w.min(560.), 232.];
        p.card(card, CARD_BG, 20);
        p.round_outline(card, BORDER, 20);
        p.strong(x + 24., 124., 14., LIME, "MULTIPLAYER INVITATION", 300.);
        p.strong(x + 24., 152., 28., WHITE, title, card[2] - 48.);
        p.text(
            x + 24.,
            202.,
            15.,
            MUTED,
            "Direct connections can reveal your IP address to other players.",
            card[2] - 48.,
        );
        let join_r = [x + 24., 264., 180., 44.];
        p.pill(
            join_r,
            if hover == Some(Hit::Join) {
                LIME_HOVER
            } else {
                LIME
            },
        );
        p.text_centered(join_r, 15.5, NIGHT, "Join game  (J)", true);
        let cancel_r = [x + 218., 264., 140., 44.];
        p.pill(
            cancel_r,
            if hover == Some(Hit::Home) {
                SURFACE_HOVER
            } else {
                SURFACE
            },
        );
        p.text_centered(cancel_r, 15., WHITE, "Cancel  (Esc)", false);
    }

    fn draw_local_invite(
        &self,
        p: &mut Line<'_>,
        prompt: &crate::library::LocalInvitePrompt,
        hover: Option<Hit>,
    ) {
        let card_w = self.width.min(540.);
        let cx = (self.win_w - card_w) * 0.5;
        let cy = 156.;
        let card = [cx, cy, card_w, 244.];
        p.card(card, CARD_BG, 20);
        p.round_outline(card, BORDER, 20);
        p.strong(
            cx + 24.,
            cy + 24.,
            22.,
            WHITE,
            &format!("Join {}", prompt.title),
            card_w - 48.,
        );
        p.text(
            cx + 24.,
            cy + 58.,
            14.,
            MUTED,
            "Paste an invite link or room code (Ctrl+V).",
            card_w - 48.,
        );
        let field = [cx + 24., cy + 92., card_w - 48., 44.];
        p.card(field, SURFACE, 12);
        p.round_outline(field, BORDER, 12);
        let placeholder = if prompt.net_mode == "host" {
            "Invite link or #join=…"
        } else {
            "World link or #world=…"
        };
        let shown = if prompt.draft.is_empty() {
            placeholder
        } else {
            "Private invite ready · Press Enter"
        };
        p.text(
            field[0] + 14.,
            field[1] + 13.,
            14.5,
            if prompt.draft.is_empty() { MUTED } else { LIME },
            shown,
            field[2] - 28.,
        );
        if let Some(err) = prompt.error.as_deref() {
            p.text(cx + 24., cy + 146., 13., BAD, err, card_w - 48.);
        }
        let sub_r = [cx + 24., cy + 178., 150., 40.];
        p.pill(
            sub_r,
            if hover == Some(Hit::LocalInviteSubmit) {
                LIME_HOVER
            } else {
                LIME
            },
        );
        p.text_centered(sub_r, 15., NIGHT, "Continue", true);
        let can_r = [cx + 188., cy + 178., 118., 40.];
        p.pill(
            can_r,
            if hover == Some(Hit::LocalInviteCancel) {
                SURFACE_HOVER
            } else {
                SURFACE
            },
        );
        p.text_centered(can_r, 14.5, WHITE, "Cancel", false);
    }
}
