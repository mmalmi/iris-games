# Make and share 3D items

On [Add game](https://games.iris.to/create), open **Browse 3D items** (or open **Items** inside a game that supports the item picker). Community items from publishers in the store’s social graph load automatically; choose **Refresh** to check for updates. Drag horizontally or vertically in the preview to turn a model (arrow keys turn it, **Home** resets), or choose **Open GLB** to preview a local file. **GLB** downloads the original model and **PAK** saves the simplified game mesh.

**Height** sets the game mesh height in metres (or the longer edge for a flat floor), scaling width, depth, and attachment points together; **Reset** returns to the starting size. Filter by mood, tag, collection, creator, license, format, or multi-word search. A listing can also include a Blender project (up to 64 MiB) or PNG/WebP render (up to 16 MiB each) for download — treat `.blend` files as untrusted and keep automatic script execution disabled.

## Export a game-ready GLB

1. In Blender, use metres, apply modifiers, and set the longest side to 0.1–64 m. Use solid material base colors or vertex colors. Name optional attachment empties `Snap_Seat` or similar, and keep the editable `.blend` file.
2. Export glTF 2.0 as **glTF Binary (.glb)** with +Y up, normals, materials, empty nodes, one embedded buffer, no external files, and no animation or compression. Bake rigs, morphs, and procedural geometry to static meshes first.
3. Limits: ≤ 8 MiB per GLB, ≤ 65,535 split vertices, ≤ 65,536 triangles, ≤ 32 snap points within 65 m of the base, and ≤ 240 KiB after conversion for interactive in-game imports.
4. To convert for a game package, run `pnpm games model chair.glb stage/assets/chair.pak [metres]`, declare `assets/chair.pak` in `game.json`, and parse the `IMDL`/`IMD2` record documented in [wasm-v1.md](wasm-v1.md#item-picker).

For a working example from an [Iris Games](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games) checkout (`htree://npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games`), run `python3 -B scripts/models/collection.py workshop` followed by `pnpm games item workshop/collection.json workshop.draft`.

## Publish an item listing or collection

Put `item.json` beside your files (at most one file per format; only list content you may redistribute). Material, `mass-kg`, `density-kg-m3`, `mood`, and HTTPS `source` credit are optional (`source` is printed as text only).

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

Run `pnpm games item item.json draft.json` to compute hashes and write an unsigned draft. Verify the signer with `iris-nostr identities`, upload each unchanged file to Hashtree and verify the nhashes match the draft, then sign and publish:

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

`pnpm games item woods.json draft.json` writes `draft.json` and `draft.json.items.json`. Upload the GLBs, the index file, and an optional `"files": ["sheet.webp"]` thumbnail sheet (simple VP8/VP8L WebP, eight 96×96 tiles per row padded to 768 px wide, ≤ 256 KiB), then sign and publish only `draft.json`.

## Wire format

Query relays or a Hashtree Nostr index with `{"kinds":[30402],"#t":["iris-asset"],"limit":128}`. Each signed listing has `d` slug, `title`, `license`, `price` `0`, optional `t` topics, description in `content`, and `["asset", format, "htree://nhash1…", decimalBytes, sha256Hex]` tags (CHK with 2 MiB chunks). Verify signatures, blocks, decoded length, and SHA-256. Update with a newer event for the same author/slug/topic, or withdraw by setting `status` to `sold`.

A collection uses `asset` format `index` (UTF-8 JSON ≤ 192 KiB: `{"schema":"iris-items-v1","items":[…]}` with `glb: [url, bytes, sha256]`, up to 12 topics, optional `original` filename and physical properties) and optional `webp` sheet. The picker reads up to 40 collections within budgets of 5 MiB for indexes and 2 MiB for sheets, fetching GLBs on selection.
