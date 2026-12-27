# Iris Games for desktop and Android

This preview plays the same zero-import `wasm-v1` games as the browser and keeps route parsing, canonical share links, store social-graph filtering, and publisher-diversified ranking in sync with the web store (verified against `../tests/parity-vectors.json` in `cargo test` and `pnpm test`). The Rust player uses Wasmtime (Cranelift JIT with on-disk `.cwasm` caching and epoch interruption) for game code and wgpu for drawing. It runs on its own without a web view, Drive daemon, account, or local HTTP server.

## Downloads

In the [web player](https://games.iris.to/), open **Settings** for the desktop and Android downloads. You can keep playing in your browser after installing. Regular Games links stay on the web. **Open in app** uses the separate Iris Games scheme.

Get the desktop player from Iris App Store. Haps handles installation and updates on Mac (Apple Silicon and Intel), Linux (x64 and ARM64) and Windows (x64). Zapstore handles Android (ARM64). The desktop player checks for verified Haps updates through `hashtree-updater`, displays an in-app update banner when a newer release is available, and lets you enable or disable automatic update checks and automatic installation in **Settings** (Haps-managed installs delegate to `haps update`; standalone installs apply atomic swaps and relaunch once you return to the library). The Mac app is ad hoc signed and has no Apple notarization. The Windows executable has no Authenticode signature. Review the [security notes](AUDIT.md) before installation.

Store games can declare up to 512 optional files in `lazyAssets`. The native player installs the manifest, module and startup assets, then requests optional content from Hashtree as the game needs it. A later chapter may need a connection if its data is absent from the verified block cache. Folder imports still include every file and work offline.

The web and native players use the same content ID for a pinned game with deferred files. Older complete installations keep their existing IDs and saves. Installing the same release with deferred files can create a separate entry if the old player hashed all the bytes up front.

## Multiplayer without internet

Use a LAN-capable native build on both devices. Connect to a LAN that allows IPv4 multicast (mDNS) and direct UDP. Allow local network access and leave store peers enabled. On the host, open a multiplayer store game and choose **Host** with **Open** access. **Open** is public and the host also publishes to relays when online.

In the same game on the other device choose **Open sessions** (**Find open sessions** on Android). Select the room and join. For a fresh install, open the public store game link or select the session in the macOS library. A host that installed the public game through the current store can supply the signed release and its cached Hashtree blocks while hosting. Older installations need to open the store release once to index the blocks. Evicted blocks and optional files deferred at install may need another source.

For link-only rooms or imported folders, install the same game on both devices and share the invite directly. No public room listing is created. For hosted games, a browser contacts up to eight LAN providers per lookup. A join looks up the invited FIPS identity. Voice and mesh worlds can use additional links.

## Desktop profiles and settings

On first launch Iris Games starts in guest mode without touching the system keychain. Nothing is published. The desktop and browser profile lists are separate.

Open **Settings** (⌘, on Mac or F4 in the SDL player) to create a local profile, sign in with an existing Nostr secret key (stored in the system keychain), switch profiles or sign out. Signing out returns to guest mode and keeps your profiles and saves. Each profile has separate solo saves. To open older guest saves, sign out. If the keychain is unavailable you can still play as a guest.

Settings also control game sound, store peer connections, login startup (**Start Iris Games on startup** and **Start minimized** via LaunchAgent on macOS, XDG autostart on Linux, or Windows `Run` registry entry), and app updates (**Check for updates automatically**, **Install updates automatically**, and manual **Check now**). With peers off the store uses its existing relays and mirrors. Multiplayer connections are separate.

Choose **Chat** and **Join online** to enter the public store lobby. Only sending a message shares your display name and text. Chat uses a temporary session key. Leaving closes the connection and clears the local conversation.

## Friends and privacy

Open **Friends & Messages** with ⌘J on Mac, **Messages** with F7 on Windows and Linux, or **Friends** on Android. On Mac you can pin the separate window above your game. On Windows and Linux the inbox opens inside the player. On Android the app can pin a running multiplayer session using picture-in-picture.

**Public online presence** is off by default. Enabling it publishes a temporary messaging address and your online status, without your current game. Both players need to be online to chat. Your display name is generated from your profile. The native player keeps message bodies in memory for the current online session. Desktop saves contact decisions and recent-player times per profile. Android uses a temporary guest profile and goes offline when you leave the app.

Choose **Friends only**, **Recent players** (default) or **Everyone** in Settings on Mac, Settings → Privacy on Windows and Linux, or Friends on Android. Friends only allows people you follow. On a temporary guest profile this blocks all new chats. Recent players allows a silent request from someone in a verified multiplayer session with you in the last seven days. Everyone accepts requests from other signed profiles as well. You can receive ten pending requests, up to ten per hour and one per sender per week. Accept a request to reply and allow alerts. Decline to silence that sender for a week.

You can turn message and player-join alerts off separately. Click a desktop background banner to open the conversation or multiplayer controls. Banners during active desktop play pass clicks through to your game. Message previews stay inside the inbox. Android shows direct message alerts inside the app.

## Playing on Mac

- Launch **Star Catch** offline or choose **Add game** to import a folder containing a game manifest, its module and declared assets. Installed games and solo saves stay in Application Support, keyed by game content.
- Open **Store** to find public releases. Search by title, or press ⌘F and paste a publisher address, game address, exact content hash or Games link. Press Return to open it. **Open in app** on the website hands off a game explicitly. Regular web links keep opening in the browser.
- Host or join a multiplayer session (or **Start world**), then press ⌘K to copy an invite link. Players who imported a local game need identical files. They can choose **Join** beside it to paste a room code. Direct connections may show your IP address to other participants.
- Choose **Play solo** in the multiplayer panel to leave the session and reopen your solo game. For a regular host this ends the session for everyone. **Stop hosting** keeps the current game running offline.
- Press **Shift+Tab**, click **Game menu** in the title bar or use the controller menu button to open the overlay. Solo games pause. Online sessions keep running. Use ↑ and ↓ then Return to choose an action, or Esc to resume. **Controls** shows the game's key bindings and mouse sensitivity when supported. A subtle top-left **Shift+Tab** hint stays visible during play (and highlights when the pointer is released) unless turned off in the overlay or **Settings**.
- In multiplayer sessions, press **T** (or click the bottom-left HUD chat feed) to open **Session chat** and voice controls. Turn on your microphone in push-to-talk (**hold V**) or **Always on** mode, choose an input device, and check the live mic level meter (also available with **Test mic** in **Settings**). Show or hide the in-game 3-message chat HUD from the chat panel or **Settings**.
- Use ⌃⌘F for full screen. Click inside the game to capture the mouse when supported. Esc releases it. ⌘W returns to the library.
- A brief banner appears when players join, even while using another app. Turn it off in **Settings** under **Show player join notifications**. Choose **Players & session → Pin session** to keep the game title and player count visible when switching apps. Click the card to bring the game forward. **×** unpins the card and leaves the game running.
- **Players & session** lists everyone in the current room, including you. Your signed profile has a blue check. Guests keep local labels. While the list is visible, the app refreshes signed Nostr profiles and loads small avatars through the Iris image proxy. Tab stays available for in-game scoreboards.
- **Open sessions**, **Live** and the **Recent activity** button show recent public activity. Refresh to fetch new events. Use the browser for watching, broadcasting, audio and video calls, shared saves and persistent world checkpoints. Native world sessions provide live synchronization and host handoff. Game and save data are local to each installation.

## Playing on Android

Play the bundled game offline, open a game link or import a folder using **Add game**. The store uses public relays, mirrors and peers. Select a multiplayer game and choose **Host** or **Join** to connect. Open the in-game menu to mute, copy a session invite or exit. Solo saves live in private app storage. Removing the app removes those saves. Use the web player for persistent profiles, public chat and streams.

## Building

The [Haps recipe](../haps.toml) has one build per desktop target. See the [Linux](linux/README.md), [Windows](windows/README.md) and [Android](android/README.md) instructions for platform dependencies and verification. Both Mac targets require macOS 14 or newer.

The reference build uses stable Rust 1.99.0 with the `wasm32-unknown-unknown` target, Xcode 27.2 with Swift 6.4 in Swift 5 mode, the macOS SDK, Python 3.9+, and macOS system frameworks and fonts. Install these prerequisites separately. The recipe compiles the bundled example from source and loads dependencies through Cargo.lock. It requires no JavaScript tools.

The Mac icon is a checked-in asset so isolated builds can copy it without invoking iconutil. When the gamepad artwork changes, regenerate it from the SVG on a Mac with these commands from the repository root.

```sh
(
  cd native
  icons=$(mktemp -d)
  mkdir "$icons/AppIcon.iconset"
  xcrun swift macos/tools/icon.swift "$icons/AppIcon.iconset"
  iconutil -c icns "$icons/AppIcon.iconset" -o macos/AppIcon.icns
)
```

From the repository root on Apple Silicon, run

```sh
bash native/macos/build.sh arm64
open 'native/target/aarch64-apple-darwin/Iris Games.app'
```

For Intel, install the `x86_64-apple-darwin` Rust target and pass `x86_64` to the script. See [desktop controls](desktop/README.md) for the SDL3 shell. Run the following in `native` for the shared player and both shells on macOS with SDL3 and pkg-config. The multiplayer browser test needs the root frozen pnpm install and Playwright's Chromium.

```sh
cargo fmt --all --check
cargo test --release --locked --workspace
cargo clippy --release --locked --workspace --all-targets -- -D warnings
cargo run --release --locked -p iris-games-desktop -- --smoke
bash smoke.sh
cargo test --release --locked net::tests::browser_interop -- --ignored
```

Platform smoke scripts live at `native/macos/smoke.sh`, `native/linux/smoke.sh`, `native/windows/smoke.ps1`, and `native/android/smoke.py`. `native/smoke.sh` runs the Rust tests, the shared web/native parity gate (`scripts/test-parity.sh`, also enforced by `pnpm release:site`), and the host and built-package checks for available targets.

Run the LAN smoke checks with `cargo test --locked --lib lan -- --ignored --test-threads=1 --nocapture`. They need a multicast interface and use temporary player data without relays, mirrors, internet seeds, STUN or local process discovery.

- `app::lan_test::offline_lan` starts two processes. The guest discovers the room, downloads and installs the game, joins, exchanges game packets and chat, then observes the host leave. Set `IRIS_GAMES_TEST_LARGE_PACK=1` for a 26 MiB pack. On two machines, run `cargo test --locked --lib app::lan_test::offline_lan -- --ignored --exact --nocapture` with the same unique `IRIS_GAMES_TEST_LAN` scope (such as `test-42`) and `IRIS_GAMES_TEST_ROLE=host` or `IRIS_GAMES_TEST_ROLE=guest`. Start the guest within 20 seconds of the host.
- `net::tests::hosted_lan` counts direct FIPS links and tests gameplay with 20 players and voice off. Set `IRIS_GAMES_TEST_ROOMS=5` to run five rooms on one LAN.

The workspace tests check native store chat against a loopback relay. The browser uses in-game session chat. The last check runs native and Chromium players against a local FIPS seed and temporary relay. It covers hosting in either direction, mesh worlds and elected host handoff. It requires no public announcement. Full public discovery and direct routes depend on network availability.

## Resource checks

Before a release, run the checks above in release mode. The desktop smoke test skips five warm-up frames, then requires ten steps and renders to finish within a second of work. Repeat it with a representative game folder after `--smoke` to cover packed assets. A missed budget, failed load or missing output blocks release until reviewed.

Use the same window size and refresh rate across builds. Start the bundled game with `--play star-catch` on Mac. Set `IRIS_GAMES_TEST_HOME` to a new temporary directory for each run. Its test keychain lives only for that process. Measure process launch to the first visible window separately from first input and rendering. With a focused window, play for several seconds, return to the library with ⌘W and sample again after it settles. Record CPU time, peak resident memory and total bundle bytes across repeated launches. Compare the same phases on the other platforms, using Android PSS for Android runs. Keep emulator and hardware measurements separate.

The shared renderer uses a 2048 × 2048 single-channel glyph texture (4 MiB), batches compatible adjacent draws and allocates depth resources on demand. A solo game stops stepping when the desktop window loses focus or is hidden. Connected desktop games inhibit OS idle sleep and background throttling and continue stepping without rendering when minimized or occluded to serve peers. The web player limits docked solo previews to about 20 fps while keeping broadcasts, multiplayer and active gameplay at their normal cadence.

The desktop, Android and web players accept [games up to 512 MiB](../docs/wasm-v1.md#files-and-limits), including packs up to 256 MiB each. Native players release the package buffers after starting the runtime. Game authors can set `memoryMiB` between 1 and 512 in the manifest. The default is 128. This bounds WebAssembly linear memory. Graphics, networking, the WASM engine and the operating system use additional memory.
