//! A small, non-activating SDL window. No global input monitoring, game
//! pixels, remote names, chat content or credentials leave the main window.
use crate::{Game, overlay};
use anyhow::Result;
use fontdue::Font;
use sdl3::{
    event::{Event, WindowEvent},
    mouse::MouseButton,
    pixels::PixelFormat,
    surface::Surface,
    video::{Window, WindowFlags},
};
use std::time::{Duration, Instant};

const W: u32 = 320;
const H: u32 = 72;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Action {
    OpenChat,
    Multiplayer,
    ReturnToGame,
    Unpin,
}

#[derive(PartialEq, Eq)]
struct Notice {
    action: Action,
    heading: String,
    detail: String,
    pinned: bool,
}

#[derive(Default)]
pub struct Panel {
    window: Option<Window>,
    shown: Option<Notice>,
    temporary: Option<(Notice, Instant)>,
    last_message: Option<Instant>,
    dirty: bool,
    unavailable: bool,
}

impl Panel {
    pub fn message(&mut self, now: Instant) -> bool {
        if self
            .last_message
            .is_some_and(|t| now.duration_since(t) < Duration::from_secs(5))
        {
            return false;
        }
        self.last_message = Some(now);
        self.temporary = Some((
            Notice {
                action: Action::OpenChat,
                heading: "New message".into(),
                detail: "Iris Games   ·   Open messages".into(),
                pinned: false,
            },
            now + Duration::from_secs(5),
        ));
        true
    }
    pub fn join(&mut self, n: usize) {
        if self
            .temporary
            .as_ref()
            .is_some_and(|(n, _)| n.action == Action::OpenChat)
        {
            return;
        }
        self.temporary = Some((
            Notice {
                action: Action::Multiplayer,
                heading: "A player joined".into(),
                detail: format!("Iris Games   ·   {n} players"),
                pinned: false,
            },
            Instant::now() + Duration::from_secs(3),
        ));
    }
    pub fn pending(&self) -> bool {
        self.temporary.is_some()
    }

    pub fn event(&mut self, e: &Event) -> Option<Action> {
        if e.get_window_id() != Some(self.window.as_ref()?.id()) {
            return None;
        }
        let data = self.shown.as_ref()?;
        let action = match *e {
            Event::MouseButtonDown {
                mouse_btn: MouseButton::Left,
                x,
                ..
            } if x < W as f32 - 44. => Some(data.action),
            Event::MouseButtonDown {
                mouse_btn: MouseButton::Left,
                ..
            }
            | Event::Window {
                win_event: WindowEvent::CloseRequested,
                ..
            } => data.pinned.then_some(Action::Unpin),
            Event::Window {
                win_event: WindowEvent::Exposed,
                ..
            } => {
                self.dirty = true;
                return None;
            }
            _ => return None,
        };
        self.temporary = None;
        self.shown = None;
        self.window = None;
        action
    }

    pub fn sync(
        &mut self,
        main: &Window,
        events: &sdl3::EventPump,
        font: &Font,
        game: Option<&Game>,
        focused: bool,
    ) {
        if self.unavailable {
            self.temporary = None;
            return;
        }
        if focused
            || self.temporary.as_ref().is_some_and(|(notice, until)| {
                Instant::now() >= *until || (notice.action == Action::Multiplayer && game.is_none())
            })
        {
            self.temporary = None;
        }
        let pinned = if !focused && self.temporary.is_none() {
            game.filter(|g| g.ui.pinned).and_then(|g| {
                g.player.status().map(|s| Notice {
                    action: Action::ReturnToGame,
                    heading: g.title.clone(),
                    detail: overlay::label(&s),
                    pinned: true,
                })
            })
        } else {
            None
        };
        let Some(data) = self.temporary.as_ref().map(|(n, _)| n).or(pinned.as_ref()) else {
            self.window = None;
            self.shown = None;
            return;
        };
        if !self.dirty && self.shown.as_ref() == Some(data) {
            return;
        }
        let result = (|| -> Result<()> {
            if self.window.is_none() {
                let area = main.get_display()?.get_usable_bounds()?;
                let mut builder = main.subsystem().window("Iris Games", W, H);
                builder.set_flags(
                    WindowFlags::BORDERLESS
                        | WindowFlags::HIDDEN
                        | WindowFlags::ALWAYS_ON_TOP
                        | WindowFlags::UTILITY
                        | WindowFlags::NOT_FOCUSABLE,
                );
                builder.position(area.right() - W as i32 - 18, area.bottom() - H as i32 - 18);
                self.window = Some(builder.build()?);
            }
            if let Some(window) = self.window.as_mut() {
                let mut surface = window.surface(events)?;
                let mut pixels = [27, 26, 46, 255].repeat((W * H) as usize);
                for y in 14..H - 14 {
                    for x in 0..4 {
                        let i = ((y * W + x) * 4) as usize;
                        pixels[i..i + 3].copy_from_slice(&[213, 255, 120]);
                    }
                }
                let mut draw = |text: &str,
                                mut x: i32,
                                baseline: i32,
                                size: f32,
                                limit: i32,
                                color: [u8; 3]| {
                    for ch in text.chars().filter(|ch| !ch.is_control()) {
                        let (m, alpha) = font.rasterize(ch, size);
                        if x + m.width as i32 > limit {
                            break;
                        }
                        for (i, &a) in alpha.iter().enumerate() {
                            let xx = x + m.xmin + (i % m.width) as i32;
                            let yy = baseline - m.ymin - m.height as i32 + (i / m.width) as i32;
                            if !(0..W as i32).contains(&xx) || !(0..H as i32).contains(&yy) {
                                continue;
                            }
                            let k = (yy as usize * W as usize + xx as usize) * 4;
                            for c in 0..3 {
                                pixels[k + c] = ((u32::from(a) * u32::from(color[c])
                                    + u32::from(255 - a) * u32::from(pixels[k + c]))
                                    / 255) as u8;
                            }
                        }
                        x += m.advance_width.round() as i32;
                    }
                };
                draw(&data.heading, 19, 30, 17., 272, [250, 250, 255]);
                draw(&data.detail, 19, 52, 14., 272, [194, 198, 216]);
                draw("×", 289, 42, 21., 317, [194, 198, 216]);
                Surface::from_data(&mut pixels, W, H, W * 4, PixelFormat::RGBA32)?.blit(
                    None,
                    &mut surface,
                    None,
                )?;
                surface.update_window()?;
                if self.shown.is_none() {
                    window.show();
                }
            }
            Ok(())
        })();
        if result.is_err() {
            // Compositors may refuse an auxiliary window. Keep the game alive.
            self.window = None;
            self.unavailable = true;
        } else {
            self.shown = Some(Notice {
                action: data.action,
                heading: data.heading.clone(),
                detail: data.detail.clone(),
                pinned: data.pinned,
            });
            self.dirty = false;
        }
    }
}
