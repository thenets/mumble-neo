#!/usr/bin/env bash
# Build DeepFilterNet 3's libDF to WebAssembly in a Rust image and write
# web/vendor/deepfilter/: df.js and df_bg.wasm (wasm-bindgen, --target web)
# and the model, DeepFilterNet3_onnx.tar.gz, which the page loads beside it.
# The model is saved as .tar.gz.bin: servers that see .gz (Vite's among them)
# send it as Content-Encoding: gzip, and the browser hands over the bare tar.
# The output is committed; run this only to change the version or flags.
# Needs docker and network access. The API is scripts/deepfilter-wasm.rs,
# copied over libDF's own src/wasm.rs.
#
# It also writes CRATES-LICENSES.txt, the licences of the Rust crates compiled
# into df_bg.wasm (scripts/deepfilter-crates.mjs over the same build's cargo
# metadata), which `make notices` includes. --licences-only writes just that
# file, without rebuilding the WebAssembly.
set -euo pipefail

licences_only=0
[ "${1:-}" = --licences-only ] && licences_only=1

# DeepFilterNet main as of 2024-10-17: the first commit with libDF's wasm feature.
COMMIT=d375b2d8309e0935d165700c91da9de862a99c31
RUST_IMAGE=rust:1.85-bookworm
WASM_PACK=0.13.1

root=$(cd "$(dirname "$0")/.." && pwd)
out=$root/web/vendor/deepfilter
. "$root/scripts/lib/safe-rm.sh"
work=$(safe_mktemp_dir)
trap 'safe_rm_tmp "$work"' EXIT

git -C "$work" init -q DeepFilterNet
git -C "$work/DeepFilterNet" fetch -q --depth 1 https://github.com/Rikorose/DeepFilterNet.git "$COMMIT"
git -C "$work/DeepFilterNet" checkout -q FETCH_HEAD
cp "$root/scripts/deepfilter-wasm.rs" "$work/DeepFilterNet/libDF/src/wasm.rs"
# The model is loaded at run time, not compiled in.
# (perl rather than sed -i, whose syntax differs between GNU and macOS.)
perl -pi -e 's/^  "default-model",$//' "$work/DeepFilterNet/libDF/Cargo.toml"

mkdir -p "$out"
# The crates libDF builds with on wasm32 with the wasm feature: cargo tree
# resolves features as the build below does (cargo metadata unifies them
# across the whole workspace, which pulls in crates wasm32 never builds), and
# cargo metadata says where each crate's source is, for its licence files.
# Upstream's Cargo.lock at COMMIT is not complete, so (like wasm-pack below)
# neither can pass --locked: cargo adds what the lockfile is missing.
mkdir -p "$work/cargo"
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -e CARGO_HOME=/cargo \
  -v "$work/cargo:/cargo" -v "$work/DeepFilterNet:/src" -w /src "$RUST_IMAGE" bash -euo pipefail -c "
    cd libDF
    cargo metadata --format-version 1 --filter-platform wasm32-unknown-unknown --features wasm >/src/.neo-metadata.json
    cargo tree --target wasm32-unknown-unknown --features wasm -e normal --prefix none -f '{p}' >/src/.neo-tree.txt
  "
node "$root/scripts/deepfilter-crates.mjs" "$work/DeepFilterNet/.neo-metadata.json" "$work/DeepFilterNet/.neo-tree.txt" \
  "/cargo=$work/cargo" "/src=$work/DeepFilterNet" >"$out/CRATES-LICENSES.txt"
if [ "$licences_only" = 1 ]; then
  ls -l "$out/CRATES-LICENSES.txt"
  exit 0
fi

docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -e CARGO_HOME=/tmp/cargo \
  -e RUSTFLAGS='-C target-feature=+simd128,+bulk-memory,+nontrapping-fptoint' \
  -v "$work/DeepFilterNet:/src" -w /src "$RUST_IMAGE" bash -euo pipefail -c "
    cp -r /usr/local/cargo /tmp/cargo
    rustup target add wasm32-unknown-unknown
    curl -sSLf https://github.com/rustwasm/wasm-pack/releases/download/v$WASM_PACK/wasm-pack-v$WASM_PACK-x86_64-unknown-linux-musl.tar.gz \
      | tar -xz -C /tmp --strip-components=1
    /tmp/wasm-pack build --release --target web --out-name df --no-typescript --no-pack libDF --features wasm
  "

cp "$work/DeepFilterNet/libDF/pkg/df.js" "$work/DeepFilterNet/libDF/pkg/df_bg.wasm" "$out/"
cp "$work/DeepFilterNet/models/DeepFilterNet3_onnx.tar.gz" "$out/DeepFilterNet3_onnx.tar.gz.bin"
cp "$work/DeepFilterNet/LICENSE-MIT" "$work/DeepFilterNet/LICENSE-APACHE" "$out/"
ls -l "$out"
