# Desktop preview security review

Scope is the 0.1.1 Apple Silicon build in the root Haps recipe. This is a focused maintainer review. It does not certify third-party code or grant a Haps reader's approval.

## Boundaries and checks

- The app consumes regular files from a selected directory or a bounded Haps manifest. Validate paths, counts, sizes and policy before installation. Reopen and compare the content ID on launch. Reject host imports, WASI, start functions and memory declarations exceeding the game’s limit. Limit interpreter work, decoded textures, command buffers, network queues and save sizes. The interpreter, asset decoders and graphics driver run inside the application process. A defect in those components can affect the player.
- App links can select only a game route. The OS scheme is separate from HTTPS. A Mac app link prompts before fetching, and a session invitation requires a separate join action. No link may set a relay, mirror, path or executable. Hash pins load exact bytes and do not by themselves prove authorship. Unpinned releases check signed publisher heads and releases. Recheck block hashes after transport or decryption of a containing directory.
- FIPS uses fresh identities, fixed bootstrap configuration and client-only routing. Peer traffic includes bounded reliable and unreliable packets. An authenticated peer can still send arbitrary game messages. Treat messages as untrusted in each game. A room capability grants access to anyone who receives it. An encrypted relay departure alone cannot evict a connected player. World discovery waits through a full presence heartbeat before self-election.
- Store and activity reads create a short-lived network client. They can reveal interest in a game or public profile to peers, relays and mirrors. Public data uses a scoped nostr-pubsub FileEventBus with at most 192 signed events. Expiry and freshness apply on read and relay replay. The disk file can retain stale bytes until later writes. Public game announcements, presence, session listings, livestreams, stream chat and reactions are eligible. Private rooms, messages and save events are excluded. Only verified blocks from public listings can enter the rate-limited same-machine sharing window. No forwarding.
- The Mac bridge accepts host-owned pointers only. Audio has its own lifetime, bounded buffers and a nonblocking mixer lock. Release pointer capture on focus loss or exit. Stop display callbacks before destroying the view. Multiplayer never loads the solo save.
- Regression checks cover malformed replies, wrong origins and checksums, content substitution, imported functions, memory growth, guest traps, expired events, invitation handling, encrypted presence and browser interoperability. Manual testing covered the Mac library, real public game discovery, offline and 3D play, full screen and the game menu.

## Local rebuild

Two offline builds of 0.1.1 in separate directories on the same Mac with the reference toolchain matched byte for byte across all seven signed bundle files, including executable permissions. The 0.1.0 build could vary in its executable UUID and signature. This comparison does not establish reproducibility on an independent machine.

## Dependencies and remaining limits

Cargo.lock pins the Rust graph including platform and build dependencies. The release review checked the Apple Silicon dependency archives against the locked SHA-256 digests and inspected the recipe and build scripts for unpinned downloads. It did not independently read every line of every dependency, audit OS libraries, or reproduce a binary in an independent toolchain. The build includes third-party notices and assumes the system SDK, compiler and fonts described in the README.

- The full lockfile scan reports [RUSTSEC-2026-0620](https://rustsec.org/advisories/RUSTSEC-2026-0620.html) in curve25519-dalek 4.1.3, a WebRTC dependency. The affected x86 AVX-512 backend is absent on Apple Silicon. Reevaluate before shipping x86 builds.
- [RUSTSEC-2026-0253](https://rustsec.org/advisories/RUSTSEC-2026-0253.html) covers lru 0.16.4. The two Nostr dependencies instantiate the cache with plain event IDs and unit values. Neither uses a panicking key destructor or calls the affected cache removal path. Track a compatible upstream update.
- Cargo also flags unmaintained transitive crates instant, nostr-relay-pool, paste, pin-utils and ttf-parser, and future compiler incompatibility in block 0.1.6. Recheck upstream fixes on upgrades.
