# Iris Games

[Source on Iris Git](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games)

[Iris Games](https://games.iris.to) is a static game store. Press **/** to search by title, genre or publisher and use the heart to save a game on this device. Under the search bar, **Recently played** lists up to 12 games from your local play history, newest first. It hides during a search, in **Saved** and when playtime tracking is off. The store discovers community Haps packages automatically; use **Add game** to open a local game folder. The library loads the player only when you choose a game. [Create a game](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games/docs/games.md) with a local coding assistant or your own tools.

Both games and their shared links open directly on games.iris.to. Existing worlds.iris.to links still work there. Each site keeps its own browser saves and inventory. A game opened from a folder runs in the current tab. Its files stay on your device.

## Play with friends

**Open sessions** in the store header shows a count when listed sessions have room for another player. The store keeps a live subscription open while visible so the count and list update automatically. Open the list to check access requirements and choose a session to join.

In games, the Iris overlay stays hidden while you play so the screen remains clear. Press **Shift+Tab** (or tap the corner Iris icon on touchscreens) to toggle focus between the game and the Iris overlay. Active livestreams, incoming chat messages, friend DMs, game invites, and friend requests appear as non-focus-stealing corner indicators; press **Shift+Tab** to focus and respond, and **Shift+Tab** again to return straight to the game. While in a multiplayer session, open the overlay to inspect verified player profiles and send or accept private friend requests (mutual favorites) without publishing anything publicly. In the store and Pond Hop, **T** opens chat, **P** opens friends, and **J** opens invite. During a broadcast, **Shift+T** opens stream chat. In Worlds, **Enter** also opens planet chat after landing.

Copy an invite, use your device’s share sheet, or choose **Friends** and sign in to look up people you follow. **Load friends** requests public contacts and profile names. Opt into online presence to message online friends and send clickable same-origin game invites directly over encrypted FIPS (authenticated by your signed NIP-38 presence event, with no message storage on Nostr relays); offline friends fall back to opening Iris Chat. Click any friend or publisher to open their profile card to publicly follow on Nostr or save a private local favorite. No invitation is sent automatically.

Store chat and Pond Hop chat each have a separate room. Chat starts offline; choose **Join online** for public chat. Background browser notifications for incoming messages are on by default (prompting for browser permission once when you first open chat and toggleable in **Settings**); clicking a notification brings Iris Games forward and focuses that chat. In Worlds, an invite includes the planet snapshot and optionally the current landing point. After landing, both players can choose **Join online** in planet chat to see one another. Each player keeps their own inventory and score.

## Pond Hop

[Play Pond Hop](https://games.iris.to/?game=npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/pond-hop&nhash=nhash1qqs2n2qtfmv9rm9qr389pnthsn4xmwajw6y56hd8zmg5sf3zll4vt3g9yyqngfg9t0ytv5z6ttz9tznq8grp4v487tvhn3l3lkc45ehu7y398pgtaekvn). Tap the pond, click or press Space when the next lily pad or log glows. The position at takeoff decides the landing. A perfect jump earns two points. The gaps get tighter as you go. After a splash, hop to retry. Your best score and sound setting stay in this browser.

[Pond Hop](examples/pond-hop) and [Iris Worlds](examples/iris-worlds) ship as Haps packages. The two library cards pin the content hash of each game’s file manifest. Each loads its manifest and game data from Hashtree on demand. Worlds also loads the host’s physics module from Hashtree. The player supplies the renderer, engine interfaces, controls and social features. The original Star Run package stays available as a [creator example](examples/star-run) and through existing links.

## Live streams

Choose **Stream game** in either game, then **Go live**. Copy the watch link and close the panel to play. Open it again for stream chat, reactions and **End stream**. Players can use a temporary guest identity or explicitly choose their signed-in profile. The stream captures the game canvas and game sound only. Viewers start muted. Keep the game tab visible to keep video moving.

- **Link only** is the default. Anyone with the complete link can watch and read the encrypted chat. The link carries a secret in the fragment. Treat it as an invitation and share it privately.
- **Public** publishes a live activity and makes the game discoverable under **Live streams**. Anyone can save the announcement, chat messages and reactions. Closing the tab abruptly may leave a listing visible until its 12-minute timeout.

The browser sends VP8 video and optional Opus sound over authenticated FIPS sessions with Iris Calls framing. A stream serves up to six viewers directly, with no central recording. WebCodecs support and upload bandwidth limit playback. Direct connections may reveal IP addresses to peers. No camera, microphone or screen permission is needed. Opening a watch link shows a preview screen. The viewer connects only after pressing **Watch stream**.

Public chat uses the same address as Iris Video, with kind 30311 live activities, 1311 messages and kind 7 reactions. The public chat panel links to Iris Video. Link-only chat uses its NIP-44 seals and NIP-59 envelopes. Relays can retain encrypted envelopes. Planet chat, positions and inventory stay separate. Public discovery requests a bounded set of recent signed events and constructs watch links locally. Game content cannot select a network service or start a broadcast.

## Iris Worlds

[Play Iris Worlds](https://games.iris.to/?game=npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/iris-worlds&nhash=nhash1qqsq9cv84436ps3xed7qeutgg0nfgzxt3hkdm9rls088rpnm7td9qkq9yyqu78j9hu0j96r0lctjpkzjndgsh3e6n83dlpdnx0vzag0mgctjzls80a7ek) in a browser with WebGL 2 and WebAssembly. Explore a spherical world, collect five stars, fly to another settlement, and send a friend a link to the place you found.

- **Explore** with WASD. Hold Shift to sprint or press C to toggle walking. The running figure toggles sprint on touchscreens. Rest or jog to recover stamina. Click after landing to capture the mouse and press Esc to release it. Dragging still works. Jump with Space and toss a ball with F.
- **Travel** with G to fly or touch down. Press M to visit a town. Esc returns to orbit. Your current planet, view and spot stay saved across reloads in this browser.
- **Remix** a starter planet from orbit. Try “A snowy forest with a lighthouse, three moons, low gravity, 6 km across.” Adjust the sliders and save in this browser.
- **Build** with B to plant a pine, light a path or put down a spring mushroom. Each edit saves a new local snapshot. Share the updated link to invite someone to the new version.
- **Dress** the explorer in Inventory with I or Tab. Choose a hat, outer layer, footwear and a pack or cloak. Each piece changes stamina, recovery, sprint speed or carrying capacity. Drag the portrait to see the back. Choose a worn item to remove it. Taking off all four returns you to the space suit.
- **Carry** objects between planets. Walk up to an object and use E to interact or R to pick it up. Matching items stack by sound variant. Sort by weight to lighten the pack. An overloaded explorer moves slower and cannot sprint. Q drops the held tool or the last item. On touchscreens use the backpack and the buttons beside an object's name.
- **Equip** a hammer with 1 or a lantern with 2. Away from nearby objects, E opens the hammer's build menu or toggles the lantern. A click with the mouse captured also uses the tool. X stows it. In Inventory, select an item and press 1–4, tap a slot or drag it to the quick bar. Assign it to the same slot again to clear it. A shortcut for a non-tool places a single item in the world. The piano keeps the number keys while in reach.
- **Listen** when you land. The speaker button remembers your mute setting in this browser. Walk towards trees, the shore or a landmark. A dog barks as you approach. Use E or the onscreen button to pet the dog, strike the hammer or play and stop a gramophone. Play the piano with 1–8 or tap its keys.
- **Meet** by opening the same snapshot, landing, and choosing **Join online** or entering the same custom relay in planet chat.

## Data and trust

The offline editor recognizes a limited set of phrases. Optional model editing sends the prompt and world JSON directly to an OpenAI-compatible endpoint selected by the player. The endpoint must allow browser requests from the game origin. Only use credentials appropriate for browser use. The key stays in the editor until it closes. Model output is constrained to the same validated data as manual edits.

Planet shares carry a small Hashtree block and its nhash in the URL fragment. The receiver verifies the block before reading it. No storage service, geolocation permission or publishing account is required. A landing point is optional and separate from the content hash. Anyone with the link can read and remix the snapshot. Saves are local to the browser. Keep links to worlds you want to take elsewhere.

[Haps game packages](docs/games.md#publish-with-haps) use `?game=<publisher-npub>/<package-name>` for the latest game. Play links and invitations add `&nhash=…` for the exact files. The store discovers recent listings in the main grid without downloading game payloads until you play, while direct `?game=` play and invite links load and connect automatically. Games uses its fixed relay list for that lookup and fetches the selected package from public Hashtree mirrors. It requires no sign-in, publisher approval or audit. The host checks file layouts, content hashes and execution limits. A local Haps catalog can contain one game release.

The [library lock](games.lock.json) pins the public package addresses and Haps file manifests. The static build reproduces their exact Hashtree objects and serves a checked mirror. This allows a featured release to start without a relay lookup. Local previews and the older `?pond` and `?worlds` routes use that mirror. A game cannot replace the host physics module. The browser checks that module against a hash built into the player before it can run on the main thread.

Legacy game links use the separate `#game=nhash1…` route. The static player verifies a public Hashtree directory from its own origin or a folder you choose. Pressing **Play** loads the two checked WASM modules into a disposable worker. Neither module gets imports. Games cannot choose a gateway, relay or model endpoint. A content hash identifies the exact bytes and says nothing about who made them.

Play as a guest or choose **Sign in** on games.iris.to or worlds.iris.to. The Iris Kit account switcher loads shared profiles through login.iris.to. Each site remembers the selected profile, suit and in-game alias in this browser. Signing out affects only the current site. A guest with no previous selection makes no login request. Local development and preview domains have guest access.

Each visit uses a temporary key for signed ephemeral Nostr presence and chat, even with an Iris account. A display name does not prove account ownership. Chat and planet presence stay offline until you choose **Join online** or connect a relay. Connecting a relay makes the display name, avatar position, room digest and messages visible to the relay and other subscribers. Changing profiles disconnects the relay. The app does not load relay addresses or executable scripts from shared worlds. Scores, sounds, balls and builds are local. Sharing a snapshot includes the objects and their sound settings.

Inventory, clothing choices and shortcuts stay in this browser, with separate bags for the guest and each Iris profile. Presence includes visible garment and tool identifiers, gestures and airborne state. Other players cannot read the contents of your backpack or the sounds on held items. Picking up or dropping an object saves the updated planet in My worlds. Older snapshots remain playable. Shared links include only placed objects. A carried instrument keeps its sound formula. Generated terrain, buildings and wild trees stay in place.

The default planet game uses these controls and gear bonuses. Packaged games such as Star Run use the chosen clothing for appearance and keep their own movement rules. They receive no inventory access.

## Programmable sound

Land, open **Build**, select **Custom synth**, edit the formula, preview it and choose an object. For example, try `sin(2*pi*220*t + 2*sin(2*pi*3*t)) / (1 + d/8)`. The oscillator can read elapsed seconds `t`, listener distance in metres `d` and listener speed in metres per second `v`. A gramophone plays on demand. A pine, lantern or mushroom loops nearby. Dogs, hammers and piano keys trigger short notes. Built-in ambient presets need no formula.

Snapshots carry a bounded expression, compiled locally to a WebAssembly function `sample(t,d,v)` with three f64 parameters and an f64 result. The grammar accepts decimal numbers, pi, parentheses, arithmetic, sin, cos, abs, sqrt, floor, min and max. Each expression is limited to 220 ASCII characters, 64 operations including operands and six trigonometric calls. There are no loops or memory operations. The two fixed imports are Math.sin and Math.cos. One custom voice runs in an AudioWorklet. Triggered notes take priority over the nearest loop. Non-finite samples become silence and finite samples are clamped before filtering and attenuation. The whole recipe still has a 2 KiB limit.

## Engine

The orbital view exaggerates landmarks and vegetation. On the surface, metres are the unit of simulation. Planets range from 1 to 8 km in diameter. A seeded generator constructs nearby terrain on six subdivided cube faces, including trees, flowers, rocks and settlements. Vegetation controls adjust density. Water is a walkable surface. The stars are a short local hunt at each destination. Windmill sails rotate on the simulation clock and collide with explorers and balls.

On foot, the player's body and helmet collide with simple solid shapes for trunks, cactus arms, fences, lamps, buildings and placed objects. Foliage and flowers let you through. Stars and spring mushrooms trigger on approach. Flight bypasses obstacles until touch down.

The explorer's stride follows actual distance on the surface. Two-link leg poses plant the boots, while the arms counter-swing and the body leans into a run. Flight, jumping, using an object and landing blend into that motion. The renderer reuses mesh buffers and applies the same joint matrices in its shadow and color passes. Nearby players interpolate between presence updates and animate locally.

The renderer builds original scenery from the planet seed. Nearby tiles use detailed branches, flowers and rocks. Distant tiles and settlements use simpler geometry. Detail changes leave collisions, object positions and the shared world recipe alone. An automatic quality setting watches sustained frame times on the surface and adjusts the drawing resolution, shadow map and range of detailed vegetation. It waits for several fast intervals before raising quality again. Clouds, terrain patterns and the star field are generated in the browser.

Global positions use double precision. Meshes are converted to tile-local coordinates before GPU upload and the renderer draws relative to a nearby origin. The Rust engine links Rapier into one WASM module. It moves the simulation origin with the player, applies radial gravity and advances in fixed steps. The engine has no host imports. There are Earth-radius math and physics tests, but content and rendering are only targeted at the playable range.

## Build and verification

The reference build uses Node 26.13.1, pnpm 10.28.2, Rust 1.99.0 and the wasm32-unknown-unknown target on macOS arm64. Use a POSIX shell. No native graphics SDK or wasm-bindgen CLI is required. Use Cargo.lock and pnpm-lock.yaml, including the integrity pin for the Hashtree archive. The web build uses Cargo's release profile with size optimization, LTO, a single codegen unit and the default features of rapier3d-f64. The browser test runner uses Chromium from the pinned Playwright package.

```sh
rustup target add wasm32-unknown-unknown
pnpm install --frozen-lockfile
pnpm dev
```

Open the printed URL for the player or append `?games` for the library. On games.iris.to the library is the default and `?worlds` opens the planet player. Shared game and planet fragments open directly on either site.

```sh
pnpm check
pnpm test
pnpm build
pnpm bench
pnpm exec playwright install chromium
pnpm e2e
```

The test server binds to loopback. Browser tests use full Chromium for pointer lock, an isolated loopback relay, a mocked model response and disposable browser contexts. The sign-in test serves both origins locally with a temporary Iris Kit vault. Release archives for Iris Kit, the social graph and Hashtree are pinned by URL and SHA-512 in pnpm-lock.yaml. The benchmark checks the shipped WASM module and reports idle, walking and active physics step timings. Run it on a quiet machine for comparisons.

The static site is built in `dist/`. Both domains share the existing `iris-worlds` Pages project. Deploy tested output with `pnpm release:site` from a clean, published master commit. Keep the WASM and web client from the same build. Third-party notices ship in `THIRD_PARTY.txt`. The library uses a capture of the starting planet and a scene drawn by the Pond Hop renderer. Regenerate the pond cover with `node scripts/pond-cover.mjs`.

The [surface art pack](https://games.iris.to/materials.json) is a public Hashtree directory. Use its `nhash` with a read-only store that fetches `./blocks/<sha256>` relative to the manifest and verifies each hash. The directory includes `sources.json` with CC0 asset links, checksums and conversion settings. The client pins the root at build time and loads images on landing. World links cannot add hosts, replace the pack or supply executable content. Mirroring requires copying the blocks as well as the root identifier.
