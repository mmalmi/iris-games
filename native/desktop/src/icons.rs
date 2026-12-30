//! Tintable masks in reading order in icons.svg. Each 64px cell resolves to
//! a 16px icon at mip 2 and a 32px icon at mip 1 on a double-density display.
use crate::menu::Line;
use iris_games::renderer::{HOST_ICON_TEXTURE, Renderer};

const COLS: u32 = 5;
const ROWS: u32 = 6;
const PNG: &[u8] = include_bytes!("icons.png");

#[derive(Clone, Copy)]
pub enum Icon {
    Play,
    Store,
    Library,
    People,
    Search,
    Activity,
    Plus,
    User,
    Chat,
    Gear,
    Refresh,
    Globe,
    Star,
    Check,
    Link,
    Keyboard,
    Quit,
    Back,
    Forward,
    Close,
    Expand,
    Sound,
    Muted,
    Live,
    Sparkle,
}

pub fn upload(renderer: &mut Renderer) -> anyhow::Result<()> {
    let (w, h, mut rgba) = iris_games::covers::decode_png_rgba(PNG)?;
    // Keep straight-alpha RGB white even outside the paths so filtering and
    // mip generation don't blend black fringes into the mask.
    for pixel in rgba.chunks_exact_mut(4) {
        pixel[..3].fill(255);
    }
    renderer.set_icon_texture(w, h, &rgba);
    Ok(())
}

#[derive(Clone, Copy)]
enum Corner {
    Fill,
    Cutout,
    Outline,
}

impl Line<'_> {
    // Mirror one antialiased quarter circle into all four corners. This also
    // bounds the cost of large cards independently of the corner radius.
    fn corners(&mut self, [x, y, w, h]: [f32; 4], color: u32, radius: usize, kind: Corner) {
        let r = (radius as f32).min(w.min(h) * 0.5);
        if r <= 0. {
            return;
        }
        let u = (kind as u32 * 20) as f32;
        let (u0, u1) = ((u + 2.5) / 100., (u + 17.5) / 100.);
        let (v0, v1) = (102.5 / 120., 117.5 / 120.);
        for (xx, a, b) in [(x, u0, u1), (x + w - r, u1, u0)] {
            for (yy, c, d) in [(y, v0, v1), (y + h - r, v1, v0)] {
                self.sprite(HOST_ICON_TEXTURE, [xx, yy, r, r], [a, c, b, d], color);
            }
        }
        let edge = match kind {
            Corner::Cutout => return,
            Corner::Fill => r,
            Corner::Outline => 1.,
        };
        if w > 2. * r {
            self.rect([x + r, y, w - 2. * r, edge], color);
            self.rect([x + r, y + h - edge, w - 2. * r, edge], color);
        }
        if h > 2. * r {
            if matches!(kind, Corner::Fill) {
                self.rect([x, y + r, w, h - 2. * r], color);
            } else {
                self.rect([x, y + r, edge, h - 2. * r], color);
                self.rect([x + w - edge, y + r, edge, h - 2. * r], color);
            }
        }
    }

    pub fn card(&mut self, rect: [f32; 4], color: u32, r: usize) {
        self.corners(rect, color, r, Corner::Fill)
    }
    pub fn round_mask(&mut self, rect: [f32; 4], color: u32, r: usize) {
        self.corners(rect, color, r, Corner::Cutout)
    }
    pub fn round_outline(&mut self, rect: [f32; 4], color: u32, r: usize) {
        self.corners(rect, color, r, Corner::Outline)
    }

    pub fn placeholder(&mut self, x: f32, y: f32, side: f32) {
        self.card([x, y, side, side], 0xff60504a, side.ceil() as usize);
        self.center_icon(
            [x, y, side, side],
            (side * 0.8).round(),
            Icon::User,
            0xffeee5e2,
        );
    }

    pub fn avatar(&mut self, texture: Option<u32>, x: f32, y: f32, side: f32, verified: bool) {
        if let Some(tex) = texture {
            self.sprite(tex, [x, y, side, side], [0., 0., 1., 1.], 0xffffffff);
        } else {
            self.placeholder(x, y, side);
        }
        if verified {
            let badge_side = (side * 0.44).clamp(10., 13.).round();
            let badge = [
                x + side - badge_side + 2.,
                y + side - badge_side + 2.,
                badge_side,
                badge_side,
            ];
            self.card(badge, 0xffed7629, (badge_side * 0.5).ceil() as usize);
            self.center_icon(badge, (badge_side - 2.).max(8.), Icon::Check, 0xffffffff);
        }
    }

    pub fn center_icon(&mut self, [x, y, w, h]: [f32; 4], size: f32, icon: Icon, color: u32) {
        self.icon(
            x + (w - size) * 0.5,
            y + (h - size) * 0.5,
            size,
            icon,
            color,
        );
    }

    pub fn icon(&mut self, x: f32, y: f32, size: f32, icon: Icon, color: u32) {
        let col = icon as u32 % COLS;
        let row = icon as u32 / COLS;
        let uv = [
            col as f32 / COLS as f32,
            row as f32 / ROWS as f32,
            (col + 1) as f32 / COLS as f32,
            (row + 1) as f32 / ROWS as f32,
        ];
        self.sprite(
            HOST_ICON_TEXTURE,
            [x.round(), y.round(), size, size],
            uv,
            color,
        );
    }
}

#[test]
fn shipped_icons_have_coverage_and_antialiased_edges() -> anyhow::Result<()> {
    let (w, h, rgba) = iris_games::covers::decode_png_rgba(PNG)?;
    assert_eq!((w, h), (COLS * 64, ROWS * 64));
    for id in 0..=Icon::Sparkle as u32 {
        let mut solid = 0;
        let mut edge = 0;
        for y in 0..64 {
            for x in 0..64 {
                let index = (id / COLS * 64 + y) * w + id % COLS * 64 + x;
                match rgba[index as usize * 4 + 3] {
                    255 => solid += 1,
                    0 => (),
                    _ => edge += 1,
                }
            }
        }
        assert!(
            solid > 100 && edge > 20,
            "icon {id}: {solid} solid, {edge} edge"
        );
    }
    Ok(())
}
