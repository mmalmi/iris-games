# Source from the native directory.
export MACOSX_DEPLOYMENT_TARGET=14.0
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
export CARGO_ENCODED_RUSTFLAGS="-Cforce-unwind-tables=no"$'\x1f'"--remap-path-prefix=$HOME=/home/build"$'\x1f'"--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"$'\x1f'"--remap-path-prefix=$PWD=/iris-games/native"
export CFLAGS="-ffile-prefix-map=$HOME=/home/build -ffile-prefix-map=$PWD=/iris-games/native"
export CXXFLAGS="$CFLAGS"
