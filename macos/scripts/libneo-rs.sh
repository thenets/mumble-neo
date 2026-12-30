#!/usr/bin/env bash
# Build macos/build/libneo-rs/LibNeo.xcframework, the Rust client core
# (core/neo-ffi) as static archives for the Apple apps, with the C header and
# module map of core/neo-ffi/include. See docs/libneo.md and
# core/scripts/README.md.
#
#   macos/scripts/libneo-rs.sh          macOS arm64
#   UNIVERSAL=1 macos/scripts/libneo-rs.sh   macOS arm64 + x86_64 (release)
#   IOS=1 ...                            adds iOS device and simulator
#   WATCH=1 ...                          adds watchOS device and simulator
#                                        (pinned nightly, build-std, no
#                                        native sockets feature)
#
# Each run builds every slice it is asked for, so the framework never mixes
# archives of different sources.
set -euo pipefail

# shellcheck source=core/scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/../../core/scripts/common.sh"
# shellcheck source=scripts/lib/safe-rm.sh
source "$root/scripts/lib/safe-rm.sh"

if [ "$#" -ne 0 ]; then
	echo 'Usage: [UNIVERSAL=1] [IOS=1] [WATCH=1] macos/scripts/libneo-rs.sh' >&2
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
headers="$core_dir/neo-ffi/include"
mkdir -p "$work"
stage="$(mktemp -d "$work/xcframework.XXXXXX")"
trap 'safe_rm_dir "$stage" "$work"' EXIT
mkdir "$stage/include"
cp "$headers/libneo.h" "$headers/module.modulemap" "$stage/include/"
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

archive() { echo "$work/cargo/$1/release/libneo.a"; }

libraries=()
mac=(aarch64-apple-darwin)
[ "${UNIVERSAL:-}" = 1 ] && mac+=(x86_64-apple-darwin)
mac_archives=()
for target in "${mac[@]}"; do
	build_slice "$target" macosx
	mac_archives+=("$(archive "$target")")
done
mkdir "$stage/macos"
xcrun lipo -create "${mac_archives[@]}" -output "$stage/macos/libneo.a"
libraries+=("$stage/macos/libneo.a")

if [ "${IOS:-}" = 1 ]; then
	build_slice aarch64-apple-ios iphoneos
	build_slice aarch64-apple-ios-sim iphonesimulator
	libraries+=("$(archive aarch64-apple-ios)" "$(archive aarch64-apple-ios-sim)")
fi

if [ "${WATCH:-}" = 1 ]; then
	build_slice arm64_32-apple-watchos watchos watch
	build_slice aarch64-apple-watchos watchos watch
	build_slice aarch64-apple-watchos-sim watchsimulator watch
	mkdir "$stage/watchos"
	xcrun lipo -create "$(archive arm64_32-apple-watchos)" "$(archive aarch64-apple-watchos)" \
		-output "$stage/watchos/libneo.a"
	libraries+=("$stage/watchos/libneo.a" "$(archive aarch64-apple-watchos-sim)")
fi

args=()
for library in "${libraries[@]}"; do
	args+=(-library "$library" -headers "$stage/include")
done
xcodebuild -create-xcframework "${args[@]}" -output "$stage/LibNeo.xcframework"
safe_rm_dir "$out" "$work"
mv "$stage/LibNeo.xcframework" "$out"
echo "==> $out"
