# Create and publish a game on Iris Games

## 1. Build the Star Catch starter

Install [Rust with rustup](https://rustup.rs/) (any language targeting zero-import numeric WebAssembly works). Edit [game.rs](https://games.iris.to/examples/star-catch/game.rs) and [stage/game.json](https://games.iris.to/examples/star-catch/game.json); see the [wasm-v1 reference](wasm-v1.md) for the full ABI and the [Iris Games repository](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games) (`htree://npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games`) for the store, web and native players, and CLI tools.

```sh
mkdir stage
base=https://games.iris.to/examples/star-catch
curl -fsSLo game.rs "$base/game.rs"
curl -fsSLo stage/game.json "$base/game.json"
rustup target add wasm32-unknown-unknown
rustc game.rs --crate-type cdylib --target wasm32-unknown-unknown \
  -O -C strip=symbols -C link-arg=--max-memory=67108864 -o stage/game.wasm
chmod 644 stage/game.wasm
```

For multi-file Cargo projects, pass `-C link-arg=--max-memory=<bytes>` matching `memoryMiB` (default 128 MiB, up to 2048 MiB), enable `opt-level = "z"` and `strip = true`, and keep `stage/game.wasm` non-executable (`0644`) and ≤ 64 MiB (deterministic SIMD128 `-C target-feature=+simd128` is supported). Keep `game.wasm` and eager `assets` lean for fast startup, place large or high-tier textures/meshes/packs in `lazyAssets` so players download only what their graphics tier and zone need, and run `pnpm games upload-assets /path/to/stage --prune` to store binary `assets/*` on Hashtree (`assetSources` in `game.json`) instead of committing them to Git. Pass `--bundle` to `pnpm games pack` or `pnpm games export` only if you need to materialize `assetSources` into `stage/` for older native clients that predate `assetSources` support.

## 2. Play locally

Validate `stage/` with `pnpm games check /path/to/stage` (from an [Iris Games](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games) checkout) or open `stage` directly on [Add game](https://games.iris.to/create) via **Open game folder** (runs locally without an account). For a live hot-reloading preview URL on this device, run `pnpm games dev /path/to/stage`. After editing, rebuild and `chmod 644`—the dev server reloads automatically. Create a ZIP only on request.

### Make a good game and check performance

- **Playable on frame one.** Launch into a readable frame with clear on-screen objective, controls, and immediate visual and audio feedback (cues or PCM).
- **Desktop, touch, and gamepad.** Size HUD and camera from `InputState.width`/`height` (CSS pixels) across desktop widescreen and mobile portrait/landscape; leave margin for the top-left overlay button and mobile controls when `flags & 2` is set. Configure `touchControls` (or return `STEP_TOUCH_GESTURES` for direct pan/pinch/tap). To draw touch controls that match the game, set `touch_ptr` and return `STEP_TOUCH_POINTS` to read raw touches from [`TouchState`](wasm-v1.md#touchstate). Prefer `touch_move_x`/`y` over adding stick input to WASD (native mirrors stick to keys).
- **Pause, timing, and rendering.** Gate simulation on `InputState.flags & 4` (active) so solo games pause in the overlay. Advance simulation and PCM audio from `dt_ms` (up to 100 ms/step, preserving fractional audio samples). Skip render work when `InputState.flags & 256` (`INPUT_SKIP_RENDER`) is set. If adding [optional WebGPU shaders](wasm-v1.md#optional-webgpu-rendering), keep standard mesh draws playable on WebGL and native (compare with **F8**).
- **Leaf and fence shadows.** Games with custom lighting can opt into [alpha-tested directional shadows](wasm-v1.md#optional-webgpu-rendering) with `cutoutShadow` so light passes through gaps in textures.
- **3D models (optional).** Convert glTF 2.0 `.glb` models (+Y up, metres, solid base/vertex colors, optional `Snap_*` empties) with `pnpm games model input.glb stage/assets/model.pak [metres]`, declare them in `assets`/`lazyAssets`, and parse `IMDL`/`IMD2` ([item picker](wasm-v1.md#item-picker)). Players can also import community 3D meshes in-game via host I/O op 10; see [3D items](items.md) to publish standalone items or collections.
- **Scalable saves, lazy tiles & multi-writer merge (`World Tree I/O` / `IHT1` / `hashtree-merge`).** Keep small hot state/index in `write_save()` (≤ 4 MiB; or sharded `IHT1` for compact worlds) and, when `InputState.flags & 32768` is set, offload large/spatial state (`models/<id>`, `planets/<p>/cells/<z>/<x>_<y>`, `climate/<p>`) to [World Tree I/O](wasm-v1.md#world-tree-io-scalable-saves--4-mib) (ops `13`–`16`, up to **256 MiB / 65,536 files**, no extra permissions). The host stores worlds as Iris-Drive-compatible CHK-encrypted Hashtree directories: boot downloads only `world.save`, tiles/models lazy-stream on demand over IndexedDB, FIPS peers, and Blossom, and edits rewrite/push only changed Merkle branches (`O(depth)`). For offline or concurrent multi-writer merges, follow the [Hashtree multi-writer merge spec](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/hashtree-spec/blob/main/specs/multi-writer-merge.md) (`hashtree-merge` in Rust / `@hashtree/merge` in TS) while keeping live poses, physics, and order-dependent edits on session `net_out` frames.
- **Performance and release gate.** Profile desktop, touch, idle, and background states: time to first playable frame, input delay, frame time, CPU, peak memory, multiplayer bytes (play and idle), download/cache size, and save writes. Reuse allocations, compress assets, send deltas instead of full state, and skip unchanged saves. Make a short performance test part of the release gate (e.g. warm frame timing, audio elapsed coverage, package byte cap) with pass limits from a known good build; fix regressions before publishing.

## 3. Publish with Haps

Publish only with the creator’s approval using [Publish a browser game with Haps](https://appstore.iris.to/publish/#browser-games) and your tested `stage` folder.

### Verify the public game before sharing

The **game page** is `https://games.iris.to/<npub>/<name>` (signing publisher’s `npub` and `haps.toml` package name). If using Iris storage, run [Haps CDN verification](https://appstore.iris.to/publish/#publish-and-verify) (`415 Data not encrypted` indicates missing CHK upload support) and check every block on `cdn.iris.to`, including directory nodes and `lazyAssets`.

1. Open that exact page in a **fresh browser profile** (no local files or cache) and confirm the title and published version (a relay acknowledgement alone is insufficient).
2. **Press Play** and wait for live frames (`canvas[data-sandbox]` has `data-state="ready"` and `data-frames` increases).
3. Trigger real input and confirm visible gameplay response. Only then share the game page first and report the version, input, and result. Test `https://games.iris.to/<npub>/<name>/play` separately only if requested.

**If verification fails, withhold the release link** — never substitute `/play` or a pinned build. For missing or stale listings, verify [directory relays](../src/relays.ts) return kind `32267` (`d` = package name); if Play fails, inspect the missing block’s SHA-256 on the mirror or fix sandbox errors locally. Retest from a fresh profile, or report the blocker with the failed step and exact error.

**Pinned builds.** Share a `#/nhash` link when requested or when an exact build matters (e.g. debugging or reproducing a result), labeled as a pinned build. Never use it as a fallback or as proof of publication.

### Store listing and images

Keep store metadata and artwork outside `stage/` (`stage/` holds only `game.json`, `game.wasm`, and declared `assets`/`lazyAssets`). Put listing metadata in `listings/<name>.json` and images in `listings/media/` (published on the signed Haps `kind 32267` listing). There is no separate `cover` or `hero` field:

- `icon` — optional square/portrait card cover (`512×512` recommended; web falls back to the first `image`).
- `images` (up to 16 ordered `image` tags) — the **first `image`** is the web hero banner, link preview, card fallback, and **native desktop/Android cover** (native ignores `icon`). Use a 16:9 screenshot (e.g. `1280×720`) first, followed by gallery shots.
- `repository`: the game's public source repo. It adds the **Source code** link to the game page ([push the source first](#publish-source-on-iris-git)).
- `name` (≤ 120 chars), `summary` (≤ 200 chars; defaults to `haps.toml` `description`), `description` (Markdown, ≤ 4096 chars).

Keep each PNG or WebP ≤ 2 MiB and ≤ 2048×2048 px. Use Hashtree artwork by default: with Haps ≥ 0.1.43, run `haps upload-artwork listings/media/icon.png` (and each screenshot), omit `url` in the listing source, and verify each `htree://nhash1…` tag before signing (anyone with the address can view the image; use a single immutable image object with no paths or server hints). Existing `https://cdn.iris.to/<sha256>.png` / `.webp` URLs also work.

```json
{
  "schema": "haps.listing.v1",
  "channel": "haps",
  "publisher": "<64-hex-pubkey>",
  "id": "my-game",
  "name": "My Game",
  "summary": "Short one-line pitch for store cards.",
  "description": "Full **Markdown** description for the game page.",
  "repository": "htree://<npub>/my-game",
  "icon": { "file": "media/icon.png" },
  "images": [{ "file": "media/hero.png" }]
}
```

Follow [Update listing text and artwork](https://appstore.iris.to/publish/#update-listing-text-and-artwork-for-an-existing-release) to publish listing updates; later Haps releases carry those tags forward.

### Publish source on Iris Git

Publish the source together with the game, so players and their agents can make their own versions. Skip this only if the creator wants the source private.

Check the files and Git history for secrets, personal data and assets you may not share. Keep compiled `game.wasm`, large binary `assets/*` (store them via `assetSources` with `pnpm games upload-assets`), and listing artwork (store via `haps upload-artwork`) out of Git — `.gitignore` `game.wasm` and build outputs so the repository stays lean and clean to fork. Review Git author details and commit your source files, then push to a public [Iris Git](https://git.iris.to/agents.html) repo (`my-game` = repo name):

```sh
git add haps.toml game.rs stage/game.json
git commit -m "Initial game"
git remote add hashtree htree://self/my-game
git push hashtree HEAD
owner=$(htree user | awk 'NR==1 {print $1}')
git ls-remote --exit-code "htree://$owner/my-game" "refs/heads/$(git branch --show-current)"
echo "https://git.iris.to/#/$owner/my-game"
```

Then declare the repo in both places:

1. **Release:** add the pinned `htree://$owner/my-game` repo and pushed commit to `haps.toml` before you publish.
2. **Listing:** set `repository` in `listings/<name>.json` to `htree://$owner/my-game`. The signed kind `32267` listing must carry `["repository", "htree://<npub>/my-game"]`. Later Haps releases keep the tag.

Use the full `htree://<npub>/<repo>` address, never `htree://self/…`. Open the game page and check that **Source code** opens the repo.
