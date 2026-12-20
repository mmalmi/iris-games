# Create and publish a game on Iris Games

## 1. Build the Star Catch starter

Start in an empty folder. Install [Rust with rustup](https://rustup.rs/), then run these commands with `curl` available. Edit [game.rs](https://games.iris.to/examples/star-catch/game.rs) for the rules and [stage/game.json](https://games.iris.to/examples/star-catch/game.json) for the title, objective and controls. See the [wasm-v1 reference](wasm-v1.md) for input, graphics and multiplayer.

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

## 2. Play locally

On [Add game](https://games.iris.to/create), choose **Open game folder** and select `stage`. Include `game.json`, `game.wasm` and any declared assets. It runs locally without an account.

Tap, click or press Space when the star crosses the gate. Test desktop and touch controls. After editing Rust, rerun `rustc` and `chmod`, then reopen `stage`.

For a local preview, run `pnpm games dev /path/to/stage` from an Iris Games checkout with dependencies installed. The printed URL works on that device while the server runs. Create a ZIP only on request.

For custom materials, lighting or distance fields, package [optional WebGPU shaders](wasm-v1.md#optional-webgpu-rendering) in the game module. Keep the standard meshes playable on native and WebGL. Compare both views with F8.

### Check performance before release

For a map or camera view, web games using the touch overlay can request [canvas gestures](wasm-v1.md) with step flag 32. Drag to pan, pinch to zoom and tap to click. Clear the flag to restore the virtual buttons.

Play the same short scene on desktop and a touch device, then leave it idle and in the background. Record time to first playable frame, input delay, frame times, CPU and peak memory. Check that movement and audio stay in sync at lower frame rates. For multiplayer, measure bytes sent and received per player during play and idle.

Count the download, installed files, cache growth and save writes. Reuse buffers, compress large assets, send changes instead of full worlds and avoid saving unchanged state. Compare each release with the previous build on the same device. Fix the largest avoidable costs first.

Make a short performance test part of the release gate. Choose a representative scene and set pass limits from a known good build on your target device. For example, time a fixed sequence of warm frames, check that the audio covers the same elapsed time and cap the packaged bytes. Run the test on the staged build before every publish. If it fails, stop and investigate. Fix the regression or review and document the reason for changing a limit before releasing.

### Make and share 3D items

On [Add game](https://games.iris.to/create), open **Browse 3D items**. Drag to turn a model or choose **Open GLB** to preview a local file. **GLB** downloads the original model and **PAK** saves the simplified game mesh. In Iris Worlds on the web, play solo and open **Build → Items**. Choose **Add to Iris Worlds**, place the preview and save. Saved models travel with your world.

On the web, drag horizontally or vertically in the preview. Lift your finger or release the mouse to let it coast. Tap to stop it. With the preview focused, use the arrow keys to turn it and **Home** to reset the view. In a game the shared catalog loads when you open Items. In the creator, choose **Browse community**.

The original CC0 **Iron Age homestead** set uses metres. Place a **Timber doorway**, then aim at a post to fit the **Oak door** or **Paling gate**. Keep the original sizes for a walkable opening. In Iris Worlds, press **E** or tap the nearby prompt to open and close a door. The nearest visible **Silver mirror** within 20 m reflects the scene in simplified colors. Other games can implement their own interactions.

**Height** sets the game mesh height in metres. The catalog scales width, depth and attachment points with it. For a flat floor it uses the longer edge. The starting size follows the GLB and fits the game limits when necessary. **Reset** returns to that size. The original GLB and its physics estimates stay unchanged. To try a giant bench, set **Log bench** to **20**. In Worlds, choose **Overhead** and aim away from your character. For a walk-through statue, tap **Solid** to select **Decor**. Use **Size −/+** to resize individual copies or **Shapes → Adjust object** to change one later.

1. In Blender, use metres, apply modifiers and set the longest side to 0.1–64 m. Use solid material base colors or vertex colors. Name optional attachment empties `Snap_Seat` or similar. Keep the editable `.blend` file.
2. Export glTF 2.0 as **glTF Binary (.glb)** with +Y up, normals, materials and no animation or compression. Include the empty nodes. Use one embedded buffer and no external files. The converter reads the default scene, applies transforms and centers the base. It uses triangles and static colors. Textures, alpha, lighting and material effects remain in the original. Bake rigs, morphs and procedural geometry to static meshes first.
3. Check the preview and size. Allow 8 MiB per GLB, up to 65,535 split vertices, 65,536 triangles and 32 snap points within 65 m of the base. Interactive imports must fit 240 KiB after conversion. For a larger model, simplify it or use the package workflow.
4. For a game you build, run `pnpm games model chair.glb stage/assets/chair.pak` from the Games checkout. Append a target size in metres, for example `pnpm games model mouse.glb stage/assets/mouse.pak 20`, to resize it. Declare `assets/chair.pak` in the manifest and implement the [mesh reader](wasm-v1.md#item-picker) in your game. Keep source files and listings outside the package.

**Browse community** looks for free items from publishers in the store's social graph. A listing can also carry a Blender project (up to 64 MiB) or a finished PNG or WebP render (16 MiB each) with no game model. These files are for download. Treat projects as untrusted and leave automatic script execution disabled. Check reuse rights and retain any required credits with your work.

Use **All moods** to choose a feel. Try **Rustic** with the **wood** tag to find furniture and doors. Tap a mood or tag below the preview to filter by it. **All items** also filters by collection, creator, license and format. The search box matches multiple words and includes tags beyond the dropdown.

For a working example, run `python3 -B scripts/models/collection.py workshop` in the Games checkout. This creates 17 original GLBs and a collection manifest. Run `pnpm games item workshop/collection.json workshop.draft` to validate all game meshes and prepare a listing. The models include paired hinge points on the door and gate, a sill on the doorway and four ordered glass corners on the mirror.

Before publishing a set, view every model in the game light. Check scale next to a player, silhouette from a distance and colors together. Keep distinct, usable pieces. Tag what each object is made of and what it does. Give it one optional `mood` such as `cozy`, `eerie`, `fortified`, `quiet`, `rustic` or `wild`. Use topics for shared styles like `northern` and `low-poly`. Players can mix sets or narrow the results later.

To prepare a public listing, put `item.json` beside your files. Use at most one file of each format. Only list content you may redistribute. Record the original creator separately from the account signing the listing. Include the source and describe edits when adapting someone else's work.

```json
{
  "slug": "oak-chair",
  "title": "Oak chair",
  "description": "A reading chair with a seat attachment.",
  "creator": "Example Studio",
  "license": "CC0-1.0",
  "topics": ["furniture", "seating"],
  "mood": "cozy",
  "files": ["chair.glb", "chair.blend", "chair.png"],
  "material": "oak",
  "mass-kg": 6.5,
  "density-kg-m3": 700
}
```

Material, mass in kilograms and density in kg/m³ are optional author estimates at the original scale. Use mass for hollow or mixed objects. A renderer with a known solid volume in m³ can multiply it by density to estimate mass. Worlds keeps its usual collision and motion rules. An optional `source` is an HTTPS credit printed as text. It never supplies a download endpoint.

Run `pnpm games item item.json draft.json` from the Games checkout. This only computes hashes and writes a new unsigned draft. Inspect the draft and verify the intended signer with `iris-nostr identities`. When ready to make every listed file public, add each unchanged file to Hashtree. Check that the resulting nhashes match the draft and that others can retrieve them before signing and publishing.

```sh
htree add --chunk-size 2097152 chair.glb
htree add --chunk-size 2097152 chair.blend
htree add --chunk-size 2097152 chair.png
iris-nostr events sign --signer YOUR_IDENTITY --unsigned draft.json > signed.json
iris-nostr events publish --events signed.json
```

**Collections** group up to 256 GLBs with one creator, license and source. For example, run `pnpm games item woods.json draft.json` with this input and the two GLBs beside it.

```json
{
  "slug": "woods",
  "title": "Hill woods",
  "creator": "Example Studio",
  "license": "CC0-1.0",
  "topics": ["northern", "forest"],
  "items": [
    {"slug":"pine", "title":"Ridge pine", "mood":"wild", "topics":["tree","pine"], "file":"pine.glb"},
    {"slug":"stump", "title":"Old stump", "mood":"quiet", "topics":["wood"], "file":"stump.glb"}
  ]
}
```

The command checks each game mesh and writes `draft.json` and `draft.json.items.json`. Upload the GLBs and the latter index file to Hashtree, verify them, then sign and publish only the draft as above. For optional thumbnails, include `"files": ["sheet.webp"]` in the input and upload that file too. Use simple WebP (VP8 or VP8L) with eight 96 × 96 tiles per row in item order. Pad the last row to 768 pixels wide. Keep it under 256 KiB.

Other clients can query ordinary Nostr relays or a Hashtree Nostr event index with `{"kinds":[30402],"#t":["iris-asset"],"limit":128}`. Each signed classified listing has a stable `d` slug, `title`, `license`, `price` of zero, optional topic tags and a description in `content`. Each `["asset",format,"htree://nhash1…",decimalBytes,sha256Hex]` identifies a CHK file with 2 MiB chunks. Verify the signed event, blocks, decoded length and SHA-256 before use. To update, sign a newer event with the same author, slug and topic. To withdraw, keep the topic and set `status` to `sold`. This cannot recall downloaded copies.

A collection uses `asset` format `index` and an optional `webp` sheet. The UTF-8 JSON index (up to 192 KiB) contains `{"schema":"iris-items-v1","items":[…]}`. Each row replaces `file` above with `glb`, a three-string array containing the CHK URL, decimal byte count and SHA-256. Include up to 12 topics and an optional `original` source filename per model. Each row can include the same optional physical properties as a single listing. The row mood overrides the listing's optional `mood` tag. The picker reads up to 40 collections within budgets of 5 MiB for indexes and 2 MiB for sheets. It fetches each GLB on selection.

### Local storage

Use `write_save` and `load_save` for progress up to 4 MiB. Iris Games automatically keeps the current local save. In the browser, players can pin snapshots, restore them and remove local copies. The host manages Hashtree blocks shared across saves.

Let the player choose when to request a [social graph snapshot](wasm-v1.md#social-graph). Read it in pages to get public keys, names and directed follows across the network. Use [public profiles](wasm-v1.md#public-nostr-profiles) to resolve names for visible keys. The web player can remember either decision per game and account. Handle refusal and unavailable data, and discard all pages when access ends. Keep the snapshot out of saves, multiplayer messages and analytics.

Games that advance while closed can use the optional [device clock](wasm-v1.md#inputstate) in a local save. Bound elapsed time before applying it. Avoid sending device timestamps to peers.

For additional local data, request storage permissions through the [wasm-v1 storage operations](wasm-v1.md#named-local-storage). Write blocks and retain each complete group under a name. Replace a name when the next version is ready or release it when discarded. Keep enough quota for the old and new blocks during an update. Extra storage is device-local and separate from the save file. Include essential data in your save or provide a portable recovery path.

## 3. Publish with Haps

To publish, follow [Publish a browser game with Haps](https://appstore.iris.to/publish/#browser-games) with your tested `stage` folder. Publish only with the creator’s approval.

### Verify the public game before sharing

Use the **game page** `https://games.iris.to/<npub>/<name>`. Replace the placeholders with the Haps signing publisher’s npub and the package name from `haps.toml`. The catalog host and display title can differ.

If you use Iris storage, follow the [Haps CDN verification steps](https://appstore.iris.to/publish/#publish-and-verify) before sharing. A successful upload across multiple servers can leave individual mirrors incomplete. If you see `415 Data not encrypted`, check the guide for CHK upload support. Check every catalog block on `cdn.iris.to`, including directory nodes and assets loaded later.

1. Open that exact page in a **fresh browser profile** with no local game files or cached downloads. Confirm the title and published version. A relay acknowledgement only confirms delivery of an announcement.
2. **Press Play** on the page. The listing can appear even when the game download fails. Wait for playable frames. In browser automation, check that `canvas[data-sandbox]` has `data-state="ready"` and its `data-frames` count increases.
3. Try a real input and observe its effect, such as a jump or a score change. Only then give the player the game page first and report the version, input and result. If requested, test the direct launch URL `https://games.iris.to/<npub>/<name>/play` separately before sharing it.

**If verification fails, withhold the release link.** Never substitute a pinned build or direct launch URL.

- **“This game couldn’t be found” or an old version.** Check the signing publisher and package name. Verify that the [directory relays](../src/relays.ts) return the signed listing (kind 32267, `d` = package name) with the intended release.
- **The listing loads but Play fails.** For a missing block, get its full SHA-256 from the browser console and check the response from the intended mirror. For a sandbox error, fix the package and test it locally again.

Fix the issue and repeat the test from a fresh profile. If you cannot verify play, report the blocker with the failed step and exact error.

**Sharing an exact build.** Share a `#/nhash` link when requested or when an exact build matters, such as for debugging or reproducing a result. Label it as a pinned build. It bypasses publisher discovery and stays on that build across updates. Never use it as a fallback or as proof of publication.

### Optional player listings

On a game's web page, open **Players** to find public listings within your social graph. **Creations** filters for people who named a project. Use **List me** to publish your profile with an optional creation name. **Edit listing** updates or unlists it. A listing is a player's own statement. It does not grant access to a save, open a multiplayer session, or verify ownership. Earlier copies can remain public.

Iris Games uses one signed kind `30078` event per player and game. Given the game listing coordinate `32267:<publisher hex>:<package name>`, the tags are `d = iris-games/player/<coordinate>`, `a = <coordinate>`, `t = iris-game-player` and `status = listed` or `unlisted`. Content is the optional single-line name (up to 72 UTF-16 code units), empty for unlisting. Keep the newest valid event per author for that coordinate, breaking ties by lowest event ID. The store filters locally. Playing a game never publishes a listing, and games receive no signing or listing access.

### Store listing and images

Keep store artwork and listing files outside `stage/`. The `iris-game-v1` payload in `stage/` may contain only `game.json`, `game.wasm` and declared in-game `assets/` (either eager `assets` or on-demand `lazyAssets`); any extra file in `stage/` fails package validation. Store text and images live on the signed Haps `kind 32267` listing instead (conventionally tracked in `listings/<name>.json` with files in `listings/media/`).

```text
my-game/
├── haps.toml                  # target = "iris-game-v1" (outside stage/)
├── stage/                     # runtime payload only: game.json, game.wasm, declared assets/
└── listings/                  # optional store metadata and artwork (outside stage/)
    ├── my-game.json           # haps.listing.v1 metadata
    └── media/
        ├── icon.png           # optional square cover tile (512×512 recommended)
        └── hero.png           # first image = hero banner, link preview and native cover
```

There is no separate `cover` or `hero` field in the listing schema. Iris Games reads these signed `kind 32267` listing fields:

- `icon` — optional square or portrait **card cover** (`512×512` recommended, cropped to fill web store cards and the game page cover tile). If omitted, the web store falls back to the first `image`.
- `images` (signed as ordered `image` tags, up to 8 unique) — the **first `image`** is the main showcase image: it appears in the web homepage hero carousel, Open Graph/social link previews, web card cover fallback, and **native desktop and Android store cards** (native ignores `icon`). Use a 16:9 landscape screenshot (e.g. `1280×720`) first, followed by additional screenshots for the store gallery.
- `name`, `summary` and `description` — optional display title (≤ 120 chars shown on web), short summary (≤ 200 chars; defaults to `haps.toml` `description`) and full Markdown About text (≤ 4096 chars).

Use Hashtree artwork by default. Keep each reviewed PNG or WebP ≤ 2 MiB and ≤ 2048×2048 pixels. With Haps 0.1.43 or later, run `haps upload-artwork listings/media/icon.png` and repeat for each screenshot. This uploads only ciphertext to `upload.iris.to` and verifies the file through the CDN. Omit `url` in the listing source. Compare each printed `htree://nhash1…` with its corresponding tag in the draft before signing. The address contains the key, so **anyone can see the image**. Use only a single immutable image object without paths or server hints.

Existing explicit `https://cdn.iris.to/<sha256>.png` and `.webp` URLs still work. An artwork address belongs in the signed listing. Share the verified game page with players.

```json
{
  "schema": "haps.listing.v1",
  "channel": "haps",
  "publisher": "<64-hex-pubkey>",
  "id": "my-game",
  "name": "My Game",
  "summary": "Short one-line pitch for store cards.",
  "description": "Full **Markdown** description for the game page.",
  "icon": {
    "file": "media/icon.png"
  },
  "images": [
    {
      "file": "media/hero.png"
    }
  ]
}
```

Follow [Update listing text and artwork](https://appstore.iris.to/publish/#update-listing-text-and-artwork-for-an-existing-release) to upload the reviewed image files and sign the listing update against the published package head. Later Haps releases carry those tags forward automatically.

### Share source on Iris Git (optional)

After setting up Haps, replace `my-game` with your repository name. For a new public [Iris Git](https://git.iris.to/agents.html) repository, review your Git author details and add any extra source files and assets before committing.

```sh
git add haps.toml game.rs stage/game.json
git commit -m "Initial game"
git remote add hashtree htree://self/my-game
git push hashtree HEAD
owner=$(htree user | awk 'NR==1 {print $1}')
git ls-remote --exit-code "htree://$owner/my-game" "refs/heads/$(git branch --show-current)"
echo "https://git.iris.to/#/$owner/my-game"
```

To make your game easy to inspect or remix from its package metadata, commit and push your source first, then include the pinned `htree://$owner/my-game` repository and commit in `haps.toml` (see the [Haps publishing guide](https://appstore.iris.to/publish/#browser-games)) before publishing.
