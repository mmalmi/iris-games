# Iris Games

[Source on Iris Git](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-games)

[Iris Games](https://games.iris.to) is a static game store and browser sandbox for Haps game packages. Press **/** to search by title, genre or publisher and use the heart to save a game on this device. Under the search bar, **Recently played** lists up to 12 games from your local play history, newest first. It hides during a search, in **Saved** and when playtime tracking is off. The store discovers community Haps packages automatically; use **Add game** to open a local game folder. The library loads a player only when you choose a game. [Create a game](https://games.iris.to/create) (source: [docs/games.md](docs/games.md) and [docs/wasm-v1.md](docs/wasm-v1.md)) with a coding agent or your own tools.

Games and their shared links open directly on games.iris.to. A game opened from a folder runs in the current tab and its files stay on your device.

For a standalone 3D WebGL + Rust Rapier planet physics reference app, see [Iris Worlds on Iris Git](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/iris-worlds).

## Play with friends

**Open sessions** in the store header shows a count when listed sessions have room for another player. The store keeps a live subscription open while visible so the count and list update automatically. Open the list to check access requirements and choose a session to join.

In games, the Iris overlay stays hidden while you play so the screen remains clear. Press **Shift+Tab** (or tap the corner Iris icon on touchscreens) to toggle focus between the game and the Iris overlay. Active livestreams, incoming chat messages, friend DMs, game invites, and friend requests appear as non-focus-stealing corner indicators; press **Shift+Tab** to focus and respond, and **Shift+Tab** again to return straight to the game. While in a multiplayer session, open the overlay to inspect verified player profiles and send or accept private friend requests (mutual favorites) without publishing anything publicly. In the store and Pond Hop, **T** opens chat, **P** opens friends, and **J** opens invite. During a broadcast, **Shift+T** opens stream chat.

Copy an invite, use your device’s share sheet, or choose **Friends** and sign in to look up people you follow. **Load friends** requests public contacts and profile names. Opt into online presence to message online friends and send clickable same-origin game invites directly over encrypted FIPS (authenticated by your signed NIP-38 presence event, with no message storage on Nostr relays); offline friends fall back to opening Iris Chat. Click any friend or publisher to open their profile card to publicly follow on Nostr or save a private local favorite. No invitation is sent automatically.

Store chat, Pond Hop chat, and each sandbox game have separate rooms. Chat starts offline; choose **Join online** for public chat. Background browser notifications for incoming messages are on by default (prompting for browser permission once when you first open chat and toggleable in **Settings**); clicking a notification brings Iris Games forward and focuses that chat.

## Pond Hop

[Play Pond Hop](https://games.iris.to/?game=npub1585q0hkkqts2k3xkgq9jqys0zg9y4kc6taxdlsj7kkjhdhpezg6stfe8ag/pond-hop&nhash=nhash1qqs2n2qtfmv9rm9qr389pnthsn4xmwajw6y56hd8zmg5sf3zll4vt3g9yyqngfg9t0ytv5z6ttz9tznq8grp4v487tvhn3l3lkc45ehu7y398pgtaekvn). Tap the pond, click or press Space when the next lily pad or log glows. The position at takeoff decides the landing. A perfect jump earns two points. The gaps get tighter as you go. After a splash, hop to retry. Your best score and sound setting stay in this browser.

[Pond Hop](examples/pond-hop) ships as a built-in `pond-v1` Haps package example whose content hash is pinned in [games.lock.json](games.lock.json).

## Live streams

Choose **Stream game** in a game, then **Go live**. Copy the watch link and close the panel to play. Open it again for stream chat, reactions and **End stream**. Players can use a temporary guest identity or explicitly choose their signed-in profile. The stream captures the game canvas and game sound only. Viewers start muted. Keep the game tab visible to keep video moving.

- **Link only** is the default. Anyone with the complete link can watch and read the encrypted chat. The link carries a secret in the fragment. Treat it as an invitation and share it privately.
- **Public** publishes a live activity and makes the game discoverable under **Live streams**. Anyone can save the announcement, chat messages and reactions. Closing the tab abruptly may leave a listing visible until its 12-minute timeout.

The browser sends VP8 video and optional Opus sound over authenticated FIPS sessions with Iris Calls framing. A stream serves up to six viewers directly, with no central recording. WebCodecs support and upload bandwidth limit playback. Direct connections may reveal IP addresses to peers. No camera, microphone or screen permission is needed. Opening a watch link shows a preview screen. The viewer connects only after pressing **Watch stream**.

Public chat uses the same address as Iris Video, with kind 30311 live activities, 1311 messages and kind 7 reactions. The public chat panel links to Iris Video. Link-only chat uses its NIP-44 seals and NIP-59 envelopes. Relays can retain encrypted envelopes. Public discovery requests a bounded set of recent signed events and constructs watch links locally. Game content cannot select a network service or start a broadcast.

## Data and trust

[Haps game packages](docs/games.md#3-publish-with-haps) use `?game=<publisher-npub>/<package-name>` for the latest game. Play links and invitations add `&nhash=…` for the exact files. The store discovers recent listings in the main grid without downloading game payloads until you play, while direct `?game=` play and invite links load and connect automatically. Public Nostr lookups and live subscriptions combine the fixed relay list, the signed Hashtree Nostr event index (`@hashtree/nostr-pubsub`), and kind-filtered P2P `nostr-pubsub` over FIPS (private saves, secret world rooms, and link-only NIP-59 chat never enter the public P2P feed). Package and index blocks are checked against their SHA-256 hashes from a bounded local cache (up to 48 MB), direct 1-hop P2P peers (`htl: 0`), public Blossom mirrors, and a bounded `htl: 2` fallback only when mirrors fail. Inbound block sharing is strictly local-only (no transit forwarding), rate-limited per peer and globally, and automatically paused while playing a game or streaming (toggleable in **Settings**). It requires no sign-in, publisher approval or audit. The host checks file layouts, content hashes, WASM module policy (`wasm-v1` zero-import worker sandbox), and execution limits. A local Haps catalog can contain one game release.

The [library lock](games.lock.json) pins the public package address and Haps file manifest for Pond Hop. The static build reproduces its exact Hashtree objects and serves a checked mirror so Pond Hop can start offline or during mirror outages.

Play as a guest or choose **Sign in** on games.iris.to. The Iris Kit account switcher loads shared profiles through login.iris.to. The site remembers the selected profile in this browser. Signing out affects only the current site. A guest with no previous selection makes no login request. Local development and preview domains have guest access.

Each visit uses a temporary key for signed ephemeral Nostr presence and lobby chat, even with an Iris account. A display name does not prove account ownership. Lobby chat stays offline until you choose **Join online**. Connecting makes the display name, room digest and messages visible to the relay and other subscribers. The app does not load relay addresses or executable scripts from game packages.

## Native player

The [native desktop player](native/README.md) shares this repository and the game formats with the web store. Paste a publisher address, game address, exact content hash or Games link into either search field and press Return. Normal web links stay in your browser. The listing’s **Open in app** action uses the separate `iris-games:` URL scheme.

## Build and verification

The reference build uses Node 26.13.1 and pnpm 10.28.2. No Rust toolchain or native graphics SDK is required. Use `pnpm-lock.yaml`, including the integrity pins for Iris Kit, the social graph, and Hashtree. The browser test runner uses Chromium from the pinned Playwright package.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open the printed URL for the store.

```sh
pnpm check
pnpm test
pnpm build
pnpm exec playwright install chromium
pnpm e2e
```

The test server binds to loopback. Browser tests use full Chromium, an isolated loopback relay, a local FIPS WebSocket seed, and disposable browser contexts. The sign-in test serves both origins locally with a temporary Iris Kit vault. Release archives for Iris Kit, the social graph and Hashtree are pinned by URL and SHA-512 in `pnpm-lock.yaml`.

The static site is built in `dist/`. Set `IRIS_NATIVE_RELEASE_GATE` to the approved Iris Apps `scripts/native-release-gate.mjs` and `IRIS_DRIVE_BIN` to the pinned Iris Drive CLI. Run `pnpm release:site` from a clean, published master commit. The gate checks the store and `/create.html` through a fresh Drive profile, promotes that build to the `games` tree, then the script deploys the same files to Pages. Third-party notices ship in `THIRD_PARTY.txt`. Regenerate the Pond Hop artwork with `node scripts/pond-cover.mjs` and `node scripts/hero-art.mjs`.
