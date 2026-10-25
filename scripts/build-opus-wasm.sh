#!/usr/bin/env bash
# Build libopus 1.5.2 (xiph, float build) to a standalone WebAssembly module
# in the emscripten/emsdk image and write
# server/internal/opusnorm/libopus/opus.wasm, which the server embeds and runs
# under wazero (internal/opusnorm: Mumble classic audio re-framed to 20 ms).
# No JS glue: the module imports nothing the Go side does not stub.
# The output is committed; run this only to change the version or flags.
# Needs docker and network access.
set -euo pipefail

VERSION=1.5.2
SHA256=65c1d2f78b9f2fb20082c38cbe47c951ad5839345876e46941612ee87f9a7ce1
EMSDK_IMAGE=emscripten/emsdk:4.0.8

root=$(cd "$(dirname "$0")/.." && pwd)
out=$root/server/internal/opusnorm/libopus
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

curl -sSLf -o "$work/opus.tar.gz" "https://downloads.xiph.org/releases/opus/opus-$VERSION.tar.gz"
echo "$SHA256  $work/opus.tar.gz" | sha256sum -c -
tar -xzf "$work/opus.tar.gz" -C "$work"
src=$work/opus-$VERSION
cp "$out/shim.c" "$src/ne_shim.c"

# The source lists come from the tarball's own automake fragments, so a
# version bump picks up added or removed files. Float build, no DNN
# (deep PLC, DRED, OSCE stay off as in the default configure).
list() { sed -n "/^$1 = \\\\\$/,/^\$/p" "$src/$2" | sed '1d;s/\\$//' | tr -s ' \n' ' '; }
sources="$(list CELT_SOURCES celt_sources.mk) $(list SILK_SOURCES silk_sources.mk) \
  $(list SILK_SOURCES_FLOAT silk_sources.mk) $(list OPUS_SOURCES opus_sources.mk) \
  $(list OPUS_SOURCES_FLOAT opus_sources.mk) ne_shim.c"

# VAR_ARRAYS: libopus keeps its scratch buffers on the stack (C99 VLAs), so
# the stack must be generous. RNNoise overflowed emscripten's 64 KB default
# and corrupted malloc's state below it; libopus needs about 84 KB at worst
# (a stereo fullband 60 ms encode), so it gets 512 KB, and --stack-first puts
# the stack at the bottom of memory: an overflow runs off address 0 and traps
# instead of corrupting the tables above it. opusnorm's TestStackHeadroom
# measures the high-water mark against the stack size.
# -msimd128: wazero compiles WebAssembly SIMD, and clang's auto-vectorising
# makes decoding about a third faster.
# ENABLE_HARDENING: libopus's cheap run-time checks, as in the default
# configure; they end in celt_fatal, which the shim turns into a trap.
# Memory: 1 MiB to start (stack, tables, one encoder and decoder), growable
# to 16 MiB; each Normaliser is its own instance, so this is per user.
exports=_ne_encoder_create,_ne_encoder_ctl,_ne_decoder_create,_ne_decoder_reset
exports=$exports,_opus_encode,_opus_encoder_destroy,_opus_decode,_opus_decoder_destroy
exports=$exports,_malloc,_free,_emscripten_stack_get_base,_emscripten_stack_get_end
# shellcheck disable=SC2086
docker run --rm -u "$(id -u):$(id -g)" -v "$src:/src" -w /src "$EMSDK_IMAGE" \
  emcc -O3 -flto -msimd128 -Iinclude -Icelt -Isilk -Isilk/float -Isrc \
    -DOPUS_BUILD -DVAR_ARRAYS -DHAVE_LRINT -DHAVE_LRINTF -DENABLE_HARDENING -DOVERRIDE_celt_fatal \
    $sources -o opus.wasm \
    -sSTANDALONE_WASM=1 --no-entry -sFILESYSTEM=0 \
    -sSTACK_SIZE=524288 -Wl,--stack-first \
    -sINITIAL_MEMORY=1048576 -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=16777216 \
    -sEXPORTED_FUNCTIONS=$exports

mkdir -p "$out"
install -m 0644 "$src/opus.wasm" "$out/opus.wasm"
cp "$src/COPYING" "$out/COPYING"
ls -l "$out"
