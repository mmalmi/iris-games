# Iris Games

- Keep packaged games bounded, zero-import WASM (`wasm-v1`).
- Keep host capabilities out of game content. Never let a game package or shared link select a relay, mirror, or network endpoint. Keep connections explicit.
- Keep the store lightweight and lazy-load players, social features, and WASM sandboxes on demand.
- Keep web (`src/`) and native (`native/`) in sync for routes/share links, store social-graph filtering & diversity ranking, and multiplayer/open-session flows. When changing shared link rules, social-graph constants, or ranking behavior, update both sides and `tests/parity-vectors.json`, then verify both `pnpm test` and `cargo test --manifest-path native/Cargo.toml --locked --workspace`.
- Build with frozen pnpm (`pnpm install --frozen-lockfile`). Run the checks in README.md, inspect desktop and touch flows, and deploy the tested static output to the existing Pages project from master. Keep generated builds and local logs out of git.
