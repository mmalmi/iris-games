# Source from the native directory. Keep target files separate from other platforms.
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/28.2.13676358"
export ANDROID_NDK_ROOT="$ANDROID_NDK_HOME"
export NDK_HOME="$ANDROID_NDK_HOME"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/../.work/and-target}"
export CARGO_BUILD_JOBS=3
export CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS="-Cforce-unwind-tables=no --remap-path-prefix=$HOME=/home/build --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$PWD=/iris-games/native"
export CFLAGS_aarch64_linux_android="-ffile-prefix-map=$HOME=/home/build -ffile-prefix-map=$PWD=/iris-games/native"
export CXXFLAGS_aarch64_linux_android="$CFLAGS_aarch64_linux_android"
if [ -z "${JAVA_HOME:-}" ] && [ -d /opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home ]; then
  export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
fi
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/build-tools/36.0.0:$PATH"
