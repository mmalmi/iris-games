# Linux release builds

Build from the repository root on Apple Silicon (or Linux) with Rust 1.99.0, cargo-zigbuild 0.24.1, Zig 0.17.1, CMake, pkg-config, curl, ar, tar with xz support, shasum/sha256sum, a host C compiler with libexpat headers (or `wayland-scanner`), and Python 3. Install the Rust targets `wasm32-unknown-unknown`, `x86_64-unknown-linux-gnu` and `aarch64-unknown-linux-gnu`. Use a clean checkout for each release.

```sh
bash native/linux/build.sh x86_64
bash native/linux/build.sh aarch64
```

The scripts build the locked Rust workspace, its offline game, and a static archive of upstream SDL3 3.4.22 (`libSDL3.a`) compiled with runtime `dlopen()` backends for Wayland, X11, PipeWire, PulseAudio, ALSA, D-Bus, and udev. `inputs.sh` verifies SDL3, Wayland, and Debian 13 header/D-Bus `.deb` inputs against pinned SHA-256 digests before extraction. No Debian package is installed on the build host or shipped in the release. Cargo and build inputs are cached in `.work/linux-target`.

Each `native/target/linux-<architecture>/` contains `iris-games-desktop` and `THIRD_PARTY.txt`. Runtime requirements include glibc 2.38 or newer, `libdbus-1`, a Vulkan or GLES driver, and a system font (discovered from standard Debian/Ubuntu/Arch/Fedora paths or `fc-match`). No system `libSDL3` installation is required. A Secret Service provider is needed for saved sign-ins.

## Smoke check

Verify binary portability (from macOS or Linux) and run X11/Wayland smoke checks on Linux with `native/linux/smoke.sh`:

```sh
bash native/linux/smoke.sh --check-binary native/target/linux-x86_64
bash native/linux/smoke.sh native/target/linux-x86_64
bash native/linux/smoke.sh native/target/linux-x86_64 --game /path/to/quake
```

On a Linux desktop or minimal container with Xvfb or headless Weston, `smoke.sh` verifies `DT_NEEDED` dependencies, rejects invalid `iris-games:` app links, and runs Star Catch for 15 frames with temporary storage and SDL's silent audio driver (`SDL_AUDIO_DRIVER=dummy`). Passing `--game <folder>` also tests loading that package solo and, when `multiplayer: true`, hosting and joining a 2-player FIPS session.
