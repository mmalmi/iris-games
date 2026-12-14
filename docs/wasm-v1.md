# Generic `wasm-v1` Sandbox & P2P Multiplayer ABI

`wasm-v1` lets any 2D or 3D game ship as a self-contained Haps package (`target = "iris-game-v1"`) with **zero host imports**, **no JavaScript**, and **browser-hosted P2P multiplayer** over FIPS.

## Package layout

```text
my-game/
  haps.toml
  game.json             # <= 4 KiB
  game.wasm             # <= 4 MiB, zero imports, bounded unshared 32-bit memory (<= 128 MiB / 2048 pages)
  assets/*.png|webp|pak # optional, <= 32 MiB each, <= 48 MiB total (up to 32 assets)
```

Example `game.json`:

```json
{
  "engine": "wasm-v1",
  "title": "Classic Blocks",
  "objective": "Explore, build, and host friends directly from your browser.",
  "multiplayer": true,
  "netMode": "host",
  "pointerLock": true,
  "touchControls": "fps",
  "assets": [],
  "controls": [
    { "action": "Fly", "key": "KeyF" },
    { "action": "Blocks", "key": "KeyE" }
  ]
}
```

- `netMode`: `"host"` (default host-authoritative `#join=` lobbies), `"mesh"` (hostless CRDT shared worlds `#world=`), or `"elected"` (dynamic host election with live failover).
- `touchControls`: `"fps"`, `"dpad"`, or `"none"`.
- Games read physical key bits directly from `InputState.keys_lo`/`keys_hi` (55+ keys including all A–Z, 0–9, arrows, Space, Shift, Ctrl, Tab, Enter, punctuation) and can declare `controls` in `game.json` so Iris Games renders a per-game Controls & Rebinding dialog automatically (stored per game in `localStorage`). During gameplay the Iris Games overlay stays hidden (showing only passive corner notifications for livestreams, chat, invites, and friend requests without stealing focus). `Shift+Tab` toggles focus between the game canvas and the Iris overlay; `Esc` releases pointer lock or closes any open Iris Games dialog first. Plain single-letter shortcuts (`T`, `P`, `J`) are freed for the game during `wasm-v1` play.

## Required and optional WASM exports

Compile with Rust (`--target wasm32-unknown-unknown`, `-C link-arg=--max-memory=67108864` or up to `134217728`) or freestanding C. Modules are verified by [src/wasm-policy.ts](../src/wasm-policy.ts) and run in a killable Web Worker ([src/sandbox/worker.ts](../src/sandbox/worker.ts)).

- `memory` *(required)*: bounded unshared linear memory (<= 2048 pages = 128 MiB).
- `init(seed: i32, role: i32) -> i32` *(required)*: `role` is `0` (solo), `1` (host), `2` (client), or `3` (mesh). Returns the 8-byte-aligned byte offset of `AbiHeader` in linear memory.
- `step(dt_ms: f32) -> i32` *(required)*: advances simulation and fills output buffers. Return bitflags: `1` = render frame (`STEP_RENDER`), `2` = pointer lock requested (`STEP_POINTER_LOCK`), `4` = save dirty (`STEP_SAVE_DIRTY`), `8` = open the Multiplayer dialog (`STEP_OPEN_MULTIPLAYER`).
- `load_save(len: i32) -> i32` and `write_save() -> i32` *(optional)*: save/restore opaque state via `save_ptr`/`save_cap`.
- `alloc_asset(len: i32) -> i32` and `load_asset(index: i32, ptr: i32, len: i32) -> i32` *(optional)*: receive declared `.pak` binary assets directly into linear memory before `init`.

## `AbiHeader` (128 bytes, little-endian, 8-byte aligned)

| Offset | Field | Meaning |
| --- | --- | --- |
| 0 | `magic: u32` | `0x5741534D` (`"WASM"`) |
| 4 | `version: u32` | `1` |
| 8 | `input_ptr: u32` | 128-byte `InputState` (host writes before `step`) |
| 12 | `scene_ptr: u32` | 128-byte `SceneState` (WASM writes during `step`) |
| 16, 20 | `mesh_ops_ptr, mesh_ops_len` | Retained mesh uploads/deletions (`UPLOAD_MESH=1`, `DELETE_MESH=2`) |
| 24, 28 | `tex_ops_ptr, tex_ops_len` | Procedural RGBA texture uploads (`UPLOAD_TEXTURE=1`, slots `1..63`) |
| 32, 36 | `draws_ptr, draws_count` | Array of 80-byte `DrawCall` records (up to 8192) |
| 40, 44 | `hud_ptr, hud_len` | 2D HUD stream (`RECT=1`, `SPRITE=2`, `TEXT=3`, up to 256 KiB) |
| 48, 52 | `audio_ptr, audio_count` | Array of 20-byte procedural `AudioCue` records (up to 32) |
| 56, 60, 64 | `net_in_ptr, net_in_cap, net_in_len` | Incoming P2P frames written by host before `step` |
| 68, 72, 76 | `net_out_ptr, net_out_cap, net_out_len` | Outgoing P2P frames written by WASM during `step` |
| 80, 84 | `save_ptr, save_cap` | Optional save buffer (<= 4 MiB) |
| 88, 92, 96 | `pcm_ptr, pcm_frames, pcm_rate` | Optional stereo float32 PCM audio stream (<= 8192 frames/step) |

See [src/sandbox/abi.ts](../src/sandbox/abi.ts) for every struct layout, key bitmask, and constant.

## Vertex & draw format

- Vertex (36 bytes): `pos: [f32; 3]`, `normal: [f32; 3]`, `uv: [f32; 2]`, `rgba: u32` (`0xAABBGGRR`).
- `DrawCall` (80 bytes): `mesh_id: u32`, `flags: u32` (`bit0=translucent`, `bit1=unlit`, `bit2=double_sided`, `bit3=overlay`, `bit4=alpha_cutout`, `bit5=lines`), `tint_rgba: u32`, `tex_override: u32`, `model: [f32; 16]`.

## Browser-hosted P2P multiplayer

When `InputState.flags & 16` is set, a game can offer a Multiplayer menu item. Return `STEP_OPEN_MULTIPLAYER` (8) from `step` on the same frame as the player's key or mouse button press, including a touch action. The player opens its existing dialog only for multiplayer games with focus and no active overlay. Hosting, joining, and sharing still require the player's choices. Older players leave the capability bit clear.

Games never pick relays, URLs, or peer addresses. When a player hosts from the **Multiplayer** menu, Iris Games starts a FIPS P2P session (`#join=<host-fips-peer>.<secret>` or `#world=<secret>`), sets `InputState.net_role` on the live worker, and forwards framed inbox/outbox packets (supporting both unreliable datagrams and reliable fragmented messages up to 65000 bytes). Joining peers receive the host's `seed` in the handshake and boot the exact same verified `game.wasm` with `role = 2` (or `role = 3` in mesh mode).

## Encrypted Hashtree persistence

Games expose opaque save bytes via `write_save()` / `load_save(len)` without storage or network access. Iris Games stores every save as CHK-encrypted Hashtree blocks in IndexedDB (`IdbStore`), and signed-in Iris accounts can optionally push/pull the same encrypted blocks through the `BlossomStore` adapter with a NIP-44 self-encrypted `kind 30078` root pointer or share `#save=nhash1…` snapshots.
