# Iris Games for Windows x64

Haps target `x86_64-pc-windows-msvc` using Credential Manager, native graphics (`wgpu`), and SDL3 (Haps can register `iris-games:`; HTTPS stays in the browser). On DirectX 12 software adapters (WARP), games automatically fall back to the standard renderer to avoid slow CPU shader compilation.

## Rebuild

From a clean checkout on Windows x64 in a signed-in desktop session, with Rust 1.99.0 MSVC (`wasm32-unknown-unknown`), VS 2022 C++ tools (17.14.37216.2), Windows SDK 10.0.26100.0, and Python 3 (3.13.11) on `PATH`:

```powershell
powershell.exe -NoProfile -File native/windows/build.ps1
powershell.exe -NoProfile -File native/windows/smoke.ps1
```

SHA-256-verifies [SDL3 3.4.22 VC](https://github.com/libsdl-org/SDL/releases/tag/release-3.4.22), links the MSVC runtime statically, and embeds the version/icon resource. Keep all five files in `native/windows/dist` together (EXE, `SDL3.dll`, icon, notice files; EXE has no Authenticode signature). `smoke.ps1` runs 15 hidden frames of Star Catch with silent audio and temporary storage, and checks invalid URI rejection.

See [desktop controls](../desktop/README.md#controls-and-shortcuts) for gameplay and shortcuts.
