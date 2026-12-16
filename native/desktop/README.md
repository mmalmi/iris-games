# Iris Games for Linux and Windows

The desktop player uses the common Rust core and wgpu renderer. SDL3 supplies the window, keyboard, mouse, controller and audio. No browser, web server, Drive installation or account is required.

## Local build

Run from the `native` directory with stable Rust and the `wasm32-unknown-unknown` target for the offline example. On Linux, install SDL3 and D-Bus development files, pkg-config, a Vulkan driver, and DejaVu Sans. Profiles use the desktop Secret Service on Linux and Credential Manager on Windows. On Windows, use the MSVC Rust toolchain, Visual Studio C++ build tools and vcpkg with SDL3 for your target. For a dynamic SDL3 build put the matching SDL3 DLL next to the executable. The same target can be tested on a Mac with SDL3 and pkg-config.

```sh
cargo build --release --locked -p iris-games-desktop
cargo test --release --locked -p iris-games-desktop
cargo run --release --locked -p iris-games-desktop -- --smoke
cargo run --release --locked -p iris-games-desktop
```

The smoke check opens a hidden window with temporary storage, renders the launcher and plays 15 frames of Star Catch. To test a different game, add its local game folder after `--smoke`. The smoke check leaves audio off by default. Set `SDL_AUDIO_DRIVER=dummy` to exercise playback with SDL's silent driver.

## Play

Launch offline with Star Catch, open a game folder from the command line or drop the folder on the library. Games are copied into SDL's user preferences area for offline replay. Solo saves live beside the library, outside the package directories.

Choose **Explore** to fetch public listings. Type to search, then press Enter. Paste an Iris Games link, publisher address, package address, content hash or invitation with Ctrl+V. A title search filters the public catalog on your device.

- **Up / Down**, **Enter** and **Esc** select a game, open it and return to the library from search.
- **F11** toggles fullscreen. In a game, **F1** saves and returns to the library. Click to capture the mouse in games that request it. **Esc** releases it.
- **F2** hosts the selected multiplayer game. Once connected, **F3** copies a private invitation. For local-only games, select the same installed game on the other computer, paste the invitation fragment and press Enter.
- When you open an invite, choose **Join game** or press **J** to connect. **Esc** declines. Other players may see your IP address when you connect.
- On a controller, use the D-pad and south button to select and play. The north button explores, west hosts, and Start toggles the in-game overlay. The left stick maps to WASD, the right stick moves the camera, and the triggers map to mouse buttons.
- **Settings** (F4) lets you switch saved profiles, sign out, create a local profile or import a key with **Paste secret key**. You can also toggle game sound, store peers, in-game chat HUD, the **Shift+Tab** overlay hint, voice chat, mic mode, and select/test your microphone.
- **Shift+Tab** opens the overlay (toggle the persistent top-left in-game hint at the bottom of the overlay or in **Settings**). Use the mouse or arrows and Enter to choose an action. Esc resumes. On a controller use the D-pad and south button to choose, east to resume. Solo games pause, while multiplayer keeps running without sending game input.
- In multiplayer sessions, press **T** (or click the bottom-left HUD chat feed) to open **Session chat** and voice controls. Hold **V** for push-to-talk or switch to **Always on**, pick your microphone, and check the live mic level meter.
- **Controls** shows the bindings supplied by each game. Scroll or use the arrow buttons for long lists. In mouse-look games adjust sensitivity with − and +, or select the value to reset.
- **Multiplayer** (F2 during play) lets you host, join from the clipboard, start a shared world, or browse open sessions. **Pin session** keeps the game title and player count visible when you switch apps. Click the card or a player-join alert to return to Multiplayer. Your desktop environment controls floating window placement.
- **Messages** (F7) opens Friends & messages in the library or during play. Click a background message alert to open the conversation. In-game notifications stay out of the way of gameplay input.
- **Settings → Privacy** controls public online presence, message requests, direct message alerts, and player join alerts.
- **Lobby** (F6) opens the public store lobby. Choose **Join online**, type a message and press Enter to send it. Esc leaves.

## Optional app links

The launcher accepts `--url iris-games://open/…` for operating system handoffs. Registration leaves HTTPS links in the browser.

On Linux, install the executable on the desktop session's PATH, put `iris-games.desktop` in the user's applications directory, and install the repository's `public/games.svg` as `iris-games.svg` in the user's scalable apps icon directory. Then run `xdg-mime default iris-games.desktop x-scheme-handler/iris-games`.

On Windows, run `.\desktop\Register-IrisGames.ps1 -Executable .\target\release\iris-games-desktop.exe` once from PowerShell after placing the binary at its final location. The helper registers only the current user and leaves any different existing handler in place.
