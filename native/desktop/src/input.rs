//! Translate desktop events to the shared 128-byte wasm-v1 input record.
use sdl3::{
    event::Event,
    gamepad::{Axis, Button, Gamepad},
    keyboard::{Mod, Scancode as Key},
    mouse::MouseButton,
    sys::touch::SDL_TOUCH_MOUSEID,
};

const KEYS: &[Key] = {
    use Key::*;
    &[
        W,
        A,
        S,
        D,
        Space,
        LShift,
        LCtrl,
        E,
        Q,
        F,
        R,
        C,
        G,
        B,
        I,
        Tab,
        Up,
        Down,
        Left,
        Right,
        Return,
        Escape,
        _1,
        _2,
        _3,
        _4,
        _5,
        _6,
        _7,
        _8,
        _9,
        _0,
        X,
        Z,
        V,
        H,
        M,
        N,
        K,
        L,
        O,
        U,
        Y,
        LeftBracket,
        RightBracket,
        Minus,
        Equals,
        Backspace,
        J,
        P,
        T,
        Slash,
        Period,
        Comma,
        Grave,
        CapsLock,
    ]
};

fn bit(key: Key) -> u64 {
    let code = match key {
        Key::RShift => Key::LShift,
        Key::RCtrl => Key::LCtrl,
        Key::KpEnter => Key::Return,
        k => k,
    };
    KEYS.iter().position(|k| *k == code).map_or(0, |i| 1 << i)
}

fn deadzone_axis(raw: i16) -> f32 {
    let v = (f32::from(raw) / 32768.).clamp(-1., 1.);
    let mag = v.abs();
    if mag <= 0.18 {
        0.
    } else {
        ((mag - 0.18) / 0.82).copysign(v)
    }
}

fn left_stick_move(raw_x: i16, raw_y: i16) -> [f32; 2] {
    let mut lx = deadzone_axis(raw_x);
    // SDL Axis::LeftY is -32768 up / +32767 down; wasm-v1 touch_move_y is +1 up / -1 down.
    let mut ly = -deadzone_axis(raw_y);
    if ly == 0. {
        ly = 0.;
    }
    let sq = lx * lx + ly * ly;
    if sq > 1. {
        let inv = sq.sqrt().recip();
        lx *= inv;
        ly *= inv;
    }
    [lx, ly]
}

fn button(b: MouseButton) -> u32 {
    match b {
        MouseButton::Left => 1,
        MouseButton::Right => 2,
        MouseButton::Middle => 4,
        _ => 0,
    }
}

const MOD_LSHIFT: u8 = 1 << 0;
const MOD_RSHIFT: u8 = 1 << 1;
const MOD_LCTRL: u8 = 1 << 2;
const MOD_RCTRL: u8 = 1 << 3;

fn mod_key_bit(key: Key) -> u8 {
    match key {
        Key::LShift => MOD_LSHIFT,
        Key::RShift => MOD_RSHIFT,
        Key::LCtrl => MOD_LCTRL,
        Key::RCtrl => MOD_RCTRL,
        _ => 0,
    }
}

fn mod_pair_mask(bit: u8) -> u8 {
    if bit & (MOD_LSHIFT | MOD_RSHIFT) != 0 {
        MOD_LSHIFT | MOD_RSHIFT
    } else if bit & (MOD_LCTRL | MOD_RCTRL) != 0 {
        MOD_LCTRL | MOD_RCTRL
    } else {
        0
    }
}

#[derive(Default)]
pub struct Input {
    held: u64,
    pressed: u64,
    mod_keys: u8,
    buttons: u32,
    pad_keys: u64,
    pad_buttons: u32,
    block_pad: bool,
    blocked_keys: u64,
    blocked_buttons: u32,
    cursor: [f32; 2],
    delta: [f32; 2],
    wheel: f32,
    touch: bool,
    text_buf: Vec<u8>,
    text_flags: u8,
}

impl Input {
    pub fn suppress_pad_until_release(&mut self) {
        self.block_pad = true;
    }

    pub fn push_text(&mut self, text: &str) {
        const MAX_QUEUE: usize = 512;
        let bytes = text.as_bytes();
        let avail = MAX_QUEUE.saturating_sub(self.text_buf.len());
        if avail == 0 || bytes.is_empty() {
            return;
        }
        let mut take = bytes.len().min(avail);
        while take > 0 && !text.is_char_boundary(take) {
            take -= 1;
        }
        self.text_buf.extend_from_slice(&bytes[..take]);
    }

    fn sync_modifiers(&mut self, keymod: Mod, down: bool) {
        for (mods, scancodes, key) in [
            (
                Mod::LSHIFTMOD | Mod::RSHIFTMOD,
                MOD_LSHIFT | MOD_RSHIFT,
                Key::LShift,
            ),
            (
                Mod::LCTRLMOD | Mod::RCTRLMOD,
                MOD_LCTRL | MOD_RCTRL,
                Key::LCtrl,
            ),
        ] {
            let mask = bit(key);
            if keymod.intersects(mods) {
                if down && (self.held & mask) == 0 {
                    self.pressed |= mask;
                }
                self.held |= mask;
            } else if (self.mod_keys & scancodes) == 0 {
                self.held &= !mask;
            }
        }
    }

    /// Reconcile held Shift/Ctrl with SDL's live scancode and modifier state so
    /// focus, overlay, pointer-capture, or Wayland modifier-order quirks cannot
    /// drop a physically held modifier or leave a released one stuck.
    pub fn sync_live_modifiers(
        &mut self,
        lshift: bool,
        rshift: bool,
        lctrl: bool,
        rctrl: bool,
        mod_state: Mod,
    ) {
        self.mod_keys = (u8::from(lshift) * MOD_LSHIFT)
            | (u8::from(rshift) * MOD_RSHIFT)
            | (u8::from(lctrl) * MOD_LCTRL)
            | (u8::from(rctrl) * MOD_RCTRL);
        for (active, key) in [
            (
                lshift || rshift || mod_state.intersects(Mod::LSHIFTMOD | Mod::RSHIFTMOD),
                Key::LShift,
            ),
            (
                lctrl || rctrl || mod_state.intersects(Mod::LCTRLMOD | Mod::RCTRLMOD),
                Key::LCtrl,
            ),
        ] {
            let mask = bit(key);
            if active {
                if (self.held & mask) == 0 {
                    self.pressed |= mask;
                }
                self.held |= mask;
            } else {
                self.held &= !mask;
            }
        }
    }

    /// Return true if the host should consume this click for pointer capture.
    pub fn event(&mut self, e: &Event, capture_on_click: bool, text_input: bool) -> bool {
        match e {
            Event::TextInput { text, .. } if text_input => {
                self.push_text(text);
                return false;
            }
            Event::KeyDown {
                scancode: Some(k),
                keymod,
                repeat,
                ..
            } => {
                self.touch = false;
                if text_input {
                    match k {
                        Key::Backspace => self.text_flags |= 1,
                        Key::Return | Key::KpEnter => self.text_flags |= 2,
                        Key::Escape => self.text_flags |= 4,
                        _ => {}
                    }
                }
                self.mod_keys |= mod_key_bit(*k);
                self.sync_modifiers(*keymod, true);
                if !repeat {
                    self.pressed |= bit(*k);
                }
                self.held |= bit(*k);
            }
            Event::KeyUp {
                scancode: Some(k),
                keymod,
                ..
            } => {
                let mod_bit = mod_key_bit(*k);
                self.mod_keys &= !mod_bit;
                if mod_bit == 0 || (self.mod_keys & mod_pair_mask(mod_bit)) == 0 {
                    self.held &= !bit(*k);
                }
                self.sync_modifiers(*keymod, false);
            }
            Event::MouseMotion {
                x, y, xrel, yrel, ..
            } => {
                self.cursor = [*x, *y];
                self.delta[0] += *xrel;
                self.delta[1] += *yrel;
            }
            Event::MouseButtonDown {
                x,
                y,
                which,
                mouse_btn,
                ..
            } => {
                self.cursor = [*x, *y];
                if *which != SDL_TOUCH_MOUSEID.0 {
                    self.touch = false;
                    if capture_on_click && *mouse_btn == MouseButton::Left {
                        return true;
                    }
                }
                let mask = button(*mouse_btn);
                self.buttons |= mask | mask << 8;
            }
            Event::MouseButtonUp { mouse_btn, .. } => self.buttons &= !button(*mouse_btn),
            // SDL forwards a tap as a left click. Set the input flag too
            // so the game's prompt can switch from keyboard to touch.
            Event::FingerDown { .. } => self.touch = true,
            Event::MouseWheel { y, .. } => self.wheel -= *y,
            _ => {}
        }
        false
    }

    #[allow(clippy::too_many_arguments)]
    pub fn packet(
        &mut self,
        size: (u32, u32),
        dpr: f32,
        (ms, dt): (f64, f32),
        locked: bool,
        multiplayer: bool,
        mouse_sensitivity: f32,
        pad: Option<&Gamepad>,
    ) -> [u8; 128] {
        let mut delta = [
            self.delta[0] * mouse_sensitivity,
            self.delta[1] * mouse_sensitivity,
        ];
        let mut touch_move = [0.0f32; 2];
        let (mut keys, mut buttons) = (0, 0);
        if let Some(pad) = pad {
            use Button::*;
            for (b, key) in [
                (South, Key::Space),
                (East, Key::Escape),
                (West, Key::E),
                (North, Key::F),
                (DPadUp, Key::Up),
                (DPadDown, Key::Down),
                (DPadLeft, Key::Left),
                (DPadRight, Key::Right),
                (LeftShoulder, Key::LShift),
                (RightShoulder, Key::Return),
                (Back, Key::Tab),
                (LeftStick, Key::LCtrl),
                (RightStick, Key::R),
            ] {
                if pad.button(b) {
                    keys |= bit(key)
                }
            }
            let axis = |a| deadzone_axis(pad.axis(a));
            touch_move = left_stick_move(pad.axis(Axis::LeftX), pad.axis(Axis::LeftY));
            for (value, negative, positive) in [
                (axis(Axis::LeftX), Key::A, Key::D),
                (axis(Axis::LeftY), Key::W, Key::S),
            ] {
                if value.abs() > 0.2 {
                    keys |= bit(if value < 0. { negative } else { positive })
                }
            }
            delta[0] += axis(Axis::RightX) * dt;
            delta[1] += axis(Axis::RightY) * dt;
            buttons = u32::from(axis(Axis::TriggerRight) > 0.25)
                | (u32::from(axis(Axis::TriggerLeft) > 0.25) << 1);
        }
        // The controller action used to dismiss the overlay must not also
        // activate an item in the game's own menu.
        if self.block_pad {
            self.blocked_keys = keys;
            self.blocked_buttons = buttons;
            self.block_pad = false;
        }
        self.blocked_keys &= keys;
        self.blocked_buttons &= buttons;
        keys &= !self.blocked_keys;
        buttons &= !self.blocked_buttons;
        let mut bytes = [0; 128];
        let flags = 4
            | 32
            | (u32::from(multiplayer) << 4)
            | (u32::from(self.touch) << 1)
            | u32::from(locked);
        for (i, num) in [size.0, size.1, dpr.to_bits(), flags].iter().enumerate() {
            bytes[i * 4..i * 4 + 4].copy_from_slice(&num.to_le_bytes());
        }
        bytes[16..24].copy_from_slice(&(self.held | keys).to_le_bytes());
        bytes[24..32].copy_from_slice(&(self.pressed | (keys & !self.pad_keys)).to_le_bytes());
        for (i, val) in delta
            .into_iter()
            .chain(self.cursor)
            .chain([self.wheel])
            .enumerate()
        {
            bytes[32 + i * 4..36 + i * 4].copy_from_slice(&val.to_le_bytes());
        }
        let mouse = self.buttons | buttons | ((buttons & !self.pad_buttons) << 8);
        bytes[52..56].copy_from_slice(&mouse.to_le_bytes());
        bytes[56..60].copy_from_slice(&touch_move[0].to_le_bytes());
        bytes[60..64].copy_from_slice(&touch_move[1].to_le_bytes());
        bytes[80..88].copy_from_slice(&ms.to_le_bytes());
        let mut text_len = self.text_buf.len().min(32);
        while text_len > 0 && core::str::from_utf8(&self.text_buf[..text_len]).is_err() {
            text_len -= 1;
        }
        bytes[92] = text_len as u8;
        bytes[93] = self.text_flags;
        bytes[96..96 + text_len].copy_from_slice(&self.text_buf[..text_len]);
        self.text_buf.drain(..text_len);
        self.text_flags = 0;
        self.pad_keys = keys;
        self.pad_buttons = buttons;
        self.pressed = 0;
        self.buttons &= 7;
        self.delta = [0.; 2];
        self.wheel = 0.;
        bytes
    }
}

#[test]
fn short_taps_survive_one_frame_and_high_mask_is_aligned() {
    assert_eq!(bit(Key::W), 1);
    assert_eq!(bit(Key::_0), 1 << 31);
    assert_eq!(bit(Key::Backspace), 1 << 47);
    assert_eq!(bit(Key::Grave), 1 << 54);
    assert_eq!(bit(Key::CapsLock), 1 << 55);
    assert_eq!(bit(Key::LCtrl), 1 << 6);
    assert_eq!(bit(Key::RCtrl), 1 << 6);
    let mut input = Input {
        pressed: bit(Key::Space),
        buttons: 1 << 8,
        ..Default::default()
    };
    let mut next = || input.packet((320, 240), 1., (0., 16.), true, false, 1.0, None);
    let first = next();
    assert_eq!((first[12], first[24], first[53]), (37, 16, 1));
    let second = next();
    assert_eq!((second[24], second[53]), (0, 0));
    input.touch = true;
    let touch = input.packet((320, 240), 1., (0., 16.), false, true, 1.0, None);
    assert_eq!(touch[12], 38 | 16);
    input.delta = [20., -10.];
    input.cursor = [100., 50.];
    let scaled = input.packet((320, 240), 1., (0., 16.), true, false, 0.5, None);
    let dx = f32::from_le_bytes(scaled[32..36].try_into().unwrap());
    let dy = f32::from_le_bytes(scaled[36..40].try_into().unwrap());
    let mx = f32::from_le_bytes(scaled[40..44].try_into().unwrap());
    let my = f32::from_le_bytes(scaled[44..48].try_into().unwrap());
    assert!((dx - 10.).abs() < 1e-6 && (dy + 5.).abs() < 1e-6);
    assert!((mx - 100.).abs() < 1e-6 && (my - 50.).abs() < 1e-6);
}

#[test]
fn capture_click_never_enters_the_game_packet() {
    let press = |which, mouse_btn| Event::MouseButtonDown {
        timestamp: 0,
        window_id: 0,
        which,
        mouse_btn,
        clicks: 1,
        x: 10.,
        y: 12.,
    };
    let click = press(1, MouseButton::Left);
    let mut input = Input::default();
    assert!(input.event(&click, true, false));
    let packet = input.packet((320, 240), 1., (0., 16.), true, false, 1., None);
    assert_eq!(&packet[52..54], &[0, 0]);
    assert!(!input.event(&click, false, false));
    assert_eq!(input.buttons, 257);
    let mut input = Input::default();
    assert!(!input.event(&press(1, MouseButton::Right), true, false));
    assert_eq!(input.buttons, 514);
    let mut input = Input::default();
    assert!(!input.event(&press(SDL_TOUCH_MOUSEID.0, MouseButton::Left), true, false));
    assert_eq!(input.buttons, 257);
}

#[test]
fn text_input_packs_utf8_and_control_flags_into_input_tail() {
    let mut input = Input::default();
    let ev = Event::TextInput {
        timestamp: 0,
        window_id: 0,
        text: "Åbo".into(),
    };
    input.event(&ev, false, true);
    let packet = input.packet((320, 240), 1., (0., 16.), false, false, 1., None);
    assert_eq!(packet[92], 4); // "Å" is 2 UTF-8 bytes + "bo" = 4
    assert_eq!(&packet[96..100], "Åbo".as_bytes());
    let next = input.packet((320, 240), 1., (0., 16.), false, false, 1., None);
    assert_eq!(next[92], 0);

    // Multi-chunk pasted string streams 32 bytes per step without splitting UTF-8 characters.
    let pasted = "htree://nhash1qqsqmafutt4u7g4x7cyx0w0k84gs7txg54v7sygkm3aspld3h7ehhyg9ypzx8wcsnd63spv9d3scr4zst2s48mv0yl36lj2c02a6vlms607nkqysxg5";
    input.push_text(pasted);
    let mut collected = String::new();
    for _ in 0..8 {
        let p = input.packet((320, 240), 1., (0., 16.), false, false, 1., None);
        let n = p[92] as usize;
        if n == 0 {
            break;
        }
        collected.push_str(core::str::from_utf8(&p[96..96 + n]).unwrap());
    }
    assert_eq!(collected, pasted);
}

#[test]
fn releasing_one_shift_keeps_shift_held_while_the_other_stays_down() {
    let mut input = Input::default();
    let down = |scancode, keymod| Event::KeyDown {
        timestamp: 0,
        window_id: 0,
        keycode: None,
        scancode: Some(scancode),
        keymod,
        repeat: false,
        which: 0,
        raw: 0,
    };
    let up = |scancode, keymod| Event::KeyUp {
        timestamp: 0,
        window_id: 0,
        keycode: None,
        scancode: Some(scancode),
        keymod,
        repeat: false,
        which: 0,
        raw: 0,
    };
    input.event(&down(Key::LShift, Mod::LSHIFTMOD), false, false);
    input.event(&down(Key::RShift, Mod::LSHIFTMOD | Mod::RSHIFTMOD), false, false);
    input.event(&up(Key::RShift, Mod::LSHIFTMOD), false, false);
    assert_ne!(input.held & bit(Key::LShift), 0);
    input.event(&up(Key::LShift, Mod::NOMOD), false, false);
    assert_eq!(input.held & bit(Key::LShift), 0);
    // Focus-recovered Shift on another key sets both held and pressed bits.
    input.event(&down(Key::W, Mod::LSHIFTMOD), false, false);
    assert_ne!(input.held & bit(Key::LShift), 0);
    assert_ne!(input.pressed & bit(Key::LShift), 0);
}

#[test]
fn held_shift_survives_stale_event_keymod_and_recovers_from_live_sdl_state() {
    let mut input = Input::default();
    let down = |scancode, keymod| Event::KeyDown {
        timestamp: 0,
        window_id: 0,
        keycode: None,
        scancode: Some(scancode),
        keymod,
        repeat: false,
        which: 0,
        raw: 0,
    };
    let up = |scancode, keymod| Event::KeyUp {
        timestamp: 0,
        window_id: 0,
        keycode: None,
        scancode: Some(scancode),
        keymod,
        repeat: false,
        which: 0,
        raw: 0,
    };

    // Wayland/XKB modifier lag: LShift went down, then W arrives with NOMOD.
    input.event(&down(Key::LShift, Mod::NOMOD), false, false);
    input.event(&down(Key::W, Mod::NOMOD), false, false);
    assert_ne!(input.held & bit(Key::LShift), 0);
    input.event(&up(Key::W, Mod::NOMOD), false, false);
    assert_ne!(input.held & bit(Key::LShift), 0);

    // After FocusLost / overlay reset, live SDL scancode state restores held Shift immediately.
    input = Input::default();
    input.sync_live_modifiers(true, false, false, false, Mod::NOMOD);
    assert_ne!(input.held & bit(Key::LShift), 0);
    assert_ne!(input.pressed & bit(Key::LShift), 0);

    // If a release event was dropped, live SDL state clears held Shift so it never sticks.
    input.sync_live_modifiers(false, false, false, false, Mod::NOMOD);
    assert_eq!(input.held & bit(Key::LShift), 0);

    // A same-frame tap keeps `pressed` alive for one packet even after live state sees it up.
    input = Input::default();
    input.event(&down(Key::LShift, Mod::LSHIFTMOD), false, false);
    input.event(&up(Key::LShift, Mod::NOMOD), false, false);
    input.sync_live_modifiers(false, false, false, false, Mod::NOMOD);
    let pkt = input.packet((320, 240), 1., (0., 16.), true, false, 1.0, None);
    let held = u64::from_le_bytes(pkt[16..24].try_into().unwrap());
    let pressed = u64::from_le_bytes(pkt[24..32].try_into().unwrap());
    assert_eq!(held & bit(Key::LShift), 0);
    assert_ne!(pressed & bit(Key::LShift), 0);
}

#[test]
fn gamepad_left_stick_maps_to_touch_move_with_deadzone_and_y_up() {
    assert_eq!(left_stick_move(5000, -5000), [0.0, 0.0]);
    let [x, y] = left_stick_move(19333, -19333);
    assert!((x - 0.5).abs() < 0.01, "expected x ~0.5, got {x}");
    assert!((y - 0.5).abs() < 0.01, "expected y ~0.5 (+up), got {y}");
    let [cx, cy] = left_stick_move(i16::MAX, i16::MIN);
    let norm = (cx * cx + cy * cy).sqrt();
    assert!((norm - 1.0).abs() < 1e-4, "expected unit clamp, got {norm}");
    assert!(cx > 0.0 && cy > 0.0);
}
