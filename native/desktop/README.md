# Iris Games for Linux and Windows

SDL3 desktop shell over the shared Rust/Wasmtime/`wgpu` core—no browser, Drive daemon, or account required.

## Local build

Run in `native/` with stable Rust and `wasm32-unknown-unknown`.
- **Linux:** SDL3 + D-Bus dev headers, `pkg-config`, Vulkan driver, DejaVu Sans (profiles use Secret Service).
- **Windows:** MSVC Rust, VS C++ build tools, vcpkg SDL3 (place matching `SDL3.dll` beside dynamic builds; profiles use Credential Manager).
- **macOS:** testable with SDL3 and `pkg-config`.

```sh
cargo build --release --locked -p iris-games-desktop
cargo test --release --locked -p iris-games-desktop
cargo run --release --locked -p iris-games-desktop -- --smoke
cargo run --release --locked -p iris-games-desktop
```

`--smoke` runs 15 frames of Star Catch (or a trailing game folder path) in a hidden window with temporary storage; set `SDL_AUDIO_DRIVER=dummy` to exercise silent audio.

## Controls and shortcuts

Launch Star Catch offline, pass/drop a game folder, or open **Store** to browse/search (Ctrl+V pastes links, addresses, nhashes, or invites).

- **Navigation:** Arrows + **Enter** / **Esc**; **F11** fullscreen; **F1** opens or closes Controls (**C** in the overlay); **Shift+Tab → Back to library** keeps the game docked; click captures mouse (**Esc** releases).
- **Multiplayer & overlay:** **Shift+Tab** overlay (top-left hint toggleable; solo pauses, online continues), **F2** host / Multiplayer menu (**Pin session** floats a live card), **F3** copy invite, **J** accept invite, **T** session chat & voice (hold **V** PTT or **Always on**, mic picker/meter), **F6** public lobby, **F7** Friends & messages, **F4** Settings (profiles, secret-key import, audio, peers, voice, privacy).
- **Gamepad:** D-pad + south selects/plays, north explores, west hosts, **Start** toggles overlay, left stick = WASD, right stick = look, triggers = mouse buttons.

## Settings and startup

Press **F4** to open game settings or click the account name to choose a profile. **Tab** and **Shift+Tab** move between Profiles, Games, Voice, Privacy, and System. In Games, click the sensitivity track, adjust with **−** / **+**, or choose **Reset**. In Voice, leaving the section stops the microphone test.

During startup, **Cancel**, **Esc**, or gamepad back returns to browsing. Downloads with a known size show bytes transferred. **Preparing graphics** shows the percentage of graphics pipelines compiled for this launch. Individual pipelines can take different amounts of time.

## App links (`iris-games:`)

Accepts `--url iris-games://open/…` without taking over HTTPS links.
- **Linux:** put `iris-games-desktop` on `PATH`, install `iris-games.desktop` and `public/games.svg` (as `iris-games.svg`), then run `xdg-mime default iris-games.desktop x-scheme-handler/iris-games`.
- **Windows:** run `.\desktop\Register-IrisGames.ps1 -Executable .\target\release\iris-games-desktop.exe` from PowerShell (current user only).
