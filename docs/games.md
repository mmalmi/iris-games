# Make a game for Iris Games

Start with [Star Run](../examples/star-run). Its world sets the scene, its targets form a course and its Rust rules give the player a burst of speed for every star. The browser handles drawing, controls, sound, accounts and social features.

## Local workflow

Use the [repository toolchain](../README.md#build-and-verification). From the repository root, create a project in a fresh directory.

```sh
rustup target add wasm32-unknown-unknown
pnpm install --frozen-lockfile
pnpm physics
pnpm games new ./my-game
pnpm games check ./my-game
pnpm games dev ./my-game
```

Open the printed loopback link. Press **Play** and run forward with W or the joystick. Restart the dev command to recompile after editing. Only compile trusted local source. Review generated Rust before running even the check command. Compilation has the local compiler's file access. The browser sandbox applies to the finished binary.

Try giving a local coding assistant this task.

> Read docs/games.md and the files in my-game. Make a moon jumping challenge. Set gravity to 3, choose a night sky and remove the star targets. Give me a point and a chime for each successful jump. Win after six jumps. Update the name and objective. Change only the three project files. Show me the diff.

After review, check the project and create a portable export.

```sh
pnpm games check ./my-game
pnpm games export ./my-game ./moon-v1
```

Choose **Open game folder** at [Iris Games](https://games.iris.to) and select `moon-v1` in a browser with directory selection. You can also open it in [Iris Worlds](https://games.iris.to/?worlds) under **My worlds**. The player reads the folder locally. It never uploads the files. Use a fresh destination for each export. Omitting that argument uses the project's `dist` directory. The old `pnpm worlds` command still works.

## Game directory

The export is a public Hashtree directory with four files. The manifest describes the challenge. Version 1 uses the Iris Worlds renderer and a fixed set of filenames.

```text
moon-v1/
  game.json
  world.json
  physics.wasm
  rules.wasm
```

For example, a game that awards a point for each jump can use this `game.json`.

```json
{"version":1,"objective":"Jump six times.","goal":6,"targets":[]}
```

The rule that counts jumps belongs in `rules.wasm`. The manifest cannot select a script, relay or network endpoint. The game hash covers the exact bytes of all four files, so editing any of them creates a new game version. Opening a local directory computes its hash. To verify a game against a known hash, use the corresponding published link.

## Files and interfaces for version 1

- **world.json** is the same [validated planet recipe](../src/world.ts) as a snapshot, up to 2 KiB. Its name is the game title. Planets have radii of 500–4,000 m, a 32-bit unsigned seed and gravity from 2 to 22 m/s².
- **game.json** uses [this schema](../src/game-spec.ts) and fits in 512 bytes. Set `version` to 1, `objective` to a short sentence of up to 100 characters and `goal` to an integer from 1 through 999999. Optional `targets` gives up to 24 ordered star offsets in metres, each an `[east, north]` pair within ±40 m per axis from spawn. The player adjusts blocked sites. Omit the field for the standard five stars or use `[]` for none.
- **rules.rs** is a single Rust source file compiled for `wasm32-unknown-unknown`. It takes precedence over `rules.wasm`. Other languages can supply a compatible `rules.wasm` directly. No JavaScript glue or WASI imports are supported.
- **physics.wasm** is optional in the source folder. The packer defaults to the bundled [Rapier module](../engine/src/wasm.rs). Every finished game pins its physics binary.

### Rules exports

```text
reset(seed: i32)
tick(step: i32, events: i32, stars: i32, x: f64, y: f64, z: f64) -> i32
speed() -> f64    optional
cue() -> i32      optional
```

`reset` starts a run with the world seed's bit pattern. Clear all game state here. The player calls `tick` after each 1/60 s physics step, starting at step 1. It passes the cumulative number of stars and the avatar's planet-centred position in metres. Combine these event bits using bitwise operations.

| Bit value | Event |
| --- | --- |
| 1 | Jumped from the ground |
| 2 | Hit by a windmill sail |
| 4 | Currently grounded |
| 8 | Used an object |
| 16 | Tossed a ball |
| 32 | Collected a star |

Return the current score from 0 through 999999. Reaching the goal offers **Play again**. After each tick, `speed` can set the next movement multiplier from 0.25 to 3, default 1. A `cue` of 0 is silent. Values 1–3 request one of three chimes. The player rate-limits sounds.

### Physics exports

Implement the complete [Engine interface](../src/physics.ts) with the [specified scalar signatures](../src/wasm-policy.ts). A reset supplies radius, a unit spawn direction and gravity. The host streams nearby collision shapes and sends movement in metres per second. Return 0 or 1 for grounded and hit flags. Ball slots cycle from 0 through 23. Export `memory` and return an eight-byte-aligned byte offset from `positions()` into 25 triples of f64 global coordinates, avatar first. Use double precision until subtracting a local origin. The player checks positions, including a 2 m per-step displacement bound and 64 m radial tolerance for the avatar.

## Packaging and execution

For static hosting, `pnpm games build ./my-game ./moon-blocks` produces the same hash in a second layout. The outer `game.json` points to the directory in `blocks/`. The directory and each of the four files occupy one SHA-256 block. Both layouts work with **Open game folder**. The player verifies and bounds each read.

For a web link, copy the five files in `blocks/` into the static player's `blocks/` directory, preserve existing blocks, and append the printed `#game=…` fragment to its URL. Keep old blocks available for old links. Building does not publish to a network. The public player only fetches blocks mirrored on its own origin.

The package can supply no host imports, start functions or shared memory. The [module policy](../src/wasm-policy.ts) bounds numeric WASM, tables and linear memory. Physics allows 2 MiB of code and 32 MiB of linear memory. Rules allow 256 KiB and 4 MiB respectively. The worker has 5 seconds to initialize and a 250 ms deadline per batch. A rolling time budget grants 6 ms per simulation step with a burst allowance of 150 ms. Invalid results, traps and timeouts end the run. Returning to orbit terminates the worker. These are practical limits on top of the browser's [WebAssembly sandbox](https://webassembly.org/docs/security/), with no guarantee against browser defects or resource exhaustion.

The host retains account access, signing, networking, chat, input, rendering and storage. Players on the same game hash can share presence and chat. Scores and simulation are local. This first interface supports challenges on the existing planet renderer. Editable terrain, arbitrary new meshes, shared game state and competitive score verification need further interfaces.
