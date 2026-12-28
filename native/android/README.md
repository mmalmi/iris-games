# Iris Games for Android

ARM64 app for Android 8 (API 26)+ using Android views, the shared Rust/Wasmtime (`wgpu`) core, Android audio, Wi-Fi multicast (LAN discovery), and optional microphone (voice chat).

- **Library & Store:** Play Star Catch offline, import links/folders via **Add game**, or search public releases in **Store** (external web links confirm before opening). Solo saves are app-private and removed on uninstall.
- **Overlay & Multiplayer:** Open overlay with **⋯**, **Shift+Tab**, or controller **Start** (solo pauses; online continues). Host, join, find open sessions, start shared worlds, copy invites, or **Pin session** (PiP, muted, no input). Direct connections may reveal your IP to peers.
- **Friends & input:** **Friends** uses a temporary guest profile (presence off by default; message requests default to verified 7-day recent players, ≤ 10 pending, 1/sender/week). Supports touch, keyboard, and basic gamepads. No persistent accounts, store chat, live streaming, or cloud saves.

## Build unsigned APK

Requires Rust 1.99.0 (`aarch64-linux-android`, `wasm32-unknown-unknown`), `cargo-ndk` 4.1.2, JDK 17 (`JAVA_HOME`), Python 3, Android SDK 36 + build-tools 36.0.0 (`ANDROID_HOME`), and NDK 28.2.13676358. Increment `version` and `version_code` in `build.sh` before release.

```sh
rustup target add aarch64-linux-android wasm32-unknown-unknown
bash native/android/build.sh
```

Writes a zip-aligned unsigned APK to `.work/and-build/` (sign separately before installing).

## Verify signed build

Use a dedicated English ARM64 Android 16 emulator (`IrisGamesSmoke`, 720×1280, 320 dpi; substitute actual serial):

```sh
adb -s emulator-5568 install game-signed.apk
python3 native/android/smoke.py emulator-5568
```

Verifies offline launch, touch, overlay, keyboard/gamepad shortcuts, privacy/alert toggles, search, and invalid-link rejection, writing screenshots/memory samples to `.work/and-smoke`.

## Zapstore listing

`zapstore.yaml` reads `.work/zapstore/iris-games.apk` and `listings/media` (keep copy/screenshots synced with `listings/to.iris.games.json`; put live catalog first). Reopen a saved 3D world after update, verify cert/version code/alignment, keep signing keys outside the checkout, publish with `zsp` 0.4.10, and ensure Iris CDN artwork URLs end in `.png` and match their SHA-256.
