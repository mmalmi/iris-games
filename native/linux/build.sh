#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
arch=${1:?Usage: linux/build.sh x86_64 or aarch64}
target=$arch-unknown-linux-gnu

# Optional remote offload: when IRIS_LINUX_SSH_HOST or IRIS_LINUX_SSH_HOSTS is set
# (and not "local"), pick the quietest reachable host with the pinned Linux toolchain,
# run this exact script remotely, and copy native/target/linux-<arch> back.
remote_candidates="${IRIS_LINUX_SSH_HOST:-${IRIS_LINUX_SSH_HOSTS:-}}"
if [ -z "${IRIS_LINUX_REMOTE_ACTIVE:-}" ] && [ -n "$remote_candidates" ] && [ "$remote_candidates" != "local" ]; then
    best_host=""
    best_score=999999
    best_cpus=3
    for h in $remote_candidates; do
        probe=$(ssh -o BatchMode=yes -o ConnectTimeout=4 "$h" 'bash -c '\''
            export PATH="$HOME/.cargo/bin:/snap/bin:$PATH"
            export RUSTUP_TOOLCHAIN=1.99.0
            test "$(rustc -V 2>/dev/null | cut -d" " -f2)" = "1.99.0" || exit 1
            test "$(cargo-zigbuild --version 2>/dev/null)" = "cargo-zigbuild 0.24.1" || exit 1
            test "$(zig version 2>/dev/null)" = "0.17.1" || exit 1
            cpus=$(nproc 2>/dev/null || echo 1)
            load=$(awk "{printf \"%d\", (\$1 * 100) / $cpus}" /proc/loadavg 2>/dev/null || echo 100)
            echo "$load $cpus"
        '\''' 2>/dev/null || true)
        if [ -n "$probe" ]; then
            score=${probe%% *}
            cpus=${probe##* }
            if [ "$score" -lt "$best_score" ]; then
                best_score="$score"
                best_host="$h"
                best_cpus="$cpus"
            fi
        fi
    done
    if [ -n "$best_host" ]; then
        echo "Offloading Linux $arch build to $best_host (load=${best_score}%, cpus=${best_cpus})" >&2
        repo_root="$(cd .. && pwd)"
        remote_dir=".cache/iris-games-linux-build"
        rsync -az --delete \
            --exclude '/.git/' \
            --exclude '/node_modules/' \
            --exclude '/dist/' \
            --exclude '/.work/' \
            --exclude '/native/target/' \
            "$repo_root/" "$best_host:$remote_dir/"
        ssh -o BatchMode=yes "$best_host" "bash -se" <<EOF
set -euo pipefail
export PATH="\$HOME/.cargo/bin:/snap/bin:\$PATH"
export RUSTUP_TOOLCHAIN=1.99.0
export IRIS_LINUX_REMOTE_ACTIVE=1
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-$best_cpus}"
cd "\$HOME/$remote_dir"
bash native/linux/build.sh "$arch"
EOF
        dir="$PWD/target/linux-$arch"
        rm -rf "$dir"
        mkdir -p "$dir"
        scp -q -o BatchMode=yes "$best_host:$remote_dir/native/target/linux-$arch/*" "$dir/"
        chmod 755 "$dir/iris-games-desktop"
        chmod 644 "$dir/THIRD_PARTY.txt"
        exit 0
    fi
fi

test "$(rustc -V | cut -d' ' -f2)" = "1.99.0"
test "$(cargo-zigbuild --version)" = "cargo-zigbuild 0.24.1"
test "$(zig version)" = "0.17.1"
export CARGO_TARGET_DIR="$PWD/../.work/linux-target"
sysroot="$CARGO_TARGET_DIR/link/$arch"
bash linux/inputs.sh "$arch" "$sysroot"
lds="$sysroot/strip-eh.lds"
printf 'SECTIONS { /DISCARD/ : { *(.eh_frame) *(.eh_frame_hdr) *(.comment) } } INSERT AFTER .text;\n' > "$lds"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-3}"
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
