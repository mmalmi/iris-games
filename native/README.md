# Iris Games for desktop

This preview plays the same zero-import `wasm-v1` games as the browser. The Rust player uses wasmi for game code and wgpu for drawing. It runs on its own without a web view, Drive daemon, account, or local HTTP server.

## Profiles and settings

On first launch Iris Games creates a Nostr key in the system keychain and generates a name from its public key, just like the web app. Nothing is published. The desktop and browser profile lists are separate.

Open **Settings** (⌘, on Mac or F4 in the SDL player) to create another profile, sign in with an existing Nostr secret key, switch profiles or sign out. Signing out returns to guest mode and keeps your profiles and saves. Each profile has separate solo saves. To open older guest saves, sign out. If the keychain is unavailable you can still play as a guest.

Settings also control game sound and store peer connections. With peers off the store uses its existing relays and mirrors. Multiplayer connections are separate.

Choose **Chat** and **Join online** to enter the public store lobby. Only sending a message shares your display name and text. Chat uses a temporary session key. Leaving closes the connection and clears the local conversation.

## Playing on Mac

- Launch **Star Catch** offline or choose **Add game** to import a folder containing a game manifest, its module and declared assets. Installed games and solo saves stay in Application Support, keyed by game content.
- Open **Store** to find public releases. Search by title, or press ⌘F and paste a publisher address, game address, exact content hash or Games link. Press Return to open it. **Open in app** on the website hands off a game explicitly. Regular web links keep opening in the browser.
- Choose **Host** or **Start world** for a multiplayer game, then ⌘K to copy a private invitation. Players who imported a local game need identical files. They can choose **Join** beside it to paste a room code. Direct connections may show your IP address to other participants.
- Use ⌃⌘F for full screen. Click inside the game for mouse capture if supported. Esc releases it. Shift+Tab opens controls, mute and multiplayer information. ⌘W returns to the library. Extended game controllers support library selection, movement, camera, triggers and the game menu.
- **Open sessions**, **Live** and the **Recent activity** button show recent public activity. Refresh to fetch new events. Use the browser for watching, broadcasting, access-controlled play, private social features, shared saves and persistent world checkpoints. Native world sessions provide live synchronization and host handoff. Game and save data are local to each installation.

## Building

The [Haps recipe](../haps.toml) targets Apple Silicon with macOS 14 or newer. Haps manages installs and updates. There is no background updater. The app uses a local ad hoc signature and has no Apple notarization. Review the [security notes](AUDIT.md) before installation.

The reference build uses stable Rust 1.99.0 with the `wasm32-unknown-unknown` target, Xcode 27.2 with Swift 6.4 in Swift 5 mode, the macOS SDK, Python 3.9+, and macOS system frameworks and fonts. Install these prerequisites separately. The recipe compiles the bundled example from source and loads dependencies through Cargo.lock. It requires no JavaScript tools.

From the repository root on Apple Silicon, run

```sh
bash native/macos/build.sh
open 'native/target/Iris Games.app'
```

See [Linux and Windows](desktop/README.md) for the SDL3 shell. Run the following in `native` for the shared player and both shells on macOS with SDL3 and pkg-config. The web tests need the root frozen pnpm install. The multiplayer test also needs Playwright's Chromium.

```sh
cargo fmt --all --check
cargo test --release --locked --workspace
cargo clippy --release --locked --workspace --all-targets -- -D warnings
cargo run --release --locked -p iris-games-desktop -- --smoke
cargo test --release --locked lobby::tests::web_lobby_interop -- --ignored
cargo test --release --locked net::tests::browser_interop -- --ignored
```

The lobby check exchanges chat messages with the web client over loopback. The last check runs native and Chromium players against a local FIPS seed and temporary relay. It covers hosting in either direction, mesh worlds and elected host handoff. It requires no public announcement. Full public discovery and direct routes depend on network availability.
