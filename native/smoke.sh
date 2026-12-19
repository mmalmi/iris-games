#!/bin/bash
# Run basic smoke tests for the current host and any built platform packages.
set -euo pipefail

root="$(cd "$(dirname "$0")" && pwd)"
cd "$root"

echo "==> Offline native LAN discovery, download and multiplayer"
cargo test --locked -p iris-games --lib lan -- --ignored --test-threads=1

echo "==> Rust workspace unit tests"
cargo test --locked --workspace

if command -v node >/dev/null 2>&1 && [[ -d "$root/../node_modules" ]]; then
    echo "==> Web <-> Native parity gate"
    sh "$root/../scripts/test-parity.sh"
fi

os="$(uname -s)"
if [[ "$os" == "Darwin" ]]; then
    echo "==> macOS SDL desktop smoke"
    SDL_AUDIO_DRIVER=dummy cargo run --release --locked -p iris-games-desktop -- --smoke

    for app in "$root"/target/*-apple-darwin/"Iris Games.app"; do
        if [[ -d "$app" ]]; then
            echo "==> macOS app bundle smoke ($app)"
            bash "$root/macos/smoke.sh" "$app"
        fi
    done

    for dir in "$root"/target/linux-*; do
        if [[ -x "$dir/iris-games-desktop" ]]; then
            echo "==> Linux binary portability check ($dir)"
            bash "$root/linux/smoke.sh" --check-binary "$dir"
        fi
    done
elif [[ "$os" == "Linux" ]]; then
    arch="$(uname -m)"
    if [[ -x "$root/target/linux-$arch/iris-games-desktop" ]]; then
        echo "==> Linux packaged smoke ($root/target/linux-$arch)"
        bash "$root/linux/smoke.sh" "$root/target/linux-$arch"
    else
        echo "==> Linux local desktop smoke"
        SDL_AUDIO_DRIVER=dummy cargo run --release --locked -p iris-games-desktop -- --smoke
    fi
fi

if [[ -d "$root/windows/dist" ]]; then
    echo "==> Windows package layout check"
    for f in iris-games-desktop.exe SDL3.dll IrisGames.ico SDL-LICENSE.txt THIRD_PARTY.txt; do
        test -f "$root/windows/dist/$f" || { echo "Missing Windows package file: $f" >&2; exit 1; }
    done
    echo "PASS Windows package layout ($root/windows/dist)"
fi

apk="$root/../.work/and-build/iris-games-arm64-unsigned.apk"
if [[ -f "$apk" ]]; then
    echo "==> Android APK package check"
    python3 - "$apk" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    names = set(z.namelist())
for req in ("AndroidManifest.xml", "classes.dex", "lib/arm64-v8a/libiris_games.so", "assets/star-catch/game.wasm", "assets/THIRD_PARTY.txt"):
    if req not in names:
        raise SystemExit(f"Missing APK entry: {req}")
print(f"PASS Android APK layout ({sys.argv[1]})")
PY
fi

echo "PASS native smoke suite"
