use crate::{icons::Icon, library::Library, menu::Line, privacy};
use fontdue::Font;
use iris_games::frame::Frame;
use sdl3::{
    event::Event,
    gamepad::Button,
    keyboard::{Mod, Scancode as Key},
    mouse::MouseButton,
};

const INK: u32 = 0xff1a0c0b;
const PANEL: u32 = 0xff2b1918;
const WHITE: u32 = 0xfffafafa;
const DIM: u32 = 0xffd0bcb8;
const LIME: u32 = 0xff78ffd5;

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

fn privacy_button(width: f32) -> [f32; 4] {
    [width - 300., 24., 154., 36.]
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
            .position(|row| Some(&row.key) == sender.as_ref())
        {
            self.select(lib, i);
        }
    }

    fn select(&mut self, lib: &mut Library, i: usize) {
        if let Some(row) = lib.settings.friends.threads.get(i) {
            self.selected = Some(row.key.clone());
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
        if self.privacy {
            if matches!(
                e,
                Event::KeyDown {
                    scancode: Some(Key::Escape),
                    ..
                } | Event::GamepadButtonDown {
                    button: Button::East,
                    ..
                }
            ) {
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
            ) && !click.is_some_and(|(x, y)| y < 82. && x > width as f32 - 130.)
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
            .position(|t| Some(&t.key) == self.selected.as_ref());
        let visible = (height as usize).saturating_sub(164) / 49;
        let mut submit = false;
        let mut reject = false;
        let mut change = 0;
        match e {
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
                if *y < 82. && *x > width as f32 - 130. {
                    self.close();
                    lib.settings.friends.focus(None);
                    return;
                }
                if (30.0..248.).contains(x) && *y >= 100. {
                    let i = ((*y - 100.) / 49.) as usize;
                    if i < visible {
                        self.select(lib, i + self.offset);
                    }
                    return;
                }
                if *x >= 274. && *y >= height as f32 - 95. && *y < height as f32 - 49. {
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
        let Some(row) = pos.and_then(|i| lib.settings.friends.threads.get(i)) else {
            return;
        };
        let key = row.key.clone();
        let result = if row.request && (submit || reject) {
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
        players: &[iris_games::net::roster::PlayerRow],
    ) -> Frame {
        let portrait = |p: &mut Line<'_>, key: &str, x, y, side| {
            if let Some((index, player)) = players
                .iter()
                .enumerate()
                .find(|(_, player)| player.pubkey.as_deref() == Some(key))
            {
                p.portrait(index, player, x, y, side);
            } else {
                p.placeholder(x, y, side);
            }
        };
        let (w, h) = (width as f32, height as f32);
        let mut p = Line {
            font,
            hud: Vec::new(),
        };
        let friends = &lib.settings.friends;
        p.rect([0., 0., w, h], 0xf21a0c0b);
        p.strong(32., 27., 23., WHITE, "Friends & messages", w - 344.);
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
        p.text(w - 118., 35., 15., LIME, "Done   Esc", 110.);
        if self.privacy {
            let [x, _, width, _] = privacy_rect(w, 0);
            p.strong(x, 86., 18., WHITE, "Privacy", width);
            for (i, &(label, command)) in privacy::ROWS.iter().enumerate() {
                p.privacy_row(privacy_rect(w, i), label, command, lib, false);
            }
            let hint = if lib.settings.prefs.account().is_none() {
                "Sign in under Settings → Profiles to use private friends."
            } else {
                "Online status is encrypted and shared only with accepted friends. Invisible still shows who’s online."
            };
            p.text(x, 334., 14., DIM, hint, width);
            p.text(x, 366., 14., LIME, &self.error, width);
            return Frame {
                flags: 1,
                hud: p.hud,
                ..Default::default()
            };
        }
        let rows = &friends.threads;
        if !rows.is_empty() {
            p.card([28., 82., 222., h - 117.], PANEL, 14);
        }
        let start = self.offset.min(
            rows.len()
                .saturating_sub((height as usize).saturating_sub(164) / 49),
        );
        for (i, row) in rows
            .iter()
            .skip(start)
            .take((height as usize).saturating_sub(164) / 49)
            .enumerate()
        {
            let y = 100. + 49. * i as f32;
            let chosen = self.selected.as_deref() == Some(&row.key);
            if chosen {
                p.card([32., y, 214., 46.], 0xff493332, 10);
            }
            let detail = if row.request {
                "Message request"
            } else if row.unread > 0 {
                "New message"
            } else if row.online {
                "Online"
            } else {
                "Offline"
            };
            portrait(&mut p, &row.key, 40., y + 7., 32.);
            p.text(82., y + 4., 16., WHITE, &row.name, 156.);
            p.text(
                82.,
                y + 24.,
                13.,
                if row.request || !row.online {
                    DIM
                } else {
                    LIME
                },
                detail,
                156.,
            );
        }
        if let Some(row) = rows.iter().find(|r| Some(&r.key) == self.selected.as_ref()) {
            portrait(&mut p, &row.key, 274., 84., 30.);
            p.text(314., 87., 19., WHITE, &row.name, w - 358.);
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
            p.rect([274., h - 95., w - 431., 46.], PANEL);
            let draft = if row.request {
                "Decline"
            } else if self.draft.is_empty() {
                "Write a message"
            } else {
                &self.draft
            };
            p.text(286., h - 81., 15., WHITE, draft, w - 444.);
            p.rect([w - 147., h - 95., 113., 46.], LIME);
            p.text(
                w - 129.,
                h - 81.,
                15.,
                INK,
                if row.request { "Accept" } else { "Send" },
                95.,
            );
            p.text(274., h - 39., 14., DIM, &self.error, w - 306.);
        } else {
            let (title, detail) = if !friends.enabled() {
                (
                    "Sign in to chat",
                    "Sign in under Settings → Profiles to add friends and see who’s online.",
                )
            } else if !friends.online_mode() && rows.is_empty() {
                (
                    "You’re invisible",
                    "You can still see online friends. Switch to Online in Privacy settings to chat.",
                )
            } else if friends.online_mode() && !friends.connected {
                ("Connecting…", "Checking friends’ encrypted online status")
            } else if rows.is_empty() {
                (
                    "No friends yet",
                    "Accepted friends and friend requests appear here.",
                )
            } else {
                ("Choose a friend", "Use ↑ and ↓ to select a conversation.")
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
        Frame {
            flags: 1,
            hud: p.hud,
            ..Default::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::format_chat_clock;

    #[test]
    fn formats_valid_timestamps_as_hh_mm() {
        assert_eq!(format_chat_clock(0), None);
        let formatted = format_chat_clock(1_797_509_083_000).expect("valid clock time");
        assert_eq!(formatted.len(), 5);
        assert_eq!(formatted.as_bytes()[2], b':');
    }
}
