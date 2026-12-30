pub mod activity;
pub mod address;
#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "android")]
mod android_friends;
pub mod app;
pub mod audio;
mod catalog;
pub mod covers;
pub mod frame;
pub mod friends;
pub mod game_watch;
pub mod haps;
#[cfg(test)]
mod lazy_parity;
pub mod lobby;
#[cfg(target_os = "macos")]
mod macos;
mod names;
pub mod net;
pub mod package;
pub mod profile_edit;
pub mod renderer;
pub mod runtime;
pub mod settings;
pub mod social;
#[cfg(not(target_os = "android"))]
pub mod startup;
pub mod store;
#[cfg(not(target_os = "android"))]
pub mod updater;
