# Generic `wasm-v1` Sandbox & P2P Multiplayer ABI

`wasm-v1` lets any 2D or 3D game ship as a self-contained Haps package (`target = "iris-game-v1"`) with **zero host imports**, **no JavaScript**, and **browser-hosted P2P multiplayer** over FIPS.

## Package layout

```text
my-game/
  haps.toml
  game.json          # <= 4 KiB
  game.wasm          # <= 4 MiB, zero imports, bounded unshared 32-bit memory (<= 64 MiB)
  assets/*.png|webp  # optional, <= 4 MiB each, <= 32 MiB total (loaded into texture slots 1..N)
```

Example `game.json`:

```json
{
  "engine": "wasm-v1",
  "title": "Classic Blocks",
  "objective": "Explore, build, and host friends directly from your browser.",
  "multiplayer": true,
  "pointerLock": true,
  "touchControls": "fps",
  "assets": [],
  "controls": [
    { "action": "Fly", "key": "KeyF" },
    { "action": "Blocks", "key": "KeyE" }
  ]
}
```

Games read physical key bits directly from `InputState.keys_lo`/`keys_hi` (55+ keys including all A–Z, 0–9, arrows, Space, Shift, Ctrl, Tab, Enter, punctuation) and can optionally declare `controls` in `game.json` so Iris Games renders a per-game Controls & Rebinding dialog automatically (stored per game in `localStorage`). During gameplay the Iris Games overlay stays hidden (showing only passive corner notifications for livestreams, chat, invites, and friend requests without stealing focus). `Shift+Tab` toggles focus between the game canvas and the Iris overlay (including multiplayer player profiles and private mutual-favorite friend requests); `Esc` releases pointer lock or closes any open Iris Games dialog first. Plain single-letter shortcuts (`T`, `P`, `J`) are freed for the game during `wasm-v1` play.

## Required WASM exports

Compile with Rust (`--target wasm32-unknown-unknown`, `-C link-arg=--max-memory=67108864`) or freestanding C. Modules are verified by `src/wasm-policy.ts` and run in a killable Web Worker (`src/sandbox/worker.ts`).

- `memory`: bounded unshared linear memory (≤ 1024 pages = 64 MiB).
- `init(seed: i32, role: i32) -> i32`: `role` is `0` (solo), `1` (host), or `2` (client). Returns the 8-byte-aligned byte offset of `AbiHeader` in linear memory.
- `step(dt_ms: f32) -> i32`: advances simulation and fills output buffers. Return bitflags: `1` = render frame, `2` = pointer lock requested, `4` = save dirty, `8` = open the Multiplayer dialog.
- Optional `load_save(len: i32) -> i32` and `write_save() -> i32` using `save_ptr`/`save_cap`.

## `AbiHeader` (128 bytes, little-endian, 8-byte aligned)

| Offset | Field | Meaning |
| --- | --- | --- |
| 0 | `magic: u32` | `0x5741534D` (`"WASM"`) |
| 4 | `version: u32` | `1` |
| 8 | `input_ptr: u32` | 128-byte `InputState` (host writes before `step`) |
| 12 | `scene_ptr: u32` | 128-byte `SceneState` (WASM writes during `step`) |
| 16, 20 | `mesh_ops_ptr, mesh_ops_len` | Retained mesh uploads/deletions (`UPLOAD_MESH=1`, `DELETE_MESH=2`) |
| 24, 28 | `tex_ops_ptr, tex_ops_len` | Procedural RGBA texture uploads (`UPLOAD_TEXTURE=1`, slots `1..63`) |
| 32, 36 | `draws_ptr, draws_count` | Array of 80-byte `DrawCall` records |
| 40, 44 | `hud_ptr, hud_len` | 2D HUD stream (`RECT=1`, `SPRITE=2`, `TEXT=3`) |
| 48, 52 | `audio_ptr, audio_count` | Array of 20-byte procedural `AudioCue` records |
| 56, 60, 64 | `net_in_ptr, net_in_cap, net_in_len` | Incoming P2P frames written by host before `step` |
| 68, 72, 76 | `net_out_ptr, net_out_cap, net_out_len` | Outgoing P2P frames written by WASM during `step` |
| 80, 84 | `save_ptr, save_cap` | Optional save buffer (≤ 4 MiB) |

## Vertex & draw format

- Vertex (36 bytes): `pos: [f32; 3]`, `normal: [f32; 3]`, `uv: [f32; 2]`, `rgba: u32` (`0xAABBGGRR`).
- `DrawCall` (80 bytes): `mesh_id: u32`, `flags: u32` (`bit0=translucent`, `bit1=unlit`, `bit2=double_sided`, `bit3=overlay`, `bit4=alpha_cutout`, `bit5=lines`), `tint_rgba: u32`, `tex_override: u32`, `model: [f32; 16]`.

## Browser-hosted P2P multiplayer

When `InputState.flags & 16` is set, a game can offer a Multiplayer menu item. Return `STEP_OPEN_MULTIPLAYER` (8) from `step` on the same frame as the player's key or mouse button press, including a touch action. The player opens its existing dialog only for multiplayer games with focus and no active overlay. Hosting, joining and sharing still require the player's choices. Older players leave the capability bit clear.

Games never pick relays, URLs, or peer addresses. When a player hosts from the **Multiplayer** menu, Iris Games starts a FIPS P2P session (`#join=<host-fips-peer>.<secret>`), sets `InputState.net_role = 1` on the host's live worker, and forwards framed inbox/outbox packets (supporting both unreliable datagrams and reliable fragmented messages up to 64 KiB). Joining peers receive the host's `seed` in the handshake and boot the exact same verified `game.wasm` with `role = 2`.

## Encrypted Hashtree persistence

Games expose opaque save bytes via `write_save()` / `load_save(len)` without storage or network access. Iris Games stores every save as CHK-encrypted Hashtree blocks in IndexedDB (`IdbStore`), and signed-in Iris accounts can optionally push/pull the same encrypted blocks through the `BlossomStore` adapter with a NIP-44 self-encrypted `kind 30078` root pointer or share `#save=nhash1…` snapshots.
