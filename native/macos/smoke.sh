#!/bin/bash
# Verify a packaged macOS Iris Games.app bundle (structure, signature, dylibs, startup).
set -euo pipefail

mode="all"
if [[ "${1:-}" == "--check-bundle" ]]; then
    mode="bundle"
    shift
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
arch="$(uname -m)"
case "$arch" in
    arm64) target=aarch64-apple-darwin ;;
    x86_64) target=x86_64-apple-darwin ;;
    *) echo "Unsupported Mac architecture: $arch" >&2; exit 1 ;;
esac

app="${1:-$root/target/$target/Iris Games.app}"
bin="$app/Contents/MacOS/IrisGames"

test -d "$app" || { echo "Missing app bundle: $app" >&2; exit 1; }
test -x "$bin" || { echo "Missing executable: $bin" >&2; exit 1; }
for rel in \
    "Contents/Info.plist" \
    "Contents/Resources/AppIcon.icns" \
    "Contents/Resources/THIRD_PARTY.txt" \
    "Contents/Resources/star-catch/game.json" \
    "Contents/Resources/star-catch/game.wasm"
do
    test -f "$app/$rel" || { echo "Missing bundle resource: $app/$rel" >&2; exit 1; }
done

codesign --verify --strict "$app"

# Ensure no Homebrew or local development dylibs leaked into the release binary.
bad_libs="$(otool -L "$bin" | tail -n +2 | awk '{print $1}' | grep -Ev '^(/System/Library/|/usr/lib/)' || true)"
if [[ -n "$bad_libs" ]]; then
    echo "Disallowed non-system dylibs in $bin:" >&2
    echo "$bad_libs" >&2
    exit 1
fi
echo "PASS macOS bundle integrity ($app)"

if [[ "$mode" == "bundle" ]]; then
    exit 0
fi

if ! xcrun lipo -verify_arch "$arch" "$bin" 2>/dev/null; then
    echo "SKIP macOS launch smoke ($bin does not match host arch $arch)"
    exit 0
fi

tmp="$(mktemp -d)"
trap 'kill "${app_pid:-0}" 2>/dev/null || true; wait "${app_pid:-0}" 2>/dev/null || true; rm -rf "$tmp"' EXIT

# Launch offline Star Catch in isolated test storage and verify it stays alive cleanly.
IRIS_GAMES_TEST_HOME="$tmp" "$bin" --play star-catch >"$tmp/stdout.log" 2>"$tmp/stderr.log" &
app_pid=$!
sleep 2
if ! kill -0 "$app_pid" 2>/dev/null; then
    wait "$app_pid" || rc=$?
    echo "macOS app exited early (status ${rc:-0}):" >&2
    cat "$tmp/stderr.log" >&2
    exit 1
fi
kill "$app_pid" 2>/dev/null || true
wait "$app_pid" 2>/dev/null || true
echo "PASS macOS launch smoke (--play star-catch)"

IRIS_GAMES_TEST_HOME="$tmp/selftest" "$bin" --self-test
