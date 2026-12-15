#!/bin/bash
# Verify a packaged Linux Iris Games binary for portability and smoke-run it on Linux.
set -euo pipefail

mode="all"
if [[ "${1:-}" == "--check-binary" ]]; then
    mode="binary"
    shift
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
default_dir="$root/target/linux-$(uname -m)"
if [[ -d "${1:-}" ]]; then
    dir="$(cd "$1" && pwd)"
    bin="$dir/iris-games-desktop"
elif [[ -f "${1:-}" ]]; then
    bin="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
    dir="$(dirname "$bin")"
else
    dir="$default_dir"
    bin="$dir/iris-games-desktop"
fi

test -x "$bin" || { echo "Missing executable: $bin" >&2; exit 1; }
if [[ -f "$dir/THIRD_PARTY.txt" ]]; then
    grep -Fq "SDL3" "$dir/THIRD_PARTY.txt" || { echo "THIRD_PARTY.txt is missing SDL3 notice" >&2; exit 1; }
fi

# Check ELF DT_NEEDED entries so distro-specific libraries (like libSDL3.so.0)
# never silently slip back into release binaries.
if command -v readelf >/dev/null 2>&1; then
    needed="$(readelf -d "$bin" | awk '/\(NEEDED\)/ { gsub(/^\[|\]$/, "", $NF); print $NF }')"
elif command -v objdump >/dev/null 2>&1; then
    needed="$(objdump -p "$bin" | awk '$1 == "NEEDED" { print $2 }')"
elif [[ "$mode" == "binary" ]]; then
    echo "Need readelf or objdump to verify ELF dynamic dependencies" >&2
    exit 1
else
    needed=""
fi

if [[ -n "$needed" ]]; then
    for lib in $needed; do
        case "$lib" in
            libc.so.6|libm.so.6|libdbus-1.so.3|libgcc_s.so.1|libpthread.so.0|libdl.so.2|librt.so.1|ld-linux-*.so.*)
                ;;
            *)
                echo "Disallowed DT_NEEDED library in $bin: $lib" >&2
                exit 1
                ;;
        esac
    done
    echo "PASS binary portability ($bin: $(echo "$needed" | tr '\n' ' ' | sed 's/ $//'))"
else
    echo "SKIP DT_NEEDED check (no readelf or objdump); continuing to runtime smoke"
fi

# Ensure both Wayland and X11 dlopen backends are compiled into static SDL3.
for sym in libwayland-client.so.0 libX11.so.6 libpipewire-0.3.so.0 libpulse.so.0 libasound.so.2; do
    if ! LC_ALL=C grep -Fqa "$sym" "$bin"; then
        echo "Missing embedded SDL3 dlopen backend string: $sym" >&2
        exit 1
    fi
done

if [[ "$mode" == "binary" ]] || [[ "$(uname -s)" != "Linux" ]]; then
    exit 0
fi

# Verify all dynamic dependencies resolve on this Linux host.
if ldd "$bin" | grep -q "not found"; then
    ldd "$bin" >&2
    echo "Unresolved shared libraries for $bin" >&2
    exit 1
fi

run_expect() {
    local expected="$1"
    shift
    local rc=0
    "$@" || rc=$?
    if [[ "$rc" -ne "$expected" ]]; then
        echo "Expected exit $expected, got $rc for: $*" >&2
        exit 1
    fi
}

# Invalid scheme/URL arguments must fail immediately without launching.
run_expect 1 "$bin" --url file:///invalid
run_expect 1 "$bin" iris-games://open/../../games
echo "PASS invalid URL rejection"

# X11 smoke test (with xvfb-run when no X11 display is active).
if [[ -n "${DISPLAY:-}" ]]; then
    SDL_VIDEO_DRIVER=x11 SDL_AUDIO_DRIVER=dummy "$bin" --smoke
    echo "PASS x11 smoke"
elif command -v xvfb-run >/dev/null 2>&1; then
    SDL_VIDEO_DRIVER=x11 SDL_AUDIO_DRIVER=dummy xvfb-run -a "$bin" --smoke
    echo "PASS x11 smoke (xvfb-run)"
else
    echo "SKIP x11 smoke (no DISPLAY and no xvfb-run)"
fi

# Wayland smoke test when a Wayland compositor is available (active session or headless weston).
if [[ -n "${WAYLAND_DISPLAY:-}" ]]; then
    SDL_VIDEO_DRIVER=wayland SDL_AUDIO_DRIVER=dummy "$bin" --smoke
    echo "PASS wayland smoke"
elif command -v weston >/dev/null 2>&1; then
    wl_dir="$(mktemp -d)"
    trap 'kill "${weston_pid:-0}" 2>/dev/null || true; rm -rf "$wl_dir"' EXIT
    chmod 700 "$wl_dir"
    XDG_RUNTIME_DIR="$wl_dir" weston --backend=headless --socket=iris-smoke --width=1280 --height=800 >/dev/null 2>&1 &
    weston_pid=$!
    for _ in $(seq 1 40); do
        [[ -S "$wl_dir/iris-smoke" ]] && break
        sleep 0.1
    done
    if [[ -S "$wl_dir/iris-smoke" ]]; then
        XDG_RUNTIME_DIR="$wl_dir" WAYLAND_DISPLAY=iris-smoke SDL_VIDEO_DRIVER=wayland SDL_AUDIO_DRIVER=dummy "$bin" --smoke
        echo "PASS wayland smoke (headless weston)"
    else
        echo "SKIP wayland smoke (headless weston did not create socket)"
    fi
else
    echo "SKIP wayland smoke (no WAYLAND_DISPLAY and no weston)"
fi
