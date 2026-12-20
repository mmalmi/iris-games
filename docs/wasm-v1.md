# wasm-v1 reference

Iris runs your module in a browser worker or the native player’s WebAssembly interpreter. Your game reads input and writes commands in its own memory. Iris handles rendering, sound, storage and connections. Games cannot choose network endpoints.

## Files and limits

- `game.json` (≤ 4 KiB) requires `engine`, `title` (1–48 characters) and `objective` (1–120). Unknown fields fail validation.
- `game.wasm` (≤ 4 MiB) uses numeric WebAssembly with zero imports, no start function, one bounded unshared 32-bit memory and at most one bounded funcref table (≤ 4096 entries). See [module checks](../src/wasm-policy.ts).
- Optional `memoryMiB` in `game.json` sets the linear memory limit in MiB. Use an integer from 1 to 512. Omitting it keeps the 128 MiB default. Both the initial and maximum sizes declared in `game.wasm` must fit. Unbounded memory is rejected.
- `assets` lists up to 32 unique relative paths under `assets/` such as `assets/tiles.png` for in-game runtime textures and data (not store covers or screenshots). Use lowercase letters, digits, underscores and hyphens, with `.png`, `.webp` or `.pak` extensions (path ≤ 128 characters). Each `.png`/`.webp` image is ≤ 32 MiB (keep dimensions ≤ 2048×2048 pixels and total decoded RGBA ≤ 64 MiB across all game textures for native player compatibility), each `.pak` binary pack is ≤ 256 MiB (and ≤ `memoryMiB`), and the whole game is ≤ 512 MiB including the manifest and module. Slots start at 1 in list order.
- Optional `lazyAssets` lists up to 64 additional unique asset paths (disjoint from `assets`) inside the signed game package that stay unloaded until requested by the game via host I/O. Slots immediately follow `assets` (`assets.length + 1 ..= assets.length + lazyAssets.length`). Package-scoped lazy reads are always allowed without extra permissions.
- All payload files must be non-executable, and only `game.json`, `game.wasm` and declared `assets`/`lazyAssets` may appear inside `stage/`. Keep source, JavaScript, `haps.toml`, `listings/` and store artwork outside the payload. The listing uses Hashtree artwork by default. Its `htree://nhash1…` addresses cannot be used as asset paths.

```json
{
  "engine": "wasm-v1",
  "title": "Star Catch",
  "objective": "Catch five stars in a row.",
  "controls": [{ "action": "Catch", "key": "Space" }]
}
```

Optional [manifest fields](../src/sandbox/spec.ts) include `controls` for rebinding, `assets`, `lazyAssets`, `pointerLock` and `multiplayer` (both default to false), `touchControls` (`none`, `dpad`, `fps`), `netMode` (`host`, `mesh`, `elected`) and `maxPlayers` (integer `2`–`64`, capped at `9` in `mesh` mode). The first mode in each list is the default.

Each WebAssembly page is 64 KiB. For example, `"memoryMiB": 192` allows up to 3072 pages. For Rust, use `-C link-arg=--max-memory=201326592` to set that maximum in bytes. The game allocates its initial pages at launch and can grow up to its declared maximum. This setting applies only to linear memory. Each pack has to fit in the module’s memory alongside the running game. For large games, split the data into packs and reuse the allocation between calls to `load_asset`. The total download size does not set the memory budget.

Run `pnpm games check <folder>` before staging a game, `pnpm games format` to print the package and store artwork format, or `pnpm games reference` for this full guide and ABI reference. Haps packages the staged files for `iris-game-v1`. The Iris Games CLI and players check the module against `game.json`. Keep `memoryMiB` out of `haps.toml`.

## Required exports

- `memory` holds the header and all buffers. Offsets and lengths are in bytes unless marked as counts. Use little-endian data and 4-byte alignment for word buffers.
- `init(seed: i32, role: i32) -> i32` returns the 8-byte-aligned offset of a 128-byte `AbiHeader`. Reserve separate 128-byte input and scene buffers. Zero unused fields.
- `step(dt_ms: f32) -> i32` reads input, advances the game and fills output buffers. Use elapsed time for simulation and audio. Steps can span up to 100 ms. Keep fractional sample counts between steps. Iris clears output lengths and counts before each step. Combine return flags with bitwise OR. Use 1 to render, 4 to save, 8 to open Multiplayer and 16 to quit. For pointer lock, enable `pointerLock` in the manifest and let the player click the canvas.

**Canvas gestures on touch screens** are optional. In a web player with touch mode active (input flag 2), return `STEP_TOUCH_GESTURES` (32) each step to hide the virtual stick and action buttons. A tap emits one left click on release. One-finger movement sends pointer position, deltas and the left held bit without a press. Pinch sends fractional wheel deltas, negative when fingers spread. Lifting a finger after a pinch never clicks. Clear the flag to restore the manifest controls. Players without this extension ignore the bit.

## AbiHeader

All fields are `u32`. Multiple offsets in one row correspond to fields in order.

| Byte offsets | Fields | Value or limit |
| --- | --- | --- |
| 0, 4 | magic, version | `0x5741534D`, `1` |
| 8, 12 | input_ptr, scene_ptr | InputState, SceneState |
| 16, 20 | mesh_ops_ptr, mesh_ops_len | 256 KiB |
| 24, 28 | tex_ops_ptr, tex_ops_len | 4096 bytes |
| 32, 36 | draws_ptr, draws_count | 8192 draws, 80 bytes each |
| 40, 44 | hud_ptr, hud_len | 256 KiB, 2048 commands |
| 48, 52 | audio_ptr, audio_count | 32 cues, 20 bytes each |
| 56, 60, 64 | net_in_ptr, net_in_cap, net_in_len | 256 KiB |
| 68, 72, 76 | net_out_ptr, net_out_cap, net_out_len | 256 KiB |
| 80, 84 | save_ptr, save_cap | 4 MiB |
| 88, 92, 96 | pcm_ptr, pcm_frames, pcm_rate | 8192 stereo i16 frames, 8000–48000 Hz |
| 100, 104, 108 | io_in_ptr, io_in_cap, io_in_len | 256 KiB host I/O response slab |
| 112, 116, 120 | io_out_ptr, io_out_cap, io_out_len | 256 KiB host I/O request slab |

## InputState

| Byte offsets | Fields | Type and meaning |
| --- | --- | --- |
| 0, 4, 8 | width, height, dpr | Two u32 CSS pixel counts, then f32 pixel ratio |
| 12 | flags | u32 masks 1 pointer locked, 2 touch mode, 4 active, 8 world-only load, 16 multiplayer menu, 32 quit supported, 64 inline HUD peer tokens supported, 128 indexed textures (`TEX_INDEXED`) supported, 256 skip render (`INPUT_SKIP_RENDER`, hidden/headless step), 512 model picker available, 2048 Unix seconds available |
| 16, 20 | keys_lo, keys_hi | u32 held keys |
| 24, 28 | keys_pressed_lo, keys_pressed_hi | u32 new presses. Space is mask 16 in the low word. Caps Lock uses bit 23 in the high word on each toggle |
| 32, 36, 40, 44, 48 | dx, dy, x, y, wheel | f32 mouse input |
| 52 | mouse_buttons | u32 held masks 1 left, 2 right, 4 middle. Shift masks left 8 bits for new presses. A tap sets mask 256 with default controls |
| 56, 60 | touch_move_x, touch_move_y | f32 movement (-1..1 left/right and down/up from the touch stick or gamepad left stick) |
| 64, 68, 72, 76 | role, peer_id, peer_count, connected | u32 session state |
| 80 | time_ms | f64 elapsed milliseconds |
| 88 | unix_seconds | u32 whole seconds since the Unix epoch (UTC) when `flags & 2048` is set |

Use elapsed time for gameplay. The optional device clock can jump forward or backward and differs between peers. Ignore offset 88 on older hosts without the flag. Cap offline progress and keep authority with the host. This clock cannot verify a deadline.

Return flag 2 from `step` to request pointer lock during gameplay. With `pointerLock` enabled, the browser uses the first left click to capture the mouse. The next click reaches the game. Clear flag 2 for menus so they receive ordinary clicks.

**Gamepads** work automatically on web and native players with no manifest flag required (even when `touchControls` is `none` and `flags & 2` is unset). The left stick writes rescaled, unit-clamped analog movement to `touch_move_x` (`-1` left to `+1` right) and `touch_move_y` (`-1` down to `+1` up) with a `0.18` deadzone; prefer `touch_move_x`/`touch_move_y` when nonzero instead of adding it to keyboard keys, since native players also mirror left-stick thresholds to `WASD`/arrows. The right stick adds to `dx`/`dy`, triggers map to `mouse_buttons` (R2 left, L2 right, threshold `0.25`), **Start** toggles the Iris overlay, and buttons map to `keys_lo` (`A`/South → `Space`, `B`/East → `Escape`, `X`/West → `KeyE`, `Y`/North → `KeyF`, `L1` → `ShiftLeft`, `R1` → `Enter`, `Select` → `Tab`, `L3` → `ControlLeft`, `R3` → `KeyR`, D-pad → `ArrowUp`/`Down`/`Left`/`Right`). `InputState` carries one local player slot (multiple connected controllers switch to whichever pad is active rather than exposing separate local player indices).

## Drawing in 2D

Use CSS pixels from the top left. Leave the scene zeroed for a black background. Append these records at `hud_ptr`, set `hud_len` and return 1. Colors are `u32` in `0xAABBGGRR` order.

- **Rectangle** (24 bytes) starts with `u16 op = 1` (HUD_RECT), `u16 reserved = 0`, then four `f32` values (x, y, width, height) and color.
- **Text** (28 bytes) starts with `u16 op = 3`, `u8 align` (0 left, 1 center, 2 right), `u8 flags` (1 bold, 2 shadow), then three `f32` values (x, y, size), color, `u32` UTF-8 pointer and `u32` byte length (≤ 256).

For a multiplayer scoreboard, draw each name as a separate **Text** record. Keep a readable fallback in the string. For network peer IDs 0 through 62, set `flags = style | ((peer_id + 1) << 2)` with `style` between 0 and 3. Use the actual peer ID (host 0), never a score rank, bot index or team slot. Leave the upper bits zero for ordinary text and higher IDs. Reserve nine times the font size for the name.

When `InputState.flags & 64` is set, ordinary **Text** records (upper 6 bits of `flags` zero) may also embed inline peer tokens using ASCII Record/Unit Separators: `\x1e<peer_id>:<fallback>\x1f` (for example, `\x1e1:Guest 1\x1f tagged \x1e0:Host\x1f`). The player substitutes each known peer's display name (or coolname) on the host side and keeps `<fallback>` when a player is anonymous or **Show players in game** is off. Only emit inline tokens when `InputState.flags & 64` is set so older players render plain fallback text.

The browser draws a known player's display name (or deterministic coolname, matching the Iris overlay) when **Show players in game** is on. Other players and older versions render your fallback. The game receives no profile data. Treat labels as display text only. Players can use the Iris overlay to check a profile or add a friend.

See [Star Catch source](https://games.iris.to/examples/star-catch/game.rs) for a working frame. The [ABI source](https://games.iris.to/docs/wasm-abi.txt) defines key masks and layouts for sprites, scenes, mesh uploads, textures and audio.

## Drawing in 3D

Upload meshes once, then write draw calls each frame. Use column-major matrices.

- **Vertex** (36 bytes) contains eight `f32` values (position xyz, normal xyz, texture uv) and a `u32` color. Indices are `u32`.
- **DrawCall** (80 bytes) contains four `u32` values (mesh ID, flags, tint, texture override) and a 16-element `f32` model matrix. Flag masks are 1 translucent, 2 unlit, 4 double-sided, 8 overlay, 16 alpha cutout and 32 lines.
- **Indexed textures** (`TEX_INDEXED`, flag mask 8): when `InputState.flags & 128` is set, a texture upload may combine `TEX_NEAREST | TEX_INDEXED` (without `TEX_MIPMAP`) and point to `1024 + width * height` bytes consisting of a 256-entry RGBA8 palette (`1024` bytes) followed by `width * height` 8-bit palette indices. Fall back to RGBA8 (`width * height * 4` bytes) on older players without flag 128.

### Optional WebGPU rendering

The web player accepts one optional `iris.gpu.v1` WASM custom section containing UTF-8 JSON up to 48 KiB. Supply `world` and `lens` WGSL source strings and optional booleans `field`, `reflection` and `localShadow`. The game owns the shaders, light selection and material IDs. The player owns the device, resource bindings and pass order. Keep the existing mesh draws and texture uploads for WebGL and native. Older games work unchanged. Unsupported profiles, validation errors and device loss fall back to WebGL. F8 toggles the two paths.

Set SceneState flag 256 for each enhanced frame. Write the byte pointer and length of game uniforms at scene offsets 120 and 124 as little-endian u32 values. Use a four-byte aligned pointer and a length divisible by 16 up to 4096. The player copies this range and zero-fills the remainder. The uniform buffer starts with the view-projection matrix, followed by a vec4f holding camera xyz and render width. Game data starts at byte 80.

Draw flags extend the ordinary flags. Use 256 for sky, 512 for reflection, 1024 to omit a fallback draw, 2048 to force an opaque material, 4096 to cast a directional shadow, 8192 for a local shadow and 16384 for a field. Each field uses a three-vertex fullscreen triangle with the original instance index and can cast shadows via its mesh. WebGPU accepts up to 1024 draws, eight fields and four million vertex or index elements including shadow passes per frame. The additional geometry and base image allocations each have a 96 MiB budget.

- In `world`, group 0 bindings 0–6 are scene uniforms, read-only vertex-stage storage of draw records, directional depth, comparison sampler, reflection texture, local depth and repeat sampler. Group 1 supplies the material texture and sampler. Each 96-byte instance contains a mat4x4f model, vec4f tint and vec4u with mesh ID, texture ID, reflection bit and pass (0 solid, 1 translucent, 2 overlay).
- Supply vertex entries `shadow` and `vertex`, plus `localShadow` when enabled. The mesh attributes at locations 0–3 match the ordinary vertex layout. Fragment entries are `fragment`, `skyFragment`, `mistFragment` and optionally `mirrorFragment`. Fields use `fieldVertex` and `fieldFragment`. Write HDR color. Mesh depth uses viewport range 0.02–1 and overlays use 0–0.02. Apply that range yourself when writing fragment depth.
- In `lens`, supply `screen` and the fragments `copy`, `tent`, `bright` and `lens`. Group 0 binds the source texture, sampler and (for the final pass only) bloom texture. The mip passes run on fullscreen triangles.
- Use ASCII WGSL with line comments. Each stage allows 32 KiB of source, 64 functions, 16 levels of nesting and 16 loops. Write loops as `for(var i=0u;i<8u;i++){...}` with a literal limit of 1–96. Counters become immutable inside the body. The player limits expanded function cost to 60,000 tokens. Use numeric arrays of up to 256 elements or `array<Instance>` for draw storage. The player reserves identifiers starting with `iris` and excludes compute, pointers, atomics, extensions and overrides.

## Optional exports and multiplayer

- **Assets** use `alloc_asset(len: i32) -> i32` to reserve bytes for a `.pak` before init. Return the destination offset. Iris copies the bytes and calls `load_asset(slot: i32, ptr: i32, len: i32) -> i32`. Return nonzero on success. Iris loads images as textures.
- **Saves** use `write_save() -> i32` to write bytes at `save_ptr` and return the length. Iris restores them there before calling `load_save(len: i32) -> i32`. Return nonzero on success. The player rejects saves larger than the declared capacity. Validate the entire save before changing the world.
- **Quit** returns to the previous Iris Games view or the store. If `flags & 32` is set, return `STEP_QUIT` (16) on the same step as a new key press or click confirming Quit. Iris ignores requests without fresh input. Leave a working in-game menu on players without this flag.
- **Multiplayer** roles are 0 solo, 1 host, 2 client and 3 mesh. Read the current role each step. When `flags & 16` is set, return `STEP_OPEN_MULTIPLAYER` (8) on a fresh press to let the player choose a connection.
- **Network frames** start with a `u16` peer ID (65535 broadcasts), two `u8` fields (incoming kind and flags, outgoing reliable and channel), `u16` payload length and two zero bytes. Append up to 65000 payload bytes and pad to a multiple of four. For compatibility, players accept omitted padding at the very end of the outbox. Payload bytes are always required. Incoming kinds are 0 data, 1 join and 2 leave.
- **Host I/O frames** (`io_out` requests and `io_in` responses) use a 12-byte header padded to 4 bytes: `u32 req_id`, `u16 op` (or `status` in `io_in`: 0 ok, 1 not found, 2 denied, 3 invalid, 4 quota exceeded, 5 error), `u16 flags` (or echoed `op` in `io_in`), `u32 payload_len`, followed by `payload_len` bytes (≤ 240 KiB). Ops: `1` load full `lazyAssets` slot via `alloc_asset`/`load_asset` (`u32 slot`), `2` read byte range of a `lazyAssets` slot (`u32 slot, u32 offset, u32 len`), `3` read external content-addressed storage (`[u8; 32] hash, [u8; 32] key, u32 offset, u32 len` — requires Storage Read permission, off by default), `4` write local extra storage (`raw bytes` — requires Storage Write permission, off by default, 32 MiB per-game quota, returns `[u8; 32] hash`), and `5` query status (`u32 perm_mask, u32 used_kib, u32 quota_kib`). Package-scoped ops (`1`, `2`, `5`) are always allowed. Ops `6`–`8` manage named local storage.

## Named local storage

These optional host I/O operations use the existing extra storage budget of 32 MiB per game. Send one byte for the name length followed by 1–64 ASCII letters, digits, periods, underscores or hyphens. Names are case-sensitive and scoped by the player to the running game. Never send endpoints, paths or decryption keys in a manifest.

| Op | Permission | Payload after the name | Success response |
| --- | --- | --- | --- |
| 6 Retain or replace | Storage Write | 32-byte root hash followed by zero or more 32-byte dependency hashes | Empty |
| 7 Release | Storage Write | Empty | Empty |
| 8 Resolve | Storage Read | Empty | 32-byte root hash |

1. Write each local block with op 4 and wait for its 32-byte hash. A block can hold up to 240 KiB. Store any child references needed for reconstruction in the root or other blocks.
2. Submit op 6 with the complete set of local hashes, root first. For example, a single-block save named `map` uses `03 6d 61 70` followed by the hash. Wait for success before depending on the new root. A missing block leaves the old root intact. Requests may complete out of order.
3. On restart use op 8 and then op 3 with the returned hash, a zero key, offset and length to read local bytes. Release obsolete names with op 7. A missing name or block returns status 1, missing permission 2, malformed input or unsupported op 3, and exhausted quota 4.

Each manifest accepts up to 4,096 hashes including the root. A game can keep 128 names and 16,384 distinct references summed across names. Identical blocks count once toward the game byte budget. Replacing or releasing a name collects only its formerly referenced blocks absent from all remaining manifests. Standalone op 4 writes retain their previous lifetime, including staged uploads. Claim only complete groups. Browser users can clear all extra storage in Game permissions.

The host treats block contents as opaque. The game must enumerate dependencies even for encrypted trees. Keep game save snapshots self-contained or supply a recovery path for their references. Retaining local data never requests remote storage, network access or paid leases. Browser pins, export and cloud sync cover the regular save payload only. Browser site-data deletion can remove all local state.

### Social graph

Request op 9 from a player action. The web player asks for access and provides a **Social graph** switch under **Permissions**. Desktop players can enable **Share social graph** in the overlay. In a web prompt, **Remember my decision** saves Allow or Deny for this game and account on this device. Leaving it unchecked applies the choice only to the current session. Use **Ask again** in Permissions to clear a decision. Poll op 5 bit 3 while displaying the graph. Discard all pages and derived data on revocation or failure. Denial returns 2, invalid arguments 3, insufficient space 4 and unavailable data 1. Older players may reject paged reads.

The snapshot includes the root and public follow connections throughout the local graph, including incoming and indirect links. Muted and overmuted profiles are excluded. It contains no mute lists, messages, raw events or credentials. The game cannot specify relays or network addresses. Network and storage permissions are separate.

Send zero flags and one little-endian `u32` byte offset, starting at zero. Reserve 245,772 bytes for the inbox. Read one 240 KiB page at a time, incrementing the offset by 245,760 until you have the exact byte count from the first page. Only the last page can be shorter. Records may cross page boundaries. Start again at zero to request a fresh snapshot.

The version 2 format uses little-endian integers and no internal padding.

- The header starts with four bytes `[2, public, 0, 0]` and three `u32` values giving total bytes including the header, key count (1–131,072) and directed link count (0–4,194,304). When signed out, `public` is 1 and node zero is the Iris public root. Otherwise `public` is 0 and node zero is the player.
- For each node in order, read a 32-byte public key, a one-byte length and 1–48 bytes of UTF-8 display name, then a `u32` outgoing count followed by that many `u32` target indices. A link goes from this node to the indexed node. Indices start at zero and apply only to this snapshot. Names may be generated or repeated.
- Validate counts, lengths, indices and request IDs before use. Reject self-links and trailing bytes. Snapshot limits apply to the entire graph, not to each page.

For compatibility, an empty op 9 payload still requests the legacy version 1 preview. Its one-byte indices cannot represent the full graph.

### Public Nostr profiles

After reading a graph, use op 11 to look up public kind 0 names for visible people. Send zero flags and 1–16 consecutive 32-byte public keys from the shared snapshot. The host checks membership before making any request. Missing permission returns 2, unknown keys return 1, and invalid lengths or flags return 3. No signing, publishing or arbitrary queries are available.

Success starts with bytes `[1, count]`. For each key in request order, read either a single byte `255` (pending), or two length-prefixed UTF-8 fields, `display_name` then `name`. Each length is one byte from 0 to 48. Empty fields mean unavailable. Keep the snapshot label as a fallback. Poll pending keys in batches, allowing at least half a second between requests. The host limits new lookups to 512 keys per snapshot. Stop and discard names on revocation.

### Item picker

If input flag 512 is set, send op 10 with empty payload and zero flags on a fresh button press or click. The web player opens a host-owned picker. It returns one user-approved mesh or status 2 on cancellation, 3 on malformed requests and 4 for insufficient space. Reserve 245,772 bytes for the inbox including the header. Check request ID, status and length. Keep packaged or saved models usable on players without this flag. No game-supplied query, URL or file path is accepted. Opening the picker also looks up shared listings through the player’s configured connections. Only the player chooses the query and verifies listings. The game receives no events, author data, Blender projects or original GLB bytes.

The host handles [collection discovery, tags and mood filters](games.md#make-and-share-3d-items). Only the selected mesh enters the game.

The success payload and `pnpm games model` output are one little-endian numeric model record in metres, Y up, with a bottom-center pivot. Read fields consecutively without padding.

- Four ASCII bytes `IMDL` (or `IMD2` with sockets), a local `u32` model ID ≥ 256, `u16` vertex count 3–65,535, `u32` index count 3–196,608 divisible by three, `u8` name length 1–16 and that many printable UTF-8 bytes.
- Each vertex has XYZ as three finite `f32` positions, a nonzero normal as three signed bytes scaled by 127 and sRGB color as three unsigned bytes. Reject models over 64 m on any axis. Read indices as in-range `u16` triples.
- For `IMD2` only, read a `u8` count of 1–32 attachment points followed by XYZ triples of finite `f32` coordinates within 65 m of the pivot.
- Require exact length. Compare bytes on ID collisions. Preserve existing models when an import fails. Check the save budget before adding the mesh. Use the full content hash for external identity.
