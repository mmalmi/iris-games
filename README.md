# Iris Games

[Source on Iris Git](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games)

[Iris Games](https://games.iris.to) is a static game store and browser sandbox for Haps game packages. Players are lazy-loaded on demand.

- **Browse & play:** Press **/** to search by title, genre, or publisher; star to favorite locally; heart on a game page to send a public Nostr like (social-graph weighted for **Hot** and **For you**). **Featured** highlights up to five bannered **Hot** titles (rotating the last slot daily once ≥ 3 qualify). **Recently played** shows up to 12 local titles when playtime tracking is on. **Add game** runs a local folder in-tab without uploading files.
- **Create:** [Create a game](https://games.iris.to/create) ([docs/games.md](docs/games.md), [docs/wasm-v1.md](docs/wasm-v1.md)), browse/publish [3D items](docs/items.md), or inspect the 3D `wasm-v1` reference game [Planet B](https://git.iris.to/#/npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/iris-worlds).

## Play with friends

- **Open sessions:** Header and **Open sessions** / in-game **Multiplayer** dialogs show live counts of joinable rooms, sorted by publisher social graph, host distance, and start time (guest hosts get generated names/avatars; **Refresh** reveals new rooms).
- **Overlay & input:** Press **F1** to open or close Controls (see and change keys). Press **Shift+Tab**, controller **Start**, or the Iris icon for the overlay (solo pauses; online/streams continue; arrows/D-pad + **Enter** select, **Esc**/**B**/**Shift+Tab** resume; **C** Controls, **P** Friends, **T** Chat, **J** Invite). **Tab** stays free for scoreboards. Standard gamepads work automatically (zero polling until connected). **Back to games** docks supported games; **Quit game** confirms. Toggle **FPS**, **Activity** (live CPU/memory/network/storage), and **Permissions** (`networking` and `storageWrite` off by default; `storageRead` and `socialGraph` on by default and revocable per game; package reads always allowed).
- **Saves & storage:** **Shift+Tab → Saves → Pin copy** keeps a local snapshot across autosaves (**Restore** confirms; **Unpin** or **Settings → Local saves** deletes locally without touching remote copies; use **Export** for durable backups). Core saves cap at 4 MiB (World Tree files up to 1 GiB), separate from optional 32 MiB extra storage (**Settings → Game permissions → Clear storage**) and the shared 1 GiB block cache.
- **Sessions & players:** Choose **Play solo** to leave multiplayer and reopen your solo save (ends hosted rooms for everyone; **Stop hosting** stays offline). **Players** shows live names, avatars, and social badges (toggle **Show players in game** to hide the strip; games can display peer names without reading profiles). **Add friend** in hosted sessions saves mutual private favorites (no public follow). **… → Mute publicly** adds a publisher to your public Nostr mute list (hiding them from discovery; direct links still open so you can **Unmute**).
- **Direct messaging & calls:** Sign in under **Friends** (**P** in store, **J** for invites) for local-only private friends, encrypted friends-only online status (toggle **Online** / **Invisible** right in Friends; **Invisible** still shows online friends), direct FIPS messaging, encrypted `@iris/calls` audio/video calls, and clickable same-origin invites (no public friend lists or relay message storage; offline messages queue locally and send when both are online). Configure who can send private friend requests (**Everyone**, **Recent players** [7-day verified sessions], or **Off**; 1/week/sender, ≤ 20 pending). Removing a friend rotates your presence key immediately.
- **In-game chat & voice:** Runs directly over the active FIPS session (never published to Nostr relays). Press **T** for chat (3-message HUD corner feed and top-left **Shift+Tab** hint are toggleable). Voice uses encrypted `@iris/calls` (`IC04`) P2P mesh up to 4 players and automatically shards forwarding across foreground desktop peers up to 64 players (O(1) speaker upload; zero voice traffic when deafened). Configure mic device and **Push to talk** (**V** / touch hold) or **Always on** in **Settings**, overlay, or chat. Background browser notifications for messages, calls, and joins/leaves are toggleable in **Settings**.

## Live streams

Open **Stream game → Go live**, copy the watch link, and close the panel to play (**Shift+T** opens stream chat). Streams capture the game canvas and audio by default, with optional mic and bottom-right PiP camera (permissions requested only when enabled; keep the tab visible; viewers start muted and connect only after pressing **Watch stream**).

- **Link only (default):** Secret stays in the URL fragment; chat uses NIP-44/NIP-59 encrypted envelopes (relays may retain ciphertext).
- **Public:** Publishes kind `30311` live activity (compatible with Iris Video; kind `1311` chat, kind `7` reactions; 12-minute timeout if closed abruptly).

Video (VP8) and optional Opus audio stream over authenticated FIPS (`@iris/calls`) to up to 6 direct viewers (no central recording). Game content cannot select endpoints or start broadcasts.

## Data and trust

- **Routes & previews:** `/<npub>/<name>` (game page), `/<npub>/<name>/play` (latest release), `/<npub>` (profile), `#/<nhash>` (pinned build; `#/...` aliases kept for portable builds). Secrets (`#join=`, `#world=`, `#save=`, `#watch=`) stay in the URL fragment. `functions/[[path]].ts` serves OG/Twitter cards for social-graph-clean games/profiles and falls back to generic `noindex` cards otherwise.
- **Discovery & verification:** Store discovers publishers within 5 hops (plus specific public games with an active like within 2 hops; direct follows beat others’ mutes, your own mutes always apply; direct links and open sessions remain accessible). Lookups combine fixed relays, signed Hashtree Nostr event indexes (`@hashtree/nostr-pubsub`), and kind-filtered P2P `nostr-pubsub` over FIPS (private saves/rooms/DMs excluded). Payloads download only on Play and verify SHA-256 hashes across local cache (1 GiB IDB, 16 MiB RAM), 1-hop P2P, Blossom mirrors, and bounded `htl: 2` fallback. Inbound P2P block sharing is local-only (no transit), rate-limited, slower while playing and paused for a live broadcast or a hidden tab, and pauseable via **Settings** or the > 1 MiB/s status pill.
- **Sandbox & auth:** Host enforces file layouts, content hashes, zero-import `wasm-v1` worker policy, and non-blocking interruptible execution (slow games prompt to Wait or Stop instead of auto-killing). Play as guest or **Sign in** via Iris Kit (`login.iris.to`); guests make no login requests. Session and friend messages are unsigned FIPS datagrams (never relayed). Packages cannot supply relays or scripts.

## Native player

The [desktop and Android player](native/README.md) shares `wasm-v1`, canonical routes, social-graph filtering, and ranking with web (verified by `tests/parity-vectors.json`). Paste any publisher/game address, nhash, or Games link into search and press Return; web links stay in the browser while **Open in app** uses `iris-games:`.

## Build and verification

Requires Node 26.15.1 (earlier Node 26 releases are affected by [CVE-2026-143945](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability)) and pnpm 10.28.2 with `pnpm-lock.yaml` integrity pins. No Rust or native graphics SDK is required for web builds.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

WebGPU and native `wgpu` players load [optional game shaders](docs/wasm-v1.md#optional-webgpu-native-wgpu-rendering) (desktop starts up to 1440p and climbs to 4K when smooth; touch uses a 900k px budget; slow frames scale 3D independently of HUD; **F8** toggles standard fallback). Validate a shader pair with `cargo run --manifest-path native/Cargo.toml --locked -p iris-games --example check_lighting -- /path/to/shaders`.

```sh
pnpm check
pnpm test
pnpm test:parity
pnpm build
pnpm exec playwright install chromium
pnpm e2e
```

E2E tests run on loopback against pinned Playwright Chromium, a local relay, and a local FIPS WebSocket seed, covering sandbox policy, worker shutdown, save rejection, sign-in, warm frame timing (10 frames < 1 s), and full PCM audio continuity under 60–100 ms frames.

To publish `dist/` from a clean pushed `master` commit, set `IRIS_NATIVE_RELEASE_GATE` (Iris Apps `scripts/native-release-gate.mjs`) and `IRIS_DRIVE_BIN`, then run `pnpm release:site` (verifies `/` and `/create.html` in a fresh Drive profile, promotes `games`, and deploys to Pages). Third-party notices ship in `THIRD_PARTY.txt`.
