#!/usr/bin/env bash
# Build DeepFilterNet 3's libDF to WebAssembly in a Rust image and write
# web/vendor/deepfilter/: df.js and df_bg.wasm (wasm-bindgen, --target web)
# and the model, DeepFilterNet3_onnx.tar.gz, which the page loads beside it.
# The model is saved as .tar.gz.bin: servers that see .gz (Vite's among them)
# send it as Content-Encoding: gzip, and the browser hands over the bare tar.
# The output is committed; run this only to change the version or flags.
# Needs docker and network access. The API is scripts/deepfilter-wasm.rs,
# copied over libDF's own src/wasm.rs.
set -euo pipefail

# DeepFilterNet main as of 2024-10-17: the first commit with libDF's wasm feature.
COMMIT=d375b2d8309e0935d165700c91da9de862a99c31
RUST_IMAGE=rust:1.85-bookworm
WASM_PACK=0.13.1

root=$(cd "$(dirname "$0")/.." && pwd)
out=$root/web/vendor/deepfilter
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

git -C "$work" init -q DeepFilterNet
git -C "$work/DeepFilterNet" fetch -q --depth 1 https://github.com/Rikorose/DeepFilterNet.git "$COMMIT"
git -C "$work/DeepFilterNet" checkout -q FETCH_HEAD
cp "$root/scripts/deepfilter-wasm.rs" "$work/DeepFilterNet/libDF/src/wasm.rs"
# The model is loaded at run time, not compiled in.
sed -i 's/^  "default-model",$//' "$work/DeepFilterNet/libDF/Cargo.toml"

docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -e CARGO_HOME=/tmp/cargo \
  -e RUSTFLAGS='-C target-feature=+simd128,+bulk-memory,+nontrapping-fptoint' \
  -v "$work/DeepFilterNet:/src" -w /src "$RUST_IMAGE" bash -euo pipefail -c "
    cp -r /usr/local/cargo /tmp/cargo
    rustup target add wasm32-unknown-unknown
    curl -sSLf https://github.com/rustwasm/wasm-pack/releases/download/v$WASM_PACK/wasm-pack-v$WASM_PACK-x86_64-unknown-linux-musl.tar.gz \
      | tar -xz -C /tmp --strip-components=1
    /tmp/wasm-pack build --release --target web --out-name df --no-typescript --no-pack libDF --features wasm
  "

mkdir -p "$out"
cp "$work/DeepFilterNet/libDF/pkg/df.js" "$work/DeepFilterNet/libDF/pkg/df_bg.wasm" "$out/"
cp "$work/DeepFilterNet/models/DeepFilterNet3_onnx.tar.gz" "$out/DeepFilterNet3_onnx.tar.gz.bin"
cp "$work/DeepFilterNet/LICENSE-MIT" "$work/DeepFilterNet/LICENSE-APACHE" "$out/"
ls -l "$out"
