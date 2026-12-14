# Create and publish a game on Iris Games

This guide is written for both humans and coding agents. Give `https://games.iris.to/create` directly to an agent — it contains everything needed to build a game, publish its source code on [Iris Git](https://git.iris.to/) without a GitHub account, publish the playable package to [Iris Games](https://games.iris.to/) with [Haps](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/haps), and return the live store and play links.

## Choose an engine

- **`wasm-v1` (recommended):** Build any 2D or 3D single-player or multiplayer game in Rust or C compiled to a zero-import `game.wasm` running inside Iris Games' killable Web Worker sandbox, with 3D/2D WebGL rendering, procedural/PCM audio, encrypted Hashtree saves, and browser-hosted FIPS P2P multiplayer. See the [full `wasm-v1` ABI reference](wasm-v1.md).
- **`pond-v1` (no compiler required):** Copy [examples/pond-hop](../examples/pond-hop), edit `game.json` (<= 2 KiB, see [src/pond/spec.ts](../src/pond/spec.ts)), and publish a single-file timing game immediately.

Real open-source `wasm-v1` examples on Iris Git:
- [Glimmerfall (`iris-tetris`)](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-tetris) — compact Rust `wasm-v1` puzzle game
- [Lanibombers (`iris-lanibombers`)](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-lanibombers) — multiplayer `wasm-v1` game with `.pak` assets and FIPS lobbies
- [Iris Worlds (`iris-worlds`)](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-worlds) — standalone 3D WebGL + Rust Rapier reference app outside Iris Games

## 1. Install the CLI tools

Check what is already installed first:

```sh
command -v haps htree git-remote-htree
```

If any of the three tools are missing on macOS or Linux, install the prebuilt SHA-256-verified bundle from Hashtree (installs `haps`, `htree`, and `git-remote-htree` to `~/.local/bin`, no sudo or account needed):

```sh
curl -fsSL https://appstore.iris.to/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
```

For Windows, Cargo, or alternative installs, see [Iris Git for agents](https://git.iris.to/agents.html) and the [Haps publishing guide](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/haps/PUBLISHING.md).

If you are compiling a Rust `wasm-v1` game, ensure the WebAssembly target is installed:

```sh
rustup target add wasm32-unknown-unknown
```

## 2. Build and test your game locally

Create a project directory containing `haps.toml` and your runtime files:

- For **`wasm-v1`**: `game.json` (<= 4 KiB), `game.wasm` (<= 4 MiB, zero imports, bounded unshared 32-bit memory), and optional `assets/*.png`, `assets/*.webp`, or `assets/*.pak`.
- For **`pond-v1`**: `game.json` (<= 2 KiB).

Write `haps.toml` (lowercase letters, digits, hyphens, or underscores for `name`; no native `commands`, `dependencies`, `app`, or `desktop` entries):

```toml
name = "my-game"
version = "0.1.0"
target = "iris-game-v1"
description = "Short description shown on the Iris Games store card."
```

Compile your `wasm-v1` module with a bounded memory cap (for example 64 MiB or up to 128 MiB max):

```sh
cargo rustc --release --target wasm32-unknown-unknown -- -C link-arg=--max-memory=67108864
```

Test locally before publishing:

- **In the browser (no clone needed):** Open [Iris Games](https://games.iris.to/), choose **Add game -> Open folder**, and select your staged folder (`game.json`, `game.wasm`, `assets/*`). Files stay local in your browser.
- **With the Iris Games repo CLI:** Clone `htree://npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games` and run:

```sh
pnpm install --frozen-lockfile
pnpm games check ./my-game
pnpm games dev ./my-game
pnpm games export ./my-game ./my-game-stage
```

## 3. Share source code on Iris Git (`htree://`)

Use Hashtree Git (`htree://`) as your source destination so anyone can browse or clone your game on [Iris Git](https://git.iris.to/) without a GitHub account.

Check your local Hashtree identity (created automatically on first use; keep signing keys outside the repository):

```sh
htree user
```

Commit your project and push to a public `htree://self/<repo-name>` remote (keep any existing remotes intact):

```sh
git init
git add .
git commit -m "Initial release"
git remote add hashtree htree://self/my-game
git push hashtree HEAD
```

Verify the published branch and print your shareable Iris Git URL (always use the public `npub`, never `self`, in shared links):

```sh
owner=$(htree user | awk 'NR==1 {print $1}')
branch=$(git branch --show-current)
git ls-remote --exit-code "htree://$owner/my-game" "refs/heads/$branch"
echo "https://git.iris.to/#/$owner/my-game"
```

See [Iris Git for agents](https://git.iris.to/agents.html) for private/link-visible repositories and troubleshooting.

## 4. Pack and publish to the Iris Games store

Haps publishes under your Nostr key — there is no store account, API token, or review queue. Initialize a Haps publisher identity once (skip if `haps identity show` already prints your `npub`; keep keys outside your repo, stage, and catalog directories):

```sh
haps identity show || haps identity init
```

Stage **only** the verified runtime files (`game.json`, plus `game.wasm` and declared `assets/*` for `wasm-v1`) into a fresh directory, then pack and publish:

```sh
mkdir -p ./stage
cp game.json game.wasm ./stage/
# Copy any declared assets/ subdirectories into ./stage/assets/ as well.

haps pack ./haps.toml --target iris-game-v1 --payload ./stage --out ./my-catalog
haps publish ./my-catalog --name my-games
```

`haps pack` validates and signs the release locally without uploading; `haps publish` uploads the content-addressed Hashtree blocks and broadcasts the signed `kind 32267` listing (with the `iris-game` tag) and `kind 30078` release event to Nostr relays. Iris Games discovers new `iris-game` packages automatically.

- **Updating an existing game:** Keep `./my-catalog` so historical releases remain verifiable, bump `version` in `haps.toml`, pack the fresh `./stage` into the same `./my-catalog`, and run `haps publish ./my-catalog --name my-games` again.
- **Optional store artwork (icon & screenshots):** Iris Games displays `name`, `summary`, `icon`, and up to 8 `image` tags from the signed `kind 32267` listing event when artwork URLs use content-addressed SHA-256 blobs on `https://cdn.iris.to/<sha256>.png` (or `.webp`/`.jpg`) or `upload.iris.to`. See [listing metadata in Haps](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/haps/PUBLISHING.md) for updating listing artwork without altering releases.

## 5. Return the live links to the player

After `haps publish` succeeds, check your publisher `npub` (`haps identity show`) and the exact Play link from the signed release `r` tag (printed by `pnpm games pack` or in `haps pack` JSON stdout), then give the user:

- **Store listing page:** `https://games.iris.to/?listing=<publisher-npub>/<package-name>`
- **Direct play (latest release):** `https://games.iris.to/?game=<publisher-npub>/<package-name>`
- **Direct play (exact pinned release):** `https://games.iris.to/?game=<publisher-npub>/<package-name>&nhash=<manifest-nhash>`
- **Source repository on Iris Git:** `https://git.iris.to/#/<owner-npub>/<repo-name>`

## Sandbox security model

Every `wasm-v1` package is checked by [src/wasm-policy.ts](../src/wasm-policy.ts) before execution:

- Zero host imports, no start functions, no shared memory, no 64-bit memory, no reference/GC instructions, and no multi-memory.
- Bounded linear memory (up to 2048 pages = 128 MiB), bounded funcref tables (<= 4096 entries), and bounded sizes (`game.json` <= 4 KiB, `game.wasm` <= 4 MiB, single asset <= 32 MiB, package total <= 48 MiB, up to 32 assets).
- Execution runs inside a killable Web Worker with init and per-step deadlines.
- The host retains accounts, signing, relays, chat, input, rendering, live streaming, and storage. Game packages cannot select a relay, mirror, or external endpoint.

## Featured releases (maintainers)

The [library lock](../games.lock.json) pins the public publisher, version, and exact file manifest ID for Pond Hop. The build reproduces the Haps manifest and fails on a mismatch. `pnpm games mirror ./game-blocks` writes the encrypted file and manifest blocks to a fresh folder so they can be mirrored with `htree add --unencrypted ./game-blocks`.
