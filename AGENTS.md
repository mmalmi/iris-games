# Iris Games

- Keep packaged games bounded, deterministic data and zero-import WASM (`wasm-v1` or `pond-v1`). Preserve pinned Haps links when changing defaults or manifests.
- Keep host capabilities out of game content. Never let a game package or shared link select a relay, mirror, or network endpoint. Keep connections explicit.
- Keep the store lightweight and lazy-load players, social features, and WASM sandboxes on demand.
- Build with frozen pnpm (`pnpm install --frozen-lockfile`). Run the checks in README.md, inspect desktop and touch flows, and deploy the tested static output to the existing Pages project from master. Keep generated builds and local logs out of git.
