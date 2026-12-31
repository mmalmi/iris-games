# wasm-v1 reference

Iris runs `game.wasm` in a browser worker or the native player’s Wasmtime (Cranelift JIT) sandbox. The module reads input and writes commands in linear memory; the host handles rendering, audio, storage, and networking. Games cannot choose network endpoints.

**Canonical source (always up to date):** [Iris Games Git](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games) (`htree://npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games`), mirrored at plain HTTPS as [spec.ts](https://games.iris.to/docs/spec.txt), [abi.ts](https://games.iris.to/docs/wasm-abi.txt), [wasm-policy.ts](https://games.iris.to/docs/wasm-policy.txt), and [lighting.ts](https://games.iris.to/docs/lighting.txt).

## Files and limits

- `game.json` (≤ 256 KiB): requires `engine` (`"wasm-v1"`), `title` (1–48 chars), and `objective` (1–120 chars). Unknown keys fail validation.
- Optional [manifest fields](https://games.iris.to/docs/spec.txt) (first value is default):
  - `memoryMiB` (int `1`–`2048`, default `128`), `controls` (≤ 256 `{action, key}`).
  - `assets` (≤ 256), `lazyAssets` (≤ 1,024, disjoint from `assets`), `assetSources` (`{ "<path>": { "url": "htree://nhash1…", "size": <bytes> } }` canonical CHK Hashtree files, keeping binaries out of Git and Haps catalogs).
  - `pointerLock` (`false`), `touchControls` (`none` direct pointer | `dpad` stick + buttons | `fps` move stick + look drag + action buttons adapted from `controls`).
  - `multiplayer` (`false`), `netMode` (`host` fixed host/clients | `mesh` P2P ≤ 9 players | `elected` shared world with host failover), `maxPlayers` (`2`–`64`, capped at `9` in `mesh`).
  - `saveFormat` (optional `1`–`64` chars `[a-z0-9._/-]`, e.g. `"iris-worlds/v1"`, advisory compatibility tag for cross-fork save sharing after player approval).
- `game.wasm` (≤ 64 MiB): numeric core WebAssembly + deterministic SIMD128 (relaxed SIMD rejected), zero imports, no start function, one bounded unshared 32-bit memory ≤ `memoryMiB` (64 KiB/page; Rust: `-C link-arg=--max-memory=<bytes>`), ≤ 1 bounded `funcref` table (≤ 65,536 entries). See [module checks](https://games.iris.to/docs/wasm-policy.txt).
- `assets` / `lazyAssets` / `assetSources`: unique `assets/<seg>.(png|webp|pak)` paths (`[a-z0-9_-]`, ≤ 256 chars). Limits: image ≤ 64 MiB (≤ 8192×8192 px; eager decoded RGBA ≤ 256 MiB on native), `.pak` ≤ 1 GiB (eager `.pak` also ≤ `memoryMiB`; lazy `.pak` streams via op `2`), total package ≤ 4 GiB. Slots start at `1` (`assets`, then `lazyAssets`). `lazyAssets` stay unloaded until requested via host I/O (no permissions). Local files in `stage/assets/` override `assetSources` in dev; bundled packages remain supported.
- Payload hygiene: every file in `stage/` must be `0644`, containing only `game.json`, `game.wasm`, and declared local assets. Keep source, JS, `haps.toml` (no `memoryMiB` there), `listings/`, and artwork outside `stage/`.

```json
{
  "engine": "wasm-v1",
  "title": "Star Catch",
  "objective": "Catch five stars in a row.",
  "controls": [{ "action": "Catch", "key": "Space" }]
}
```

From an [Iris Games](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games) checkout (`htree://npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games`), run `pnpm games check <stage>`, `pnpm games format` (package and artwork rules), or `pnpm games reference` (full guide and ABI).

## Required exports

- `memory`: holds the header and all I/O buffers. Little-endian; 4-byte alignment for word buffers; offsets/lengths are bytes unless marked as counts.
- `init(seed: i32, role: i32) -> i32`: returns the 8-byte-aligned offset of a 128-byte `AbiHeader` with separate 128-byte `InputState` and `SceneState` buffers. Zero unused fields.
- `step(dt_ms: f32) -> i32`: advances simulation and audio from `dt_ms` (≤ 100 ms; keep fractional PCM counts across steps) and fills output buffers (host clears output lengths/counts before each step). Return bitwise OR of:
  - `1` (`STEP_RENDER`): render frame.
  - `2` (`STEP_POINTER_LOCK`): request pointer lock (requires `pointerLock: true`; clear for menus).
  - `4` (`STEP_SAVE_DIRTY`): trigger `write_save`.
  - `8` (`STEP_OPEN_MULTIPLAYER`): open Multiplayer menu (requires fresh press + `InputState.flags & 16`).
  - `16` (`STEP_QUIT`): return to store (requires fresh press + `InputState.flags & 32`; keep fallback without flag 32).
  - `32` (`STEP_TOUCH_GESTURES`): in web touch mode (`flags & 2`), hides virtual controls; tap = left click on release, 1-finger drag = pointer move + left held without press, pinch = fractional wheel delta (negative on spread). Clear to restore manifest controls.
  - `64` (`STEP_TEXT_INPUT`): requests Unicode/IME text into `InputState` offsets `92..128` (releases pointer lock, opens software keyboard, suppresses game shortcuts).
  - `128` (`STEP_TOUCH_POINTS`): game draws its own touch controls (return only while `flags & 65536` is set; takes precedence over `STEP_TOUCH_GESTURES`). Host hides virtual controls and reports raw touches in [`TouchState`](#touchstate).

## AbiHeader

All fields are `u32`. Multiple offsets list fields in order.

| Byte offsets | Fields | Value or limit |
| --- | --- | --- |
| 0, 4 | magic, version | `0x5741534D`, `1` |
| 8, 12 | input_ptr, scene_ptr | InputState, SceneState |
| 16, 20 | mesh_ops_ptr, mesh_ops_len | 1 MiB (≤ 8,192 ops/step) |
| 24, 28 | tex_ops_ptr, tex_ops_len | 16 KiB (≤ 1,024 ops/step) |
| 32, 36 | draws_ptr, draws_count | ≤ 65,536 draws, 80 B each |
| 40, 44 | hud_ptr, hud_len | 1 MiB, ≤ 8,192 commands (text ≤ 1,024 B) |
| 48, 52 | audio_ptr, audio_count | ≤ 128 cues, 20 B each |
| 56, 60, 64 | net_in_ptr, net_in_cap, net_in_len | 1 MiB |
| 68, 72, 76 | net_out_ptr, net_out_cap, net_out_len | 1 MiB |
| 80, 84 | save_ptr, save_cap | 4 MiB |
| 88, 92, 96 | pcm_ptr, pcm_frames, pcm_rate | ≤ 16,384 stereo i16 frames, 8000–48000 Hz |
| 100, 104, 108 | io_in_ptr, io_in_cap, io_in_len | 1 MiB host I/O response slab |
| 112, 116, 120 | io_out_ptr, io_out_cap, io_out_len | 1 MiB host I/O request slab |
| 124 | touch_ptr | optional 4-byte-aligned 128-byte [`TouchState`](#touchstate) (`0` if unused) |

## InputState

| Byte offsets | Fields | Type and meaning |
| --- | --- | --- |
| 0, 4, 8 | width, height, dpr | `u32` CSS pixels, `f32` device pixel ratio |
| 12 | flags | `u32` masks: `1` pointer locked, `2` touch mode, `4` active, `8` world-only load, `16` multiplayer menu, `32` quit supported, `64` inline HUD peer tokens, `128` `TEX_INDEXED`, `256` `INPUT_SKIP_RENDER`, `512` item picker, `2048` Unix seconds, `4096` `HUD_CLIP`, `8192` Unicode/IME text input, `16384` file upload, `32768` World Tree I/O, `65536` `TouchState` valid, `131072` Public Worlds, `262144` 16 requests at once, `524288` `INPUT_TEX_BC`, `1048576` `INPUT_TEX_ASTC`, `2097152` `INPUT_MESH_TANGENT`, `4194304` `INPUT_COMPUTE`, `8388608` `INPUT_GPU_INDIRECT`, `16777216` item picker with skeletons (`INPUT_PICK_RIG`), bits 25–26 browser renderer (below) |
| 16, 20 | keys_lo, keys_hi | `u32` held keys |
| 24, 28 | keys_pressed_lo, keys_pressed_hi | `u32` new presses (`Space` = `16` in low word; `CapsLock` = bit `23` in high word) |
| 32, 36, 40, 44, 48 | dx, dy, x, y, wheel | `f32` pointer deltas, position, wheel |
| 52 | mouse_buttons | `u32` held (`1` L, `2` R, `4` M); `<< 8` for new presses (`256` = tap/left press) |
| 56, 60 | touch_move_x, touch_move_y | `f32` analog movement (`-1..1` L/R, D/U) from touch or gamepad left stick |
| 64, 68, 72, 76 | role, peer_id, peer_count, connected | `u32` session (`role`: `0` solo, `1` host, `2` client, `3` mesh) |
| 80 | time_ms | `f64` elapsed ms |
| 88 | unix_seconds | `u32` UTC Unix seconds when `flags & 2048` is set |
| 92, 93, 94, 96 | text_len, text_flags, compute_workers, text_utf8 | `u8` length (`0..32`), `u8` flags (`1` Backspace, `2` Enter, `4` Escape, `8` IME composing), `u8` active compute worker count (`1..=8` when `flags & 4194304` is set, else `0`), `[u8; 32]` UTF-8 during `STEP_TEXT_INPUT` |

Use `time_ms`/`dt_ms` for gameplay. `unix_seconds` can jump and differs across peers: ignore when bit `2048` is unset, cap offline progress, keep host authority, and never send device timestamps to peers.

## TouchState

In touch mode, hosts that support raw touches set `flags & 65536` and populate `touch_ptr` before each step (empty until the game returns `STEP_TOUCH_POINTS`). Keep manifest `touchControls` playable for hosts without flag `65536`.

| Byte offsets | Fields | Type and meaning |
| --- | --- | --- |
| 0 | count | `u32` touches (`0`–`10`) |
| 4 + 12·i | id, flags | `u16` stable id (reused after end); `u16` flags: `1` began, `2` ended (reported once at final position) |
| 8 + 12·i, 12 + 12·i | x, y | `f32` canvas CSS pixels |

A quick tap within one step sets both flags `1 | 2`. All touches end on pause or focus loss. Touch input does not populate stick/pointer/key fields in this mode; keyboard and gamepad still work.

**Gamepads** work automatically on web and native (single active pad). Left stick writes unit-clamped analog movement (`0.18` deadzone) to `touch_move_x`/`y` (prefer it when nonzero; native also mirrors thresholds to WASD/arrows). Right stick adds to `dx`/`dy`; R2/L2 map to left/right `mouse_buttons` (`0.25` threshold); Start toggles the overlay; buttons map to `keys_lo` (`A`→`Space`, `B`→`Escape`, `X`→`KeyE`, `Y`→`KeyF`, `L1`→`ShiftLeft`, `R1`→`Enter`, `Select`→`Tab`, `L3`→`ControlLeft`, `R3`→`KeyR`, D-pad→arrows).

## Drawing in 2D

CSS pixels from top-left; colors are `u32` `0xAABBGGRR`. Append commands at `hud_ptr`, set `hud_len`, and return `1`.

- **Rectangle** (24 B): `u16 op = 1` (`HUD_RECT`), `u16 0`, `f32 x, y, w, h`, `u32 color`.
- **Sprite** (44 B): `u16 op = 2` (`HUD_SPRITE`), `u16 tex_id`, `f32 x, y, w, h, u0, v0, u1, v1`, `u32 tint`.
- **Text** (28 B): `u16 op = 3` (`HUD_TEXT`), `u8 align` (`0` L, `1` C, `2` R), `u8 flags` (`1` bold, `2` shadow), `f32 x, y, size`, `u32 color`, `u32 utf8_ptr`, `u32 byte_len` (≤ 1,024).
- **Clip** (20 B, `flags & 4096`): `u16 op = 4` (`HUD_CLIP`), `u16 0`, `f32 x, y, w, h` (`w <= 0` or `h <= 0` clears clip).

**Multiplayer player names** (display-only; no profile data exposed):
- Dedicated `HUD_TEXT` for peer IDs `0..62` (host = `0`): set `flags = style | ((peer_id + 1) << 2)` (`style` `0..3`), keep a fallback string, reserve ~9× font size width.
- Inline tokens (`flags & 64` and upper 6 bits of `flags` = `0`): embed `\x1e<peer_id>:<fallback>\x1f`; host replaces with display name when **Show players in game** is on.

See [Star Catch](https://games.iris.to/examples/star-catch/game.rs) and [ABI source](https://games.iris.to/docs/wasm-abi.txt) for key masks and exact `SceneState`, `MeshOp`, and `TexOp` layouts.

## Drawing in 3D

`SceneState` (128 B): column-major `view_proj` (0), `camera_pos` (64), `flags` (76: `1` fog, `2` sky gradient, `256` custom GPU uniforms, `512` lights/bone palette tail, bits `10..=11` `iris.gpu.v1` resolution mode: `0` Auto, `1` Native 100%, `2` 75%, `3` 50%, bits `12..=13` `tierVariants` quality ceiling: `0` Full/Ultra `MAX_TIER=3`, `1` Low `MAX_TIER=0`, `2` Med `MAX_TIER=1`, `3` High `MAX_TIER=2`), `sun_dir` (80), `fog_near`/`fog_far` (92, 96), `0xAABBGGRR` colors `sky_top` (100), `sky_horizon` (104), `fog` (108), `sun` (112), `ambient` (116). Zeroed = black background.

Upload meshes once (`MAX_MESHES = 32,768`, ≤ 1,048,576 vertices / ≤ 3,145,728 `u32` indices per mesh) and textures (`MAX_TEXTURES = 1,024`, ≤ 8192×8192 px), then emit 80-byte `DrawCall`s:
- **Vertex** (36 B; +8 B with `MESH_SKINNED = 32`; +16 B with `MESH_TANGENT = 64` when `flags & 2097152` is set): `f32 pos[3], normal[3], uv[2]`, `u32 color`, optional `u8 joints[4], u8 weights[4]`, optional `f32 tangent[4]` (52 B static+tangent `@location(4)`, 60 B skinned+tangent `@location(6)`; standard renderers ignore skinning/tangent).
- **DrawCall** (80 B): `u32 mesh_id, flags, tint, tex_override`, column-major `f32 model[16]`. Flags: `1` translucent, `2` unlit, `4` double-sided, `8` overlay, `16` alpha cutout, `32` lines (upper 16 bits = `boneBase` for skinned `iris.gpu.v1` draws, or bits `16..=19` per-draw named material slot `1..=15` for unskinned draws; `MeshUpload.flags` bits `8..=11` set a mesh's default material slot `1..=15`, and bits `16..=31` set a 16-bit game-defined semantic `shaderTag` forwarded into `Instance.info.w >> 16`). `tex_override` low 16 bits override albedo (`0` = mesh default); high 16 bits select auxiliary material texture (`auxTexture: true`).
- **Indexed & GPU-compressed textures:** `TEX_INDEXED = 8` (`flags & 128`) combines `TEX_NEAREST | TEX_INDEXED` (no `TEX_MIPMAP`) with `1024 + w * h` bytes (256 RGBA8 palette + 8-bit indices). When `INPUT_TEX_BC` (`524288`) or `INPUT_TEX_ASTC` (`1048576`) is set, games may upload 4×4 block-compressed textures (`TEX_BC7 = 16`, `TEX_ASTC_4X4 = 32`, `TEX_BC3 = 64`, mutually exclusive, dimensions ≥ 4 and multiples of 4; `ceil(w/4) * ceil(h/4) * 16` bytes per mip level, packed contiguously if `TEX_MIPMAP` is set). Fall back to RGBA8 when unsupported.

### Optional WebGPU / native wgpu rendering

WebGPU and native `wgpu` players accept one optional `iris.gpu.v1` custom section (UTF-8 JSON inside `game.wasm`; see [lighting.ts](https://games.iris.to/docs/lighting.txt)): `{ world, lens, field?, reflection?, localShadow?, cutoutShadow?, cutoutSolid?, cutoutPrepass?, splitSolid?, leanVariants?, tierVariants?, skinning?, auxTexture?, gbuffer?, postScene?, lights?, lampShadow?, lamps?, lampCull?, uniformBytes?, lightsBytes?, temporal?, giHalf?, cloudHalf?, skyWgsl?, cutoutPrepassWgsl?, materials? }`. Keep standard draws as fallback (**F8** toggles; unsupported adapters, shader errors, or device loss fall back automatically).
- **Named material pipelines (`materials`):** Optional array of up to `15` `{ name, stage: "solid" | "cutout" | "mist", fragment, vertex?, skinVertex?, wgsl?, lean?, tierVariants?, tangent? }` entries sharing the standard `world` bind groups. Supplying a dedicated small `wgsl` module compiles a lean per-surface pipeline without mega-shader register spills; route meshes via `MeshUpload.flags` bits `8..=11` (`1..=15`) or unskinned draws via `DrawCall.flags` bits `16..=19`.
- **Browser renderer.** For games with valid shaders, mask `InputState.flags` with `100663296` (bits 25–26). Values are `33554432` for WebGL fallback, `67108864` for WebGPU and `100663296` for WebGL selected with F8. Zero means no report, including on native and older players. Read this on every frame. WebGL uses the same bone matrices as WebGPU, including when the browser lacks the WebGPU API.
- **WebGL lighting and projection.** With `lights: true`, a game may set `SCENE_WEBGL_DETAIL` (4) and send 12 vec4s at the start of the light buffer. The first eight hold four pairs of local position and radius, then RGB power and softness (negative for a beam). A nonpositive radius ends the list. Vector 8 holds the unit beam direction. Vectors 9–11 hold the three columns of the local-to-texture rotation with the texture origin in their w components. Mesh flag `MESH_PROJECTED` (128) then samples a repeating texture across three planes, one tile per four units. WebGPU still gets the original UVs. Sky draws (256) ignore WebGL distance fog.
- **GPU profiling:** When supported (`timestamp-query`), WebGPU `Studio` tracks per-pass GPU timestamps and shader pipeline compile latencies (enabled via Activity Monitor or `?gpuProfile=1`, readable via `window.__irisGpuStats()`). Native `check_lighting` supports `--timings` to report per-pipeline compile times.

- **Uniforms & tails:** Set `SceneState.flags |= 256` and write 4-byte-aligned `(ptr, len)` at `SceneState` offsets `120`, `124` (`len` multiple of 16, ≤ 65,456 B, or ≤ `65456 + 65536 + 1048576` B with `flags |= 512`). The scene buffer starts with `mat4x4f viewProj` (0) and `vec4f(camera.xyz, renderWidth)` (64); game uniforms start at byte `80`. `uniformBytes` defaults to `4096` (`16..=65456`, clamped by device `maxUniformBufferBindingSize - 80`; GLES 3.0 floor 16 KiB). `lightsBytes` defaults to `1024` (`16..=65536`). With `lights: true`, bytes `uniformBytes..uniformBytes+lightsBytes` fill the lights storage buffer and `skinning: true` bone matrices follow at `uniformBytes+lightsBytes` (or `uniformBytes` without `lights`).
- **Extended draw flags & budgets:** `64` alternate opaque pass (`splitSolid`), `128` lean specialized pipeline (`leanVariants`, compiles `solid`/`altSolid`/`cutoutSolid`/`sky`/`mist` fragment variants with `override LEAN: bool = true`), `256` sky, `512` reflection, `1024` skip fallback draw, `2048` force opaque, `4096` directional shadow, `8192` local shadow, `16384` fullscreen field (casts shadow via mesh), `32768` local-lamp shadow (`lampCull`), `1073741824` (`DRAW_INDIRECT_GROUP`, `flags & 8388608` `INPUT_GPU_INDIRECT`: renders a GPU-culled instance group uploaded once via `MESH_OP_INSTANCES = 3` — 28 B op `[3 | (texId << 16), groupId, drawFlags, instPtr, instCount (≤ 65,536), auxId, targetMeshId]` with 80 B instances `[f32 cullRadius, f32 maxDist, u32 tintRgba8, u32 0, f32 model[16]]` — using `DrawCall.mesh_id = groupId` and `model[12..15]` as floating-origin offset, supporting directional `4096`, local CSM `8192`, and lamp `32768` shadows; keep regular draws as fallback when bit `8388608` is unset). Limits: 65,536 draws, 32 fields, 64M elements/frame (including shadows), resident GPU memory 512 MiB geometry + 512 MiB textures desktop (1 GiB combined native) / 256 MiB each mobile (512 MiB combined).
- **`world` bindings & entries:**
  - Group 0: `0` scene uniforms, `1` read-only vertex-stage storage of 96 B instances (`mat4x4f model`, `vec4f tint`, `vec4u(meshId, texId, reflectionBit | (boneBase << 1), (pass 0/1/2) | (shaderTag << 16))`), `2` directional depth, `3` comparison sampler, `4` reflection texture, `5` local depth, `6` repeat sampler; optional `7` `array<mat4x4f>` bone palette (`skinning`), `8` fragment dynamic lights (`lights`), `9` fragment `texture_depth_2d` lamp shadow (`lampShadow`: 512×512 for 1 lamp, or 2048×2048 desktop / 1024×1024 mobile tiled into quarters `(k & 1, k >> 1)` for `lamps: 2..4`; `lampCull` renders flag `32768` casters instead of `4096`), `10` half-res `rgba16float` cloud buffer (`cloudHalf: true` + `temporal: true` + prepass: runs `cloudScreen`/`clouds` from `skyWgsl || world` with group 0 bindings `0` scene uniforms, `11` `Temporal` uniform, `12` prepass `texture_depth_2d` right after prepass). Optional `skyWgsl` and `cutoutPrepassWgsl` supply lean dedicated WGSL modules for `skyFragment`/`clouds` and `cutoutPrepassFragment`. Group 1: `0` albedo texture, `1` sampler, optional `2` aux texture (`auxTexture`).
  - Vertex entries (attrs `0..3` = Vertex, `0..5` when skinned): `shadow`, `vertex`, optional `localShadow`/`lampShadow`/`lampShadow1..3`, and `skin*` variants when `skinning: true`.
  - Fragment entries: `fragment`, `skyFragment`, `mistFragment`, optional `mirrorFragment`; `splitSolid` splits opaque draws without/with flag `64` to `solidFragment`/`altSolidFragment`; `cutoutSolid` routes cutout opaque draws to `cutoutSolidFragment` (gets opaque z-prepass with `cutoutPrepass` or `splitSolid`—mark vertex position `@builtin(position) @invariant`; `cutoutPrepass` adds depth-only `cutoutPrepassFragment`); `field` uses `fieldVertex`/`fieldFragment`. Write HDR color (plus `@location(1) rgba8unorm` G-buffer when `gbuffer: true`, cleared to `(0.5, 0.5, 1, 0)`; reflection stays single-target). Depth ranges: `0.02..1` meshes, `0..0.02` overlays.
  - `cutoutShadow: true`: directional casters (`4096`) with mesh flag `1` or draw flag `16` use `cutoutShadow` (or `skinCutoutShadow`) + `cutoutFragment` (no color outputs; `discard` gaps). Group 0 exposes only `0`, `1` (+ `7` skinned); group 1 = material.
- **`lens` entries:** Vertex `screen` + fragments `copy`, `tent`, `bright`, optional `gi`/`resolve`, and `lens` (group 0: `0` source, `1` sampler, `2` bloom on `lens`, optional `3` scene uniforms for `postScene`, `4` G-buffer + `5` half-res 4-mip radiance pyramid for `gbuffer`). With `temporal: true`, the host applies 8-phase Halton(2,3) jitter to `viewProj`, retains full-res 24-bit depth, and runs `resolve` into ping-pong `rgba16float` history (`0` HDR, `1` sampler, optional `3..5`, `6` prev history, `7` `texture_depth_2d`, `8` 208 B `Temporal` uniform `curVp, prevVp, invVp, vec4f(jitterX, jitterY, historyValid, frameIndex)`). With `giHalf: true` + `temporal: true`, a half-res `gi` fragment pass runs first with bindings `0..8` into an `rgba16float` target bound at `9` in `resolve`.
- **WGSL policy:** Render stages only; compute stages, `enable`/`requires`, atomics, and `while`/`loop` are rejected.

## Audio

- **Cues** (`audio_ptr`, ≤ 128 × 20 B): `u16 kind` (`1` sine, `2` triangle, `3` square, `4` bandpass noise, `5` sine chime `freq → 1.25×`), `u16 0`, `f32 freq` (40–4000 Hz), `f32 dur_ms` (20–1200), `f32 gain` (0–0.85), `f32 pan` (`-1..1`).
- **PCM** (`pcm_ptr`, ≤ 16,384 stereo `i16` frames, `8000–48000` Hz): produce samples matching elapsed `dt_ms` across steps.

## Optional exports, multiplayer, and host I/O

- **Assets:** `alloc_asset(len: i32) -> i32` reserves memory for a `.pak` before `init`; host copies bytes and calls `load_asset(slot: i32, ptr: i32, len: i32) -> i32` (nonzero = ok). Image assets decode directly to GPU textures.
- **Stateless multi-core compute (`flags & 4194304`):** Optional exports `alloc_job(len: i32) -> i32` and `run_job(kind: i32, in_ptr: i32, in_len: i32) -> i32`. When both are exported, the host compiles `game.wasm` once and runs a pool of stateless worker instances (Web Workers on web, OS thread pool on native; count reported at `InputState` byte `94`) without calling `init`. Send op `21` (`IO_OP_COMPUTE`) with `flags = kind` (`u16`) and input payload (≤ 240 KiB, up to `128` in-flight). Each worker calls `alloc_job(len)`, copies input bytes, and calls `run_job(kind, ptr, len)` returning `0` on invalid input or a 4-byte-aligned pointer to `[u32 out_len, u8 out_bytes[out_len]]` (≤ 240 KiB). Completed replies arrive in `io_in` sorted deterministically by `req_id` with `op = 21`; older hosts omit bit `4194304` so games fall back synchronously inline.
- **Saves:** `write_save() -> i32` writes ≤ `save_cap` (max 4 MiB) at `save_ptr` and returns length; host restores before `load_save(len: i32) -> i32` (nonzero = ok; validate before mutating; `flags & 8` marks a shared-world load). Optional `IHT1` container (`b"IHT1"`, `u32` count `1..=4096`, UTF-8-sorted `(u16 path_len, path, u32 data_len, bytes)`) stores entries in an Iris-Drive-compatible CHK Hashtree directory with `whole_file_hash`, `.hashtree/root.json`, and `.hashtree/tombstones/` for block deduplication and `hashtree-merge`.
- **Network frames** (`net_in`/`net_out`): `u16 peer_id` (`65535` = broadcast), `u8 kind` (`0` data, `1` join, `2` leave) / `reliable`, `u8 flags` / `channel`, `u16 payload_len` (≤ 65,000), `u16 0`, payload padded to 4 B (trailing pad on final outgoing frame optional). Read `InputState.role` every step.
- **Host I/O frames** (`io_out`/`io_in`, ≤ 128 requests/step): 12 B header `u32 req_id`, `u16 op` (in `io_in`: `status` `0` ok, `1` not found, `2` denied, `3` invalid, `4` quota, `5` error), `u16 flags` (in `io_in`: echoed `op`), `u32 payload_len` (≤ 240 KiB), payload padded to 4 B.
  - **Always allowed:** `1` load full `lazyAssets` slot (`u32 slot`), `2` read lazy byte range (`u32 slot, offset, len`), `5` status (`u32 perm_mask, used_kib, quota_kib`), `13`–`16` World Tree I/O (`flags & 32768`), `19` read / `20` write device-local game settings (`1..4,096` opaque B, shared across worlds/roles/accounts, never synced; read returns status `1` until written; older hosts return `3`), `21` stateless multi-core compute job (`flags & 4194304`).
  - **Allowed by default (revocable per game, no prompt):** `3` content-addressed storage read (`[u8;32] hash`, `[u8;32|33] key`, `u32|u64 offset`, `u32 len` — 72/73 B or 76/77 B; Storage Read), `8` named local storage resolve, `9` social graph, `11` public Nostr profiles, `18` public world read for other players (self needs no permission).
  - **Off by default (`storageWrite`):** `4` write extra storage (≤ 240 KiB/blob, 32 MiB/game quota, returns `[u8;32] hash`), `6`–`7` named storage retain/release.
  - **Fresh user input required:** `10` item picker (`flags & 512`), `12` file upload (`flags & 16384`), `17` public world publish/unpublish (`flags & 131072`, signed-in solo/host).

### World Tree I/O and public worlds

When `InputState.flags & 32768` is set, ops `13`–`16` (`flags = 0`, no permissions) manage files in the active world’s CHK Hashtree directory (**1 GiB** total, **64 MiB**/file, **65,536** files, UTF-8 path ≤ 256 B, depth ≤ 16; `.hashtree/*` and `world.save` reserved). Keep hot state in `write_save()` (`world.save`, ≤ 4 MiB) and lazy-stream large data on demand. Writes/deletes require solo, host, or mesh role; clients can list and read.

| Op | Request payload (LE) | Success response (`status = 0`) |
| --- | --- | --- |
| `13` List | `u16 prefix_len`, UTF-8 prefix (`""` = all), `u32 start_index`, `u16 max_entries` (`0` = fill) | `u32 total, next_index`, `u16 count`, repeated `(u16 path_len, path, u64 size, [u8;32] content_hash)` |
| `14` Read | `u16 path_len`, UTF-8 path, `u32 offset`, `u32 len` (`1..=245,752`) | `u64 total_size`, slice bytes |
| `15` Write | `u16 path_len`, UTF-8 path, `u32 offset`, `u32 total_len`, chunk bytes (single-shot or sequential stream ≤ 64 MiB) | `u8 committed`, `[u8;32] content_hash`, `u32 used_kib, quota_kib` |
| `16` Delete | `u16 path_len`, UTF-8 path | `u32 used_kib, quota_kib` |

When `InputState.flags & 262144` (`INPUT_MANY_REQUESTS`) is set, up to 16 requests may be on their way at once, instead of 4. Any more are answered with an error right away.

When `InputState.flags & 131072` (`INPUT_PUBLIC_WORLDS`) is also set:
- **Op `17` (`PUBLIC_WORLD_PUBLISH`, fresh input):** snapshots the prefix (`empty` or `u16 prefix_len` + UTF-8 prefix; `flags = 0` publish, `1` unpublish) into a public CHK Hashtree immediately (zero relay wait) and broadcasts a Device-Key-signed `kind 30078` pointer in the background. Success (44 B): `[u8;32] root_hash`, `u64 total_bytes`, `u32 file_count`.
- **Op `18` (`PUBLIC_WORLD_READ`, `flags = 0`):** non-blocking read of any player’s public world (`[u8;32] pubkey`, zeros = self; `u8 mode`: `0` list `[u16 prefix_len, prefix, u32 start_index, u16 max_entries]`, `1` read `[u16 path_len, path, u32 offset, u32 len]`). Reading others requires `socialGraph`. Response starts with `255` (1 B, discovery pending—poll later) or `0` + standard `WORLD_LIST`/`WORLD_READ` body.

## Named local storage

Shares the 32 MiB per-game extra storage quota. Names are `u8 len` + `1..64` `[A-Za-z0-9._-]` bytes. Never put endpoints, paths, or keys in a manifest.

| Op | Permission | Payload after name | Success response |
| --- | --- | --- | --- |
| `6` Retain / replace | Storage Write | 32 B root hash + 0..4095 dependency hashes | Empty |
| `7` Release | Storage Write | Empty | Empty |
| `8` Resolve | Storage Read | Empty | 32 B root hash |

Write blobs with op `4` (≤ 240 KiB each), then submit op `6` (root first; ≤ 4,096 hashes/manifest, ≤ 128 names, ≤ 16,384 distinct refs). Resolve on restart with op `8` and read via op `3` with zero key. Replacing/releasing GC’s unreferenced blocks; missing blocks keep the previous root. Extra storage is device-local and excluded from save pins/export/cloud sync.

### Social graph

Send op `9` from a player action (`flags = 0`, `u32 byte_offset` starting at `0`, stepping by `245,760` until `total_bytes` is read; reserve `245,772` B inbox). Poll op `5` bit `3` while displaying; discard all pages and derived data on revocation. Never store snapshots in saves, net messages, or analytics.

Version 2 format (LE, packed; empty payload = legacy v1):
- Header: `[2, public, 0, 0]`, `u32 total_bytes`, `u32 key_count` (`1..131,072`), `u32 link_count` (`0..4,194,304`). `public = 1` = signed out (node `0` = Iris root); `0` = node `0` is player. Muted/overmuted profiles are excluded.
- Nodes: `[u8;32] pubkey`, `u8 name_len` (`1..48`) + UTF-8 name, `u32 out_count`, `out_count × u32 target_idx`. Validate bounds, no self-links, no trailing bytes.

### Public Nostr profiles

Send op `11` (`flags = 0`, 1–16 × 32 B pubkeys from a graph snapshot). Response: `[1, count]`, then per key either `255` (pending) or two `u8`-length-prefixed UTF-8 strings (`display_name`, `name`, `0..48` B each). Poll pending keys ≥ 0.5 s apart (≤ 512 lookups/snapshot); discard on revocation.

### Item picker

When `InputState.flags & 512` is set, send op `10` (empty payload, `flags = 0`) on fresh input; reserve `245,772` B inbox. Host opens the [3D item catalog](items.md) and returns the user-approved mesh (status `2` cancel, `3` invalid, `4` no space). Keep packaged/saved models working without bit `512`.

When `flags & 16777216` is also set, a one-byte payload `1` asks for models with a skeleton: a rigged GLB then returns `IMD3` (below), and any other GLB `IMDL`/`IMD2` as before. Send the byte only if the game reads `IMD3`; hosts without the bit answer status `3`.

Success payload and `pnpm games model` format (LE, packed, metres, +Y up, bottom-center pivot):
- Header: `IMDL` (or `IMD2` with sockets), `u32 model_id` (≥ 256), `u16 vertex_count` (`3..65,535`), `u32 index_count` (`3..196,608`, multiple of 3), `u8 name_len` (`1..16`) + printable UTF-8.
- Vertices (18 B each): `3 × f32` finite pos (≤ 64 m/axis), `3 × i8` nonzero normal (`×127`), `3 × u8` sRGB color. Indices: `u16` triples.
- `IMD2` suffix: `u8 socket_count` (`1..32`) + `3 × f32` coordinates within 65 m of pivot.
- Verify exact length, compare full bytes on ID collision, preserve existing models on error, check save budget, and use content hash for external identity.

`IMD3` from the picker (`pnpm games model --rig`; [rig.ts](https://games.iris.to/docs/rig.txt)), at rest in the pose of the file:
- Header as above, but `u8 flags` (`4` skin + `64` names) before `name_len`; after the name `u8 metallic`, `u8 roughness` (`×255`).
- Vertices as above, then per vertex `4 × u8` joints and `4 × u8` weights (sum 255), then the indices.
- `u8 joint_count` (`1..64`), then per joint (105 B, parents first): `i8 parent` (`-1` none), `f32` translation ×3, rotation ×4 (always `0 0 0 1`), scale ×3 (always 1), column-major inverse bind matrix ×16 (a translation).
- `u8 joint_count` names, then `u8 part_count` meshes: name (its nodes from the root, joined by `/`), `u32 first_index`, `u32 index_count`. Every name is a `u8` length + UTF-8. A game may choose parts by name, such as `Man` and `Woman`.

### File upload

When `InputState.flags & 16384` is set, send op `12` (`flags = 0`) on fresh input to pick and upload a file to content-addressed storage. Payload: empty (any file, 64 MiB default) or `u32 max_bytes` (`0` = default, clamped to 64 MiB) + `u8 accept_len` (`0..128`) + ASCII `accept` (`[A-Za-z0-9/*.,+_- ]`).

Success response (LE, packed; status `2` cancel/denied, `3` invalid): `[u8;32] hash`, `u8 key_len` (`0`, `32`, or `33`) + `[u8;key_len] key`, `u64 size`, `u8 name_len` (`0..128`) + sanitized UTF-8 name, `u8 mime_len` (`0..96`) + sanitized MIME. Read bytes back via op `3` (`72` B for 0/32 B keys, `73` B for 33 B keys). Browser players in one session also read such files from each other, so a file whose upload failed still works while someone who has it is in the session. Keep fallback input (e.g. link paste) without bit `16384`.
