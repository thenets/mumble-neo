#!/usr/bin/env bash
# Stage the Android JNI library and its matching platform verifier.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
export PATH="$PATH:${CARGO_HOME:-$HOME/.cargo}/bin"

rust=1.98.0
ndk_version=28.2.13676358
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
ndk="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-${sdk:+$sdk/ndk/$ndk_version}}}"
if [[ -z "$ndk" || ! -f "$ndk/source.properties" ]] ||
    ! grep -qE "^Pkg.Revision *= *${ndk_version//./\\.}$" "$ndk/source.properties"; then
    echo "Install Android NDK $ndk_version and set ANDROID_HOME or ANDROID_NDK_HOME." >&2
    exit 1
fi
case "$(uname -s)" in
    Darwin) host=darwin-x86_64 ;;
    Linux) host=linux-x86_64 ;;
    *) echo "The Android build requires a macOS or Linux host." >&2; exit 1 ;;
esac
ndk="$(cd "$ndk" && pwd -P)"
bin="$ndk/toolchains/llvm/prebuilt/$host/bin"
api=29
out="$root/android/build/native"
manifest="$root/core/Cargo.toml"
mkdir -p "$out"

for tool in "$bin/llvm-ar" "$bin/llvm-nm" "$bin/llvm-strip"; do
    test -x "$tool" || { echo "Missing NDK tool $tool" >&2; exit 1; }
done

for abi in arm64-v8a x86_64; do
    case "$abi" in
        arm64-v8a) target=aarch64-linux-android ;;
        x86_64) target=x86_64-linux-android ;;
    esac
    clang="$bin/$target$api-clang"
    triple="${target//-/_}"
    cargo_target="$(printf '%s' "$triple" | tr '[:lower:]' '[:upper:]')"
    test -x "$clang" || { echo "Missing NDK compiler $clang" >&2; exit 1; }
    echo "==> libneo JNI ($abi, API $api, Rust $rust)"
    env "CC_$triple=$clang" "AR_$triple=$bin/llvm-ar" \
        "CARGO_TARGET_${cargo_target}_LINKER=$clang" \
        cargo "+$rust" build --locked --release -p neo-android --lib --target "$target" \
        --manifest-path "$manifest" --target-dir "$out/cargo"
    library="$out/cargo/$target/release/libneo_android.so"
    # Fail early if JNI names diverge from the declarations in NativeCore.kt.
    symbols="$("$bin/llvm-nm" --dynamic --defined-only --format=posix "$library")"
    for method in open free version connect disconnect retryNow send sendVoice blobGet blobPut blobCancel \
        cameraStart cameraReplace cameraSetQuality cameraStop cameraFrame cameraSubmit cameraWatch cameraDecoderReset; do
        if ! grep -q "^Java_org_thenets_mumbleneo_nativeclient_NativeJni_$method " <<< "$symbols"; then
            echo "Missing JNI export $method for $abi" >&2
            exit 1
        fi
    done
    destination="$out/jniLibs/$abi"
    mkdir -p "$destination"
    temporary="$destination/libneo_android.so.tmp.$$"
    "$bin/llvm-strip" --strip-unneeded "$library" -o "$temporary"
    mv "$temporary" "$destination/libneo_android.so"
done

# The Kotlin support component is bundled by the locked Android dependency.
verifier="$(cargo "+$rust" metadata --locked --format-version 1 --manifest-path "$manifest" \
    --filter-platform aarch64-linux-android | python3 -c '
from pathlib import Path
import json
import sys

crates = json.load(sys.stdin)["packages"]
crate, = (item for item in crates if item["name"] == "rustls-platform-verifier-android")
directory = Path(crate["manifest_path"]).parent
version = crate["version"]
print(directory / "maven" / "rustls" / "rustls-platform-verifier" /
      version / f"rustls-platform-verifier-{version}.aar")
')"
temporary="$out/verifier.aar.tmp.$$"
cp "$verifier" "$temporary"
mv "$temporary" "$out/verifier.aar"
