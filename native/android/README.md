# Iris Games for Android

The ARM64 app supports Android 8 (API 26) and newer. It uses Android views, the shared Rust game interpreter, wgpu and Android audio. It uses Internet access, Wi-Fi multicast for local multiplayer discovery and optional microphone access for voice chat.

- **Library** plays installed games and the bundled Star Catch offline. **Add game** opens a link or imports a folder through the system picker.
- **Store** looks up public game releases. **Search games** filters loaded titles locally. Paste a game or publisher link and press Go to look it up. Opening a link from the website asks for confirmation first.
- Tap **⋯**, press **Shift+Tab** or use the controller **Start** button to open the game overlay. Solo games pause. Choose **Controls** for touch and keyboard bindings, or **Return to library** to exit. Solo saves stay on this device when the game supports them.
- Under **Multiplayer**, host a private game, look for open sessions, create a shared world or paste an invite. **Copy invite** shares your session with players who have the same game. Direct connections may reveal your IP address to other participants.
- Online games keep running while the overlay is open. **Pin session** uses Android picture-in-picture on supported devices. Pinned games are silent and receive no controls. Use the system expand button to return. Android can recreate the game when the display surface is lost.
- Open **Friends** from the library or overlay for messages and privacy. Sharing presence makes your temporary guest profile public and starts off disabled. Message requests default to verified recent players. Requests are silent and capped at ten, one per sender. Change message alerts here and player join alerts under **Settings**.

Touch, keyboard and basic gamepad inputs are supported. This version has no persistent account manager, store chat, public activity feed, broadcasting or cloud saves. The game and store use the same direct networking implementation as the desktop player.

## Build the unsigned APK

Use Rust 1.99.0, cargo-ndk 4.1.2, JDK 17, Python 3, Android SDK 36 with build-tools 36.0.0, and NDK 28.2.13676358. Set the environment variables ANDROID_HOME and JAVA_HOME to the SDK and JDK directories. From the repository root, run

~~~sh
rustup target add aarch64-linux-android wasm32-unknown-unknown
bash native/android/build.sh
~~~

The build reads Cargo.lock and compiles Star Catch from source. It creates a zip-aligned, unsigned APK in the ignored .work/and-build directory. Use a separate signing step before installation. Android updates can ship independently of desktop builds. Increment the version name and code in build.sh before publishing.

## Verify a signed build

Use a dedicated English-language ARM64 Android 16 emulator named IrisGamesSmoke with a 720 × 1280 portrait display at 320 dpi. Keep other devices and existing emulators separate. The example uses emulator-5568. Substitute the actual serial of your disposable emulator.

~~~sh
adb -s emulator-5568 install game-signed.apk
python3 native/android/smoke.py emulator-5568
~~~

The test checks offline launch, touch feedback, the overlay, keyboard and controller shortcuts, privacy and notification controls, return to the library, local title filtering and rejection of an invalid external link. Use a fresh test profile with default settings. The test restores the toggles and leaves presence off. It writes screen captures and memory samples under .work/and-smoke and reports frame pacing when the emulator provides SurfaceFlinger timestamps. No public game download, release signing key or identity is needed during this test.

## Zapstore listing

The root `zapstore.yaml` reads a signed `.work/zapstore/iris-games.apk` and the reviewed artwork in `listings/media`. Keep the copy and screenshot order in sync with `listings/to.iris.games.json`. Use the live game catalog for the first image. Capture gameplay in a fresh emulator profile. Reopen a saved 3D world after an app update as well as running the offline check.

Verify the certificate against the prior release, version code, architecture, APK signature and alignment. Keep signing credentials outside the checkout. Use zsp 0.4.10 with the release commit. Check the listing against the reviewed source before publishing. The Iris App Store reader requires an explicit `.png` suffix on Iris CDN artwork. Verify each downloaded file against the SHA-256 in its URL. Keep the APK and release references unchanged when editing listing text or artwork.
