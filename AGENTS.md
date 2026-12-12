# Iris Worlds

- Keep shared worlds bounded, deterministic data. Preserve existing links when changing defaults, field order or generation. Test canonical bytes across reloads.
- Keep host capabilities out of world content. Never let a shared link select a relay or model endpoint. Keep connections explicit.
- Keep global coordinates double precision and subtract origins before float32 conversion. Test tile seams, streaming and radial gravity at multiple scales.
- Build with frozen pnpm and locked Cargo inputs. Run the checks in README.md, inspect desktop and touch flows and deploy the tested static output to the existing Pages project from master. Keep generated binaries and local logs out of git.
