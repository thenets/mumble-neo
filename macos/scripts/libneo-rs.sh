#!/usr/bin/env bash
# Build the opt-in Rust LibNeo.xcframework. See core/scripts/README.md.
set -euo pipefail

# shellcheck source=core/scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../core/scripts/common.sh"
# shellcheck source=scripts/lib/safe-rm.sh
source "$root/scripts/lib/safe-rm.sh"

if [ "$#" -ne 0 ]; then
	echo 'Usage: macos/scripts/libneo-rs.sh' >&2
	exit 2
fi
require_workspace

pinned=$(awk -F'"' '/^channel =/ {print $2}' "$core_dir/watch/rust-toolchain.toml")
watch_toolchain="${WATCH_TOOLCHAIN:-$pinned}"
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"
export IPHONEOS_DEPLOYMENT_TARGET="${IPHONEOS_DEPLOYMENT_TARGET:-18.0}"
export WATCHOS_DEPLOYMENT_TARGET="${WATCHOS_DEPLOYMENT_TARGET:-11.0}"

work="$root/macos/build/libneo-rs"
out="$work/LibNeo.xcframework"
libneo_headers="$root/server/cmd/libneo"
mkdir -p "$work"
stage="$(mktemp -d "$work/xcframework.XXXXXX")"
trap 'safe_rm_dir "$stage" "$work"' EXIT
mkdir "$stage/include"
cp "$libneo_headers/libneo.h" "$libneo_headers/module.modulemap" "$stage/include/"
cd "$core_dir"

build_slice() {
	local target="$1" sdk="$2" sdk_root
	local cargo_cmd=(cargo) flags=(--locked --release --jobs "${CARGO_BUILD_JOBS:-4}" -p neo-ffi --lib --crate-type staticlib)
	if [ "${3:-}" = watch ]; then
		cargo_cmd=(rustup run "$watch_toolchain" cargo)
		flags+=(--no-default-features -Z 'build-std=std,panic_abort')
	fi
	sdk_root="$(xcrun --sdk "$sdk" --show-sdk-path)"
	echo "==> Rust libneo static archive ($target)"
	SDKROOT="$sdk_root" "${cargo_cmd[@]}" rustc "${flags[@]}" \
		--target "$target" --target-dir "$work/cargo"
	test -s "$work/cargo/$target/release/libneo.a"
}

build_slice aarch64-apple-darwin macosx
build_slice x86_64-apple-darwin macosx
build_slice aarch64-apple-ios iphoneos
build_slice aarch64-apple-ios-sim iphonesimulator
build_slice arm64_32-apple-watchos watchos watch
build_slice aarch64-apple-watchos watchos watch
build_slice aarch64-apple-watchos-sim watchsimulator watch

mkdir "$stage/macos" "$stage/watchos"
xcrun lipo -create "$work/cargo/aarch64-apple-darwin/release/libneo.a" \
	"$work/cargo/x86_64-apple-darwin/release/libneo.a" -output "$stage/macos/libneo.a"
xcrun lipo -create "$work/cargo/arm64_32-apple-watchos/release/libneo.a" \
	"$work/cargo/aarch64-apple-watchos/release/libneo.a" -output "$stage/watchos/libneo.a"

args=()
for archive in "$stage/macos/libneo.a" \
	"$work/cargo/aarch64-apple-ios/release/libneo.a" \
	"$work/cargo/aarch64-apple-ios-sim/release/libneo.a" \
	"$stage/watchos/libneo.a" \
	"$work/cargo/aarch64-apple-watchos-sim/release/libneo.a"; do
	args+=(-library "$archive" -headers "$stage/include")
done
xcodebuild -create-xcframework "${args[@]}" -output "$stage/LibNeo.xcframework"
safe_rm_dir "$out" "$work"
mv "$stage/LibNeo.xcframework" "$out"
echo "==> $out"
