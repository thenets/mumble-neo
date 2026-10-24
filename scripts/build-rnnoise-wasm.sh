#!/usr/bin/env bash
# Build RNNoise 0.2 (xiph, the 2024 retrained model) to WebAssembly in the
# emscripten/emsdk image and write web/vendor/rnnoise/rnnoise.{js,wasm}.
# The output is committed; run this only to change the version or flags.
# Needs docker and network access.
set -euo pipefail

VERSION=0.2
SHA256=90fce4b00b9ff24c08dbfe31b82ffd43bae383d85c5535676d28b0a2b11c0d37
EMSDK_IMAGE=emscripten/emsdk:4.0.8

root=$(cd "$(dirname "$0")/.." && pwd)
out=$root/web/vendor/rnnoise
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

curl -sSLf -o "$work/rnnoise.tar.gz" "https://github.com/xiph/rnnoise/releases/download/v$VERSION/rnnoise-$VERSION.tar.gz"
echo "$SHA256  $work/rnnoise.tar.gz" | sha256sum -c -
tar -xzf "$work/rnnoise.tar.gz" -C "$work"

# The model ships in src/rnnoise_data.c; rnnoise_create(NULL) uses it.
# -msse4.1 picks RNNoise's SSE kernels (vec_avx.h), which emscripten maps
# onto WebAssembly SIMD; the generic C path also needs os_support.h, which
# the 0.2 tarball leaves out.
# STACK_SIZE: one rnnoise_process_frame call needs about 65 KB of stack,
# just over emscripten's 64 KB default. The overflow lands on malloc's state
# below the stack, so every allocation after the first frame fails and a
# second rnnoise_create returns NULL (processing that crashes the tab).
docker run --rm -u "$(id -u):$(id -g)" -v "$work/rnnoise-$VERSION:/src" -w /src "$EMSDK_IMAGE" \
  emcc -O3 -msimd128 -mavx -flto -Iinclude -Isrc \
    src/denoise.c src/rnn.c src/pitch.c src/kiss_fft.c src/celt_lpc.c src/nnet.c \
    src/nnet_default.c src/parse_lpcnet_weights.c src/rnnoise_data.c src/rnnoise_tables.c \
    -o rnnoise.js \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=524288 \
    -sFILESYSTEM=0 -sINCOMING_MODULE_JS_API=locateFile \
    -sEXPORTED_FUNCTIONS=_rnnoise_create,_rnnoise_destroy,_rnnoise_process_frame,_malloc,_free \
    -sEXPORTED_RUNTIME_METHODS=HEAPF32

mkdir -p "$out"
cp "$work/rnnoise-$VERSION/rnnoise.js" "$work/rnnoise-$VERSION/rnnoise.wasm" "$out/"
cp "$work/rnnoise-$VERSION/COPYING" "$out/COPYING"
ls -l "$out"
