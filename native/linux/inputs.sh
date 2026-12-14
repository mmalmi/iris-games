#!/bin/bash
# Linux link inputs from Debian 13 (trixie). Verified against the signed
# InRelease snapshot and its amd64/arm64 Packages on 2026-12-14.
set -euo pipefail

case "$1" in
    x86_64)
        debarch=amd64
        sdl=61a129998d64240b912b1cf0339e7033af1aa9fd4095a2430f2f7ce2fd3ab3e4
        dbus=bbcb711daff7e104b5f80f9b05475b6142674bfe65518a36a56e96a91068a3f5
        ;;
    aarch64)
        debarch=arm64
        sdl=f861e182cab490e2a6ff20de414458a834394e4131c48080d903304f785c0b71
        dbus=ca6bb5f2047ad58d274cb7d14216035a07d8e5aae6f6a0122c4f6293c9c39515
        ;;
    *) echo 'Expected x86_64 or aarch64' >&2; exit 1 ;;
esac
mkdir -p "$2"
cd "$2"

extract_library() {
    local path="$1" digest="$2" module="$3" lib="$4" version="$5" soname="$6" package
    package="${path##*/}"
    if ! test -f "$package"; then
        curl --silent --show-error --fail --location --proto '=https' --retry 2 -o "$package" "https://deb.debian.org/debian/pool/main/$path"
    fi
    printf '%s  %s\n' "$digest" "$package" | shasum -a 256 -c -
    ar -p "$package" data.tar.xz | tar -xJOf - "./usr/lib/${arch}-linux-gnu/lib${lib}.so.${soname}" > "lib${lib}.so"
    test -s "lib${lib}.so"
    # Both sys crates already contain generated Rust bindings. Only the
    # library name and exact target directory are required by pkg-config.
    cat > "$module.pc" <<PC
Name: $module
Description: Iris Games Linux cross-link input
Version: $version
Libs: -L"$PWD" -l$lib
PC
}
arch="$1"
extract_library "libs/libsdl3/libsdl3-0_3.2.10+ds-1_${debarch}.deb" "$sdl" sdl3 SDL3 3.2.10 0.2.10
extract_library "d/dbus/libdbus-1-3_1.16.2-2_${debarch}.deb" "$dbus" dbus-1 dbus-1 1.16.2 3.38.3
