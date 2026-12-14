# Make a game for Iris Games

For a standalone 2D or 3D single-player or multiplayer game with custom rendering, physics, audio and browser-hosted P2P state, use the generic zero-import [`wasm-v1` sandbox ABI](wasm-v1.md). It runs a verified `game.wasm` inside a killable worker, loads optional assets from Hashtree and routes multiplayer packets over FIPS without dedicated game servers.

For a quick 2D timing game without compiling WASM, copy [Pond Hop](../examples/pond-hop). Edit `game.json`, then use **Open game folder** at [Iris Games](https://games.iris.to) to play your copy. Its `pond-v1` engine draws the scene and handles input and sound. The [settings](../src/pond/spec.ts) control the jump time, difficulty, points, repeating pad and log pattern, water and scarf colors. Keep the JSON under 2 KiB. Scores are saved separately for each set of game settings.

For a standalone 3D WebGL + Rust Rapier physics app reference outside Iris Games, see [Iris Worlds on Iris Git](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-worlds).

## Local workflow

Use the [repository toolchain](../README.md#build-and-verification). You can scaffold a starter `pond-v1` project or check/export/preview any `wasm-v1` or `pond-v1` game folder:

```sh
pnpm install --frozen-lockfile
pnpm games new ./my-game
pnpm games check ./my-game
pnpm games dev ./my-game
```

Open the printed loopback link. For `wasm-v1` games, put your compiled `game.wasm`, `game.json`, and optional `assets/*.png`, `assets/*.webp`, or `assets/*.pak` files in `./my-game` (see [wasm-v1.md](wasm-v1.md) for the exact ABI and manifest schema).

After review, check the project and create a portable export:

```sh
pnpm games check ./my-game
pnpm games export ./my-game ./my-game-dist
```

Choose **Add game -> Open game folder** at [Iris Games](https://games.iris.to) and select `./my-game-dist` in a browser with directory selection. The player reads the folder locally and never uploads files. Use a fresh destination for each export.

## Publish with Haps

All game types use the standard Haps manifest (`haps.toml`). Edit the name, version and description before packing. Use lowercase letters, digits, hyphens or underscores for the package name.

```toml
name = "my-game"
version = "1.0.0"
target = "iris-game-v1"
description = "A fast multiplayer arena game."
```

Install the [Haps CLI](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/haps/PUBLISHING.md). If this is your first package, run `haps identity init` once. Keep the publisher key outside all game and catalog folders. Pack into a fresh directory:

```sh
pnpm games pack ./my-game ./my-catalog
```

This stages just the verified runtime files, calls `haps pack` and prints a Play link. No upload happens. Select `./my-catalog` with **Open game folder** to try the signed package locally. The picker accepts a single release and at most 128 files. For `pond-v1` the payload consists of `game.json` alone; for `wasm-v1` it includes `game.json`, `game.wasm`, and any declared `assets/*`. All games must be self-contained, with no native commands, executable flags, app launchers or dependencies.

When ready to make the package public, run the following command with the same publisher identity and a publication name you control:

```sh
haps publish ./my-catalog --name my-games
```

Use `https://games.iris.to/?game=<publisher-npub>/my-game` to follow the latest game. The Play URL printed by the pack command adds `&nhash=<manifest-nhash>`. It stays the same when package metadata changes but the files stay identical. New Haps game announcements and releases include this exact Play link in an `r` tag. The listing also carries the `iris-game` tag so it appears in the Iris Games store. Keep historical release files when updating.

When you open a discovered game from the store, the player already has the signed listing and can read the release from its Hashtree catalog. A pinned link can load the exact file manifest and blocks directly from a mirror. If only a wrapped Haps catalog is available, the player can use the last catalog in this tab or look up the publisher’s current catalog to find those same blocks. A missing hash never selects a different release. A hash alone verifies file contents and cannot establish who published them.

Browsing and playback use fixed public services, which can see those requests. Games checks content hashes, file sizes and the runtime interface. It does not require publisher trust or an audit, install software, or run any build instructions. Haps native installation rules remain unchanged.

## Sandbox security model

Every `wasm-v1` package is checked by the [WASM policy](../src/wasm-policy.ts) before execution:

- No host imports, start functions, shared memory, 64-bit memory, reference/GC instructions, or multi-memory.
- Bounded linear memory (up to 128 MiB / 2048 pages), bounded funcref tables, and bounded module/asset sizes (`game.wasm` <= 4 MiB, single asset <= 32 MiB, package total <= 48 MiB).
- Execution runs inside a disposable Web Worker with per-frame and init timeouts.
- The host retains account access, signing, networking, chat, input, rendering, live streaming, and storage. Game packages cannot select a relay, mirror, or external endpoint.

## Featured releases

The [library lock](../games.lock.json) records the public publisher, version and exact file manifest ID for Pond Hop. For a new release, compare the packed files with the local export and update the pin. The build reproduces the Haps manifest and fails on a mismatch. `pnpm games mirror ./game-blocks` writes the encrypted file and manifest blocks to a fresh folder so they can be mirrored with `htree add --unencrypted ./game-blocks`.
