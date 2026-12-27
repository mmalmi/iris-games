#!/bin/bash
# Build the unsigned, release-mode ARM64 APK. Signing is a separate release step.
set -euo pipefail
cd "$(dirname "$0")/.."
source android/env.sh
export LC_ALL=C TZ=UTC
sdk="$ANDROID_HOME/platforms/android-36/android.jar"
case "$(uname -s)" in
  Darwin) host=darwin-x86_64 ;;
  Linux) host=linux-x86_64 ;;
  *) echo "Use a macOS or Linux Android build host." >&2; exit 1 ;;
esac
llvm="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/$host/bin"
out="$PWD/../.work/and-build"
mkdir -p "$out"
tmp="$(mktemp -d "$out/tmp.XXXXXXXX")"
trap 'rm -rf "$tmp"' EXIT
# Android updates ship independently of desktop packages.
version=0.1.11
version_code=12
mkdir -p "$tmp"/{classes,assets/star-catch,dex}
cargo ndk -t arm64-v8a -P 26 rustc --release --locked -p iris-games --lib --crate-type staticlib
printf 'SECTIONS { /DISCARD/ : { *(.eh_frame) *(.eh_frame_hdr) } } INSERT AFTER .text;\n' > "$tmp/strip-eh.lds"
"$llvm"/aarch64-linux-android26-clang -std=c17 -Wall -Werror -fPIC -fvisibility=hidden -Os -shared \
  -fno-asynchronous-unwind-tables -fno-unwind-tables \
  -Wl,--exclude-libs,ALL,--gc-sections,--icf=safe,--pack-dyn-relocs=android,--no-eh-frame-hdr,--build-id=sha1,-z,defs,-z,max-page-size=16384,-z,relro,-z,now,-z,noexecstack \
  -Wl,-T,"$tmp/strip-eh.lds" -Wl,-soname,libiris_games.so -o "$tmp/libiris_games.so" android/bridge.c \
  "$CARGO_TARGET_DIR/aarch64-linux-android/release/libiris_games.a" -landroid -llog -ldl -lm
"$llvm"/llvm-strip --strip-all -R .comment "$tmp/libiris_games.so"
python3 macos/tools/notices.py "$tmp/assets/THIRD_PARTY.txt" aarch64-linux-android
cp ../examples/star-catch/game.json "$tmp/assets/star-catch/"
rustc ../examples/star-catch/game.rs --crate-type cdylib --target wasm32-unknown-unknown \
  -C opt-level=z -C lto=yes -C codegen-units=1 -C panic=abort -C strip=symbols -C link-arg=--max-memory=67108864 -o "$tmp/assets/star-catch/game.wasm"
aapt2 compile --dir android/res -o "$tmp/res.zip"
aapt2 link -I "$sdk" --manifest android/AndroidManifest.xml --version-code "$version_code" --version-name "$version" \
  -A "$tmp/assets" -o "$tmp/resources.apk" "$tmp/res.zip"
javac -J-XX:ActiveProcessorCount=3 -encoding UTF-8 -g:none --release 8 -classpath "$sdk" \
  -d "$tmp/classes" android/src/*.java
d8 --release --min-api 26 --thread-count 3 --lib "$sdk" --output "$tmp/dex" "$tmp"/classes/to/iris/games/*.class
python3 - "$tmp" <<'PY'
from pathlib import Path
import sys, zipfile
base = Path(sys.argv[1])
with zipfile.ZipFile(base/'resources.apk') as res, zipfile.ZipFile(base/'unsigned.apk', 'w') as dest:
    def add(name, body):
        method = zipfile.ZIP_STORED if name == 'resources.arsc' else zipfile.ZIP_DEFLATED
        dest.writestr(zipfile.ZipInfo(name), body, compress_type=method, compresslevel=9)
    for name in sorted(res.namelist()):
        add(name, res.read(name))
    add('classes.dex', (base/'dex/classes.dex').read_bytes())
    add('lib/arm64-v8a/libiris_games.so', (base/'libiris_games.so').read_bytes())
PY
zipalign -P 16 4 "$tmp/unsigned.apk" "$tmp/aligned.apk"
zipalign -c -P 16 4 "$tmp/aligned.apk"
mv "$tmp/aligned.apk" "$out/iris-games-arm64-unsigned.apk"
echo "$out/iris-games-arm64-unsigned.apk"
