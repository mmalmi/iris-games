#!/bin/bash
# Linux cross-build inputs:
# - Official SDL3 3.4.22 source, compiled as a static archive with runtime
#   dlopen() backends for Wayland, X11, PipeWire, PulseAudio, ALSA, D-Bus, and udev.
# - Official Wayland 1.23.1 source (for host wayland-scanner protocol generation).
# - Debian 13 (trixie) header packages for SDL3's dlopen() stubs and libdbus-1
#   shared object for Rust D-Bus/Secret Service linking.
# Every downloaded archive is verified against its pinned SHA-256 digest.
set -euo pipefail

arch="${1:?Usage: inputs.sh x86_64|aarch64 SYSROOT}"
sysroot="${2:?Usage: inputs.sh x86_64|aarch64 SYSROOT}"

SDL_VERSION="3.4.22"
SDL_URL="https://github.com/libsdl-org/SDL/releases/download/release-${SDL_VERSION}/SDL3-${SDL_VERSION}.tar.gz"
SDL_SHA256="60311d7eb782ba4db8dcf29c01c25e04071973a464a31dd96016dcdbe3ec9427"

WAYLAND_VERSION="1.23.1"
WAYLAND_URL="https://gitlab.freedesktop.org/wayland/wayland/-/releases/${WAYLAND_VERSION}/downloads/wayland-${WAYLAND_VERSION}.tar.xz"
WAYLAND_SHA256="864fb2a8399e2d0ec39d56e9d9b753c093775beadc6022ce81f441929a81e5ed"

# Bump whenever SDL3 CMake options or inputs change to invalidate cached libSDL3.a.
SDL_BUILD_STAMP="sdl3-${SDL_VERSION}-dlopen-v1-${arch}"

case "$arch" in
    x86_64)
        debarch=amd64
        dbus_lib_sha=bbcb711daff7e104b5f80f9b05475b6142674bfe65518a36a56e96a91068a3f5
        dev_pkgs=(
            "d/dbus/libdbus-1-dev_1.16.2-2_amd64.deb:83767cf52f88de6d6f370cee30e717828c6fd22cb55d1fb84b38a3e911742887"
            "w/wayland/libwayland-dev_1.23.1-3_amd64.deb:66055b7df9a6c4b15fe0b52a42a76680bb4d0f4d1083800e7cd7ba26e59e68ed"
            "libx/libxkbcommon/libxkbcommon-dev_1.7.0-2_amd64.deb:b62327152ae59bec442c0d7ae893520a3a3a2381100c83332e4a3497157ce5ec"
            "libd/libdecor-0/libdecor-0-dev_0.2.2-2_amd64.deb:f02b9409ff31d546beb5bf2f2eddbc432ed051696a632c82dc9e4ba76c9e60c4"
            "x/xorgproto/x11proto-dev_2024.1-1_all.deb:6a6764500eb8171d3cd6d793c09902974f8ea87bd20c68d9eac5f1eeaf3fc407"
            "libx/libx11/libx11-dev_1.8.12-1_amd64.deb:530de60c9c6dadd997ae7d74eca2a41b25e849373a5ad5dcdb619aa05713d6e0"
            "libx/libxext/libxext-dev_1.3.4-1+b3_amd64.deb:e6bd898976d762a6955ec465870e7f12a3b149f4c5b231b0687e293ed5726532"
            "libx/libxcursor/libxcursor-dev_1.2.3-1_amd64.deb:57f2fc575496edc9f3dd286423494499d231a8b1cdb417bb8401f6b66b584a26"
            "libx/libxi/libxi-dev_1.8.2-1_amd64.deb:be3ca6202327858845aa0a8d70374b08dae5c89250ad8997256e02b2833501d3"
            "libx/libxfixes/libxfixes-dev_6.0.0-2+b4_amd64.deb:1070e0721765992c5355a9585f6eae9e0d11437a7d2b4a2c28123e6e5b0c0b2f"
            "libx/libxrandr/libxrandr-dev_1.5.4-1+b3_amd64.deb:e408e4f8c77135725e9055d445635587225839a929d348c04b85adfa84bdefb1"
            "libx/libxrender/libxrender-dev_0.9.12-1_amd64.deb:55121741c44e03cbeb03dabb5721ded1341c987f055d7cae991de7431c9edfa6"
            "libx/libxss/libxss-dev_1.2.3-1+b3_amd64.deb:81d21bf2c9afff27392faba0d52d4b0dec7246f6146eaa05e7c461be620b21cc"
            "libx/libxcb/libxcb1-dev_1.17.0-2+b1_amd64.deb:669949f8d5dff76616630d839b9047b76af553c62c376458094bd759f8fdb903"
            "libx/libxau/libxau-dev_1.0.11-1_amd64.deb:1e29410af794a3d3790aab9fa0c1b0ec9324697502e982fce4dcdd4610ce3e8a"
            "libx/libxdmcp/libxdmcp-dev_1.1.5-1_amd64.deb:bc845297d20cf63388c6b248d9ee169a3890347cb1c29bcd9f771684bf17b528"
            "p/pipewire/libpipewire-0.3-dev_1.4.2-1_amd64.deb:6f7f4c555b6ce362ff556e7f063f92e878510564de434d56a0ded73788e83bd1"
            "p/pipewire/libspa-0.2-dev_1.4.2-1_amd64.deb:7d8d46d5a98a031373d01eb74c2a1e40152294bbcaf6fb9320f88648cfde44bd"
            "p/pulseaudio/libpulse-dev_17.0+dfsg1-2+b1_amd64.deb:bcbd91aae55d1794f8fe8b1e766ec810173a6415b2165642bf756858e20ab7c4"
            "a/alsa-lib/libasound2-dev_1.2.14-1+deb13u1_amd64.deb:dfa8e8a133ef8704093d03464d86a3e86d26232baf1e3827aa030cb68c437e1c"
            "s/systemd/libudev-dev_257.13-1~deb13u1_amd64.deb:73c3ed98a435ec420b327ef267d89ece81bf23c2c19391265bb4f261cbf5d558"
            "libg/libglvnd/libegl-dev_1.7.0-1+b2_amd64.deb:97fcfff08a5de0a510066d55260a30fbd3ccbd87da6c2f317e6efe17566b9f5a"
            "libg/libglvnd/libglvnd-dev_1.7.0-1+b2_amd64.deb:3076d220a658adc9f4a505bac97d1ca7a896957c2ea641e058a85a2b384a4367"
        )
        ;;
    aarch64)
        debarch=arm64
        dbus_lib_sha=ca6bb5f2047ad58d274cb7d14216035a07d8e5aae6f6a0122c4f6293c9c39515
        dev_pkgs=(
            "d/dbus/libdbus-1-dev_1.16.2-2_arm64.deb:305788b468ae2daba9074e59906a26df34d3f6f347d3191f13043f5a9224f90b"
            "w/wayland/libwayland-dev_1.23.1-3_arm64.deb:0f93e9f114479730d172c244289b983959159d22c1eeb954bead49a4e6072af2"
            "libx/libxkbcommon/libxkbcommon-dev_1.7.0-2_arm64.deb:12bb0dda37d0314d0a1f3f3ba88a0efbdd5a1ac1cb78c9feb42fce04aa7b7dec"
            "libd/libdecor-0/libdecor-0-dev_0.2.2-2_arm64.deb:b01155fd7a2367a594e734d8419ad11eacc7f984c30cb6df6ddc81ba3bc00f42"
            "x/xorgproto/x11proto-dev_2024.1-1_all.deb:6a6764500eb8171d3cd6d793c09902974f8ea87bd20c68d9eac5f1eeaf3fc407"
            "libx/libx11/libx11-dev_1.8.12-1_arm64.deb:147ce590c806ed92d26fa8eaf74f2021043afcb2a828bfc72c4bca2d15df4131"
            "libx/libxext/libxext-dev_1.3.4-1+b3_arm64.deb:8e4334abc63d18cb9074aa4571c8fa4aa43fced729fa9c2137179864bb4dd0f9"
            "libx/libxcursor/libxcursor-dev_1.2.3-1_arm64.deb:8af61c44c13a06818187c8bcf25b7e99b554413878a9a025629d0792dc4569e7"
            "libx/libxi/libxi-dev_1.8.2-1_arm64.deb:1dc1fa7078d6bf8874c64d33a4f568e2acd413e0eb2a15d54b3d134675f6619e"
            "libx/libxfixes/libxfixes-dev_6.0.0-2+b4_arm64.deb:e74bfebdf2fda7e2d4ce82ea5e9f9affa0b32e3dff92432ab246d8424fe93371"
            "libx/libxrandr/libxrandr-dev_1.5.4-1+b3_arm64.deb:d664c2210c38fd821cd4115e66411db6e02e0e42e684c04b274025f3a7150c54"
            "libx/libxrender/libxrender-dev_0.9.12-1_arm64.deb:dc1434f847bb727248d6ef219acd814c0b3fe0f846bf7db08320c18e34d09adb"
            "libx/libxss/libxss-dev_1.2.3-1+b3_arm64.deb:8d31f61ffd55afd5f373bcedd1a495a595c040ac643f8b14a1b30ded1c01a868"
            "libx/libxcb/libxcb1-dev_1.17.0-2+b1_arm64.deb:0a9a765046310884153ccf124c9dde25766274d6ce3edb1cb908a156d9613488"
            "libx/libxau/libxau-dev_1.0.11-1_arm64.deb:23888468fec6be4391ea25e2029dfa977582e3923c3d7c9e4296ca622a78995e"
            "libx/libxdmcp/libxdmcp-dev_1.1.5-1_arm64.deb:77962fd08ba0f4aca39060b9e19a4cfb726f678a45c9ba6cf33079a006bcad1e"
            "p/pipewire/libpipewire-0.3-dev_1.4.2-1_arm64.deb:0cc2a8e1c2234bdd59581c842b405d1471178c59a1d3cf88b211713729ecd35f"
            "p/pipewire/libspa-0.2-dev_1.4.2-1_arm64.deb:0e6f052b893af6e8855b6f8024abd14a07b4d39a005ac1f9aa286d705cfbfa8d"
            "p/pulseaudio/libpulse-dev_17.0+dfsg1-2+b1_arm64.deb:6c6f69b2e021e82fb51bf8000d1ac8799a2511e81f39a93d8f6b43fb90ec4d0f"
            "a/alsa-lib/libasound2-dev_1.2.14-1+deb13u1_arm64.deb:fd28b8f24feac0a6f1d3e3181ea097741d3f291f95c193bffa179a28dca3b612"
            "s/systemd/libudev-dev_257.13-1~deb13u1_arm64.deb:4f63c79e9eec01eadf4a450d8ef12e327b82cf49f5106abc9ac39a3353f04314"
            "libg/libglvnd/libegl-dev_1.7.0-1+b2_arm64.deb:888639a18354093c289ed1de95e75f927fb6979a3433b733eb2e9d9a8347b02e"
            "libg/libglvnd/libglvnd-dev_1.7.0-1+b2_arm64.deb:2a86f8f94190d85107ff4675c2c3fd3d75dea06b80c2ec112d780a18be583119"
        )
        ;;
    *) echo 'Expected x86_64 or aarch64' >&2; exit 1 ;;
esac

mkdir -p "$sysroot"
sysroot="$(cd "$sysroot" && pwd)"
cache="$(dirname "$sysroot")/cache"
hostdir="$(dirname "$sysroot")/host"
mkdir -p "$cache" "$hostdir"

verify_sha256() {
    local digest="$1" file="$2"
    if command -v shasum >/dev/null 2>&1; then
        printf '%s  %s\n' "$digest" "$file" | shasum -a 256 -c - >/dev/null
    else
        printf '%s  %s\n' "$digest" "$file" | sha256sum -c - >/dev/null
    fi
}

fetch_pinned() {
    local url="$1" digest="$2" dest="$3"
    if ! test -f "$dest"; then
        local tmp="${dest}.tmp.$$"
        curl --silent --show-error --fail --location --proto '=https' --retry 2 -o "$tmp" "$url"
        mv "$tmp" "$dest"
    fi
    verify_sha256 "$digest" "$dest"
}

# Remove any legacy dynamic SDL3 link stub so the linker always binds libSDL3.a.
rm -f "$sysroot/libSDL3.so"

# 1. D-Bus shared link stub for Rust dbus / Secret Service crates.
dbus_deb="$cache/libdbus-1-3_1.16.2-2_${debarch}.deb"
fetch_pinned "https://deb.debian.org/debian/pool/main/d/dbus/libdbus-1-3_1.16.2-2_${debarch}.deb" "$dbus_lib_sha" "$dbus_deb"
ar -p "$dbus_deb" data.tar.xz | tar -xJOf - "./usr/lib/${arch}-linux-gnu/libdbus-1.so.3.38.3" > "$sysroot/libdbus-1.so"
test -s "$sysroot/libdbus-1.so"
cat > "$sysroot/dbus-1.pc" <<PC
Name: dbus-1
Description: Iris Games Linux cross-link input
Version: 1.16.2
Libs: -L"$sysroot" -ldbus-1
PC

# 2. Static SDL3 3.4.22 archive with dlopen() backends (cached per stamp).
if test -s "$sysroot/libSDL3.a" && test -s "$sysroot/SDL-LICENSE.txt" && test "$(cat "$sysroot/sdl3.stamp" 2>/dev/null || true)" = "$SDL_BUILD_STAMP"; then
    cat > "$sysroot/sdl3.pc" <<PC
Name: sdl3
Description: Iris Games Linux static SDL3
Version: ${SDL_VERSION}
Libs: -L"$sysroot" -lSDL3 -lm
PC
    exit 0
fi

# 2a. Host wayland-scanner (built from pinned Wayland source for cross-builds).
wayland_scanner="$hostdir/wayland-scanner-${WAYLAND_VERSION}"
if ! test -x "$wayland_scanner"; then
    wayland_tar="$cache/wayland-${WAYLAND_VERSION}.tar.xz"
    fetch_pinned "$WAYLAND_URL" "$WAYLAND_SHA256" "$wayland_tar"
    wl_src="$hostdir/wayland-${WAYLAND_VERSION}"
    rm -rf "$wl_src"
    mkdir -p "$wl_src"
    tar -xJf "$wayland_tar" -C "$hostdir" \
        "wayland-${WAYLAND_VERSION}/src/scanner.c" \
        "wayland-${WAYLAND_VERSION}/src/wayland-util.c" \
        "wayland-${WAYLAND_VERSION}/src/wayland-util.h" \
        "wayland-${WAYLAND_VERSION}/src/wayland-private.h" \
        "wayland-${WAYLAND_VERSION}/protocol/wayland.dtd"
    cat > "$wl_src/src/wayland-version.h" <<EOF
#define WAYLAND_VERSION "${WAYLAND_VERSION}"
#define WAYLAND_VERSION_MAJOR 1
#define WAYLAND_VERSION_MINOR 23
#define WAYLAND_VERSION_MICRO 1
EOF
    if cc -O2 -I"$wl_src/src" -I"$wl_src/protocol" \
        -DWAYLAND_VERSION="\"${WAYLAND_VERSION}\"" -DHAVE_STRNDUP=1 \
        "$wl_src/src/scanner.c" "$wl_src/src/wayland-util.c" -lexpat \
        -o "$wayland_scanner.tmp" 2>/dev/null; then
        mv "$wayland_scanner.tmp" "$wayland_scanner"
    elif command -v wayland-scanner >/dev/null 2>&1; then
        rm -f "$wayland_scanner.tmp"
        wayland_scanner="$(command -v wayland-scanner)"
    else
        echo "Failed to build wayland-scanner (install libexpat headers or wayland-scanner)" >&2
        exit 1
    fi
fi

# 2b. Extract pinned Debian 13 header packages into an isolated SDL3 sysroot.
sdl_sysroot="$sysroot/sdl-sysroot"
rm -rf "$sdl_sysroot"
mkdir -p "$sdl_sysroot/usr/lib/${arch}-linux-gnu"

for entry in "${dev_pkgs[@]}"; do
    rel="${entry%%:*}"
    sha="${entry##*:}"
    pkg="$cache/${rel##*/}"
    fetch_pinned "https://deb.debian.org/debian/pool/main/$rel" "$sha" "$pkg"
    member="$(ar t "$pkg" | grep '^data\.tar\.' | head -n 1)"
    case "$member" in
        *.xz)  tar_comp=(-J) ;;
        *.gz)  tar_comp=(-z) ;;
        *.zst) tar_comp=(--zstd) ;;
        *)     tar_comp=() ;;
    esac
    ar -p "$pkg" "$member" | tar -x "${tar_comp[@]}" -C "$sdl_sysroot" --no-same-owner --no-same-permissions \
        --include='./usr/include*' \
        --include='./usr/lib/*/pkgconfig*' \
        --include='./usr/lib/*/dbus-1.0/include*' \
        --include='./usr/share/pkgconfig*' 2>/dev/null || \
    ar -p "$pkg" "$member" | tar -x "${tar_comp[@]}" -C "$sdl_sysroot" --no-same-owner --no-same-permissions \
        --wildcards './usr/include*' './usr/lib/*/pkgconfig*' './usr/lib/*/dbus-1.0/include*' './usr/share/pkgconfig*' 2>/dev/null || \
    ar -p "$pkg" "$member" | tar -x "${tar_comp[@]}" -C "$sdl_sysroot" --no-same-owner --no-same-permissions
done

# Drop any extracted Debian .a/.so files and install SONAME-only placeholders so
# SDL3's FindLibraryAndSONAME embeds exact runtime dlopen() SONAMEs without ever
# linking against Debian shared objects.
find "$sdl_sysroot/usr/lib" -maxdepth 2 \( -name '*.a' -o -name '*.so*' -o -name '*.la' \) -delete 2>/dev/null || true
# Strip Requires.private from sysroot .pc files: SDL3 only reads C headers and
# loads these libraries at runtime via dlopen(), never linking transitive private deps.
for pc in "$sdl_sysroot"/usr/lib/"${arch}"-linux-gnu/pkgconfig/*.pc "$sdl_sysroot"/usr/share/pkgconfig/*.pc; do
    if test -f "$pc"; then
        grep -v '^Requires\.private:' "$pc" > "$pc.tmp"
        mv "$pc.tmp" "$pc"
    fi
done
libstubdir="$sdl_sysroot/usr/lib/${arch}-linux-gnu"
make_soname_stub() {
    local base="$1" soname="$2"
    : > "$libstubdir/$soname"
    ln -sf "$soname" "$libstubdir/$base"
}
make_soname_stub libwayland-client.so libwayland-client.so.0
make_soname_stub libwayland-egl.so libwayland-egl.so.1
make_soname_stub libwayland-cursor.so libwayland-cursor.so.0
make_soname_stub libxkbcommon.so libxkbcommon.so.0
make_soname_stub libdecor-0.so libdecor-0.so.0
make_soname_stub libX11.so libX11.so.6
make_soname_stub libXext.so libXext.so.6
make_soname_stub libXcursor.so libXcursor.so.1
make_soname_stub libXi.so libXi.so.6
make_soname_stub libXfixes.so libXfixes.so.3
make_soname_stub libXrandr.so libXrandr.so.2
make_soname_stub libXrender.so libXrender.so.1
make_soname_stub libXss.so libXss.so.1
make_soname_stub libpipewire-0.3.so libpipewire-0.3.so.0
make_soname_stub libpulse.so libpulse.so.0
make_soname_stub libasound.so libasound.so.2
make_soname_stub libudev.so libudev.so.1

# 2c. Extract and cross-compile static SDL3 3.4.22 with zig cc.
sdl_tar="$cache/SDL3-${SDL_VERSION}.tar.gz"
fetch_pinned "$SDL_URL" "$SDL_SHA256" "$sdl_tar"
sdl_src="$cache/SDL3-${SDL_VERSION}"
if ! test -f "$sdl_src/CMakeLists.txt"; then
    rm -rf "$sdl_src"
    tar -xzf "$sdl_tar" -C "$cache"
fi

sdl_build="$sysroot/sdl-build"
rm -rf "$sdl_build"
mkdir -p "$sdl_build"

cat > "$sdl_build/zig-cc.sh" <<EOF
#!/bin/sh
exec zig cc -target ${arch}-linux-gnu.2.38 "\$@"
EOF
cat > "$sdl_build/zig-ar.sh" <<EOF
#!/bin/sh
exec zig ar "\$@"
EOF
cat > "$sdl_build/zig-ranlib.sh" <<EOF
#!/bin/sh
exec zig ranlib "\$@"
EOF
chmod +x "$sdl_build/zig-cc.sh" "$sdl_build/zig-ar.sh" "$sdl_build/zig-ranlib.sh"

sdl_cflags="-Os -fPIC -ffunction-sections -fdata-sections -fno-asynchronous-unwind-tables -fno-unwind-tables -isystem ${sdl_sysroot}/usr/include -ffile-prefix-map=${cache}=/src -ffile-prefix-map=${sysroot}=/sysroot -ffile-prefix-map=${HOME}=/home/build"

cmake_gen=()
if command -v ninja >/dev/null 2>&1; then
    cmake_gen=(-G Ninja)
fi

(
    export PKG_CONFIG_SYSROOT_DIR="$sdl_sysroot"
    export PKG_CONFIG_LIBDIR="$sdl_sysroot/usr/lib/${arch}-linux-gnu/pkgconfig:$sdl_sysroot/usr/share/pkgconfig"
    export PKG_CONFIG_PATH="$PKG_CONFIG_LIBDIR"
    export CFLAGS="$sdl_cflags"
    cmake "${cmake_gen[@]}" -S "$sdl_src" -B "$sdl_build/out" \
        -DCMAKE_SYSTEM_NAME=Linux \
        -DCMAKE_SYSTEM_PROCESSOR="$arch" \
        -DCMAKE_BUILD_TYPE=Release \
        -DCMAKE_C_COMPILER="$sdl_build/zig-cc.sh" \
        -DCMAKE_AR="$sdl_build/zig-ar.sh" \
        -DCMAKE_RANLIB="$sdl_build/zig-ranlib.sh" \
        -DCMAKE_C_FLAGS="$sdl_cflags" \
        -DCMAKE_C_FLAGS_RELEASE="-Os -DNDEBUG" \
        -DCMAKE_FIND_ROOT_PATH="$sdl_sysroot" \
        -DCMAKE_FIND_ROOT_PATH_MODE_PROGRAM=NEVER \
        -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=ONLY \
        -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=ONLY \
        -DCMAKE_FIND_ROOT_PATH_MODE_PACKAGE=ONLY \
        -DCMAKE_PREFIX_PATH="$sdl_sysroot/usr" \
        -DCMAKE_LIBRARY_PATH="$libstubdir" \
        -DCMAKE_INCLUDE_PATH="$sdl_sysroot/usr/include" \
        -DWAYLAND_SCANNER="$wayland_scanner" \
        -DBUILD_SHARED_LIBS=OFF \
        -DSDL_SHARED=OFF \
        -DSDL_STATIC=ON \
        -DSDL_WAYLAND=ON \
        -DSDL_WAYLAND_SHARED=ON \
        -DSDL_WAYLAND_LIBDECOR=ON \
        -DSDL_WAYLAND_LIBDECOR_SHARED=ON \
        -DSDL_X11=ON \
        -DSDL_X11_SHARED=ON \
        -DSDL_X11_XTEST=OFF \
        -DSDL_VULKAN=ON \
        -DSDL_OPENGL=ON \
        -DSDL_OPENGLES=ON \
        -DSDL_PIPEWIRE=ON \
        -DSDL_PIPEWIRE_SHARED=ON \
        -DSDL_PULSEAUDIO=ON \
        -DSDL_PULSEAUDIO_SHARED=ON \
        -DSDL_ALSA=ON \
        -DSDL_ALSA_SHARED=ON \
        -DSDL_DBUS=ON \
        -DSDL_LIBUDEV=ON \
        -DSDL_HIDAPI=ON \
        -DSDL_HIDAPI_LIBUSB=OFF \
        -DSDL_JOYSTICK=ON \
        -DSDL_IBUS=OFF \
        -DSDL_JACK=OFF \
        -DSDL_SNDIO=OFF \
        -DSDL_OSS=OFF \
        -DSDL_DISKAUDIO=OFF \
        -DSDL_KMSDRM=OFF \
        -DSDL_OFFSCREEN=OFF \
        -DSDL_CAMERA=OFF \
        -DSDL_SENSOR=OFF \
        -DSDL_RENDER=OFF \
        -DSDL_GPU=OFF \
        -DSDL_DIALOG=OFF \
        -DSDL_TRAY=OFF \
        -DSDL_HAPTIC=OFF \
        -DSDL_TEST_LIBRARY=OFF \
        -DSDL_TESTS=OFF \
        -DSDL_EXAMPLES=OFF \
        -DSDL_INSTALL=OFF \
        -DSDL_CCACHE=OFF \
        -DSDL_RPATH=OFF

    # Verify all required Linux display, audio, and desktop dlopen() backends are active.
    cfg="$sdl_build/out/include-config-release/build_config/SDL_build_config.h"
    for sym in \
        '#define SDL_VIDEO_DRIVER_WAYLAND 1' \
        '#define SDL_VIDEO_DRIVER_WAYLAND_DYNAMIC "libwayland-client.so.0"' \
        '#define SDL_VIDEO_DRIVER_WAYLAND_DYNAMIC_EGL "libwayland-egl.so.1"' \
        '#define SDL_VIDEO_DRIVER_WAYLAND_DYNAMIC_CURSOR "libwayland-cursor.so.0"' \
        '#define SDL_VIDEO_DRIVER_WAYLAND_DYNAMIC_XKBCOMMON "libxkbcommon.so.0"' \
        '#define SDL_VIDEO_DRIVER_WAYLAND_DYNAMIC_LIBDECOR "libdecor-0.so.0"' \
        '#define SDL_VIDEO_DRIVER_X11 1' \
        '#define SDL_VIDEO_DRIVER_X11_DYNAMIC "libX11.so.6"' \
        '#define SDL_AUDIO_DRIVER_PIPEWIRE 1' \
        '#define SDL_AUDIO_DRIVER_PIPEWIRE_DYNAMIC "libpipewire-0.3.so.0"' \
        '#define SDL_AUDIO_DRIVER_PULSEAUDIO 1' \
        '#define SDL_AUDIO_DRIVER_PULSEAUDIO_DYNAMIC "libpulse.so.0"' \
        '#define SDL_AUDIO_DRIVER_ALSA 1' \
        '#define SDL_AUDIO_DRIVER_ALSA_DYNAMIC "libasound.so.2"' \
        '#define SDL_AUDIO_DRIVER_DUMMY 1' \
        '#define SDL_VIDEO_VULKAN 1' \
        '#define HAVE_DBUS_DBUS_H 1' \
        '#define HAVE_LIBUDEV_H 1' \
        '#define SDL_UDEV_DYNAMIC "libudev.so.1"'
    do
        if ! grep -Fq "$sym" "$cfg"; then
            echo "Missing expected SDL3 build config: $sym" >&2
            exit 1
        fi
    done

    cmake --build "$sdl_build/out" --target SDL3-static -j "${CARGO_BUILD_JOBS:-3}"
)

cp "$sdl_build/out/libSDL3.a" "$sysroot/libSDL3.a"
cp "$sdl_src/LICENSE.txt" "$sysroot/SDL-LICENSE.txt"
printf '%s\n' "$SDL_BUILD_STAMP" > "$sysroot/sdl3.stamp"

cat > "$sysroot/sdl3.pc" <<PC
Name: sdl3
Description: Iris Games Linux static SDL3
Version: ${SDL_VERSION}
Libs: -L"$sysroot" -lSDL3 -lm
PC
