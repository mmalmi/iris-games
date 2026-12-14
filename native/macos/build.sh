#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
source macos/environment.sh
test "$(uname -m)" = arm64 || { echo "Use an Apple Silicon Mac to build the Haps package." >&2; exit 1; }
app="$PWD/target/Iris Games.app"
# Build in an empty bundle. Leftover resources must never enter a release.
mkdir -p target
stage=$(mktemp -d "$PWD/target/bundle.XXXXXX")
trap 'rm -rf "$stage"' EXIT
destination=$app
app="$stage/Iris Games.app"
resources="$app/Contents/Resources"
mkdir -p "$resources"/star-catch "$app/Contents/MacOS"
cp macos/Info.plist "$app/Contents/"
cp ../examples/star-catch/game.json "$resources/star-catch/"
mkdir "$stage/AppIcon.iconset"
xcrun swift macos/tools/icon.swift "$stage/AppIcon.iconset"
iconutil -c icns "$stage/AppIcon.iconset" -o "$resources/AppIcon.icns"
python3 macos/tools/notices.py "$resources/THIRD_PARTY.txt"
rustc ../examples/star-catch/game.rs --crate-type cdylib --target wasm32-unknown-unknown \
  -O -C strip=symbols -C link-arg=--max-memory=67108864 -o "$resources/star-catch/game.wasm"
chmod 644 "$resources/star-catch/game.wasm"
cargo build --release --locked -p iris-games
xcrun swiftc -O -file-prefix-map "$PWD=/iris-games/native" -swift-version 5 -target "$(uname -m)-apple-macosx14.0" -import-objc-header macos/Bridge.h \
  macos/*.swift -Ltarget/release -liris_games -lc++ -lz -framework Metal -framework QuartzCore \
  -framework Security -framework SystemConfiguration -framework CoreFoundation -framework CoreGraphics -framework IOKit \
  -o "$app/Contents/MacOS/IrisGames"
strip -x "$app/Contents/MacOS/IrisGames"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
if test -e "$destination"; then mv "$destination" "$stage/previous.app"; fi
mv "$app" "$destination"
echo "$destination"
