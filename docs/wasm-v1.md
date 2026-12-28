# wasm-v1 reference

Iris runs `game.wasm` in a browser worker or the native player’s WebAssembly interpreter. The module reads input and writes commands in linear memory; the host handles rendering, audio, storage, and connections. Games cannot choose network endpoints.

## Files and limits

- `game.json` (≤ 256 KiB): requires `engine` (`"wasm-v1"`), `title` (1–48 chars), and `objective` (1–120 chars). Unknown fields fail validation.
- Optional [manifest fields](../src/sandbox/spec.ts): `controls` (≤ 256 `{action, key}`), `memoryMiB` (int `1`–`2048`, default `128`), `assets` (≤ 256), `lazyAssets` (≤ 1,024, disjoint from `assets`), `assetSources` (optional map of declared `assets`/`lazyAssets` paths to `{ "url": "htree://nhash1…", "size": <bytes> }` canonical CHK Hashtree files, keeping binaries out of Git and Haps catalogs), `pointerLock` (`false`), `multiplayer` (`false`), `touchControls` (`none` direct tap/pointer | `dpad` virtual stick + buttons | `fps` move stick + look drag + action buttons adapted from `controls`), `netMode` (`host` fixed host/clients | `mesh` P2P shared world ≤ 9 players | `elected` shared world with automatic host failover), `maxPlayers` (`2`–`64`, capped at `9` in `mesh`), `saveFormat` (optional advisory save compatibility tag, 1–64 chars `[a-z0-9._/-]`, e.g. `"iris-worlds/v1"`, so compatible forks can offer to copy or share a save folder after explicit player approval). First listed value is the default.
- `game.wasm` (≤ 64 MiB): numeric core WebAssembly (including deterministic SIMD128; relaxed SIMD rejected) with zero imports, no start function, one bounded unshared 32-bit memory fitting `memoryMiB` (64 KiB/page; in Rust pass `-C link-arg=--max-memory=<bytes>`, e.g. `201326592` for `192` MiB), and at most one bounded `funcref` table (≤ 65,536 entries). See [module checks](../src/wasm-policy.ts).
- `assets` / `lazyAssets` / `assetSources`: unique relative paths under `assets/` using `[a-z0-9_-]` segments and `.png`, `.webp`, or `.pak` extensions (≤ 256 chars). Limits: image ≤ 64 MiB (keep ≤ 8192×8192 px, clamped to device max texture size, and total eager decoded RGBA ≤ 256 MiB for native), `.pak` ≤ 1 GiB (eager `.pak` also ≤ `memoryMiB`; lazy `.pak` is decoupled from `memoryMiB` for byte-range streaming), total package ≤ 4 GiB. Slots start at `1` (`assets`, then `lazyAssets`). `lazyAssets` stay unloaded until requested via host I/O (no extra permissions) so selectable graphics tiers and chapters download only when needed; reuse allocations across `load_asset` calls or stream slices with op `2` (`IO_OP_PKG_READ`). Any declared path can optionally map in `assetSources` to `{ "url": "htree://nhash1…", "size": <bytes> }` (canonical CHK-encrypted Hashtree object with no paths, server hints, or randomized keys) so web and native players stream the file directly from cache, P2P peers, and Blossom mirrors without committing binary assets to Git or re-packing them into every Haps release. Local files in `stage/assets/` override `assetSources` during local development, and traditional bundled `stage/assets/` packages remain fully supported.
- Payload hygiene: every file in `stage/` must be non-executable (`0644`), and only `game.json`, `game.wasm`, and declared local assets may appear in `stage/`. Keep `game.wasm`, large binary assets (use `assetSources`), source, JS, `haps.toml` (keep `memoryMiB` out of `haps.toml`), `listings/`, and store artwork (`htree://nhash1…`) out of Git / `stage/` as appropriate.

```json
{
  "engine": "wasm-v1",
  "title": "Star Catch",
  "objective": "Catch five stars in a row.",
  "controls": [{ "action": "Catch", "key": "Space" }]
}
```

From an [Iris Games](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games) checkout (`htree://npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games`), run `pnpm games check <stage>` to validate, `pnpm games format` for package and artwork rules, or `pnpm games reference` for the full guide and ABI.

## Required exports

- `memory`: holds the header and all I/O buffers. Little-endian; 4-byte alignment for word buffers; offsets/lengths are bytes unless marked as counts.
- `init(seed: i32, role: i32) -> i32`: returns the 8-byte-aligned offset of a 128-byte `AbiHeader` with separate 128-byte `InputState` and `SceneState` buffers. Zero unused fields.
- `step(dt_ms: f32) -> i32`: reads input, advances simulation and audio from `dt_ms` (up to 100 ms; keep fractional PCM sample counts between steps), and fills output buffers (host clears output lengths/counts before each step). Return bitwise OR of:
  - `1` (`STEP_RENDER`): render frame.
  - `2` (`STEP_POINTER_LOCK`): request pointer lock (requires `pointerLock: true`; first canvas click captures mouse; clear for menus).
  - `4` (`STEP_SAVE_DIRTY`): trigger save (`write_save`).
  - `8` (`STEP_OPEN_MULTIPLAYER`): open Multiplayer menu (requires fresh press and `InputState.flags & 16`).
  - `16` (`STEP_QUIT`): return to previous view/store (requires fresh press and `InputState.flags & 32`; keep an in-game fallback without flag 32).
  - `32` (`STEP_TOUCH_GESTURES`): in web touch mode (`InputState.flags & 2`), hides virtual controls; tap emits left click on release, 1-finger drag sends pointer position/deltas + left held without press, pinch sends fractional wheel delta (negative on spread, no click after pinch). Clear to restore manifest controls.
  - `64` (`STEP_TEXT_INPUT`): requests Unicode/IME text input into `InputState` offsets `92..128` (releases pointer lock, opens software keyboard on touch/native, suppresses game shortcuts). Clear when done typing.
  - `128` (`STEP_TOUCH_POINTS`): the game draws its own touch controls. Return it only while `InputState.flags & 65536` is set. The host hides its virtual controls and reports every canvas touch in [`TouchState`](#touchstate) without turning it into stick, look, pointer or key input. It takes precedence over `STEP_TOUCH_GESTURES`. Clear to restore manifest controls.

## AbiHeader

All fields are `u32`. Multiple offsets list fields in order.

| Byte offsets | Fields | Value or limit |
| --- | --- | --- |
| 0, 4 | magic, version | `0x5741534D`, `1` |
| 8, 12 | input_ptr, scene_ptr | InputState, SceneState |
| 16, 20 | mesh_ops_ptr, mesh_ops_len | 1 MiB (≤ 8192 ops/step) |
| 24, 28 | tex_ops_ptr, tex_ops_len | 16 KiB (≤ 1024 ops/step) |
| 32, 36 | draws_ptr, draws_count | ≤ 65,536 draws, 80 B each |
| 40, 44 | hud_ptr, hud_len | 1 MiB, ≤ 8192 commands (text ≤ 1024 B) |
| 48, 52 | audio_ptr, audio_count | ≤ 128 cues, 20 B each |
| 56, 60, 64 | net_in_ptr, net_in_cap, net_in_len | 1 MiB |
| 68, 72, 76 | net_out_ptr, net_out_cap, net_out_len | 1 MiB |
| 80, 84 | save_ptr, save_cap | 4 MiB |
| 88, 92, 96 | pcm_ptr, pcm_frames, pcm_rate | ≤ 16,384 stereo i16 frames, 8000–48000 Hz |
| 100, 104, 108 | io_in_ptr, io_in_cap, io_in_len | 1 MiB host I/O response slab |
| 112, 116, 120 | io_out_ptr, io_out_cap, io_out_len | 1 MiB host I/O request slab |
| 124 | touch_ptr | optional 4-byte-aligned, zeroed 128-byte [`TouchState`](#touchstate); `0` when the game has none |

## InputState

| Byte offsets | Fields | Type and meaning |
| --- | --- | --- |
| 0, 4, 8 | width, height, dpr | `u32` CSS pixels, `f32` device pixel ratio |
| 12 | flags | `u32` masks: `1` pointer locked, `2` touch mode, `4` active, `8` world-only load, `16` multiplayer menu, `32` quit supported, `64` inline HUD peer tokens, `128` `TEX_INDEXED`, `256` `INPUT_SKIP_RENDER` (hidden/headless), `512` item picker, `2048` Unix seconds, `4096` `HUD_CLIP`, `8192` Unicode/IME text input, `16384` file upload, `32768` World Tree I/O, `65536` `TouchState` valid this step |
| 16, 20 | keys_lo, keys_hi | `u32` held keys |
| 24, 28 | keys_pressed_lo, keys_pressed_hi | `u32` new presses (`Space` = `16` in low word; `CapsLock` = bit `23` in high word) |
| 32, 36, 40, 44, 48 | dx, dy, x, y, wheel | `f32` pointer deltas, position, wheel |
| 52 | mouse_buttons | `u32` held (`1` L, `2` R, `4` M); `<< 8` for new presses (`256` = tap/left press) |
| 56, 60 | touch_move_x, touch_move_y | `f32` analog movement (`-1..1` L/R, D/U) from touch stick or gamepad left stick |
| 64, 68, 72, 76 | role, peer_id, peer_count, connected | `u32` session state (`role`: `0` solo, `1` host, `2` client, `3` mesh) |
| 80 | time_ms | `f64` elapsed ms |
| 88 | unix_seconds | `u32` UTC Unix seconds when `flags & 2048` is set |
| 92, 93, 96 | text_len, text_flags, text_utf8 | `u8` byte count (`0..32`), `u8` flags (`1` Backspace, `2` Enter, `4` Escape, `8` IME composing), `[u8; 32]` UTF-8 input when `STEP_TEXT_INPUT` is active |

Use `time_ms`/`dt_ms` for gameplay. `unix_seconds` can jump and differs between peers: ignore when flag `2048` is unset, cap offline progress, keep authority with the host, and never send device timestamps to peers.

## TouchState

Games that set `touch_ptr` can draw and handle their own touch controls instead of the manifest `touchControls`. In touch mode the host sets `InputState.flags & 65536` and writes this buffer before every step. It holds no touches until the game returns `STEP_TOUCH_POINTS`. Hosts that never set the flag keep the manifest controls, so keep them playable.

| Byte offsets | Fields | Type and meaning |
| --- | --- | --- |
| 0 | count | `u32` touches listed (`0`–`10`) |
| 4 + 12·i | id, flags | `u16` id, stable for the life of the touch and reused afterwards; `u16` flags: `1` began since the last step, `2` ended since the last step (listed one final time at its last position) |
| 8 + 12·i, 12 + 12·i | x, y | `f32` canvas position in CSS pixels |

A touch that begins and ends between two steps is listed once with both flags. All touches end when the game pauses or loses focus. The stick, look, pointer, wheel and key fields carry no touch input in this mode; gamepad and keyboard input still arrive as usual.

**Gamepads** work automatically on web and native (no manifest flag, single active pad). Left stick writes unit-clamped analog movement (`0.18` deadzone) to `touch_move_x`/`touch_move_y` — prefer it when nonzero rather than adding to WASD, since native also mirrors stick thresholds to WASD/arrows. Right stick adds to `dx`/`dy`; R2/L2 map to `mouse_buttons` left/right (threshold `0.25`); Start toggles the Iris overlay; buttons map to `keys_lo` (`A`→`Space`, `B`→`Escape`, `X`→`KeyE`, `Y`→`KeyF`, `L1`→`ShiftLeft`, `R1`→`Enter`, `Select`→`Tab`, `L3`→`ControlLeft`, `R3`→`KeyR`, D-pad→arrows).

## Drawing in 2D

Use CSS pixels from top-left; colors are `u32` `0xAABBGGRR`. Append commands at `hud_ptr`, set `hud_len`, and return `1`.

- **Rectangle** (24 B): `u16 op = 1` (`HUD_RECT`), `u16 0`, `f32 x, y, w, h`, `u32 color`.
- **Sprite** (44 B): `u16 op = 2` (`HUD_SPRITE`), `u16 tex_id`, `f32 x, y, w, h, u0, v0, u1, v1`, `u32 tint`.
- **Text** (28 B): `u16 op = 3` (`HUD_TEXT`), `u8 align` (`0` left, `1` center, `2` right), `u8 flags` (`1` bold, `2` shadow), `f32 x, y, size`, `u32 color`, `u32 utf8_ptr`, `u32 byte_len` (≤ 256).
- **Clip** (20 B, when `InputState.flags & 4096`): `u16 op = 4` (`HUD_CLIP`), `u16 0`, `f32 x, y, w, h`. Positive `w`/`h` clips subsequent HUD commands to that CSS-pixel rect; `w <= 0` or `h <= 0` clears clipping.

**Multiplayer player names** (display-only; games receive no profile data):
- Separate `HUD_TEXT` for peer IDs `0..62` (actual peer ID, host = `0`): set `flags = style | ((peer_id + 1) << 2)` (`style` `0..3`), keep a readable fallback string, and reserve ~9× font size width.
- Inline tokens (only when `InputState.flags & 64` and upper 6 bits of `flags` are `0`): embed `\x1e<peer_id>:<fallback>\x1f`. The host substitutes each player’s display name (or coolname) when **Show players in game** is on.

See [Star Catch](https://games.iris.to/examples/star-catch/game.rs) and the [ABI source](https://games.iris.to/docs/wasm-abi.txt) for key masks and exact `SceneState`, `MeshOp`, and `TexOp` layouts.

## Drawing in 3D

`SceneState` (128 B) holds column-major `view_proj` (0), `camera_pos` (64), `flags` (76: `1` fog, `2` sky gradient, `256` custom GPU uniforms, `512` bone palette tail, bits `10..=11` internal 3D render-resolution mode for `iris.gpu.v1`: `0` Auto adaptive scaling, `1` Native 100%, `2` 75%, `3` 50%), `sun_dir` (80), `fog_near`/`fog_far` (92, 96), and `0xAABBGGRR` colors `sky_top` (100), `sky_horizon` (104), `fog` (108), `sun` (112), `ambient` (116). Leave zeroed for a black background.

Upload meshes once (`MAX_MESHES = 32,768`, ≤ 1,048,576 vertices / ≤ 3,145,728 `u32` indices per mesh) and textures (`MAX_TEXTURES = 1,024`, ≤ 8192×8192 px), then emit 80-byte `DrawCall`s each frame:
- **Vertex** (36 B, or 44 B with `MESH_SKINNED = 32`): `f32 pos[3], normal[3], uv[2]`, `u32 color` (plus `u8 joints[4], u8 weights[4]` when skinned; WebGL/standard renderers draw skinned meshes in rest pose).
- **DrawCall** (80 B): `u32 mesh_id, flags, tint, tex_override`, column-major `f32 model[16]`. Flags: `1` translucent, `2` unlit, `4` double-sided, `8` overlay, `16` alpha cutout, `32` lines (upper 16 bits carry `boneBase` for skinned `iris.gpu.v1` draws). `tex_override` low 16 bits override albedo (`0` = mesh default); high 16 bits optionally select an auxiliary material texture (`auxTexture: true`).
- **Indexed textures** (`TEX_INDEXED = 8`, when `InputState.flags & 128`): combine `TEX_NEAREST | TEX_INDEXED` (no `TEX_MIPMAP`) with `1024 + w * h` bytes (256 RGBA8 palette + 8-bit indices); fall back to RGBA8 (`w * h * 4`) without flag 128.

### Optional WebGPU / native wgpu rendering

WebGPU and native `wgpu` players accept one optional `iris.gpu.v1` WASM custom section containing UTF-8 JSON (within the 64 MiB `game.wasm` cap): `{ world, lens, field?, reflection?, localShadow?, cutoutShadow?, cutoutSolid?, cutoutPrepass?, splitSolid?, skinning?, auxTexture?, gbuffer?, postScene?, lights?, lampShadow?, lamps?, lampCull?, uniformBytes?, lightsBytes?, temporal?, giHalf? }` with WGSL strings and optional flags/sizes. Keep standard mesh/texture draws for WebGL and low-end fallback; unsupported devices, validation errors, or device loss fall back automatically (**F8** toggles).

Set `SceneState.flags |= 256` and write 4-byte-aligned game uniform pointer/length (multiple of 16, ≤ 65,456 B, or up to `65456 + 65536 + 1048576` B with `SceneState.flags |= 512` to append dynamic lights and/or bone/palette matrices past the uniform block) at `SceneState` offsets `120` and `124`. `uniformBytes` defaults to `4096` and may be any multiple of 16 in `16..=65456` (clamped by device `maxUniformBufferBindingSize - 80`; GLES 3.0 devices floor at 16 KiB). `lightsBytes` defaults to `1024` and may be any multiple of 16 in `16..=65536`. With `lights: true`, bytes `uniformBytes..uniformBytes + lightsBytes` upload to the dynamic lights storage buffer (zero-padded when shorter) and `skinning: true` palette matrices begin at `uniformBytes + lightsBytes`; with `skinning: true` alone, palette matrices begin at `uniformBytes`. The uniform buffer starts with `mat4x4f viewProj` (0) and `vec4f(camera.xyz, renderWidth)` (64); game uniforms begin at byte `80`.

Extended draw flags: `64` alternate opaque pass (`splitSolid`), `256` sky, `512` reflection, `1024` omit fallback draw, `2048` force opaque, `4096` directional shadow, `8192` local shadow, `16384` field (fullscreen triangle with instance index; casts shadow via mesh), `32768` local-lamp shadow (`lampCull`). Opaque draws are sort-packed into contiguous GPU instanced calls. Limits: 65,536 draws, 32 fields, 64M vertex/index elements/frame (including shadows), and device-scaled resident GPU memory (desktop: 512 MiB each for geometry and textures / 1 GiB combined native; mobile/Android: 256 MiB each / 512 MiB combined).

- `world` bindings: group 0 `0..6` = scene uniforms, read-only vertex-stage storage of 96-byte draw instances (`mat4x4f model`, `vec4f tint`, `vec4u(meshId, texId, reflectionBit | (boneBase << 1), pass 0/1/2)`), directional depth, comparison sampler, reflection texture, local depth, repeat sampler, plus optional binding `7` (`var<storage, read> palette: array<mat4x4f>`) when `skinning: true`, optional fragment-stage binding `8` (`lightsBytes` dynamic lights read-only storage, default 1024 B) when `lights: true`, and optional fragment-stage binding `9` (`texture_depth_2d`, 512×512 local-lamp shadow map rendered from directional shadow casters via `lampShadow` / `skinLampShadow`) when `lampShadow: true` (with `lamps: 2..4` the map is 2048×2048, or 1024×1024 on phones, and lamp `k` fills the quarter at `(k & 1, k >> 1)` via `lampShadow1` / `skinLampShadow1` and so on); group 1 = material texture + sampler (+ optional binding `2` auxiliary material texture when `auxTexture: true`). Vertex entries: `shadow`, `vertex`, optional `localShadow`/`lampShadow` (plus `skinVertex`, `skinShadow`, optional `skinLocalShadow`/`skinLampShadow`/`skinCutoutShadow` with attributes `0..5` when `skinning: true`); attributes `0..3` match Vertex. Fragment entries: `fragment`, `skyFragment`, `mistFragment`, optional `mirrorFragment`, optional `cutoutSolidFragment` (`cutoutSolid: true`; together with `cutoutPrepass` or `splitSolid` it also gets an opaque depth prepass and equal-depth shading, so mark the vertex position `@builtin(position) @invariant`), optional `cutoutPrepassFragment` (`cutoutPrepass: true` alongside `cutoutSolid: true`, depth-only alpha-test prepass inside the z-prepass pass so `cutoutSolidFragment` also shades at equal depth with zero overdraw), optional `solidFragment` + `altSolidFragment` (`splitSolid: true`, routing opaque draws without/with draw flag `64` to separate fragment entry points while older hosts continue calling `fragment`); fields use `fieldVertex`/`fieldFragment`. Write HDR color (plus `@location(1) rgba8unorm` G-buffer when `gbuffer: true`, cleared to `(0.5, 0.5, 1, 0)` with translucent blending on `mistFragment`; reflection passes stay single-target); depth ranges are `0.02..1` (meshes) and `0..0.02` (overlays).
- With `cutoutShadow: true`, directional casters (4096) with mesh flag 1 or draw flag 16 use `cutoutShadow` (vertex) and `cutoutFragment` (fragment with no color outputs). Use the same positions, UVs and alpha cutoff as the visible surface. Discard gaps to leave depth untouched. Group 0 exposes only bindings 0 and 1 (+ 7 for `skinCutoutShadow`), group 1 is the usual material. Other directional casters and older hosts use `shadow`. Local shadows are unchanged.
- `lens` entries: `screen` + fragments `copy`, `tent`, `bright`, optional `resolve` (when `temporal: true`), and `lens` (fullscreen triangles; group 0 = `0` source texture, `1` sampler, `2` bloom texture on final pass, plus optional fragment-stage `3` scene uniforms when `postScene: true`, and `4` G-buffer + `5` half-res 4-mip radiance pyramid when `gbuffer: true`). With `temporal: true`, the host applies 8-phase Halton(2,3) sub-pixel projection jitter to `viewProj`, retains the full-res 24-bit hardware depth buffer, runs `resolve` into ping-pong `rgba16float` history textures with bindings `0` current HDR color, `1` sampler, optional `3` scene uniforms, optional `4` G-buffer + `5` radiance, `6` previous history, `7` `texture_depth_2d` depth, and `8` 208-byte `Temporal` uniform (`curVp`, `prevVp`, `invVp`, `vec4f(jitterX, jitterY, historyValid, frameIndex)`), and feeds resolved HDR into `bright` and `lens`.
- Standard render-stage WGSL is accepted (no per-stage byte cap beyond 64 MiB WASM); compute stages, extensions, atomics, and `while`/`loop` are rejected.

## Audio

- **Cues** (`audio_ptr`, ≤ 128 × 20 B): `u16 kind` (`1` sine, `2` triangle, `3` square, `4` bandpass noise, `5` sine chime `freq → 1.25×`), `u16 0`, `f32 freq` (40–4000 Hz), `f32 dur_ms` (20–1200), `f32 gain` (0–0.85), `f32 pan` (`-1..1`).
- **PCM** (`pcm_ptr`, ≤ 16,384 stereo `i16` frames, `8000–48000` Hz): generate samples matching elapsed `dt_ms` across steps.

## Optional exports, multiplayer, and host I/O

- **Assets**: `alloc_asset(len: i32) -> i32` reserves linear memory for a `.pak` before `init`; host copies bytes and calls `load_asset(slot: i32, ptr: i32, len: i32) -> i32` (nonzero = ok). Host decodes image assets directly as textures.
- **Saves**: `write_save() -> i32` writes ≤ `save_cap` (max 4 MiB) at `save_ptr` and returns byte length; host restores bytes there before `load_save(len: i32) -> i32` (nonzero = ok; validate completely before mutating state; `InputState.flags & 8` during `load_save` marks a shared-world load so local player state can be preserved). Games may optionally emit a canonical `IHT1` sharded tree container (`b"IHT1"`, `u32` entry count `1..=4096`, then strictly UTF-8-sorted entries of `u16 path_len` + relative UTF-8 path + `u32 data_len` + raw bytes); the host stores each entry in an Iris-Drive-compatible nested CHK-encrypted Hashtree directory (`whole_file_hash` link metadata, optional `.hashtree/root.json` `DriveRootMeta` causal metadata and `.hashtree/tombstones/<path>` deletion markers) so unchanged models, spatial/LOD cells, and plans deduplicate across IndexedDB, Merkle-diffed Blossom pushes, FIPS peer block sync, and causal multi-writer merges (`hashtree-merge`).
- **Network frames** (`net_in` / `net_out`): `u16 peer_id` (`65535` = broadcast), `u8 kind` (`0` data, `1` join, `2` leave) / `reliable`, `u8 flags` / `channel`, `u16 payload_len` (≤ 65,000), `u16 0`, followed by payload padded to 4 bytes (trailing padding on the final outgoing frame is optional). Read `InputState.role` every step.
- **Host I/O frames** (`io_out` / `io_in`, ≤ 128 requests/step): 12-byte header `u32 req_id`, `u16 op` (in `io_in`: `status`: `0` ok, `1` not found, `2` denied, `3` invalid, `4` quota, `5` error), `u16 flags` (in `io_in`: echoed `op`), `u32 payload_len` (≤ 240 KiB), payload padded to 4 bytes.
  - Always-allowed ops: `1` load full `lazyAssets` slot (`u32 slot`: `.pak` delivers via `alloc_asset`/`load_asset`; `.png`/`.webp` decodes directly into GPU texture `slot`), `2` read byte range (`u32 slot, offset, len`), `5` query status (`u32 perm_mask, used_kib, quota_kib`), `13`–`16` World Tree I/O (when `InputState.flags & 32768`), and `19` read / `20` write the game’s own settings (read: empty request, status `1` until something is kept; write: 1..4,096 opaque bytes). Settings are one device-local record per game for all its worlds, roles, and accounts, apart from saves and never synced: keep graphics, controls, and sound there. Older hosts answer `3`.
  - Allowed by default (revocable per game in Permissions, no prompt): `3` read content-addressed storage (`[u8;32] hash, [u8;32|33] key, u32|u64 offset, u32 len` — 72/73 B for `u32` offset or 76/77 B for `u64` offset; returns decrypted raw/directory node bytes in 1 fetch or chunked file byte ranges; Storage Read), `8` named local storage resolve, `9` social graph, `11` public Nostr profiles.
  - Permissioned ops (off by default): `4` write local extra storage (raw bytes ≤ 240 KiB, 32 MiB/game quota, returns `[u8;32] hash`; Storage Write), `6`–`7` named local storage retain/release, `10` item picker, `12` file upload.

### World Tree I/O (scalable saves > 4 MiB)

When `InputState.flags & 32768` is set, ops `13`–`16` (`flags = 0`, no extra permission prompts) read and write files directly in the active world’s Iris-Drive-compatible CHK-encrypted Hashtree directory (**1 GiB** total, **64 MiB**/file, **65,536** files; relative UTF-8 paths ≤ 256 B, depth ≤ 16; `.hashtree/*` and `world.save` reserved). Keep hot state/index in `write_save()` (stored at `world.save`, ≤ 4 MiB) and offload models, spatial/LOD cells, climate, and wildlife to world files: only `world.save` loads on boot, while world files stream lazily on demand from IndexedDB, FIPS peers, and Blossom and rewrite only modified Merkle branches (`O(depth)`). `WRITE`/`DELETE` require solo, host, or mesh role (denied for clients; clients still `LIST`/`READ` the host’s latest announced root).

| Op | Request payload (LE) | Success response (`status = 0`) |
| --- | --- | --- |
| `13` List | `u16 prefix_len`, UTF-8 prefix (`""` = all), `u32 start_index`, `u16 max_entries` (`0` = fill) | `u32 total, next_index`, `u16 count`, repeated `(u16 path_len, path, u64 size, [u8;32] content_hash)` |
| `14` Read | `u16 path_len`, UTF-8 path, `u32 offset`, `u32 len` (`1..=245,752`) | `u64 total_size`, slice bytes |
| `15` Write | `u16 path_len`, UTF-8 path, `u32 offset`, `u32 total_len`, chunk bytes (single-shot or sequential streaming up to 64 MiB) | `u8 committed`, `[u8;32] content_hash`, `u32 used_kib, quota_kib` |
| `16` Delete | `u16 path_len`, UTF-8 path | `u32 used_kib, quota_kib` |

## Named local storage

Shares the 32 MiB per-game extra storage quota. Frame names as `u8 len` + `1..64` case-sensitive `[A-Za-z0-9._-]` bytes. Never include endpoints, paths, or decryption keys in a manifest.

| Op | Permission | Payload after name | Success response |
| --- | --- | --- | --- |
| 6 Retain / replace | Storage Write | 32 B root hash + 0..4095 dependency hashes | Empty |
| 7 Release | Storage Write | Empty | Empty |
| 8 Resolve | Storage Read | Empty | 32 B root hash |

Write blocks with op `4` (≤ 240 KiB each), then submit op `6` with all hashes (root first; ≤ 4,096 hashes/manifest, ≤ 128 names, ≤ 16,384 distinct refs across names). On restart, resolve with op `8` and read via op `3` with a zero key. Identical blocks deduplicate; replacing or releasing garbage-collects unreferenced blocks; a missing block keeps the old root intact. Extra storage is opaque, device-local, and excluded from save pins/export/cloud sync — keep essential state in the regular save or provide recovery.

### Social graph

Trigger op `9` from a player action (`flags = 0`, `u32 byte_offset` starting at `0`, incrementing by `245,760` until the total byte count from page 0 is read; reserve `245,772` B inbox). Poll op `5` bit 3 while displaying; discard all pages and derived data on revocation or failure. Never write snapshots to saves, multiplayer messages, or analytics.

Version 2 format (little-endian, packed; empty payload requests legacy v1):
- Header: `[2, public, 0, 0]`, `u32 total_bytes`, `u32 key_count` (`1..131,072`), `u32 link_count` (`0..4,194,304`). `public = 1` means signed out (node 0 = Iris public root); `0` means node 0 = player. Muted/overmuted profiles are excluded.
- Nodes in order: `[u8; 32] pubkey`, `u8 name_len` (`1..48`) + UTF-8 name, `u32 out_count`, `out_count × u32 target_idx`. Validate counts, bounds, no self-links, and no trailing bytes.

### Public Nostr profiles

After reading a graph, send op `11` (`flags = 0`, 1–16 × 32 B pubkeys from the snapshot). Response: `[1, count]`, then per key either `255` (pending) or two `u8`-length-prefixed UTF-8 strings (`display_name`, `name`, 0–48 B each; empty = unavailable). Poll pending keys ≥ 0.5 s apart (max 512 new lookups/snapshot); discard on revocation.

### Item picker

When `InputState.flags & 512` is set, send op `10` (empty payload, `flags = 0`) on a fresh press/click; reserve `245,772` B inbox. The host opens the [3D item catalog](items.md) and returns only the user-approved mesh (status `2` cancel, `3` invalid, `4` no space). Keep packaged/saved models working without flag 512.

Success payload and `pnpm games model` output (little-endian, packed, metres, +Y up, bottom-center pivot):
- Header: 4 ASCII bytes `IMDL` (or `IMD2` with sockets), `u32 model_id` (≥ 256), `u16 vertex_count` (`3..65,535`), `u32 index_count` (`3..196,608`, multiple of 3), `u8 name_len` (`1..16`) + printable UTF-8 bytes.
- Vertices: `3 × f32` finite pos (reject > 64 m/axis), `3 × i8` nonzero normal (`×127`), `3 × u8` sRGB color. Indices: in-range `u16` triples.
- `IMD2` suffix: `u8 socket_count` (`1..32`) + `3 × f32` finite coordinates within 65 m of pivot.
- Require exact byte length, compare bytes on ID collisions, preserve existing models on failure, check save budget, and use full content hash for external identity.

### File upload

When `InputState.flags & 16384` is set, send op `12` (`flags = 0`) on a fresh press/click to let the player pick and upload a file to content-addressed storage. Request payload is either empty (any file, host default limit 64 MiB) or `u32 max_bytes` (`0` = default, clamped to 64 MiB) + `u8 accept_len` (`0..128`) + ASCII `accept` list (MIME types/extensions using `[A-Za-z0-9/*.,+_- ]`).

Success response (`status = 0`, little-endian, packed; status `2` cancel/denied, `3` invalid):
- `[u8; 32]` root hash, `u8 key_len` (`0`, `32`, or `33`) + `[u8; key_len]` decryption key, `u64` plaintext byte length, `u8 name_len` (`0..128`) + sanitized UTF-8 filename, `u8 mime_len` (`0..96`) + sanitized MIME type.
- Read uploaded bytes back via op `3` (`IO_OP_STORAGE_READ`) using the returned `(hash, key)` (72 B for 32-byte/zero keys, 73 B for versioned 33-byte keys). Keep fallback input (e.g. pasting a link) working without flag `16384`.

### Scalable world trees & public worlds

When `InputState.flags & 32768` (`INPUT_WORLD_TREE`) is set, games may organize private and shared world files inside their active save slot via ops `13` (`WORLD_LIST`), `14` (`WORLD_READ`), `15` (`WORLD_WRITE`), and `16` (`WORLD_DELETE`) without exceeding the 4 MiB core save blob.

When `InputState.flags & 131072` (`INPUT_PUBLIC_WORLDS`) is also set:
- Op `17` (`PUBLIC_WORLD_PUBLISH`, requires fresh user input): snapshots the requested World Tree prefix (`empty` or `u16 prefix_len` + UTF-8 prefix; `flags = 0` publish, `flags = 1` unpublish) into a standalone publicly readable Hashtree locally immediately (zero relay wait) and broadcasts the Device-Key-signed `kind 30078` pointer in the background. Success payload (44 B): `[u8; 32]` root hash, `u64` total bytes, `u32` file count.
- Op `18` (`PUBLIC_WORLD_READ`, `flags = 0`): non-blocking read of any player's published world tree (`[u8; 32]` target pubkey, all zeros = self; `u8 mode`: `0` = list `[u16 prefix_len, prefix, u32 start_index, u16 max_entries]`, `1` = range read `[u16 path_len, path, u32 offset, u32 len]`). Reading another player's world requires `socialGraph` permission. Response payload starts with `255` (1 B, discovery still in flight — poll again later) or `0` followed by the standard `WORLD_LIST` / `WORLD_READ` response body.
