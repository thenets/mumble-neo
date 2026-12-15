#!/usr/bin/env bash
set -euo pipefail

ios="$(cd "$(dirname "$0")/.." && pwd)"
src="$ios/../macos/Sources/COpus"
out="$ios/build/WatchOpus"
mkdir -p "$out"
work="$(mktemp -d "$out/.build.XXXXXX")"
trap 'rm -rf "$work"' EXIT

sources=("$src"/celt/*.c "$src"/silk/*.c "$src"/silk/float/*.c "$src"/src/*.c)
export WATCH_OPUS_SRC="$src"
build_slice() {
    local sdk="$1" target="$2" dir="$3"
    mkdir -p "$dir"
    export WATCH_OPUS_CC WATCH_OPUS_SDKROOT WATCH_OPUS_TARGET="$target" WATCH_OPUS_OBJECTS="$dir"
    WATCH_OPUS_CC="$(xcrun --sdk "$sdk" --find clang)"
    WATCH_OPUS_SDKROOT="$(xcrun --sdk "$sdk" --show-sdk-path)"

    printf '%s\0' "${sources[@]}" | xargs -0 -n 1 -P 2 bash -c '
        set -e
        source_file="$1"
        object="${source_file#"$WATCH_OPUS_SRC"/}"
        object="${object//\//_}"
        exec "$WATCH_OPUS_CC" -target "$WATCH_OPUS_TARGET" -isysroot "$WATCH_OPUS_SDKROOT" \
            -std=c99 -O2 -DHAVE_CONFIG_H -Wno-shorten-64-to-32 \
            -I"$WATCH_OPUS_SRC/include" -I"$WATCH_OPUS_SRC/config" -I"$WATCH_OPUS_SRC/celt" \
            -I"$WATCH_OPUS_SRC/silk" -I"$WATCH_OPUS_SRC/silk/float" -I"$WATCH_OPUS_SRC/src" \
            -c "$source_file" -o "$WATCH_OPUS_OBJECTS/${object%.c}.o"
    ' _
    xcrun --sdk "$sdk" libtool -static -o "$dir/libWatchOpus.a" "$dir"/*.o
}

build_slice watchos arm64-apple-watchos11.0 "$work/device-arm64"
build_slice watchos arm64_32-apple-watchos11.0 "$work/device-arm64_32"
build_slice watchsimulator arm64-apple-watchos11.0-simulator "$work/simulator-arm64"

mkdir "$work/device"
xcrun lipo -create "$work/device-arm64/libWatchOpus.a" "$work/device-arm64_32/libWatchOpus.a" \
    -output "$work/device/libWatchOpus.a"
xcodebuild -create-xcframework \
    -library "$work/device/libWatchOpus.a" -headers "$src/include" \
    -library "$work/simulator-arm64/libWatchOpus.a" -headers "$src/include" \
    -output "$work/WatchOpus.xcframework"

# Keep the previous result in place until all three slices have built.
if [[ -e "$out/WatchOpus.xcframework" ]]; then
    mv "$out/WatchOpus.xcframework" "$work/previous.xcframework"
fi
if ! mv "$work/WatchOpus.xcframework" "$out/WatchOpus.xcframework"; then
    if [[ -e "$work/previous.xcframework" ]]; then
        mv "$work/previous.xcframework" "$out/WatchOpus.xcframework"
    fi
    exit 1
fi
printf '%s\n' "$out/WatchOpus.xcframework"
