#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
source macos/environment.sh
arch=${1:-$(uname -m)}
case "$arch" in
  arm64) target=aarch64-apple-darwin ;;
  x86_64) target=x86_64-apple-darwin ;;
  *) echo "Unsupported Mac architecture" >&2; exit 1 ;;
esac
out="$PWD/target/$target"
app="$out/Iris Games.app"
# Build in an empty bundle. Leftover resources must never enter a release.
mkdir -p "$out"
stage=$(mktemp -d "$out/bundle.XXXXXX")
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
python3 macos/tools/notices.py "$resources/THIRD_PARTY.txt" "$target"
rustc ../examples/star-catch/game.rs --crate-type cdylib --target wasm32-unknown-unknown \
  -C opt-level=z -C lto=yes -C codegen-units=1 -C panic=abort -C strip=symbols -C link-arg=--max-memory=67108864 -o "$resources/star-catch/game.wasm"
chmod 644 "$resources/star-catch/game.wasm"
cargo rustc --release --locked -p iris-games --lib --crate-type staticlib --target "$target" --target-dir target
# Use a stable object name instead of Swift's randomly named intermediates.
# Generate the Mach-O UUID from reproducible link inputs, retaining the UUID
# and verifying the complete signed bundle without altering it after signing.
# Xcode 27 can order generated Objective-C selector stubs differently on
# otherwise identical links. Emit ordinary Objective-C calls in the Swift UI.
xcrun swiftc -Osize -whole-module-optimization -file-prefix-map "$PWD=/iris-games/native" \
  -Xfrontend -disable-objc-msgsend-selector-stubs -Xfrontend -disable-objc-msgsend-class-selector-stubs \
  -swift-version 5 -target "${arch}-apple-macosx14.0" -import-objc-header macos/Bridge.h \
  -module-name IrisGames -emit-object macos/*.swift -o "$out/IrisGames.o"
xcrun swiftc -Osize -target "${arch}-apple-macosx14.0" -Xlinker -reproducible \
  -Xlinker -oso_prefix -Xlinker "$PWD/" "$out/IrisGames.o" -Xlinker -dead_strip -Xlinker -dead_strip_dylibs -Xlinker -no_exported_symbols -L"$out/release" -liris_games -lc++ -lz -framework Metal -framework QuartzCore \
  -framework Security -framework SystemConfiguration -framework CoreFoundation -framework CoreGraphics -framework IOKit \
  -o "$app/Contents/MacOS/IrisGames"
xcrun lipo -verify_arch "$arch" "$app/Contents/MacOS/IrisGames"
strip "$app/Contents/MacOS/IrisGames"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
if test -e "$destination"; then mv "$destination" "$stage/previous.app"; fi
mv "$app" "$destination"
echo "$destination"
