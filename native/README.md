# Iris Games for desktop and Android

Native standalone player for zero-import `wasm-v1` games, powered by Wasmtime (Cranelift JIT with on-disk `.cwasm` cache and epoch interruption) and `wgpu`—no webview, Drive daemon, account, or local HTTP server. Keeps routes, share links, social-graph filtering, and diversity ranking in sync with web (`../tests/parity-vectors.json`).

## Downloads and packages

Download via **Settings** on [games.iris.to](https://games.iris.to/), Iris App Store (Haps for macOS arm64/x64, Linux x64/arm64, Windows x64), or Zapstore (Android ARM64). Desktop checks verified Haps updates via `hashtree-updater` (auto-check/auto-install toggles in **Settings**; Haps installs run `haps update`, standalone installs swap atomically on return to library). Local Mac builds use ad hoc signatures. Mac distribution builds require Developer ID signing and notarization. Windows has no Authenticode signature. See [security notes](AUDIT.md).

Desktop, Android, and web enforce the same [wasm-v1 package limits](../docs/wasm-v1.md#files-and-limits) (source: [src/package.rs](src/package.rs), [src/runtime.rs](src/runtime.rs)), including `lazyAssets` and external CHK `assetSources`. Deferred `lazyAssets` download on demand from Hashtree; local folder imports include all files offline.

## LAN multiplayer (offline)

On a LAN allowing IPv4 mDNS and direct UDP (with store peers enabled): host an **Open** room for a store game (**Open** also publishes to relays when online), then select it under **Open sessions** (**Find open sessions** on Android) on the other device. Hosts that installed via the current store can serve the signed release and cached blocks on LAN; link-only rooms or imported folders require matching installs and a direct invite.

## Profiles, settings, and privacy

- **Profiles:** Launches in guest mode without touching the system keychain (separate from browser profiles). Open **Settings** (⌘, Mac / F4 SDL) to create/switch profiles, import a Nostr secret key into the OS keychain, sign out to guest mode (each profile keeps separate solo saves), or configure audio, peers, login startup (**Start on startup** / **Start minimized**), and updates. Edit your display name and profile picture (local image upload or HTTPS URL) directly from the in-game overlay (**Profile** button in **Shift+Tab** on Mac/Desktop/Android).
- **Public lobby:** **Chat → Join online** uses a temporary key; leaving clears local history.
- **Friends & messages:** Open with ⌘J (Mac, pinnable window), F7 (Windows/Linux), or **Friends** (Android). Online status is encrypted and shared only with accepted friends (toggle **Online** / **Invisible**; message bodies stay in memory). With peers enabled, Friends also lists people visible on the same local network (**Visible on local network** toggles LAN visibility in Privacy settings and automatically turns off when Invisible or signed out) so you can message them directly over LAN or optionally add them as permanent friends—even offline. Requests default to **Everyone** (alternatives: **Recent players**, **Off**; ≤ 20 pending, 1/sender/week). Message and player-join alerts toggle separately; in-game desktop banners are click-through.

## Playing on desktop and Android

On desktop, **Library** shows one entry per Store game. **Play** and **Host** check for the current release and use the installed copy if the Store is unreachable. The game may still need a connection for assets it has never loaded. Local imports and direct content links keep their own entries. A new release can continue an earlier solo save when both installs identify the same publisher, game and save format.

- **Mac:** Launch offline **Star Catch**, **Add game** for local folders, or browse **Store** (⌘F pastes any publisher/game address, nhash, or link; **Open in app** uses `iris-games:`). **Shift+Tab** / **Game menu** / controller **Start** opens the overlay (solo pauses; online continues; **F1** opens or closes Controls, which lists keys and adjusts mouse sensitivity). **T** opens multiplayer text + voice chat (hold **V** PTT or **Always on**, mic picker/level meter). ⌃⌘F fullscreen, Esc releases mouse, ⌘K copies invite, ⌘W returns to library. **Players & session → Pin session** floats a live room card. Use the browser for live streaming, audio/video calls, and cloud save pins/sync.
- **Android:** Offline Star Catch, **Add game** (link or folder), **Store**, multiplayer Host/Join/Open sessions, **Pin session** (PiP, muted), overlay (**⋯** / **Shift+Tab** / **Start**), and **Friends** (temporary guest profile; solo saves are app-private). See [android/README.md](android/README.md).

## Building and verification

Platform details: [desktop (SDL3)](desktop/README.md), [Linux](linux/README.md), [Windows](windows/README.md), [Android](android/README.md). Release targets are defined in [haps.toml](../haps.toml).

macOS (14+) reference toolchain: stable Rust 1.99.0 (`wasm32-unknown-unknown`, plus `x86_64-apple-darwin` for Intel), Xcode 27.2 (Swift 6.4 in Swift 5 mode), Python 3.9+. To regenerate `macos/AppIcon.icns` when `public/games.svg` changes:

```sh
(cd native && icons=$(mktemp -d) && mkdir "$icons/AppIcon.iconset" && \
  xcrun swift macos/tools/icon.swift "$icons/AppIcon.iconset" && \
  iconutil -c icns "$icons/AppIcon.iconset" -o macos/AppIcon.icns)
```

Build and test from repo root (macOS app) and `native/` (workspace checks; `browser_interop` needs root `pnpm install --frozen-lockfile` + Playwright Chromium):

```sh
bash native/macos/build.sh arm64   # or x86_64
open 'native/target/aarch64-apple-darwin/Iris Games.app'
```

```sh
cd native
cargo fmt --all --check
cargo test --release --locked --workspace
cargo clippy --release --locked --workspace --all-targets -- -D warnings
cargo run --release --locked -p iris-games-desktop -- --smoke
bash smoke.sh
cargo test --release --locked net::tests::browser_interop -- --ignored
```

For Mac distribution, run `bash native/macos/sign-release.sh arm64` (or `x86_64`) on the trusted release Mac after verifying the isolated build. Set `MACOS_SIGNING_IDENTITY` to the verified Developer ID Application certificate SHA-1 and supply either `MACOS_NOTARY_PROFILE` or `ASC_AUTH_KEY_PATH`, `ASC_AUTH_KEY_ID` and `ASC_AUTH_KEY_ISSUER_ID`. Keep credentials outside the build sandbox.

Use the final printed directory as the Haps `--payload` for that architecture. It contains the signed app with the notarization ticket attached. Check the unpacked download with `xcrun stapler validate` and `spctl --assess --type execute` before release. Never distribute the ad hoc build. Record the signed payload separately because the secure timestamp and ticket change its bytes.

Platform smoke scripts: `native/macos/smoke.sh`, `native/linux/smoke.sh`, `native/windows/smoke.ps1`, `native/android/smoke.py`. `native/smoke.sh` runs Rust tests, `scripts/test-parity.sh`, and host/package checks.

Offline LAN smoke checks (needs multicast interface, no relays/mirrors):

```sh
cargo test --locked --lib lan -- --ignored --test-threads=1 --nocapture
```

- `app::lan_test::offline_lan`: two-process discovery, install, join, packets, chat, leave (`IRIS_GAMES_TEST_LARGE_PACK=1` for 26 MiB pack; across two machines set matching `IRIS_GAMES_TEST_LAN=<scope>` and `IRIS_GAMES_TEST_ROLE=host|guest`, starting guest within 20 s).
- `net::tests::hosted_lan`: direct FIPS links with 20 players (`IRIS_GAMES_TEST_ROOMS=5` for 5 rooms).

## Resource checks

Run release checks before shipping. `--smoke` skips 5 warm-up frames and requires 10 steps + renders within 1 s (pass a game folder after `--smoke` to cover packed assets). For repeatable baselines, launch with `--play star-catch` and a fresh `IRIS_GAMES_TEST_HOME` at fixed window size/refresh rate; record launch-to-window, first-input/render, active play, idle after ⌘W, CPU, peak RSS (PSS on Android), and bundle bytes.

Renderer notes: 2048×2048 single-channel glyph atlas (4 MiB), adjacent draw batching, on-demand depth buffers; solo pauses on focus loss/hide; connected desktop sessions inhibit OS idle sleep and keep stepping headless when occluded; web limits docked solo previews to ~20 fps.
