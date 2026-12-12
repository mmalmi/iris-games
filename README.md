# Iris Worlds

[Play Iris Worlds](https://worlds.iris.to) in a browser with WebGL 2 and WebAssembly. Explore a spherical world, collect five stars, fly to another settlement, and send a friend a link to the place you found.

- **Explore** with WASD, drag to look around, jump with Space and toss a ball with F. Mobile players have a joystick and touch buttons.
- **Travel** with G to fly or touch down. Press M to visit a town. Esc returns to orbit.
- **Remix** a starter planet from orbit. Try “A snowy forest with a lighthouse, three moons, low gravity, 6 km across.” Adjust the sliders and save in this browser.
- **Build** with B to plant a pine, light a path or put down a spring mushroom. Each edit saves a new local snapshot. Share the updated link to invite someone to the new version.
- **Meet** by opening the same snapshot in two tabs and landing. For different devices, both players must also choose the same Nostr relay in Planet chat. Enter opens chat.

## Data and trust

The offline editor recognizes a limited set of phrases. Optional model editing sends the prompt and world JSON directly to an OpenAI-compatible endpoint selected by the player. The endpoint must allow browser requests from the game origin. Only use credentials appropriate for browser use. The key stays in the editor until it closes. Model output is constrained to the same validated data as manual edits.

Shares carry a small Hashtree block and its nhash in the URL fragment. The receiver verifies the block before reading it. No storage service, geolocation permission or publishing account is required. A landing point is optional and separate from the content hash. Anyone with the link can read and remix the snapshot. Saves are local to the browser. Keep links to worlds you want to take elsewhere.

Each visit uses a temporary Nostr guest identity. Presence and chat are signed ephemeral events. By default they stay in local tabs. Connecting a relay makes the display name, avatar position, room digest and messages visible to the relay and other subscribers. The app does not load relay addresses or executable scripts from shared worlds. This prototype shares avatars and text. Scores, thrown balls and builds are local. It has no shared editing authority, persistent accounts, voice or combat.

## Engine

The orbital view exaggerates landmarks and vegetation. On the surface, metres are the unit of simulation. Planets range from 1 to 8 km in diameter. A seeded generator constructs nearby terrain on six subdivided cube faces, including trees, flowers, rocks and settlements. Vegetation controls adjust density. Water is a walkable surface. The stars are a short local hunt at each destination.

Global positions use double precision. Meshes are converted to tile-local coordinates before GPU upload and the renderer draws relative to a nearby origin. The Rust engine links Rapier into one WASM module. It moves the simulation origin with the player, applies radial gravity and advances in fixed steps. The engine has no host imports. There are Earth-radius math and physics tests, but content and rendering are only targeted at the playable range.

## Build and verification

The reference build uses Node 26.13.1, pnpm 10.28.2, Rust 1.99.0 and the wasm32-unknown-unknown target on macOS arm64. Use a POSIX shell. No native graphics SDK or wasm-bindgen CLI is required. Use Cargo.lock and pnpm-lock.yaml, including the integrity pin for the Hashtree archive. The web build uses Cargo's release profile with size optimization, LTO, a single codegen unit and the default features of rapier3d-f64. The browser test runner uses Chromium from the pinned Playwright package.

```sh
rustup target add wasm32-unknown-unknown
pnpm install --frozen-lockfile
pnpm dev
```

```sh
pnpm check
pnpm test
pnpm build
pnpm bench
pnpm exec playwright install chromium
pnpm e2e
```

The test server binds to loopback. Browser tests use an isolated loopback relay, a mocked model response and disposable browser contexts. The benchmark checks the shipped WASM module and reports idle, walking and active physics step timings. Run it on a quiet machine for comparisons.

The static site is built in `dist/`. Deploy tested output to the `iris-worlds` Pages project from a clean, published master commit. Keep the WASM and web client from the same build. Third-party notices ship in `THIRD_PARTY.txt`.
