//! Private ABI called by the trusted renderer. No imports or JS glue.
use super::*;
use std::cell::RefCell;

thread_local! {
    static WORLD: RefCell<Option<Globe>> = const { RefCell::new(None) };
    // Index 0 is the avatar, followed by balls in their reusable slots.
    static POSITIONS: RefCell<[[f64; 3]; BALL_LIMIT + 1]> =
        const { RefCell::new([[0.0; 3]; BALL_LIMIT + 1]) };
}

fn scene<T>(run: impl FnOnce(&mut Globe) -> T) -> T {
    WORLD.with_borrow_mut(|state| run(state.as_mut().expect("call reset first")))
}

#[unsafe(no_mangle)]
pub extern "C" fn reset(radius: f64, x: f64, y: f64, z: f64, gravity: f64) {
    WORLD.set(Some(Globe::new(radius, Vector::new(x, y, z), gravity)));
}

#[unsafe(no_mangle)]
pub extern "C" fn obstacle(x: f64, y: f64, z: f64, radius: f64) {
    scene(|s| s.obstacle(Vector::new(x, y, z), radius));
}

#[unsafe(no_mangle)]
pub extern "C" fn clear_obstacles() {
    scene(Globe::clear_obstacles);
}

#[unsafe(no_mangle)]
pub extern "C" fn box_obstacle(
    x: f64,
    y: f64,
    z: f64,
    ax: f64,
    ay: f64,
    az: f64,
    ux: f64,
    uy: f64,
    uz: f64,
    hx: f64,
    hy: f64,
    hz: f64,
) {
    scene(|s| {
        s.box_obstacle(
            Vector::new(x, y, z),
            Vector::new(ax, ay, az),
            Vector::new(ux, uy, uz),
            Vector::new(hx, hy, hz),
        )
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn trunk(
    x: f64,
    y: f64,
    z: f64,
    ux: f64,
    uy: f64,
    uz: f64,
    half_height: f64,
    radius: f64,
) {
    scene(|s| {
        s.trunk(
            Vector::new(x, y, z),
            Vector::new(ux, uy, uz),
            half_height,
            radius,
        )
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn rotor(
    x: f64,
    y: f64,
    z: f64,
    ax: f64,
    ay: f64,
    az: f64,
    ux: f64,
    uy: f64,
    uz: f64,
    angle: f64,
    rate: f64,
) {
    scene(|s| {
        s.rotor(
            Vector::new(x, y, z),
            Vector::new(ax, ay, az),
            Vector::new(ux, uy, uz),
            angle,
            rate,
        )
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn struck() -> bool {
    scene(|s| s.struck)
}

#[unsafe(no_mangle)]
pub extern "C" fn toss(x: f64, y: f64, z: f64, vx: f64, vy: f64, vz: f64, radius: f64) -> usize {
    scene(|s| s.toss(Vector::new(x, y, z), Vector::new(vx, vy, vz), radius))
}

#[unsafe(no_mangle)]
pub extern "C" fn step(dt: f64, x: f64, y: f64, z: f64, jump: bool) -> bool {
    scene(|s| {
        s.step(dt, Vector::new(x, y, z), jump);
        s.grounded
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn positions() -> *const f64 {
    scene(|s| {
        POSITIONS.with_borrow_mut(|out| {
            out[0] = s.position(s.player).to_array();
            for (index, handle) in s.balls.iter().enumerate() {
                out[1 + index] = s.position(*handle).to_array();
            }
            out[0].as_ptr()
        })
    })
}
