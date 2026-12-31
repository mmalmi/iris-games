use crate::icons::Icon;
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
const LOADING_CARD_H: f32 = 46.;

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
    Fullscreen,
    OpenPageBrowser,
    CopyListingLink,
    Messages,
    Chat,
    Settings,
    Account,
    Tab(SettingsTab),
    SelectProfile(usize),
    ProfilePage(usize),
    Players,
    Fps,
    ResetSensitivity,
    SensitivityTrack,
    SetSensitivity(u8),
    Refresh,
    CancelLoad,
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
    Screenshot(usize),
    ClosePreview,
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
    pub avatars: &'a HashMap<String, u32>,
    pub hover: Option<Hit>,
    pub fullscreen: bool,
}

fn issue_action_rects(x: f32, bar_y: f32, w: f32) -> [(Hit, [f32; 4], &'static str, bool); 4] {
    let base = [210., 140., 140., 130.];
    let gap = if w >= 656. { 12. } else { 8. };
    let total_base: f32 = base.iter().sum();
    let avail = (w - gap * 3.).max(240.);
    let scale = (avail / total_base).min(1.);
    let widths = base.map(|bw| (bw * scale).floor());
    let mut cx = x;
    let r0 = [cx, bar_y, widths[0], 44.];
    cx += widths[0] + gap;
    let r1 = [cx, bar_y, widths[1], 44.];
    cx += widths[1] + gap;
    let r2 = [cx, bar_y, widths[2], 44.];
    cx += widths[2] + gap;
    let r3 = [cx, bar_y, (x + w - cx).min(widths[3]).max(80.), 44.];
    [
        (Hit::IssueHost, r0, "Host open game  (H)", true),
        (Hit::IssueRetry, r1, "Try again  (R)", false),
        (Hit::IssueSolo, r2, "Play solo  (P)", false),
        (Hit::Home, r3, "Library  (Esc)", false),
    ]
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

    // HUD text is positioned by ascent. Center the visible cap height, which
    // differs between DejaVu Sans, Segoe UI and fontconfig fallbacks.
    pub fn text_top(&self, mid: f32, size: f32) -> f32 {
        let ascent = self
            .font
            .horizontal_line_metrics(size)
            .map_or(size, |m| m.ascent);
        let cap = self.font.metrics('H', size).bounds;
        mid - ascent + cap.ymin + cap.height * 0.5
    }

    fn icon_label(
        &mut self,
        [x, y, w, h]: [f32; 4],
        icon: Icon,
        label: &str,
        size: f32,
        tint: u32,
        color: u32,
    ) {
        let available = (w - 28.).max(0.);
        let width = self.measure(size, label).min(available);
        let left = x + (w - width - 20.) * 0.5;
        self.center_icon([left, y, 16., h], 16., icon, tint);
        self.strong(
            left + 20.,
            self.text_top(y + h * 0.5, size),
            size,
            color,
            label,
            available,
        );
    }

    fn toggle(&mut self, end: f32, t: f32, on: bool) {
        self.pill(
            [end - 48., t + 10., 36., 20.],
            if on { LIME } else { 0xff655651 },
        );
        self.pill(
            [end - if on { 30. } else { 46. }, t + 12., 16., 16.],
            if on { NIGHT } else { WHITE },
        );
    }

    pub fn privacy_row(
        &mut self,
        rect: [f32; 4],
        label: &str,
        command: &str,
        lib: &Library,
        hot: bool,
    ) {
        let [left, t, width, height] = rect;
        let prefs = &lib.settings.prefs;
        let end = left + width;
        self.card(rect, if hot { CARD_HOVER } else { CARD_BG }, 10);
        let on = match command {
            "presence" => prefs.show_presence,
            "lan_presence" => prefs.show_on_lan && !prefs.disable_peers,
            "messages" => !prefs.disable_message_notices,
            "joins" => !prefs.disable_join_notices,
            "requests" => {
                let value = prefs.requests.label();
                let vw = self.measure(14., value);
                self.text(left + 14., t + 11., 14., WHITE, label, width - vw - 56.);
                self.text(end - vw - 36., t + 11., 14., LIME, value, vw + 1.);
                self.center_icon([end - 32., t, 24., height], 12., Icon::Forward, MUTED);
                return;
            }
            _ => return,
        };
        self.text(left + 14., t + 11., 14., WHITE, label, width - 70.);
        self.toggle(end, t, on);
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
        let ty = self.text_top(y + h * 0.5, size);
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
        self.icon_label(rect, Icon::Play, label, 14., NIGHT, NIGHT);
    }

    fn star_burst(&mut self, cx: f32, cy: f32, radius: f32, color: u32) {
        self.icon(cx - radius, cy - radius, 2. * radius, Icon::Sparkle, color);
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
        "Shift+Tab opens the game menu",
        w - 2. * x,
    );
    Frame {
        flags: 1,
        hud: p.hud,
        ..Default::default()
    }
}

// Shared geometry for drawing and hit testing the launcher settings.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum SettingsTab {
    Profiles,
    Games,
    Voice,
    Privacy,
    System,
}

impl SettingsTab {
    pub const ALL: [Self; 5] = [
        Self::Profiles,
        Self::Games,
        Self::Voice,
        Self::Privacy,
        Self::System,
    ];
}

const PROFILES_PER_PAGE: usize = 3;

fn settings_actions(lib: &Library, width: f32) -> Vec<(Hit, [f32; 4], &'static str)> {
    use SettingsTab::*;
    let prefs = &lib.settings.prefs;
    let mut rows = vec![(Hit::Settings, [width - 88., 68., 88., 34.], "Done")];
    let tab_w = width / SettingsTab::ALL.len() as f32;
    for (i, tab) in SettingsTab::ALL.into_iter().enumerate() {
        let label = match tab {
            Profiles => "Profiles",
            Games => "Games",
            Voice => "Voice",
            Privacy => "Privacy",
            System => "System",
        };
        rows.push((
            Hit::Tab(tab),
            [i as f32 * tab_w + 2., 116., tab_w - 4., 34.],
            label,
        ));
    }
    let full = |i: usize| [0., 168. + i as f32 * 46., width, 40.];
    let half = (width - 10.) / 2.;
    let pair = |i: usize, right: bool| [if right { half + 10. } else { 0. }, full(i)[1], half, 40.];
    match lib.settings_tab {
        Privacy => {
            for (i, &(label, command)) in crate::privacy::ROWS.iter().enumerate() {
                rows.push((Hit::PrivacyOption(command), full(i), label));
            }
        }
        Profiles => {
            let start = lib.profile_page * PROFILES_PER_PAGE;
            for (i, _) in prefs
                .profiles
                .iter()
                .enumerate()
                .skip(start)
                .take(PROFILES_PER_PAGE)
            {
                rows.push((Hit::SelectProfile(i), full(i - start + 1), ""));
            }
            let buttons_y =
                full((prefs.profiles.len().saturating_sub(start)).min(PROFILES_PER_PAGE) + 1)[1];
            rows.push((Hit::Create, [0., buttons_y, 146., 40.], "Create profile"));
            rows.push((Hit::Paste, [154., buttons_y, 166., 40.], "Paste secret key"));
            if prefs.account().is_some() {
                rows.push((Hit::SignOut, [328., buttons_y, 110., 40.], "Sign out"));
            }
            if start > 0 {
                rows.push((
                    Hit::ProfilePage(lib.profile_page - 1),
                    [width - 166., buttons_y, 90., 40.],
                    "Previous",
                ));
            }
            if start + PROFILES_PER_PAGE < prefs.profiles.len() {
                rows.push((
                    Hit::ProfilePage(lib.profile_page + 1),
                    [width - 70., buttons_y, 70., 40.],
                    "Next",
                ));
            }
        }
        Games => rows.extend([
            (Hit::Sound, pair(0, false), "Game sound"),
            (Hit::Peers, pair(0, true), "Store peers"),
            (Hit::Players, pair(1, false), "Show players in game"),
            (Hit::HudChat, pair(1, true), "Show in-game chat"),
            (Hit::OverlayHint, pair(2, false), "Show Shift+Tab hint"),
            (Hit::Fps, pair(2, true), "Show frame rate"),
            (Hit::SensitivityTrack, [168., 310., width - 420., 32.], ""),
            (Hit::SensitivityDown, [width - 232., 310., 38., 32.], "−"),
            (Hit::SensitivityUp, [width - 120., 310., 38., 32.], "+"),
            (
                Hit::ResetSensitivity,
                [width - 76., 310., 72., 32.],
                "Reset",
            ),
        ]),
        Voice => rows.extend([
            (Hit::VoiceListen, pair(0, false), "Listen to voice"),
            (
                Hit::AutoMuteOvermuted,
                pair(0, true),
                "Auto-mute overmuted players",
            ),
            (Hit::VoiceSpeak, pair(1, false), "Multiplayer microphone"),
            (Hit::VoiceCompressor, pair(1, true), "Voice cleanup"),
            (Hit::MicMode, full(2), "Microphone mode"),
            (Hit::CycleMic, [0., 306., width - 128., 40.], "Microphone"),
            (Hit::TestMic, [width - 118., 306., 118., 40.], "Test mic"),
        ]),
        System => {
            rows.extend([
                (Hit::LaunchOnStartup, pair(0, false), "Start on startup"),
                (Hit::StartMinimized, pair(0, true), "Start minimized"),
                (Hit::Fullscreen, full(1), "Fullscreen  (F11 / Alt+Enter)"),
                (Hit::AutoCheckUpdates, [0., 294., half, 40.], "Auto-check updates"),
                (
                    Hit::AutoInstallUpdates,
                    [half + 10., 294., half, 40.],
                    "Auto-install updates",
                ),
            ]);
            let view = &lib.update_view;
            if view.can_check {
                rows.push((Hit::UpdateCheck, [0., 374., 128., 36.], "Check now"));
            }
            if !view.busy && view.action_label.is_some() {
                rows.push((Hit::UpdateAction, [138., 374., 172., 36.], "Install"));
            }
            if !view.busy && view.secondary_action_label.is_some() {
                rows.push((Hit::UpdateSecondary, [320., 374., 172., 36.], "Later"));
            }
        }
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
    fullscreen: [f32; 4],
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
        Self::with_state(size, library, library.loading_status().is_some(), false, false)
    }

    pub fn with_state(
        (w, h): (u32, u32),
        lib: &Library,
        has_loading: bool,
        has_mini: bool,
        fullscreen: bool,
    ) -> Self {
        let win_w = w as f32;
        let win_h = h as f32;
        let width = (win_w - 56.).clamp(320., 1040.);
        let left = ((win_w - width) * 0.5).floor();
        let right = left + width;

        // Top navigation bar geometry (macOS Toolbar parity).
        let compact = win_w < 940.;
        let pad = if compact { 12. } else { 18. };
        let brand_w = if compact { 40. } else { 140. };
        let brand = [pad, 10., brand_w, 36.];
        let nav_w = if compact { 26. } else { 28. };
        let back = [brand[0] + brand[2] + 8., 14., nav_w, 28.];
        let forward = [back[0] + nav_w + 3., 14., nav_w, 28.];

        let icon_btn = if compact { 32. } else { 34. };
        let fs_w = if fullscreen {
            if compact { 82. } else { 96. }
        } else {
            icon_btn
        };
        let fullscreen_rect = [
            win_w - pad - fs_w,
            28. - icon_btn / 2.,
            fs_w,
            icon_btn,
        ];
        let add = [
            fullscreen_rect[0] - 6. - icon_btn,
            28. - icon_btn / 2.,
            icon_btn,
            icon_btn,
        ];
        let activity = [add[0] - 6. - icon_btn, add[1], icon_btn, icon_btn];

        let (w_store, w_lib, w_sess, w_live) = if compact {
            (66., 76., 90., 58.)
        } else {
            (78., 86., 138., 68.)
        };
        let tab_gap = 3.;
        let cap_pad = 4.;
        let cap_w = cap_pad * 2. + w_store + w_lib + w_sess + w_live + tab_gap * 3.;
        let avail_l = forward[0] + forward[2] + 8.;
        let max_search_w = (activity[0] - 8. - (avail_l + cap_w + 8.)).max(52.);
        let search_w = if compact {
            (win_w * 0.16).clamp(80., 148.).min(max_search_w)
        } else {
            (win_w * 0.19).clamp(160., 224.).min(max_search_w)
        };
        let search = [activity[0] - 8. - search_w, 11., search_w, 34.];
        let clear_search = (!lib.query.is_empty()).then_some([
            search[0] + search[2] - 28.,
            search[1] + 5.,
            24.,
            24.,
        ]);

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
            fullscreen: fullscreen_rect,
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
        let friends_w = 94.;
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
            let cancel = [right - 78., cursor_y + 8., 78., 30.];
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
        if let Some(i) = lib.preview {
            let n = lib.screenshots.len();
            layout.push_hit(Hit::ClosePreview, [layout.win_w - 60., 12., 44., 44.]);
            if n > 1 {
                layout.push_hit(
                    Hit::Screenshot((i + n - 1) % n),
                    [12., layout.win_h / 2. - 24., 48., 48.],
                );
                layout.push_hit(
                    Hit::Screenshot((i + 1) % n),
                    [layout.win_w - 60., layout.win_h / 2. - 24., 48., 48.],
                );
            }
        } else {
            layout.build_hits(lib, viewport_h);
        }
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
        if self.win_h < 580. { 214. } else { 236. }
    }

    fn gallery_grid(&self, n: usize, y: f32) -> (f32, impl Iterator<Item = [f32; 4]> + use<>) {
        let cols = (self.width / 212.).floor().clamp(1., 4.) as usize;
        let w = (self.width + 12.) / cols as f32 - 12.;
        let h = w * 9. / 16.;
        let left = self.left;
        let tiles = (0..n).map(move |i| {
            [
                left + (i % cols) as f32 * (w + 12.),
                y + 34. + (i / cols) as f32 * (h + 12.),
                w,
                h,
            ]
        });
        let height = if n == 0 {
            0.
        } else {
            38. + n.div_ceil(cols) as f32 * (h + 12.)
        };
        (height, tiles)
    }

    fn build_hits(&mut self, lib: &Library, viewport_h: f32) {
        let x = self.left;
        let w = self.width;
        let right = x + w;

        // Modal / Full-screen sub-pages.
        if let Some(_room) = lib.lobby.as_ref() {
            self.push_hit(Hit::BrandHome, self.top_bar.brand);
            self.push_hit(Hit::Back, self.top_bar.back);
            self.push_hit(Hit::Fullscreen, self.top_bar.fullscreen);
            self.push_hit(Hit::Chat, [right - 110., 68., 110., 38.]);
            let end = self.bottom - 104.;
            self.push_hit(Hit::ChatSubmit, [right - 136., end, 136., 46.]);
            return;
        }
        if lib.options {
            self.push_hit(Hit::BrandHome, self.top_bar.brand);
            self.push_hit(Hit::Back, self.top_bar.back);
            self.push_hit(Hit::Fullscreen, self.top_bar.fullscreen);
            for (hit, [l, t, bw, bh], _) in settings_actions(lib, w) {
                self.push_hit(hit, [x + l, t, bw, bh]);
            }
            return;
        }
        if let Some(issue) = lib.issue.as_ref() {
            self.push_hit(Hit::BrandHome, self.top_bar.brand);
            self.push_hit(Hit::Back, self.top_bar.back);
            self.push_hit(Hit::Fullscreen, self.top_bar.fullscreen);
            for i in 0..issue.sessions.len() {
                let top = 216. + i as f32 * 58.;
                self.push_hit(Hit::IssueSession(i), [x, top, w, 48.]);
            }
            let bar_y = if issue.sessions.is_empty() {
                258.
            } else {
                228. + issue.sessions.len() as f32 * 58.
            };
            for (hit, rect, _, _) in issue_action_rects(x, bar_y, w) {
                self.push_hit(hit, rect);
            }
            return;
        }
        if lib.invitation().is_some() {
            self.push_hit(Hit::BrandHome, self.top_bar.brand);
            self.push_hit(Hit::Back, self.top_bar.back);
            self.push_hit(Hit::Fullscreen, self.top_bar.fullscreen);
            self.push_hit(Hit::Join, [x + 24., 212., 180., 44.]);
            self.push_hit(Hit::Home, [x + 218., 212., 140., 44.]);
            return;
        }
        if lib.invite_prompt.is_some() {
            self.push_hit(Hit::BrandHome, self.top_bar.brand);
            self.push_hit(Hit::Back, self.top_bar.back);
            self.push_hit(Hit::Fullscreen, self.top_bar.fullscreen);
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
                let mut h = 252. + 16. + self.gallery_grid(lib.screenshots.len(), 0.).0;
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
        if self.loading.is_none() {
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
                                Hit::CopyListingLink,
                                [info_x + 128., y + 188., 110., 40.],
                            );
                        }
                    }
                    y += 252. + 16.;
                    let (height, tiles) = self.gallery_grid(lib.screenshots.len(), y);
                    for (i, tile) in tiles.enumerate() {
                        self.push_clipped_hit(Hit::Screenshot(i), tile);
                    }
                    y += height;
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
                                bx -= 74. + 8.;
                                self.push_clipped_hit(Hit::Host(idx), [bx, y + 32., 74., 34.]);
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
        self.push_hit(Hit::Account, self.subheader.account);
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
        self.push_hit(Hit::Fullscreen, self.top_bar.fullscreen);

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

    pub fn loading(&self) -> bool {
        self.loading.is_some()
    }

    pub fn hit_at(&self, x: f32, y: f32) -> Option<Hit> {
        self.hits
            .iter()
            .rev()
            .find_map(|&(hit, rect)| contains(rect, x, y).then_some(hit))
    }

    pub fn hit(&self, x: f32, y: f32, _lib: &Library) -> Option<Hit> {
        let hit = self.hit_at(x, y)?;
        if hit == Hit::SensitivityTrack {
            let [left, _, width, _] = self.hit_rect(hit)?;
            let fraction = ((x - left - 8.) / (width - 16.)).clamp(0., 1.);
            return Some(Hit::SetSensitivity((fraction * 58.).round() as u8 + 2));
        }
        Some(hit)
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
            false,
        )
        .hit_at(x, y)
    }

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

        if let Some(i) = lib.preview {
            let shot = &lib.screenshots[i];
            if let Some(&slot) = state.covers.get(&shot.key) {
                let scale = ((self.win_w - 136.) / shot.width as f32)
                    .min((self.win_h - 120.) / shot.height as f32);
                let (w, h) = (shot.width as f32 * scale, shot.height as f32 * scale);
                p.sprite(
                    slot,
                    [(self.win_w - w) / 2., (self.win_h - h) / 2., w, h],
                    [0., 0., 1., 1.],
                    0xffffffff,
                );
            }
            for &(hit, rect) in &self.hits {
                p.pill(
                    rect,
                    if hover == Some(hit) {
                        SURFACE_HOVER
                    } else {
                        SURFACE
                    },
                );
                p.center_icon(
                    rect,
                    20.,
                    if hit == Hit::ClosePreview {
                        Icon::Close
                    } else if rect[0] < self.win_w / 2. {
                        Icon::Back
                    } else {
                        Icon::Forward
                    },
                    WHITE,
                );
            }
            p.text_centered(
                [0., self.win_h - 52., self.win_w, 36.],
                16.,
                WHITE,
                &format!("{} / {}", i + 1, lib.screenshots.len()),
                true,
            );
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        // Draw top chrome bar on every screen.
        self.draw_top_bar(&mut p, lib, hover, state.fullscreen);

        // Modal / secondary full views.
        if let Some(room) = &lib.lobby {
            self.draw_lobby(&mut p, lib, room, hover);
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        if lib.options {
            self.draw_settings(
                &mut p,
                lib,
                state.mic_test,
                state.avatars,
                hover,
                state.fullscreen,
            );
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        if let Some(issue) = lib.issue.as_ref() {
            self.draw_issue(&mut p, issue, state.avatars, hover);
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
        self.draw_subheader(&mut p, lib, state.avatars, hover);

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
        if self.loading.is_none() {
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
                        let (height, tiles) = self.gallery_grid(lib.screenshots.len(), y);
                        if height > 0. {
                            p.strong(x, y, 18., WHITE, "Screenshots", w);
                        }
                        for (i, (shot, rect)) in lib.screenshots.iter().zip(tiles).enumerate() {
                            if rect[1] + rect[3] < self.content_top || rect[1] > self.content_bottom
                            {
                                continue;
                            }
                            let tex = state
                                .covers
                                .get(&shot.key)
                                .map(|&slot| (slot, shot.width, shot.height));
                            p.cover_tile(rect, 12, NIGHT, tex, 36.);
                            if hover == Some(Hit::Screenshot(i)) {
                                p.round_outline(rect, LIME, 12);
                            }
                        }
                        y += height;
                        self.draw_listing_sessions(&mut p, lib, y, state.avatars, hover);
                    }
                }
                ViewKind::Publisher(_) => {
                    let visible = lib.visible_game_indices();
                    if visible.is_empty() {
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
                        let msg = match sec.as_str() {
                            "session" => "No open sessions right now.",
                            "live" => "No live streams right now.",
                            _ => "No recent public activity.",
                        };
                        p.text(x, y + 12., 16., MUTED, msg, w);
                    } else {
                        for &idx in &visible {
                            let item = &lib.activity[idx];
                            let card_h = if item.kind == "session" { 112. } else { 96. };
                            if y + card_h >= self.content_top && y <= self.content_bottom {
                                self.draw_activity_card(&mut p, idx, item, y, card_h, state);
                            }
                            y += card_h + 12.;
                        }
                    }
                }
            }
        }
        p.clear_clip();

        // Thin scrollbar when scrollable.
        if self.loading.is_none() && self.max_scroll > 1. {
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
        let help = "Drop a game folder or click +   ·   F11 / Alt+Enter fullscreen   ·   Shift+Tab in-game menu";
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

    fn draw_top_bar(&self, p: &mut Line<'_>, lib: &Library, hover: Option<Hit>, fullscreen: bool) {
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

        // Fullscreen / Windowed toggle button — always reachable in the top-right corner,
        // even inside modals/Settings or on keyboards without an F11 key.
        let fs_bg = if hover == Some(Hit::Fullscreen) {
            SURFACE
        } else {
            PILL_BG
        };
        p.pill(tb.fullscreen, fs_bg);
        p.round_outline(tb.fullscreen, if fullscreen { LIME } else { BORDER_SUBTLE }, 17);
        if fullscreen {
            p.text_centered(tb.fullscreen, 13., WHITE, "Windowed", true);
        } else {
            p.center_icon(tb.fullscreen, 17., Icon::Expand, TEXT_SUB);
        }

        let modal_open = lib.options
            || lib.lobby.is_some()
            || lib.issue.is_some()
            || lib.invitation().is_some()
            || lib.invite_prompt.is_some();

        // Back & Forward buttons (always visible, including inside Settings and other sub-views).
        for (hit, rect, enabled, glyph) in [
            (
                Hit::Back,
                tb.back,
                modal_open || lib.can_go_back(),
                Icon::Back,
            ),
            (
                Hit::Forward,
                tb.forward,
                !modal_open && lib.can_go_forward(),
                Icon::Forward,
            ),
        ] {
            if enabled && hover == Some(hit) {
                p.pill(rect, SURFACE);
            }
            p.center_icon(rect, 16., glyph, if enabled { WHITE } else { DIM });
        }

        if lib.options {
            let hint_x = tb.forward[0] + tb.forward[2] + 16.;
            p.text(
                hint_x,
                p.text_top(28., 13.),
                13.,
                TEXT_SUB,
                "Tab to switch sections   ·   Esc to close",
                (tb.fullscreen[0] - hint_x - 8.).max(120.),
            );
            return;
        }

        // Centered destination capsule (Store | Library | Open sessions | Live).
        let in_main = !modal_open;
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
                Some(Icon::Store),
                store_sel,
                false,
            ),
            (
                Hit::Home,
                tb.tab_library,
                "Library",
                Some(Icon::Library),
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
                Some(Icon::People),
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
            let tint = if is_live {
                PINK
            } else if selected {
                LIME
            } else {
                MUTED
            };
            p.icon_label(
                rect,
                icon.unwrap_or(Icon::Live),
                label,
                if tb.compact { 12. } else { 13. },
                tint,
                fg,
            );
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
        p.icon(
            tb.search[0] + 10.,
            tb.search[1] + 9.,
            16.,
            Icon::Search,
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
            p.text_top(tb.search[1] + 17., 13.5),
            13.5,
            if lib.query.is_empty() { MUTED } else { WHITE },
            hint,
            search_text_w.max(40.),
        );
        if let Some(cr) = tb.clear_search {
            if hover == Some(Hit::ClearSearch) {
                p.pill(cr, 0x22ffffff);
            }
            p.center_icon(cr, 16., Icon::Close, MUTED);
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
        p.center_icon(
            tb.activity,
            18.,
            Icon::Activity,
            if act_sel { LIME } else { TEXT_SUB },
        );

        let add_bg = if hover == Some(Hit::AddGame) {
            SURFACE
        } else {
            PILL_BG
        };
        p.pill(tb.add, add_bg);
        p.round_outline(tb.add, BORDER_SUBTLE, 17);
        p.center_icon(tb.add, 18., Icon::Plus, WHITE);
    }

    fn draw_subheader(
        &self,
        p: &mut Line<'_>,
        lib: &Library,
        avatars: &HashMap<String, u32>,
        hover: Option<Hit>,
    ) {
        let sh = self.subheader;
        let sub_y = TOP_BAR_H + 10.;
        let title_max_w = sh.browser.unwrap_or(sh.friends)[0] - self.left - 12.;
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
            p.icon_label(br, Icon::Globe, "Browser", 12., MUTED, TEXT_SUB);
        }

        // Friends button with lime unread dot.
        let has_unread = lib.settings.friends.threads.iter().any(|t| t.unread > 0);
        if hover == Some(Hit::Messages) {
            p.pill(sh.friends, SURFACE);
        }
        p.icon_label(sh.friends, Icon::People, "Friends", 13., TEXT_SUB, WHITE);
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
        p.icon_label(sh.lobby, Icon::Chat, "Chat", 13., TEXT_SUB, WHITE);
        // Account / Sign in button.
        let acct = lib.settings.prefs.account();
        let acct_name = acct.map_or("Sign in", |prof| prof.name.as_str());
        let acct_tex = acct
            .and_then(|prof| iris_games::net::roster::pubkey_hex(&prof.npub))
            .and_then(|hex| avatars.get(&hex).copied());
        if hover == Some(Hit::Account) {
            p.pill(sh.account, SURFACE);
        }
        if let Some(tex) = acct_tex {
            let [ax, ay, aw, ah] = sh.account;
            let available = (aw - 30.).max(0.);
            let width = p.measure(13., acct_name).min(available);
            let left = ax + (aw - width - 22.) * 0.5;
            p.avatar(Some(tex), left, ay + (ah - 18.) * 0.5, 18., false);
            p.strong(
                left + 22.,
                p.text_top(ay + ah * 0.5, 13.),
                13.,
                WHITE,
                acct_name,
                available,
            );
        } else {
            p.icon_label(sh.account, Icon::User, acct_name, 13., TEXT_SUB, WHITE);
        }
        // Settings gear icon button.
        if hover == Some(Hit::Settings) {
            p.pill(sh.settings, SURFACE);
        }
        p.center_icon(sh.settings, 18., Icon::Gear, TEXT_SUB);

        // Refresh button on Store / Activity.
        if let Some(rr) = sh.refresh {
            if hover == Some(Hit::Refresh) {
                p.pill(rr, SURFACE);
            }
            p.center_icon(rr, 18., Icon::Refresh, TEXT_SUB);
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

        let right_edge = if view.busy && view.progress.is_some() {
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
            if let Some(frac) = view.progress {
                p.pill([bar_x, bar_y, 92., 8.], 0x26ffffff);
                let frac = frac.clamp(0., 1.) as f32;
                if frac > 0. {
                    p.pill([bar_x, bar_y, (92. * frac).max(2.), 8.], LIME);
                }
                p.text_centered(
                    [bar_x + 94., b.bar[1], 50., b.bar[3]],
                    13.,
                    LIME,
                    &format!("{}%", (frac * 100.).round() as u32),
                    true,
                );
            }
        } else {
            if let Some([l, t, bw, bh]) = b.auto_install {
                let checked = lib.settings.prefs.auto_install_updates;
                let bx = l + 4.;
                let by = t + (bh - 14.) * 0.5;
                p.card([bx, by, 14., 14.], if checked { LIME } else { SURFACE }, 4);
                if checked {
                    p.icon(bx - 1., by, 16., Icon::Check, NIGHT);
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
                p.center_icon(r, 16., Icon::Close, MUTED);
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
        let [x, y, _, h] = l.card;
        let right = l.cancel[0] - 16.;
        let mid = y + h / 2.;
        let mut left = x;
        let mut end = right;
        if let Some(fraction) = status.fraction {
            let frac = fraction.clamp(0., 1.);
            let width = (right - x) * 0.3;
            end -= width + 68.;
            let track = [right - width - 52., mid - 3., width, 6.];
            p.pill(track, SURFACE);
            if frac > 0. {
                p.pill([track[0], track[1], (width * frac).max(2.), 6.], LIME);
            }
            p.text_centered(
                [right - 48., y, 48., h],
                13.,
                LIME,
                &format!("{}%", (frac * 100.).round() as u32),
                true,
            );
        } else {
            // Unknown totals (including discovery) get a small activity indicator.
            let step = (status.elapsed_secs * 10.) as usize;
            for i in 0..8 {
                let angle = (step + i) as f32 * std::f32::consts::FRAC_PI_4;
                p.pill(
                    [
                        x + 8. + angle.cos() * 7.,
                        mid - 1.5 + angle.sin() * 7.,
                        3.,
                        3.,
                    ],
                    ((48 + i as u32 * 29) << 24) | 0xffffff,
                );
            }
            left += 28.;
        }
        let distinct = !status.stage.is_empty() && status.stage != status.title;
        let label = if distinct {
            &status.stage
        } else {
            &status.title
        };
        let detail = if status.fraction.is_some() && !status.detail.is_empty() {
            status.detail.as_str()
        } else if distinct {
            status.title.as_str()
        } else {
            ""
        };
        let top = if detail.is_empty() {
            p.text_top(mid, 15.)
        } else {
            y + 3.
        };
        p.strong(left, top, 15., WHITE, label, end - left);
        if !detail.is_empty() {
            p.text(left, y + 25., 13., MUTED, detail, end - left);
        }
        p.pill(
            l.cancel,
            if hover == Some(Hit::CancelLoad) {
                SURFACE_HOVER
            } else {
                SURFACE
            },
        );
        p.text_centered(l.cancel, 13., WHITE, "Cancel", false);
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
        p.icon(badge[0] + 8., badge[1] + 5., 16., Icon::Star, LIME);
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
            p.center_icon(prev, 16., Icon::Back, WHITE);
            p.pill(
                next,
                if state.hover == Some(Hit::FeaturedNext) {
                    0xd034211f
                } else {
                    0xb81b0c0b
                },
            );
            p.center_icon(next, 16., Icon::Forward, WHITE);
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
        p.icon(
            text_x,
            y + 42.,
            16.,
            Icon::User,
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
        p.icon(
            info_x,
            y + 62.,
            16.,
            Icon::User,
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
            let copy = [info_x + 128., y + 188., 110., 40.];
            p.pill(
                copy,
                if state.hover == Some(Hit::CopyListingLink) {
                    SURFACE_HOVER
                } else {
                    SURFACE
                },
            );
            p.text_centered(copy, 14., WHITE, "Copy link", true);
        }
    }

    fn draw_listing_sessions(
        &self,
        p: &mut Line<'_>,
        lib: &Library,
        y: f32,
        avatars: &HashMap<String, u32>,
        hover: Option<Hit>,
    ) {
        let card_h = if lib.listing_sessions.is_empty() {
            92.
        } else {
            62. + lib.listing_sessions.len() as f32 * 66.
        };
        let rect = [self.left, y, self.width, card_h];
        p.card(rect, CARD_BG, 18);
        p.round_outline(rect, BORDER_SUBTLE, 18);

        p.icon(self.left + 18., y + 19., 16., Icon::People, LIME);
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
            let host_tex = item
                .host_pubkey
                .as_deref()
                .and_then(|pk| avatars.get(pk).copied());
            p.avatar(
                host_tex,
                row[0] + 12.,
                row[1] + 15.,
                26.,
                item.host_badge.is_some(),
            );

            p.strong(
                row[0] + 48.,
                row[1] + 10.,
                14.5,
                WHITE,
                host,
                row[2] - 224.,
            );
            if let Some(acc) = item.access.as_deref() {
                let hw = p.measure(14.5, host).min(row[2] - 244.);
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

            let join_r = [row[0] + row[2] - 92., row[1] + 12., 80., 32.];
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
            let rx = rx * (self.width / 780.).min(1.);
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
        p.icon(self.left + 26., y + 22., 16., Icon::Star, LIME);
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
            bx -= 74. + 8.;
            let hr = [bx, y + 32., 74., 34.];
            p.pill(
                hr,
                if hover == Some(Hit::Host(idx)) {
                    SURFACE_HOVER
                } else {
                    SURFACE
                },
            );
            p.text_centered(hr, 13., WHITE, host_label, true);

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
            p.text_centered(jr, 13., WHITE, "Join", true);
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
        state: &MenuState<'_>,
    ) {
        let avatars = state.avatars;
        let hover = state.hover;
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
            80.
        } else {
            0.
        };
        let text_w = (self.width - 36. - action_w).max(120.);
        p.strong(self.left + 16., y + 38., 17., WHITE, &item.title, text_w);

        if item.kind == "session" {
            let host = item.host.as_deref().unwrap_or("Host");
            let mut host_line = host.to_owned();
            if let Some(acc) = item.access.as_deref() {
                host_line.push_str(&format!("  ·  {acc}"));
            }
            let host_tex = item
                .host_pubkey
                .as_deref()
                .and_then(|pk| avatars.get(pk).copied());
            p.avatar(
                host_tex,
                self.left + 16.,
                y + 62.,
                22.,
                item.host_badge.is_some(),
            );
            p.text(
                self.left + 44.,
                y + 65.,
                13.,
                LIME,
                &host_line,
                text_w - 28.,
            );
            p.text(self.left + 16., y + 88., 13., MUTED, &item.detail, text_w);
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
                y + (card_h - 32.) * 0.5,
                action_w,
                32.,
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
            (
                Hit::MiniMute,
                if m.muted { Icon::Muted } else { Icon::Sound },
            ),
            (Hit::MiniExpand, Icon::Expand),
            (Hit::MiniClose, Icon::Close),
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
            p.center_icon([rx, by, 28., 28.], 16., label, WHITE);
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

    fn draw_settings(
        &self,
        p: &mut Line<'_>,
        lib: &Library,
        mic: MicTestInfo<'_>,
        avatars: &HashMap<String, u32>,
        hover: Option<Hit>,
        fullscreen: bool,
    ) {
        use SettingsTab::*;
        let (x, w) = (self.left, self.width);
        let right = x + w;
        let prefs = &lib.settings.prefs;
        let update = &lib.update_view;
        p.strong(x, 72., 21., WHITE, "Settings", w - 110.);
        p.card([x, 114., w, 38.], PILL_BG, 12);
        let hint = match lib.settings_tab {
            Privacy => match prefs.requests {
                iris_games::friends::Requests::Off => {
                    "Incoming friend requests are off. Existing friends can still see you."
                }
                iris_games::friends::Requests::Recent => {
                    "Players from your last 7 days of games can send a friend request."
                }
                iris_games::friends::Requests::Everyone => {
                    "Anyone can send a private friend request. Up to 20 pending, one per player per week."
                }
            },
            Profiles => {
                let acct_tex = prefs
                    .account()
                    .and_then(|a| iris_games::net::roster::pubkey_hex(&a.npub))
                    .and_then(|hex| avatars.get(&hex).copied());
                p.avatar(acct_tex, x, 170., 36., false);
                p.strong(
                    x + 48.,
                    176.,
                    17.,
                    WHITE,
                    prefs.account().map_or("Playing as guest", |a| &a.name),
                    w - 56.,
                );
                "Each profile has its own solo saves."
            }
            Games => {
                p.card([x, 306., w, 40.], CARD_BG, 10);
                p.text(x + 14., 317., 14., WHITE, "Mouse sensitivity", 150.);
                p.text_centered(
                    [right - 194., 306., 74., 40.],
                    14.,
                    LIME,
                    &format!("{:.2}×", prefs.mouse_sensitivity),
                    true,
                );
                "Store peers let you download games from other players and share game files."
            }
            Voice => {
                if mic.active {
                    p.pill([x, 362., w, 7.], SURFACE);
                    if mic.level > 0.01 {
                        p.pill([x, 362., (w * mic.level.min(1.)).max(7.), 7.], LIME);
                    }
                    if mic.no_signal {
                        p.text(
                            x,
                            378.,
                            13.,
                            WARN,
                            "No mic signal. Check your input device or system mute.",
                            w,
                        );
                    }
                } else if let Some(err) = mic.error {
                    p.text(x, 360., 13., BAD, err, w);
                }
                "Press T in multiplayer games for chat and voice controls."
            }
            System => {
                p.strong(
                    x,
                    266.,
                    16.,
                    WHITE,
                    &format!("Updates   ·   Iris Games v{}", update.current_version),
                    w,
                );
                p.text(
                    x,
                    344.,
                    14.,
                    if update.step == iris_games::updater::UpdateStep::Failed {
                        WARN
                    } else {
                        TEXT_SUB
                    },
                    &update.status,
                    w,
                );
                if let Some(fraction) = update.progress {
                    p.pill([x, 364., w, 5.], SURFACE);
                    if fraction > 0. {
                        p.pill([x, 364., w * fraction.min(1.) as f32, 5.], LIME);
                    }
                }
                update.detail.as_deref().unwrap_or("")
            }
        };
        for (hit, [l, t, width, height], label) in settings_actions(lib, w) {
            let rect = [x + l, t, width, height];
            let hot = hover == Some(hit);
            if let Hit::Tab(tab) = hit {
                let active = tab == lib.settings_tab;
                if active || hot {
                    p.card(rect, if active { LIME_BG } else { SURFACE }, 10);
                }
                p.text_centered(
                    rect,
                    14.,
                    if active { LIME } else { TEXT_SUB },
                    label,
                    active,
                );
                continue;
            }
            if hit == Hit::SensitivityTrack {
                let start = rect[0] + 8.;
                let span = width - 16.;
                let filled = span * ((prefs.mouse_sensitivity - 0.1) / 2.9).clamp(0., 1.);
                p.pill([start, t + 14., span, 4.], SURFACE_HOVER);
                if filled > 0. {
                    p.pill([start, t + 14., filled, 4.], LIME);
                }
                p.pill(
                    [start + filled - 7., t + 9., 14., 14.],
                    if hot { WHITE } else { LIME },
                );
                continue;
            }
            if let Hit::PrivacyOption(command) = hit {
                p.privacy_row(rect, label, command, lib, hot);
                continue;
            }
            let on = match hit {
                Hit::Sound => Some(!prefs.muted),
                Hit::Peers => Some(!prefs.disable_peers),
                Hit::Players => Some(prefs.show_players),
                Hit::Fps => Some(prefs.show_fps),
                Hit::HudChat => Some(prefs.hud_chat),
                Hit::OverlayHint => Some(prefs.show_overlay_hint),
                Hit::VoiceListen => Some(prefs.voice_listen),
                Hit::VoiceSpeak => Some(prefs.voice_speak),
                Hit::VoiceCompressor => Some(prefs.voice_compressor),
                Hit::AutoMuteOvermuted => Some(prefs.auto_mute_overmuted),
                Hit::LaunchOnStartup => Some(prefs.launch_on_startup),
                Hit::StartMinimized => Some(prefs.start_minimized),
                Hit::Fullscreen => Some(fullscreen),
                Hit::AutoCheckUpdates => Some(prefs.auto_check_updates),
                Hit::AutoInstallUpdates => Some(prefs.auto_install_updates),
                _ => None,
            };
            let primary = matches!(hit, Hit::Settings | Hit::UpdateAction)
                || (hit == Hit::TestMic && mic.active)
                || (hit == Hit::Create && prefs.account().is_none());
            let bg = match (primary, hot) {
                (true, true) => LIME_HOVER,
                (true, false) => LIME,
                (false, true) => CARD_HOVER,
                (false, false) => {
                    if matches!(
                        hit,
                        Hit::SensitivityDown | Hit::SensitivityUp | Hit::ResetSensitivity
                    ) {
                        SURFACE
                    } else {
                        CARD_BG
                    }
                }
            };
            p.card(rect, bg, 10);
            let left = x + l;
            let end = left + width;
            if let Some(on) = on {
                let paused =
                    hit == Hit::Peers && on && iris_games::store::bandwidth::is_sharing_paused();
                p.text(
                    left + 14.,
                    t + 11.,
                    14.,
                    WHITE,
                    label,
                    width - if paused { 132. } else { 70. },
                );
                if paused {
                    p.text(end - 112., t + 11., 14., WARN, "Paused", 60.);
                }
                p.toggle(end, t, on);
                continue;
            }
            match hit {
                Hit::SelectProfile(i) => {
                    let profile = &prefs.profiles[i];
                    let selected = prefs.selected.as_ref() == Some(&profile.npub);
                    let prof_tex = iris_games::net::roster::pubkey_hex(&profile.npub)
                        .and_then(|hex| avatars.get(&hex).copied());
                    p.avatar(prof_tex, left + 10., t + 7., 26., false);
                    p.text(left + 46., t + 10., 15., WHITE, &profile.name, width - 154.);
                    if selected {
                        p.center_icon([end - 44., t, 40., height], 20., Icon::Check, LIME);
                    } else {
                        p.text_centered([end - 98., t, 96., height], 14., LIME, "Sign in", false);
                    }
                }
                Hit::MicMode | Hit::CycleMic => {
                    let value = match hit {
                        Hit::MicMode if prefs.mic_mode == "open" => "Always on",
                        Hit::MicMode => "Push to talk (hold V)",
                        Hit::CycleMic if prefs.mic_device_id.is_empty() => "System default",
                        _ => &prefs.mic_device_id,
                    };
                    let vw = p.measure(14., value).min(width - 194.);
                    p.text(left + 14., t + 11., 14., WHITE, label, width - vw - 56.);
                    p.text(end - vw - 36., t + 11., 14., LIME, value, vw + 1.);
                    p.center_icon([end - 32., t, 24., height], 12., Icon::Forward, MUTED);
                }
                _ => {
                    let display = match hit {
                        Hit::TestMic if mic.active => "Stop test",
                        Hit::UpdateAction => update.action_label.as_deref().unwrap_or(label),
                        Hit::UpdateSecondary => {
                            update.secondary_action_label.as_deref().unwrap_or(label)
                        }
                        _ => label,
                    };
                    p.text_centered(
                        rect,
                        14.,
                        if primary { NIGHT } else { WHITE },
                        display,
                        primary,
                    );
                }
            }
        }
        let footer = if !lib.notice.is_empty() {
            &lib.notice
        } else {
            lib.settings.warning.as_deref().unwrap_or(hint)
        };
        p.wrap_text(x, self.bottom - 48., 13., 17., TEXT_SUB, footer, w, 2);
    }

    fn draw_issue(
        &self,
        p: &mut Line<'_>,
        issue: &crate::library::SessionIssue,
        avatars: &HashMap<String, u32>,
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
                let hovered = hover == Some(Hit::IssueSession(i));
                p.card(row, if hovered { CARD_HOVER } else { CARD_BG }, 12);
                let host_tex = s
                    .host_pubkey
                    .as_deref()
                    .and_then(|pk| avatars.get(pk).copied());
                p.avatar(host_tex, x + 12., top + 11., 26., s.host_badge.is_some());
                p.text(
                    x + 48.,
                    top + 14.,
                    15.,
                    WHITE,
                    &format!("[{}] {}  ·  {}", i + 1, s.host, s.detail),
                    (w - 148.).max(80.),
                );
                let join_r = [right - 92., top + 8., 80., 32.];
                p.pill(join_r, if hovered { LIME_HOVER } else { LIME });
                p.text_centered(join_r, 13.5, NIGHT, "Join", true);
            }
        }
        let bar_y = if issue.sessions.is_empty() {
            258.
        } else {
            228. + issue.sessions.len() as f32 * 58.
        };
        for (hit, rect, label, primary) in issue_action_rects(x, bar_y, w) {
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
                14.,
                if primary { NIGHT } else { WHITE },
                label,
                primary,
            );
        }
    }

    fn draw_invitation(&self, p: &mut Line<'_>, title: &str, hover: Option<Hit>) {
        let (x, w) = (self.left, self.width);
        let card = [x, 100., w.min(560.), 180.];
        p.card(card, CARD_BG, 20);
        p.round_outline(card, BORDER, 20);
        p.strong(x + 24., 124., 14., LIME, "MULTIPLAYER INVITATION", 300.);
        p.strong(x + 24., 152., 28., WHITE, title, card[2] - 48.);
        let join_r = [x + 24., 212., 180., 44.];
        p.pill(
            join_r,
            if hover == Some(Hit::Join) {
                LIME_HOVER
            } else {
                LIME
            },
        );
        p.text_centered(join_r, 15.5, NIGHT, "Join game  (J)", true);
        let cancel_r = [x + 218., 212., 140., 44.];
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
        let placeholder = "Invite link, world link, or room code";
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
        p.text_centered(sub_r, 15., NIGHT, "Join", true);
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

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::Result;

    #[test]
    fn settings_fit_and_actions_match_at_minimum_size() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut lib = Library::new(dir.path().join("library"), true)?;
        crate::action(&mut lib, Hit::Account)?;
        for _ in 0..7 {
            crate::action(&mut lib, Hit::Create)?;
        }
        crate::action(&mut lib, Hit::ProfilePage(1))?;
        let font = Font::from_bytes(crate::font()?, Default::default()).unwrap();
        for hit in [
            Hit::Tab(SettingsTab::Profiles),
            Hit::Tab(SettingsTab::Games),
            Hit::Tab(SettingsTab::Voice),
            Hit::Tab(SettingsTab::System),
            Hit::Tab(SettingsTab::Privacy),
        ] {
            crate::action(&mut lib, hit)?;
            for size in [(680, 460), (940, 560), (1440, 900)] {
                let layout = Layout::new(size, &lib);
                if hit == Hit::Tab(SettingsTab::Games) {
                    let [x, y, w, _] = layout.hit_rect(Hit::SensitivityTrack).unwrap();
                    assert_eq!(
                        layout.hit(x + 1., y + 10., &lib),
                        Some(Hit::SetSensitivity(2))
                    );
                    assert_eq!(
                        layout.hit(x + w - 1., y + 10., &lib),
                        Some(Hit::SetSensitivity(60))
                    );
                }
                for (i, &(target, [x, y, w, h])) in layout.hits.iter().enumerate() {
                    assert!(
                        x >= 0. && y >= 0. && x + w <= layout.win_w && y + h <= layout.win_h - 48.,
                        "{target:?}"
                    );
                    assert_eq!(layout.hit_at(x + w / 2., y + h / 2.), Some(target));
                    for &(other, [a, b, c, d]) in &layout.hits[..i] {
                        assert!(
                            x >= a + c || y >= b + d || x + w <= a || y + h <= b,
                            "{target:?} overlaps {other:?}"
                        );
                    }
                }
                let frame = layout.frame(
                    &lib,
                    &font,
                    &MenuState {
                        mini: None,
                        loading: None,
                        mic_test: Default::default(),
                        covers: &HashMap::new(),
                        avatars: &HashMap::new(),
                        hover: None,
                        fullscreen: false,
                    },
                );
                assert!(
                    frame
                        .hud
                        .iter()
                        .any(|cmd| matches!(cmd,Hud::Text{text,..} if text=="Done"))
                );
            }
        }
        crate::action(&mut lib, Hit::Tab(SettingsTab::Profiles))?;
        crate::action(&mut lib, Hit::SelectProfile(4))?;
        assert_eq!(
            lib.settings.prefs.selected.as_ref(),
            Some(&lib.settings.prefs.profiles[4].npub)
        );
        crate::action(&mut lib, Hit::Players)?;
        crate::action(&mut lib, Hit::Fps)?;
        crate::action(&mut lib, Hit::SensitivityUp)?;
        crate::action(&mut lib, Hit::ResetSensitivity)?;
        assert!(!lib.settings.prefs.show_players && lib.settings.prefs.show_fps);
        assert_eq!(lib.settings.prefs.mouse_sensitivity, 1.);
        Ok(())
    }

    #[test]
    fn graphics_progress_keeps_navigation_and_cancel_without_underlying_play_targets() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let lib = Library::new(dir.path().join("library"), true)?;
        let font = Font::from_bytes(crate::font()?, Default::default()).unwrap();
        for width in [680, 900, 940, 1024, 1440] {
            for fullscreen in [false, true] {
                let layout = Layout::with_state((width, 460), &lib, true, false, fullscreen);
                assert!(
                    layout.top_bar.capsule[0] + layout.top_bar.capsule[2] <= layout.top_bar.search[0],
                    "width={width} fullscreen={fullscreen}"
                );
                assert!(layout.hit_rect(Hit::Fullscreen).is_some());
                assert!(layout.hit_rect(Hit::Play(0)).is_none());
                assert!(layout.hit_rect(Hit::CancelLoad).is_some());
                let loading = LoadingView {
                    title: "Starting Star Catch…".into(),
                    stage: "Preparing graphics…".into(),
                    fraction: Some(0.625),
                    detail: String::new(),
                    elapsed_secs: 2.,
                };
                let frame = layout.frame(
                    &lib,
                    &font,
                    &MenuState {
                        mini: None,
                        loading: Some(&loading),
                        mic_test: Default::default(),
                        covers: &HashMap::new(),
                        avatars: &HashMap::new(),
                        hover: None,
                        fullscreen,
                    },
                );
                for label in [
                    "Preparing graphics…",
                    "Starting Star Catch…",
                    "63%",
                    "Cancel",
                    "Store",
                    "Library",
                ] {
                    assert!(
                        frame
                            .hud
                            .iter()
                            .any(|cmd| matches!(cmd,Hud::Text{text,..} if text==label)),
                        "missing {label}"
                    );
                }
                if fullscreen {
                    assert!(
                        frame
                            .hud
                            .iter()
                            .any(|cmd| matches!(cmd,Hud::Text{text,..} if text=="Windowed")),
                        "missing Windowed button when fullscreen"
                    );
                }
            }
        }
        Ok(())
    }

    #[test]
    fn open_sessions_render_host_avatars_and_issue_buttons_fit_minimum_width() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut lib = Library::new(dir.path().join("library"), true)?;
        let font = Font::from_bytes(crate::font()?, Default::default()).unwrap();
        let host_pk = "cd".repeat(32);
        let avatar_tex = iris_games::renderer::PLAYER_FACE_BASE + 2;
        let mut avatars = HashMap::new();
        avatars.insert(host_pk.clone(), avatar_tex);

        lib.view = ViewKind::Activity("session".into());
        lib.activity.push(crate::library::ActivityItem {
            kind: "session".into(),
            title: "Star Catch".into(),
            detail: "Open · 1/4 players".into(),
            url: Some("https://games.iris.to/npub1a/star-catch/play#join=abc".into()),
            expires: now_unix_sec() + 120,
            host: Some("Sirius".into()),
            host_pubkey: Some(host_pk.clone()),
            host_avatar: None,
            host_badge: Some("Following".into()),
            access: Some("Open".into()),
            players: Some(1),
            max_players: Some(4),
        });
        let layout = Layout::new((1024, 680), &lib);
        let frame = layout.frame(
            &lib,
            &font,
            &MenuState {
                mini: None,
                loading: None,
                mic_test: Default::default(),
                covers: &HashMap::new(),
                avatars: &avatars,
                hover: None,
                fullscreen: false,
            },
        );
        assert!(
            frame
                .hud
                .iter()
                .any(|cmd| matches!(cmd, Hud::Sprite { texture, .. } if *texture == avatar_tex)),
            "Open sessions tab must draw host avatar texture"
        );
        assert!(
            frame
                .hud
                .iter()
                .any(|cmd| matches!(cmd, Hud::Text { text, .. } if text == "Join")),
            "Open sessions tab must show Join CTA"
        );

        // Session issue buttons must fit cleanly without overflow or overlap at 680x460.
        lib.report_session_issue(
            "a".repeat(64),
            "Star Catch".into(),
            "https://games.iris.to/npub1a/star-catch".into(),
            "#join=old".into(),
            "Host disconnected".into(),
        );
        if let Some(issue) = lib.issue.as_mut() {
            issue.loading = false;
            issue.sessions.push(crate::library::OpenSession {
                host: "Sirius".into(),
                host_pubkey: Some(host_pk),
                host_badge: Some("Following".into()),
                host_avatar: None,
                detail: "Open · 1/4 players".into(),
                token: "#join=next".into(),
            });
        }
        let narrow = Layout::new((680, 460), &lib);
        for (i, &(target, [x, y, w, h])) in narrow.hits.iter().enumerate() {
            assert!(
                x >= 0. && y >= 0. && x + w <= narrow.win_w && y + h <= narrow.win_h,
                "{target:?} out of bounds at 680x460: [{x}, {y}, {w}, {h}]"
            );
            for &(other, [a, b, c, d]) in &narrow.hits[..i] {
                assert!(
                    x >= a + c || y >= b + d || x + w <= a || y + h <= b,
                    "{target:?} overlaps {other:?}"
                );
            }
        }
        let issue_frame = narrow.frame(
            &lib,
            &font,
            &MenuState {
                mini: None,
                loading: None,
                mic_test: Default::default(),
                covers: &HashMap::new(),
                avatars: &avatars,
                hover: None,
                fullscreen: false,
            },
        );
        assert!(
            issue_frame
                .hud
                .iter()
                .any(|cmd| matches!(cmd, Hud::Sprite { texture, .. } if *texture == avatar_tex)),
            "Session issue Open sessions must draw host avatar texture"
        );
        Ok(())
    }
}
