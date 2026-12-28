# Iris Games for Windows x64

The Haps target is `x86_64-pc-windows-msvc`. The app uses the Windows credential store, native graphics and SDL3 for the window and devices. Haps can register the `iris-games:` protocol. Regular HTTPS links stay in the browser.

On Windows systems using DirectX 12 software rendering (WARP), games use the standard renderer. This skips optional lighting shaders that can take minutes to compile on the CPU. Hardware graphics adapters still use the game's optional shaders.

## Rebuild

Use a clean checkout on Windows x64 with Visual Studio 2022 C++ tools, Windows SDK 10.0.26100.0, Rust 1.99.0 MSVC with the `wasm32-unknown-unknown` target, and Python 3 on PATH. The release build uses Visual Studio 17.14.37216.2 and CPython 3.13.11. Run from the repository root in PowerShell. Use a signed-in Windows desktop session for the graphics smoke check. A noninteractive service session has no window surface.

```powershell
powershell.exe -NoProfile -File native/windows/build.ps1
powershell.exe -NoProfile -File native/windows/smoke.ps1
```

The build verifies [SDL3 3.4.22 for Visual C++](https://github.com/libsdl-org/SDL/releases/tag/release-3.4.22) against the archive SHA-256 in the script. It uses the repository Cargo lockfile and links the MSVC runtime statically. The icon contains five PNG sizes from the same `public/games.svg` and `native/macos/tools/icon.swift` artwork as the Mac app. The SDK resource compiler embeds it in the executable along with the package version.

The five release files are in `native/windows/dist`. Keep the executable, SDL3 DLL, icon and both notice files together. The EXE has no Authenticode signature. Toolchain changes can affect binary reproducibility. Compare the package files and executable metadata directly before claiming a match.

The smoke script plays 15 frames of Star Catch with a hidden window, a silent audio device and temporary game storage. It checks that invalid scheme arguments are rejected. It leaves file associations and user profiles unchanged.

See [desktop controls](../desktop/README.md#play) for gameplay and multiplayer.
