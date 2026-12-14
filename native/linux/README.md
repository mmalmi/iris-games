# Linux release builds

Build from the repository root on Apple Silicon with Rust 1.99.0, cargo-zigbuild 0.24.1, Zig 0.17.1, pkg-config, curl, ar, tar with xz support, shasum and Python 3. Install the Rust targets `wasm32-unknown-unknown`, `x86_64-unknown-linux-gnu` and `aarch64-unknown-linux-gnu`. Use a clean checkout for each release.

```sh
bash native/linux/build.sh x86_64
bash native/linux/build.sh aarch64
```

The scripts build the locked Rust workspace and its offline game. The Linux link inputs are the SDL3 3.2.10 and D-Bus 1.16.2 shared objects from Debian 13. `inputs.sh` verifies each Debian package against its pinned SHA-256 digest before extraction. No Debian package is installed on the build host or included in the release. Cargo and link inputs are cached in `.work/linux-target`.

Each `native/target/linux-<architecture>/` contains `iris-games-desktop` and `THIRD_PARTY.txt`. Runtime requirements include glibc 2.38 or newer, SDL3, libdbus-1, a Vulkan driver, and a standard sans serif font. A Secret Service provider is needed for saved sign-ins. On Debian 13, install `libsdl3-0`, `libdbus-1-3`, `libvulkan1`, `mesa-vulkan-drivers` and `fonts-dejavu-core` or the equivalents for the system GPU.

## Smoke check

In a Linux desktop session, run `iris-games-desktop --smoke`. In a minimal Debian 13 test environment with Xvfb, xauth and Mesa's software Vulkan driver, use the following command as an unprivileged user. The player runs Star Catch for 15 frames with temporary storage and exercises SDL's silent audio driver.

```sh
SDL_VIDEO_DRIVER=x11 SDL_AUDIO_DRIVER=dummy WGPU_BACKEND=vulkan \
  xvfb-run -a ./iris-games-desktop --smoke
```
