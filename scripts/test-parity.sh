#!/bin/sh
# Web <-> Native parity release gate:
# 1. Shared route, share-link, session-wire, social-graph, and diversity vectors on web and native.
# 2. Live Chromium <-> Native Rust FIPS multiplayer interop (host, guest, mesh, elected failover).
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"

echo "==> Web parity vectors (tests/parity.test.ts)"
node --experimental-strip-types --test tests/parity.test.ts

echo "==> Native parity, route, social-graph, and core tests"
cargo test --manifest-path native/Cargo.toml --locked -p iris-games --lib

if [ "${IRIS_SKIP_BROWSER_INTEROP:-0}" != "1" ]; then
  echo "==> Web <-> Native Chromium multiplayer interop"
  cargo test --manifest-path native/Cargo.toml --locked -p iris-games --lib \
    net::tests::browser_interop -- --ignored
fi

echo "PASS web/native parity gate"
