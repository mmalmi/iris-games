#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
arch=${1:?Usage: linux/build.sh x86_64 or aarch64}
target=$arch-unknown-linux-gnu
test "$(rustc -V | cut -d' ' -f2)" = "1.99.0"
test "$(cargo-zigbuild --version)" = "cargo-zigbuild 0.24.1"
test "$(zig version)" = "0.17.1"
export CARGO_TARGET_DIR="$PWD/../.work/linux-target"
sysroot="$CARGO_TARGET_DIR/link/$arch"
bash linux/inputs.sh "$arch" "$sysroot"
lds="$sysroot/strip-eh.lds"
printf 'SECTIONS { /DISCARD/ : { *(.eh_frame) *(.eh_frame_hdr) *(.comment) } } INSERT AFTER .text;\n' > "$lds"
export CARGO_BUILD_JOBS=3
export CARGO_ENCODED_RUSTFLAGS="-Cforce-unwind-tables=no"$'\x1f'"-Clink-arg=-Wl,--no-eh-frame-hdr"$'\x1f'"-Clink-arg=-Wl,-T,$lds"$'\x1f'"--remap-path-prefix=$HOME=/home/build"$'\x1f'"--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"$'\x1f'"--remap-path-prefix=$PWD=/iris-games/native"$'\x1f'"--remap-path-prefix=$CARGO_TARGET_DIR=/target"
export CFLAGS="-ffile-prefix-map=$HOME=/home/build -ffile-prefix-map=$PWD=/iris-games/native"
export CXXFLAGS="$CFLAGS"
export PKG_CONFIG_ALLOW_CROSS=1
export PKG_CONFIG_LIBDIR="$sysroot"
export PKG_CONFIG_PATH="$sysroot"
cargo zigbuild --target "$target.2.38" --release --locked -p iris-games-desktop --features static-sdl
dir="$PWD/target/linux-$arch"
mkdir -p "$dir"
install -m 755 "$CARGO_TARGET_DIR/$target/release/iris-games-desktop" "$dir/"
python3 macos/tools/notices.py "$dir/THIRD_PARTY.txt" "$target" iris-games-desktop
printf '\nSDL3 3.4.22 Zlib\n  https://github.com/libsdl-org/SDL/releases/tag/release-3.4.22\n\n' >> "$dir/THIRD_PARTY.txt"
cat "$sysroot/SDL-LICENSE.txt" >> "$dir/THIRD_PARTY.txt"
chmod 644 "$dir/THIRD_PARTY.txt"
