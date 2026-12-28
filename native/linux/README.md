# Linux release builds

Build from a clean repo root on Apple Silicon or Linux with Rust 1.99.0 (`wasm32-unknown-unknown`, `x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`), `cargo-zigbuild` 0.24.1, Zig 0.17.1, CMake, `pkg-config`, `curl`, `ar`, `tar` (xz), `shasum`/`sha256sum`, host C compiler + `libexpat` headers (or `wayland-scanner`), and Python 3.

```sh
bash native/linux/build.sh x86_64
bash native/linux/build.sh aarch64
```

Builds the locked workspace, Star Catch, and static SDL3 3.4.22 (`libSDL3.a` with runtime `dlopen` for Wayland, X11, PipeWire, PulseAudio, ALSA, D-Bus, udev). `inputs.sh` SHA-256-verifies SDL3, Wayland, and Debian 13 header/D-Bus inputs; build cache lives in `.work/linux-target`.

Output in `native/target/linux-<arch>/`: `iris-games-desktop` and `THIRD_PARTY.txt`. Runtime needs glibc ≥ 2.38, `libdbus-1`, Vulkan or GLES, a system font (`fc-match` or standard paths), and Secret Service for saved profiles (no system `libSDL3` needed).

## Smoke check

```sh
bash native/linux/smoke.sh --check-binary native/target/linux-x86_64
bash native/linux/smoke.sh native/target/linux-x86_64
bash native/linux/smoke.sh native/target/linux-x86_64 --game /path/to/game
```

Verifies `DT_NEEDED`, rejects invalid `iris-games:` URIs, and runs 15 frames of Star Catch on Xvfb or headless Weston (`SDL_AUDIO_DRIVER=dummy`). `--game <folder>` also tests solo launch and (when `multiplayer: true`) a 2-player FIPS session.
