use crate::{icons::Icon, library::Library, menu::Line, privacy};
use fontdue::Font;
use iris_games::frame::Frame;
use sdl3::{
    event::Event,
    gamepad::Button,
    keyboard::{Mod, Scancode as Key},
    mouse::MouseButton,
};
use std::collections::HashMap;

const INK: u32 = 0xff1a0c0b;
const PANEL: u32 = 0xff2b1918;
const WHITE: u32 = 0xfffafafa;
const DIM: u32 = 0xffd0bcb8;
const LIME: u32 = 0xff78ffd5;
const LAN_PILL: u32 = 0x2878ffd5;

pub fn format_chat_clock(ms: u64) -> Option<String> {
    if ms == 0 {
        return None;
    }
    let ticks = i64::try_from(ms).ok()?.checked_mul(1_000_000)?;
    let mut dt = sdl3::sys::time::SDL_DateTime::default();
    // SAFETY: `dt` is a valid aligned `SDL_DateTime` pointer; `SDL_TimeToDateTime` is thread-safe.
    let ok = unsafe { sdl3::sys::time::SDL_TimeToDateTime(ticks, &mut dt, true) };
    if !ok {
        return None;
    }
    Some(format!("{:02}:{:02}", dt.hour, dt.minute))
}

#[derive(Default)]
pub struct Chat {
    opened: bool,
    privacy: bool,
    selected: Option<String>,
    draft: String,
    offset: usize,
    scroll: usize,
    error: String,
}

fn done_button(width: f32) -> [f32; 4] {
    [width - 134., 24., 106., 36.]
}
fn privacy_button(width: f32) -> [f32; 4] {
    [width - 300., 24., 154., 36.]
}
fn refresh_lan_button(width: f32) -> [f32; 4] {
    [width - 442., 24., 130., 36.]
}
fn header_friend_button(width: f32) -> [f32; 4] {
    [width - 166., 82., 138., 32.]
}
fn guest_profile_button(height: f32) -> [f32; 4] {
    [274., height - 95., 184., 46.]
}
fn privacy_rect(width: f32, i: usize) -> [f32; 4] {
    let w = (width - 64.).min(760.);
    [(width - w) / 2., 126. + i as f32 * 48., w, 40.]
}
fn inside([l, t, w, h]: [f32; 4], x: f32, y: f32) -> bool {
    x >= l && x < l + w && y >= t && y < t + h
}

impl Chat {
    pub fn focus(&self, lib: &mut Library) {
        lib.settings.friends.focus(self.selected.as_deref());
    }
    pub fn opened(&self) -> bool {
        self.opened
    }
    pub fn close(&mut self) {
        *self = Self::default();
    }
    pub fn open(&mut self) {
        self.opened = true;
    }

    pub fn conversation(&mut self, lib: &mut Library, sender: Option<String>) {
        self.open();
        if let Some(i) = lib
            .settings
            .friends
            .threads
            .iter()
            .position(|row| Some(row.key.as_str()) == sender.as_deref())
        {
            self.select(lib, i);
        }
    }

    fn select(&mut self, lib: &mut Library, i: usize) {
        let key = lib
            .settings
            .friends
            .threads
            .get(i)
            .map(|row| row.key.clone());
        if let Some(key) = key {
            self.selected = Some(key);
            lib.settings.friends.focus(self.selected.as_deref());
            self.scroll = 0;
            self.error.clear();
            self.draft.clear();
        }
    }

    pub fn event(
        &mut self,
        lib: &mut Library,
        e: &Event,
        (width, height): (u32, u32),
        video: &sdl3::VideoSubsystem,
    ) {
        let click = match *e {
            Event::MouseButtonDown {
                mouse_btn: MouseButton::Left,
                x,
                y,
                ..
            } => Some((x, y)),
            _ => None,
        };
        if click.is_some_and(|(x, y)| inside(privacy_button(width as f32), x, y))
            || matches!(
                e,
                Event::KeyDown {
                    scancode: Some(Key::F4),
                    repeat: false,
                    ..
                }
            )
        {
            self.privacy = !self.privacy;
            self.error.clear();
            return;
        }
        if !self.privacy
            && lib.settings.friends.lan_enabled()
            && (click.is_some_and(|(x, y)| inside(refresh_lan_button(width as f32), x, y))
                || matches!(
                    e,
                    Event::KeyDown {
                        scancode: Some(Key::F5),
                        repeat: false,
                        ..
                    }
                ))
        {
            lib.settings.friends.refresh_lan();
            return;
        }
        let nav_back = matches!(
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
        );
        if self.privacy {
            if nav_back
                || matches!(
                    e,
                    Event::KeyDown {
                        scancode: Some(Key::Escape),
                        ..
                    } | Event::GamepadButtonDown {
                        button: Button::East,
                        ..
                    }
                )
            {
                self.privacy = false;
                self.error.clear();
                return;
            }
            if let Some((x, y)) = click {
                for (i, &(_, command)) in privacy::ROWS.iter().enumerate() {
                    if inside(privacy_rect(width as f32, i), x, y) {
                        self.error = lib
                            .settings
                            .apply(command)
                            .err()
                            .map_or_else(String::new, |err| err.to_string());
                        return;
                    }
                }
            }
            if !matches!(
                e,
                Event::KeyDown {
                    scancode: Some(Key::F7),
                    ..
                }
            ) && !click.is_some_and(|(x, y)| inside(done_button(width as f32), x, y))
            {
                return;
            }
        }
        let rows = lib.settings.friends.threads.len();
        let pos = lib
            .settings
            .friends
            .threads
            .iter()
            .position(|row| Some(row.key.as_str()) == self.selected.as_deref());
        let signed_in = lib.settings.friends.signed_in();
        let selected_non_friend = pos
            .and_then(|i| lib.settings.friends.threads.get(i))
            .is_some_and(|row| !row.friend && !row.request);
        let visible = (height as usize).saturating_sub(164) / 49;
        let mut submit = false;
        let mut reject = false;
        let mut friend_toggle = false;
        let mut change = 0;
        match e {
            _ if nav_back => {
                self.close();
                lib.settings.friends.focus(None);
                return;
            }
            Event::KeyDown {
                scancode: Some(Key::Escape | Key::F7),
                repeat: false,
                ..
            }
            | Event::GamepadButtonDown {
                button: Button::East,
                ..
            } => {
                self.close();
                lib.settings.friends.focus(None);
                return;
            }
            Event::KeyDown {
                scancode: Some(Key::Up),
                ..
            }
            | Event::GamepadButtonDown {
                button: Button::DPadUp,
                ..
            } => change = -1,
            Event::KeyDown {
                scancode: Some(Key::Down),
                ..
            }
            | Event::GamepadButtonDown {
                button: Button::DPadDown,
                ..
            } => change = 1,
            Event::KeyDown {
                scancode: Some(Key::Return | Key::KpEnter),
                repeat: false,
                ..
            }
            | Event::GamepadButtonDown {
                button: Button::South,
                ..
            } => submit = true,
            Event::KeyDown {
                scancode: Some(Key::Backspace),
                ..
            } => {
                self.draft.pop();
            }
            Event::KeyDown {
                scancode: Some(Key::V),
                keymod,
                repeat: false,
                ..
            } if keymod.intersects(Mod::LCTRLMOD | Mod::RCTRLMOD) => {
                if let Ok(text) = video.clipboard().clipboard_text() {
                    self.type_text(&text);
                }
            }
            Event::TextInput { text, .. } => self.type_text(text),
            Event::MouseWheel { y, mouse_x, .. } => {
                if *mouse_x < 264. {
                    self.offset = self
                        .offset
                        .saturating_add_signed(-y.signum() as isize)
                        .min(rows.saturating_sub(visible));
                } else {
                    self.scroll = self
                        .scroll
                        .saturating_add_signed(y.signum() as isize)
                        .min(1000);
                }
            }
            Event::MouseButtonDown {
                mouse_btn: MouseButton::Left,
                x,
                y,
                ..
            } => {
                if inside(done_button(width as f32), *x, *y) {
                    self.close();
                    lib.settings.friends.focus(None);
                    return;
                }
                if (30.0..248.).contains(x) && *y >= 100. {
                    let i = ((*y - 100.) / 49.) as usize;
                    let start = self.offset.min(rows.saturating_sub(visible));
                    if i < visible {
                        self.select(lib, i + start);
                    }
                    return;
                }
                if selected_non_friend
                    && signed_in
                    && inside(header_friend_button(width as f32), *x, *y)
                {
                    friend_toggle = true;
                } else if !signed_in {
                    if inside(guest_profile_button(height as f32), *x, *y) {
                        submit = true;
                    }
                } else if *x >= 274. && *y >= height as f32 - 95. && *y < height as f32 - 49. {
                    submit = *x >= width as f32 - 147.;
                    reject = *x < 389.;
                }
            }
            _ => {}
        }
        if rows > 0 && (change != 0 || submit && pos.is_none()) {
            let i = pos.map_or(0, |p| p.saturating_add_signed(change).min(rows - 1));
            self.offset = self.offset.min(i).max((i + 1).saturating_sub(visible));
            self.select(lib, i);
            return;
        }
        let Some(pos) = pos else {
            return;
        };
        let Some((key, is_request, is_outgoing)) = lib
            .settings
            .friends
            .threads
            .get(pos)
            .map(|row| (row.key.clone(), row.request, row.outgoing))
        else {
            return;
        };
        let result = if friend_toggle {
            if is_outgoing {
                lib.settings.friends.cancel_request(&key)
            } else {
                lib.settings.friends.add_friend(&key)
            }
        } else if !signed_in {
            if !submit {
                return;
            }
            lib.settings.apply("create")
        } else if is_request && (submit || reject) {
            self.draft.clear();
            lib.settings.friends.decide(&key, submit)
        } else if submit && !self.draft.trim().is_empty() {
            lib.settings.friends.send(&key, &self.draft)
        } else {
            return;
        };
        match result {
            Ok(()) => {
                self.error.clear();
                self.draft.clear();
                self.scroll = 0;
            }
            Err(e) => self.error = e.to_string(),
        }
    }

    fn type_text(&mut self, text: &str) {
        if self.selected.is_none() {
            return;
        }
        let remaining = 500usize.saturating_sub(self.draft.chars().count());
        self.draft
            .extend(text.chars().filter(|c| !c.is_control()).take(remaining));
    }

    pub fn frame(
        &self,
        lib: &Library,
        (width, height): (u32, u32),
        font: &Font,
        avatars: &HashMap<String, u32>,
        names: &HashMap<String, String>,
    ) -> Frame {
        let portrait = |p: &mut Line<'_>, key: &str, x, y, side| {
            p.avatar(avatars.get(key).copied(), x, y, side, false);
        };
        let display_name = |key: &str, fallback: &str| -> String {
            names
                .get(key)
                .cloned()
                .unwrap_or_else(|| fallback.to_owned())
        };
        let (w, h) = (width as f32, height as f32);
        let mut p = Line {
            font,
            hud: Vec::new(),
        };
        let friends = &lib.settings.friends;
        p.rect([0., 0., w, h], 0xf21a0c0b);
        p.strong(
            32.,
            27.,
            23.,
            WHITE,
            "Friends & messages",
            (w - 480.).max(180.),
        );
        if !self.privacy && friends.lan_enabled() {
            let refresh = refresh_lan_button(w);
            p.pill(refresh, PANEL);
            p.text_centered(refresh, 14., LIME, "Scan LAN", true);
        }
        let button = privacy_button(w);
        p.pill(button, PANEL);
        p.text_centered(
            button,
            14.,
            LIME,
            if self.privacy {
                "Back to messages"
            } else {
                "Privacy settings"
            },
            true,
        );
        let done = done_button(w);
        p.pill(done, LIME);
        p.text_centered(done, 14., INK, "Done", true);
        if self.privacy {
            let [x, _, width, _] = privacy_rect(w, 0);
            p.strong(x, 86., 18., WHITE, "Privacy", width);
            for (i, &(label, command)) in privacy::ROWS.iter().enumerate() {
                p.privacy_row(privacy_rect(w, i), label, command, lib, false);
            }
            let hint_y = 126. + privacy::ROWS.len() as f32 * 48. + 16.;
            let hint = if lib.settings.prefs.account().is_none() {
                "Sign in under Settings → Profiles to use private friends and appear on your local network."
            } else {
                "Online status is encrypted and shared only with accepted friends. Visible on local network lets people on the same network find and message you directly."
            };
            p.wrap_text(x, hint_y, 14., 19., DIM, hint, width, 3);
            p.text(x, hint_y + 52., 14., LIME, &self.error, width);
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        let rows = &friends.threads;
        // A public session says nothing about direct message reachability.
        let now = crate::library::now_unix_sec();
        let hosting = |row: &iris_games::friends::Thread| {
            row.friend && !row.online && lib.is_session_host(&row.key, now)
        };
        if !rows.is_empty() {
            p.card([28., 82., 222., h - 117.], PANEL, 14);
        }
        let visible = (height as usize).saturating_sub(164) / 49;
        let start = self.offset.min(rows.len().saturating_sub(visible));
        for (i, row) in rows.iter().skip(start).take(visible).enumerate() {
            let y = 100. + 49. * i as f32;
            let chosen = self.selected.as_deref() == Some(row.key.as_str());
            if chosen {
                p.card([32., y, 214., 46.], 0xff493332, 10);
            }
            let host = hosting(row);
            let detail = if row.request {
                "Friend request".into()
            } else if row.unread > 0 {
                "New message".into()
            } else if !row.friend {
                if row.outgoing {
                    "Request sent".into()
                } else if row.online && row.lan {
                    "On your network".into()
                } else {
                    "Offline".into()
                }
            } else if row.online {
                if row.status.is_empty() {
                    "Online".into()
                } else {
                    row.status.clone()
                }
            } else if host {
                "Hosting a game".into()
            } else {
                "Offline".into()
            };
            let accent = !row.request && (row.online || host) && !(!row.friend && row.outgoing);
            let label = display_name(&row.key, &row.name);
            portrait(&mut p, &row.key, 40., y + 7., 32.);
            let name_w = if row.lan { 114. } else { 156. };
            p.text(82., y + 4., 16., WHITE, &label, name_w);
            if row.lan {
                let badge = [202., y + 5., 38., 18.];
                p.pill(badge, LAN_PILL);
                p.text_centered(badge, 11., LIME, "LAN", true);
            }
            p.text(
                82.,
                y + 24.,
                13.,
                if accent { LIME } else { DIM },
                &detail,
                156.,
            );
        }
        let selected_row = rows
            .iter()
            .find(|r| Some(r.key.as_str()) == self.selected.as_deref());
        match selected_row {
            Some(row) => {
                let title = display_name(&row.key, &row.name);
                let show_friend_button = !row.friend && !row.request && friends.signed_in();
                portrait(&mut p, &row.key, 274., 84., 30.);
                let lan_extra = if row.lan { 46. } else { 0. };
                p.text(
                    314.,
                    87.,
                    19.,
                    WHITE,
                    &title,
                    if show_friend_button {
                        (w - 606. - lan_extra).max(120.)
                    } else {
                        (w - 470. - lan_extra).max(140.)
                    },
                );
                let host = hosting(row);
                let status = if row.request {
                    "Friend request".into()
                } else if !row.friend && row.online && row.lan {
                    "On your network".into()
                } else if row.online {
                    if row.status.is_empty() {
                        "Online".into()
                    } else {
                        row.status.clone()
                    }
                } else if host {
                    "Hosting a game".into()
                } else {
                    "Offline".into()
                };
                if show_friend_button {
                    let status_x = w - 284. - lan_extra;
                    p.text(
                        status_x,
                        91.,
                        13.,
                        if row.online || host { LIME } else { DIM },
                        &status,
                        110.,
                    );
                    if row.lan {
                        let badge = [w - 214., 89., 38., 18.];
                        p.pill(badge, LAN_PILL);
                        p.text_centered(badge, 11., LIME, "LAN", true);
                    }
                    let btn = header_friend_button(w);
                    p.pill(btn, if row.outgoing { PANEL } else { LIME });
                    p.text_centered(
                        btn,
                        13.,
                        if row.outgoing { WHITE } else { INK },
                        if row.outgoing {
                            "Cancel request"
                        } else {
                            "Add friend"
                        },
                        true,
                    );
                } else {
                    let status_x = w - 150. - lan_extra;
                    p.text(
                        status_x,
                        91.,
                        13.,
                        if row.online || host { LIME } else { DIM },
                        &status,
                        124.,
                    );
                    if row.lan {
                        let badge = [w - 66., 89., 38., 18.];
                        p.pill(badge, LAN_PILL);
                        p.text_centered(badge, 11., LIME, "LAN", true);
                    }
                }
                if row.messages.is_empty() && !row.friend && !row.request {
                    let hint = if friends.signed_in() {
                        "Message directly on your local network, or click Add friend to stay connected anywhere."
                    } else {
                        "Sign in to chat directly with people on your local network."
                    };
                    p.wrap_text(274., 134., 14., 20., DIM, hint, w - 306., 3);
                }
                let mut lines = Vec::new();
                for msg in row.messages.iter().rev() {
                    let clock = format_chat_clock(msg.created_at)
                        .map(|t| format!("{t}  ·  "))
                        .unwrap_or_default();
                    let prefix = if msg.mine {
                        if msg.failed {
                            format!("{clock}You (unconfirmed)  ·  ")
                        } else if msg.delivered {
                            format!("{clock}You  ·  ")
                        } else {
                            format!("{clock}You (sending…)  ·  ")
                        }
                    } else {
                        format!("{clock}Them  ·  ")
                    };
                    let mut wrapped = Vec::new();
                    let mut used = prefix
                        .chars()
                        .map(|c| font.metrics(c, 16.).advance_width)
                        .sum::<f32>();
                    let mut line = prefix;
                    for c in msg.text.chars() {
                        let advance = font.metrics(c, 16.).advance_width;
                        if used + advance > w - 315. {
                            wrapped.push(std::mem::take(&mut line));
                            used = 0.;
                        }
                        used += advance;
                        line.push(c);
                    }
                    wrapped.push(line);
                    lines.extend(wrapped.into_iter().rev().map(|s| (s, msg.mine)));
                }
                let count = ((h - 250.) / 24.) as usize;
                for (i, (line, mine)) in lines
                    .iter()
                    .skip(self.scroll.min(lines.len().saturating_sub(count)))
                    .take(count)
                    .enumerate()
                {
                    p.text(
                        274.,
                        h - 132. - 24. * i as f32,
                        16.,
                        if *mine { LIME } else { WHITE },
                        line,
                        w - 304.,
                    );
                }
                let input_rect = [274., h - 95., w - 431., 46.];
                let action_rect = [w - 147., h - 95., 113., 46.];
                if !friends.signed_in() {
                    let btn = guest_profile_button(h);
                    p.pill(btn, LIME);
                    p.text_centered(btn, 15., INK, "Create profile", true);
                } else if row.request {
                    let decline_rect = [274., h - 95., 115., 46.];
                    p.pill(decline_rect, PANEL);
                    p.text_centered(decline_rect, 15., 0xff9386ff, "Decline", true);
                    p.pill(action_rect, LIME);
                    p.text_centered(action_rect, 15., INK, "Accept", true);
                } else {
                    p.pill(input_rect, PANEL);
                    let draft = if !self.draft.is_empty() {
                        &self.draft
                    } else if !friends.online_mode() {
                        "Switch to Online to send"
                    } else if !row.friend && !friends.lan_visible() {
                        "Turn on Visible on local network to message"
                    } else if host {
                        "Direct chat unavailable"
                    } else if !row.online {
                        "Offline"
                    } else {
                        "Write a message"
                    };
                    p.text(
                        290.,
                        p.text_top(h - 72., 15.),
                        15.,
                        if self.draft.is_empty() { DIM } else { WHITE },
                        draft,
                        w - 462.,
                    );
                    p.pill(action_rect, LIME);
                    p.text_centered(action_rect, 15., INK, "Send", true);
                }
                p.text(274., h - 39., 14., DIM, &self.error, w - 306.);
            }
            None => {
                let (title, detail) = if !friends.enabled() {
                    if friends.lan_enabled() {
                        (
                            "Sign in to chat",
                            "People on your local network appear here. Sign in under Settings → Profiles to chat and add friends.",
                        )
                    } else {
                        (
                            "Sign in to chat",
                            "Sign in under Settings → Profiles to add friends and see who’s online.",
                        )
                    }
                } else if !friends.online_mode() && rows.is_empty() {
                    (
                        "You’re invisible",
                        "You can still see online friends and nearby players. Switch to Online in Privacy settings to chat.",
                    )
                } else if friends.online_mode() && !friends.connected {
                    ("Connecting…", "Checking friends’ online status")
                } else if rows.is_empty() {
                    (
                        "No friends nearby yet",
                        "Accepted friends, requests, and people on your local network appear here.",
                    )
                } else {
                    (
                        "Choose a player",
                        "Use ↑ and ↓ to select a friend or someone on your local network.",
                    )
                };
                let left = if rows.is_empty() { 28. } else { 270. };
                let width = w - left - 28.;
                let mid = h / 2.;
                p.center_icon([left, mid - 62., width, 46.], 40., Icon::Chat, LIME);
                p.text_centered([left, mid, width, 30.], 20., WHITE, title, true);
                let detail = friends.error.as_deref().unwrap_or(detail);
                if p.measure(14., detail) < width - 10. {
                    p.text_centered([left, mid + 38., width, 24.], 14., DIM, detail, false);
                } else {
                    p.wrap_text(left, mid + 38., 14., 19., DIM, detail, width, 3);
                }
            }
        }
        Frame {
            flags: 1,
            hud: p.hud,
            ..Default::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Chat, format_chat_clock};
    use crate::library::Library;
    use fontdue::Font;
    use iris_games::{frame::Hud, friends::Thread, renderer::PLAYER_FACE_BASE};
    use std::collections::HashMap;

    #[test]
    fn formats_valid_timestamps_as_hh_mm() {
        assert_eq!(format_chat_clock(0), None);
        let formatted = format_chat_clock(1_797_509_083_000).expect("valid clock time");
        assert_eq!(formatted.len(), 5);
        assert_eq!(formatted.as_bytes()[2], b':');
    }

    #[test]
    fn renders_friend_and_lan_avatars_and_resolved_names_outside_game() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let mut lib = Library::new(dir.path().join("library"), true)?;
        let peer_key = "ab".repeat(32);
        let mut row = Thread::default();
        row.key = peer_key.clone();
        row.name = "Fallback Name".into();
        row.friend = true;
        row.online = true;
        row.lan = true;
        row.unread = 1;
        lib.settings.friends.threads.push(row);
        let mut chat = Chat::default();
        chat.open();
        chat.selected = Some(peer_key.clone());

        let mut avatars = HashMap::new();
        avatars.insert(peer_key.clone(), PLAYER_FACE_BASE + 3);
        let mut names = HashMap::new();
        names.insert(peer_key.clone(), "Alice".into());

        let font = Font::from_bytes(crate::font()?, Default::default()).unwrap();
        let frame = chat.frame(&lib, (1024, 680), &font, &avatars, &names);
        let avatar_sprites = frame
            .hud
            .iter()
            .filter(|cmd| {
                matches!(cmd, Hud::Sprite { texture, .. } if *texture == PLAYER_FACE_BASE + 3)
            })
            .count();
        assert_eq!(
            avatar_sprites, 2,
            "expected avatar in both sidebar row and selected detail header"
        );
        let lan_badges = frame
            .hud
            .iter()
            .filter(|cmd| matches!(cmd, Hud::Text { text, .. } if text == "LAN"))
            .count();
        assert_eq!(
            lan_badges, 2,
            "expected LAN badge in both Friends sidebar row (even with unread) and detail header"
        );
        assert!(
            frame
                .hud
                .iter()
                .any(|cmd| matches!(cmd, Hud::Text { text, .. } if text == "Alice"))
        );
        assert!(
            frame
                .hud
                .iter()
                .any(|cmd| matches!(cmd, Hud::Text { text, .. } if text == "Done"))
        );
        assert!(
            frame
                .hud
                .iter()
                .any(|cmd| matches!(cmd, Hud::Text { text, .. } if text == "Create profile"))
        );
        Ok(())
    }
}
