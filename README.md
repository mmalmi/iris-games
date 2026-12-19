# Iris Games

[Source on Iris Git](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games)

[Iris Games](https://games.iris.to) is a static game store and browser sandbox for Haps game packages. Press **/** to search by title, genre or publisher, use the star to favorite a game privately on this device, and use the heart on a game page to send a public Nostr like (counted from non-overmuted accounts in your social graph and used to rank **Hot** and **For you**). Under the search bar, **Recently played** lists up to 12 games from your local play history, newest first. It hides during a search, in **Favorites** and when playtime tracking is off. The store discovers community Haps packages automatically; use **Add game** to open a local game folder. The library loads a player only when you choose a game. [Create a game](https://games.iris.to/create) (source: [docs/games.md](docs/games.md) and [docs/wasm-v1.md](docs/wasm-v1.md)) with a coding agent or your own tools.

**Featured** shows up to five distinct titles with banner art, drawn from **Hot** before search or filters. The number of picks grows with the catalog. With three or more eligible titles, the last spot rotates daily through the remaining games. All titles stay in the library.

Games and their shared links open directly on games.iris.to. A game opened from a folder runs in the current tab and its files stay on your device.

For a spherical 3D planet sandbox `wasm-v1` reference game, see [Iris Worlds on Iris Git](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-worlds).

## Play with friends

The store header and **Open sessions** dialog show the same live count of listed sessions with room for another player. In a game, the **Multiplayer** dialog shows the count for that game on the **Open sessions** tab. Both counts disappear at zero. Games from publishers in your social graph appear first, even when a guest hosts. Within each group, rooms are ordered by your connection to the host, then by start time. Player counts stay live and unavailable rooms disappear. When new rooms appear in the store, the **Refresh** button shows how many. Select it or reopen the list to see them. Hosts show their profile and social badge when available. Guest hosts get a generated name and avatar for the session.

Press **T** during play to open game chat when the key is free. Press **Shift+Tab**, controller **Start**, or tap the Iris icon to open the game overlay. Solo games pause while the menu is open. Online games and streams keep running. Use the arrow keys or D-pad to select an action. **Enter** on Resume, **Esc**, **B** or **Shift+Tab** returns to the game. **Back to games** keeps a dockable game open. **Quit game** asks for confirmation before closing the player. Plain **Tab** stays available for in-game scoreboards. Standard gamepads work automatically in web and native players (zero polling overhead until a controller connects). Toggle **FPS** there to show rendered frames per second across games on this device, toggle **Activity** (also in **Settings**) to follow live CPU, memory, network, and storage usage, and open **Permissions** (also in **Settings → Game permissions**) to control per-game networking and extra storage access (both off by default, while games can always load their own package files on demand). With the overlay open, press **C** for Controls, **P** for Friends, **T** for Chat or **J** for Invite. Host or join a multiplayer session to share a link that joins that game. A game link on its own starts a separate game.

In the browser, open **Shift+Tab → Saves → Pin copy** to keep a local snapshot across autosaves. **Restore** replaces progress after confirmation. **Unpin** removes that copy. Under **Settings → Local saves**, you can delete a local slot or pin for the current profile. Close the game first so it cannot autosave again. These actions leave remote copies intact. Use **Export** for an independent backup, since clearing site data also clears pins.

The player keeps blocks shared by other saves or pins and reclaims newly managed blocks when their last reference is removed. Each save is up to 4 MiB. The optional 32 MiB of extra storage per game and the shared 1 GiB download cache are separate. Use **Settings → Game permissions → Clear storage** for extra data. Resetting permissions keeps that data. Pins cover the save file only, so export and cloud sync also require the game to include any essential extra data or a way to retrieve it.

To return to single-player, open the overlay and choose **Session**, **Host settings** or **Shared world**, then **Play solo**. This leaves multiplayer and opens the game with your solo save. If you host a regular session, this ends it for everyone. **Stop hosting** keeps the current game running offline.

**Players** includes you and shows live names, avatars and Iris social graph badges. The checkmark on your own profile means **You**. Select a name in the list or in the on-screen roster to open the profile card. Expand the public follow list or known followers to browse profiles. The follower count reflects the available graph and can be incomplete. Turn off **Show players in game** to hide the strip and use the game's own scoreboard labels. Games can [request a name by peer ID](docs/wasm-v1.md) without reading your profile. Shared worlds can show guest names already shared in session chat. With signed profiles in a hosted session, choose **Add friend**, then **Accept** or **Ignore** on the receiving side. Accepting saves each player as a private favorite on the other’s device. It doesn’t publish a follow. Chat, invitations and friend requests appear in the corner without interrupting gameplay. In the store, **P** opens friends and **J** opens invite. During a broadcast, **Shift+T** opens stream chat.

Copy an invite, use your device’s share sheet, or choose **Friends** and sign in to look up people you follow. **Load friends** requests public contacts and profile names. Opt into online presence to message online friends, place encrypted direct audio or video calls over FIPS (`@iris/calls`), and send clickable same-origin game invites (authenticated by your signed NIP-38 presence event, with no message storage on Nostr relays). Messages to offline friends stay queued locally on this device (`Queued · sends when online`) and send automatically with delivery confirmation when they come online; Iris Chat remains available as a fallback. Click any friend or publisher to open their profile card to publicly follow on Nostr or save a private local favorite. No invitation is sent automatically.

In **Settings → Presence and messages**, online status is public and off by default. Choose **Friends only**, **Recent players** or **Everyone**. By default, players from a verified multiplayer session in the last seven days can send a silent request. Open **Friends → Message requests** to accept or decline. Each sender can request once a week, with up to ten pending requests and ten new requests per hour. This browser stores requests, decisions and recent-player times locally. Accepting a chat does not allow calls. [Native controls and storage](native/README.md#friends-and-privacy) vary by platform.

In-game text and voice chat run directly over the active multiplayer FIPS session with players connected to the same game — messages and voice frames are never published to Nostr relays. Voice uses encrypted `@iris/calls` (`IC04`) P2P mesh for up to four players and automatically shards forwarding across foreground desktop peers in larger rooms (up to 64 players) so speakers keep O(1) upload and deafened players receive zero voice traffic. During multiplayer games, the latest three chat messages and the **T** shortcut stay visible in the corner by default (toggleable in the chat panel or **Settings**), and desktop games keep a subtle **Shift+Tab** overlay hint in the top-left corner (highlighting when the mouse is unlocked or unfocused, and dismissible from the overlay or **Settings**). Listening to in-game voice, speaking with your microphone, microphone input device selection, and microphone mode (**Push to talk** with **V** or hold-to-talk on touch, or **Always on**) can be configured in **Settings**, the game overlay, or the chat panel, with a live on-screen indicator whenever your microphone or camera is active. Background browser notifications for incoming messages, calls, and multiplayer joins/leaves are on by default (prompting for browser permission once when you first open chat or multiplayer and toggleable in **Settings**); clicking a notification brings Iris Games forward and focuses that chat or game.

## Live streams

Choose **Stream game** in a game, then **Go live**. Copy the watch link and close the panel to play. Open it again for stream chat, reactions, optional mic/camera toggles and **End stream**. Players can use a temporary guest identity or explicitly choose their signed-in profile. By default the stream captures the game canvas and game sound only; streamers can optionally enable their microphone (respecting **Push to talk** or **Always on**) and a bottom-right picture-in-picture camera overlay. Viewers start muted. Keep the game tab visible to keep video moving.

- **Link only** is the default. Anyone with the complete link can watch and read the encrypted chat. The link carries a secret in the fragment. Treat it as an invitation and share it privately.
- **Public** publishes a live activity and makes the game discoverable under **Live streams**. Anyone can save the announcement, chat messages and reactions. Closing the tab abruptly may leave a listing visible until its 12-minute timeout.

The browser sends VP8 video and optional Opus sound over authenticated FIPS sessions with Iris Calls framing. A stream serves up to six viewers directly, with no central recording. WebCodecs support and upload bandwidth limit playback. Direct connections may reveal IP addresses to peers. No camera, microphone or screen permission is requested unless you turn mic or camera on. Opening a watch link shows a preview screen. The viewer connects only after pressing **Watch stream**.

Public chat uses the same address as Iris Video, with kind 30311 live activities, 1311 messages and kind 7 reactions. The public chat panel links to Iris Video. Link-only chat uses its NIP-44 seals and NIP-59 envelopes. Relays can retain encrypted envelopes. Public discovery requests a bounded set of recent signed events and constructs watch links locally. Game content cannot select a network service or start a broadcast.

## Data and trust

[Haps game packages](docs/games.md#3-publish-with-haps) use `/<npub>/<name>` for the store page, `/<npub>/<name>/play` for the latest author-signed release, `/<npub>` for publisher profiles (with `#/...` aliases kept for portable Drive/`htree://` builds and older links), and `#/<nhash>` for standalone content-addressed builds. Session and stream secrets (`#join=`, `#world=`, `#save=`, `#watch=`) always stay in the URL fragment. On `games.iris.to`, a Cloudflare Pages Function (`functions/[[path]].ts`) generates Open Graph/Twitter link previews for games and profiles within the clean public social graph (verified from the social-graph-filtered `nostr-event-index` or live social-graph allowlist + directory relays), falling back to the generic Iris Games card (`noindex`) for anything else. The store waits until you play to download a game. Direct play and invite links load it automatically. Public store discovery pre-rejects games from authors outside the social graph (beyond 5 hops, muted, or overmuted) before parsing or verifying them, while direct links to any game or profile remain accessible and open sessions stay unfiltered, sorted by social graph. Public Nostr lookups and live subscriptions combine the fixed relay list, the signed Hashtree Nostr event index (`@hashtree/nostr-pubsub`), and kind-filtered P2P `nostr-pubsub` over FIPS (private saves, secret world rooms, and link-only NIP-59 chat never enter the public P2P feed). Package and index blocks are checked against their SHA-256 hashes from a bounded local cache (up to 1 GiB in IndexedDB and 16 MiB in memory), direct 1-hop P2P peers (`htl: 0`), public Blossom mirrors, and a bounded `htl: 2` fallback only when mirrors fail. Inbound block sharing is strictly local-only (no transit forwarding), rate-limited per peer and globally, and automatically paused while playing a game or streaming (toggleable in **Settings**). It requires no sign-in, publisher approval or audit. The host checks file layouts, content hashes, WASM module policy (`wasm-v1` zero-import worker sandbox), and execution limits. A local Haps catalog can contain one game release.

Play as a guest or choose **Sign in** on games.iris.to. The Iris Kit account switcher loads shared profiles through login.iris.to. The site remembers the selected profile in this browser. Signing out affects only the current site. A guest with no previous selection makes no login request. Local development and preview domains have guest access.

In-game session chat stays inside the active FIPS multiplayer session: messages are unsigned datagrams over FIPS (not Nostr events) and are never published to relays. Direct friend messages over FIPS also send unsigned payloads. The app does not load relay addresses or executable scripts from game packages.

## Native player

The [native player for desktop and Android](native/README.md) shares this repository, game formats, canonical link rules, store social-graph filtering, and publisher-diversified ranking with the web store (cross-checked by `tests/parity-vectors.json` under both `pnpm test` and `cargo test`). Paste a publisher address, game address, exact content hash or Games link into either search field and press Return. Normal web links stay in your browser. The listing’s **Open in app** action uses the separate `iris-games:` URL scheme.

## Build and verification

Use Node 26.15.1 and pnpm 10.28.2 for web builds and local previews. Earlier Node 26 releases are affected by [CVE-2026-143945](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability). No Rust toolchain or native graphics SDK is required. Use `pnpm-lock.yaml`, including the integrity pins for Iris Kit, the social graph, and Hashtree. The browser test runner uses Chromium from the pinned Playwright package.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open the printed URL for the store.

The browser loads [optional game shaders](docs/wasm-v1.md#optional-webgpu-rendering) from the game module on WebGPU devices. The player supplies the render passes. Press F8 to compare with WebGL. Games without shaders and the native player use the standard renderer. To check a game's shader pair with wgpu, run `cargo run --manifest-path native/Cargo.toml --locked -p iris-games --example check_lighting -- /path/to/shaders`.

```sh
pnpm check
pnpm test
pnpm test:parity
pnpm build
pnpm exec playwright install chromium
pnpm e2e
```

The browser release checks include sandbox policy, worker shutdown, save rejection, and a short performance check. After warm-up, ten frames of the test game must finish within a second. Slowing the display to 60–100 ms per frame must still produce a full interval of PCM audio.

The test server binds to loopback. Browser tests use full Chromium, an isolated loopback relay, a local FIPS WebSocket seed, and disposable browser contexts. The sign-in test serves both origins locally with a temporary Iris Kit vault. Release archives for Iris Kit, the social graph and Hashtree are pinned by URL and SHA-512 in `pnpm-lock.yaml`.

The static site is built in `dist/`. Set `IRIS_NATIVE_RELEASE_GATE` to the approved Iris Apps `scripts/native-release-gate.mjs` and `IRIS_DRIVE_BIN` to the pinned Iris Drive CLI. Run `pnpm release:site` from a clean, published master commit. The gate checks the store and `/create.html` through a fresh Drive profile, promotes that build to the `games` tree, then the script deploys the same files to Pages. Third-party notices ship in `THIRD_PARTY.txt`.
