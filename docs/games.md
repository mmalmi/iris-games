# Create and publish a game on Iris Games

## 1. Build the Star Catch starter

Install [Rust with rustup](https://rustup.rs/) (any language targeting zero-import numeric WebAssembly works). Edit [game.rs](https://games.iris.to/examples/star-catch/game.rs) and [stage/game.json](https://games.iris.to/examples/star-catch/game.json). See the [wasm-v1 reference](wasm-v1.md) for the ABI and [Iris Games](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games) (`htree://npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games`) for the store, web/native players, and CLI tools.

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

For Cargo projects, pass `-C link-arg=--max-memory=<bytes>` matching `memoryMiB` (default `128`, max `2048`), enable `opt-level = "z"` and `strip = true`, and keep `stage/game.wasm` `0644` and ≤ 64 MiB (deterministic `-C target-feature=+simd128` is supported). Keep `game.wasm` and `assets` small for fast startup; move large or tiered files to `lazyAssets`. Run `pnpm games upload-assets /path/to/stage --prune` to store binary `assets/*` on Hashtree via `assetSources` instead of Git. Pass `--bundle` to `pnpm games pack` or `pnpm games export` only for older native clients without `assetSources` support.

## 2. Play locally

Validate with `pnpm games check /path/to/stage`, inspect headless timings/VRAM/screenshots with `pnpm games inspect /path/to/stage` (or `--wasm` for fast CPU/audio checks), run a hot-reloading preview with `pnpm games dev /path/to/stage`, or open `stage` via **Open game folder** on [Add game](https://games.iris.to/create) (runs locally without an account). After edits, rebuild and `chmod 644` to reload. Create a ZIP only on request.

### Quality and performance checklist

For games with custom shaders, press **Shift+Tab** to see whether the browser uses WebGPU or WebGL. The overlay distinguishes a missing WebGPU API from a browser that could not supply an adapter or start the game’s WebGPU renderer. Use **Activity** for draw counts and resolution. Check both paths with **F8** and test a browser without WebGPU. On WebGL, check that characters move and that the scene is visible without custom shaders.

- **Frame one.** Launch into a readable scene with clear objective, controls, and immediate visual and audio feedback (cues or PCM).
- **Desktop, touch, and gamepad.** Size HUD and camera from `InputState.width`/`height` (CSS px) across desktop widescreen and mobile portrait/landscape, leaving margin for the top-left overlay button and mobile controls when `flags & 2` is set. Configure `touchControls`, return `STEP_TOUCH_GESTURES`, or draw custom touch controls via `touch_ptr` + `STEP_TOUCH_POINTS` ([`TouchState`](wasm-v1.md#touchstate)). Prefer `touch_move_x`/`y` over adding stick input to WASD (native mirrors stick to keys).
- **Pause, timing, and shaders.** Gate simulation on `InputState.flags & 4` (active) so solo games pause in the overlay. Advance simulation and PCM audio from `dt_ms` (≤ 100 ms/step, preserving fractional audio samples). Skip render work when `flags & 256` (`INPUT_SKIP_RENDER`) is set. With [optional WebGPU/wgpu shaders](wasm-v1.md#optional-webgpu-native-wgpu-rendering) (including `cutoutShadow` for alpha-tested foliage/fence shadows), keep standard mesh draws playable as fallback (**F8** toggles).
- **3D models (optional).** Convert static glTF 2.0 `.glb` files (+Y up, metres, base/vertex colors, optional `Snap_*` empties) with `pnpm games model input.glb stage/assets/model.pak [metres]`, declare them in `assets`/`lazyAssets`, and parse `IMDL`/`IMD2` ([item picker](wasm-v1.md#item-picker)). Players can also import models in-game via host I/O op `10`; see [3D items](items.md).
- **Scalable saves and multi-writer merge.** Keep hot state/index in `write_save()` (≤ 4 MiB, or sharded `IHT1`). When `flags & 32768` is set, offload large/spatial data (`models/<id>`, `planets/<p>/cells/...`) to [World Tree I/O](wasm-v1.md#world-tree-io-and-public-worlds) (ops `13`–`16`, up to **1 GiB / 65,536 files**, no permissions): boot loads only `world.save`, tiles/models lazy-stream on demand, and edits rewrite only changed Merkle branches (`O(depth)`). For concurrent merges, follow [Hashtree multi-writer merge](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/hashtree-spec/blob/main/specs/multi-writer-merge.md) (`hashtree-merge` / `@hashtree/merge`); keep live poses and order-dependent edits on `net_out`.
- **Performance gate.** Profile desktop, touch, idle, and background states (startup, input delay, frame time, CPU, peak memory, net bytes, download/cache size, save writes). Reuse allocations, compress assets, send deltas, and skip unchanged saves. Make a short performance test part of the release gate (warm frame time, audio coverage, package size) and fix regressions before publishing.

### Suggest changes to the original developer

After testing a remix of a game’s source, ask “Would you like me to suggest these changes to the game’s original developer?” Explain which code and account details would be public. Wait for an explicit yes before sharing. Publishing a separate game needs its own approval.

For Iris Git, verify the original game’s source URL from its listing, check the changes and history for private data, and confirm the signing account. Push the tested branch to the user’s fork. Check for an existing request with `htree pr list <original-game-url>`. To open a new pull request, use `htree pr create <original-game-url> --clone-url <fork-url> --branch <branch> --target-branch <upstream-branch> --title "<summary>"`. Share the link so the user can follow the developer’s review.

## 3. Publish with Haps

Publish only with the creator’s approval using [Publish a browser game with Haps](https://appstore.iris.to/publish/#browser-games) and your tested `stage` folder.

### Verify the public game before sharing

The **game page** is `https://games.iris.to/<npub>/<name>` (signing publisher’s `npub` + `haps.toml` name). With Iris storage, run [Haps CDN verification](https://appstore.iris.to/publish/#publish-and-verify) (`415 Data not encrypted` means missing CHK upload) and verify every block—including directory nodes and `lazyAssets`—on `cdn.iris.to`.

1. Open that page in a **fresh browser profile** (no cache or local files) and confirm the title and published version (relay acknowledgement alone is insufficient).
2. **Press Play** and wait for live frames (`canvas[data-sandbox]` has `data-state="ready"` and advancing `data-frames`).
3. Send real input and confirm visible gameplay response. Share the game page first with version, input, and result. Test `https://games.iris.to/<npub>/<name>/play` only if requested.

If verification fails, withhold the release link—never substitute `/play` or a pinned build. Check [directory relays](../src/relays.ts) for kind `32267` (`d` = package name) or missing block hashes on the mirror, fix, and retest, or report the blocker with the failed step and error.

**Pinned builds.** Share `#/nhash` only when requested or when an exact build matters (e.g. debugging), labeled as a pinned build. Never use it as a fallback or as proof of publication.

### Store listing and images

Keep metadata and artwork outside `stage/` (`listings/<name>.json` + `listings/media/`, published on the signed Haps kind `32267` listing). No separate `cover` or `hero` field exists:

- `icon` — optional square card tile (`512×512` recommended; web falls back to the first `image`; native ignores `icon`).
- `images` (≤ 16 ordered `image` tags) — the **first `image`** is the web hero banner, link preview, card fallback, and **native cover** (put a 16:9 shot, e.g. `1280×720`, first). Native game pages load the gallery on demand and show previews up to 960×600.
- `repository` — public source repo URL; adds the **Source code** link ([push source first](#publish-source-on-iris-git)).
- `name` (≤ 120 chars), `summary` (≤ 200 chars; defaults to `haps.toml` `description`), `description` (Markdown, ≤ 4096 chars).

Keep each PNG or WebP ≤ 2 MiB and ≤ 2048×2048 px. Default to Hashtree artwork: run `haps upload-artwork listings/media/icon.png` (and each screenshot), omit `url` in the listing JSON, and verify each `htree://nhash1…` tag (single immutable object, no paths or server hints) before signing. Pinned `https://cdn.iris.to/<sha256>.png` / `.webp` URLs also work.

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

Use [Update listing text and artwork](https://appstore.iris.to/publish/#update-listing-text-and-artwork-for-an-existing-release) for listing updates; later Haps releases preserve these tags.

### Publish source on Iris Git

Publish the source alongside the game unless the creator wants it private.

Check files and Git history for secrets, personal data, and non-redistributable assets. Keep `game.wasm`, binary `assets/*` (use `assetSources`), and artwork (use `haps upload-artwork`) out of Git via `.gitignore`. Commit source and push to a public [Iris Git](https://git.iris.to/agents.html) repo (`my-game` = repo name):

```sh
git add haps.toml game.rs stage/game.json
git commit -m "Initial game"
git remote add hashtree htree://self/my-game
git push hashtree HEAD
owner=$(htree user | awk 'NR==1 {print $1}')
git ls-remote --exit-code "htree://$owner/my-game" "refs/heads/$(git branch --show-current)"
echo "https://git.iris.to/#/$owner/my-game"
```

Declare the repo in both places (always `htree://<npub>/<repo>`, never `htree://self/…`):

1. **Release:** pin `htree://$owner/my-game` and the pushed commit in `haps.toml` before publishing.
2. **Listing:** set `repository` in `listings/<name>.json` so the signed kind `32267` listing carries `["repository", "htree://<npub>/my-game"]`. Confirm **Source code** on the game page opens the repo.
