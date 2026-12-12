// One private, single-threaded instance per game. No host imports.
#![no_std]

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

const STAR: i32 = 32;

// The player slows back to walking speed over 90 fixed simulation steps.
static mut BOOST: u32 = 0;

#[unsafe(no_mangle)]
pub extern "C" fn reset(_seed: i32) {
    unsafe { BOOST = 0 };
}

#[unsafe(no_mangle)]
pub extern "C" fn tick(_step: i32, events: i32, stars: i32, _x: f64, _y: f64, _z: f64) -> i32 {
    unsafe {
        BOOST = if events & STAR != 0 {
            90
        } else {
            BOOST.saturating_sub(1)
        };
    }
    stars * 10
}

#[unsafe(no_mangle)]
pub extern "C" fn speed() -> f64 {
    1.0 + unsafe { BOOST } as f64 / 90.0
}

#[unsafe(no_mangle)]
pub extern "C" fn cue() -> i32 {
    if unsafe { BOOST } == 90 { 2 } else { 0 }
}
