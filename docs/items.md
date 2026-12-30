# Make and share 3D items

Open **Browse 3D items** on [Add game](https://games.iris.to/create), or open the in-game catalog in any game supporting host I/O op `10` (e.g. Planet B in Creative solo on web: **Build → Models → Open catalog**). Community items from your social graph load automatically (**Refresh** updates). Drag or use arrow keys to rotate (**Home** resets), or click **Open GLB** to preview and import any local `.glb` file. **Height** (or the longest edge for flat floors) scales the mesh and attachment points in metres (**Reset** restores original size). **GLB** downloads the source model; **PAK** saves the converted game mesh.

Filter by mood, tag, collection, creator, license, format, or multi-word search. Listings may also attach a `.blend` file (≤ 64 MiB) or PNG/WebP render (≤ 16 MiB) for download—treat `.blend` files as untrusted with auto-exec disabled.

## Export a game-ready GLB

Create models in Blender or procedurally with a coding agent (canonical converter & limits: [glb.ts](https://games.iris.to/docs/glb.txt), source repo: [Iris Games Git](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games)):

1. **Geometry:** static glTF 2.0 binary (`.glb`), **+Y up**, **metres** (longest side `0.1`–`64` m), single embedded binary buffer, no external URIs, no animations, skins, morphs, or compression (`extensionsRequired` empty). Apply modifiers and bake procedural/rigged geometry first, except for [outfits](#outfits-with-a-skeleton).
2. **Colors & sockets:** use `COLOR_0` vertex colors and/or PBR `baseColorFactor` (textures are ignored during conversion). Name optional attachment empties `Snap_<Label>` (e.g. `Snap_Seat`).
3. **Limits:** ≤ 8 MiB `.glb`, ≤ 65,535 vertices, ≤ 65,536 triangles (`196,608` indices), ≤ 32 `Snap_*` points within 65 m of the bottom-center base pivot, and ≤ **240 KiB** after conversion to `IMDL`/`IMD2` for in-game import (`15 + name_len + 18·verts + 6·tris + sockets` bytes).
4. **Validate or pack:** run `pnpm games model chair.glb stage/assets/chair.pak [metres]` (warns if > 240 KiB). Pass `--rich` to pack an `IMD3` asset supporting UV0, tangents, PBR metallic/roughness scalars, skins (≤ 64 joints), sparse morph targets (≤ 8), keyframe animations (≤ 16 clips), and `Snap_*` sockets. For game packages, declare the `.pak` in `game.json` and parse `IMDL`/`IMD2`/`IMD3` ([wasm-v1.md](wasm-v1.md#item-picker)).

For a zero-dependency Python 3 GLB writer, grab [mesh.py](https://games.iris.to/examples/items/mesh.py) (`curl -fsSLo mesh.py https://games.iris.to/examples/items/mesh.py`) or from a repo checkout run `python3 -B scripts/models/collection.py workshop && pnpm games item workshop/collection.json workshop.draft`.

## Outfits with a skeleton

Some games let you wear a rigged GLB that bends with the body (Planet B, solo on web: **Character → Import character → Open catalog or import GLB → Open GLB**). One file is one complete whole-body outfit. With a head and hands of its own it is worn as a whole character. Without them the player's own face, hands and skin show wherever the outfit leaves them bare.

1. **Skeleton:** one humanoid armature with skin weights that blend at elbows and knees. Both upper arms, forearms, thighs and shins need recognizable names. Names from Mixamo (`LeftArm`, `LeftForeArm`, `LeftUpLeg`, `LeftLeg`), Unreal (`upperarm_l`, `calf_l`), Rigify (`DEF-upper_arm.L`), VRM and Biped work. `Hips`, `Spine`, `Head`, `LeftHand` and `LeftFoot` are used when present. Finger and helper bones move with the bone they hang on.
2. **Women and men:** put `Woman` or `Man` (or `Female`/`Male`) in the name of a mesh or its parent to make it for one of them. A file with only one mesh fits both. The game adapts proportions, so size, facing and rest pose (T or A) do not matter.
3. **Colors and limits:** vertex or base colors only (textures and animations are ignored), ≤ 8 MiB `.glb`, ≤ 64 bones kept (the finest fold into their parents), and ≤ **240 KiB** converted: about 26 B per vertex and 6 B per triangle.
4. **Validate:** `pnpm games model hero.glb hero.pak --rig`.

## Publish an item listing or collection

For one GLB, sign in, choose **Open GLB**, and expand **Share in the public catalog**. Enter a public title and license, confirm you have permission, then choose **Publish publicly**. This uploads the original file with its embedded metadata and publishes a signed Nostr listing. Preview scale changes only affect game imports. Publishing the same file again from the same account updates its listing. Catalog discovery depends on the viewer’s social graph. Opening a file or adding it to a game never publishes a listing.

For command-line publishing, put `item.json` beside your files (≤ 1 file per format; publish only content you may redistribute). `material`, `mass-kg`, `density-kg-m3`, `mood`, and HTTPS `source` credit are optional (`source` displays as plain text).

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

Run `pnpm games item item.json draft.json` to hash files and create an unsigned draft. Verify your signer (`iris-nostr identities`), upload each file with 2 MiB chunks and confirm matching nhashes, then sign and publish:

```sh
htree add --chunk-size 2097152 chair.glb
htree add --chunk-size 2097152 chair.blend
htree add --chunk-size 2097152 chair.png
iris-nostr events sign --signer YOUR_IDENTITY --unsigned draft.json > signed.json
iris-nostr events publish --events signed.json
```

**Collections** group up to 256 GLBs under one creator, license, and source:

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

`pnpm games item woods.json draft.json` writes `draft.json` and `draft.json.items.json`. Upload the GLBs, index file, and optional `"files": ["sheet.webp"]` (simple VP8/VP8L WebP, eight 96×96 tiles/row padded to 768 px wide, ≤ 256 KiB), then sign and publish `draft.json`.

## Wire format

Query `{"kinds":[30402],"#t":["iris-asset"],"limit":128}`. Signed listings carry `d` slug, `title`, `license`, `price` `0`, optional `t` topics, `content` description, and `["asset", format, "htree://nhash1…", decimalBytes, sha256Hex]` tags (CHK, 2 MiB chunks). Verify signatures, blocks, byte lengths, and SHA-256. Update with a newer event for the same author/slug/topic, or withdraw via `status: sold`.

Collections use `asset` format `index` (UTF-8 JSON ≤ 192 KiB: `{"schema":"iris-items-v1","items":[…]}` with `glb: [url, bytes, sha256]`, ≤ 12 topics, optional `original` and physical properties) plus optional `webp` sheet. The picker reads ≤ 40 collections within 5 MiB index and 2 MiB sheet budgets, fetching GLBs on selection.
