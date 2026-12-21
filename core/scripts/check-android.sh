#!/usr/bin/env bash
# Cross-check neo-ffi and the JNI adapter for Android with the NDK. See core/scripts/README.md.
set -euo pipefail

# shellcheck source=core/scripts/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
require_workspace

ndk="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-}}"
if [ -z "$ndk" ]; then
	echo 'Set ANDROID_NDK_HOME to an installed Android NDK.' >&2
	exit 1
fi
ndk="$(cd "$ndk" && pwd -P)"
case "$(uname -s)" in
	Darwin) host_tag=darwin-x86_64 ;;
	Linux) host_tag=linux-x86_64 ;;
	*) echo 'Use a macOS or Linux host for the Android NDK check.' >&2; exit 1 ;;
esac

bin="$ndk/toolchains/llvm/prebuilt/$host_tag/bin"
api="${ANDROID_API:-29}"
cd "$core_dir"
for target in aarch64-linux-android x86_64-linux-android; do
	clang="$bin/$target$api-clang"
	if [ ! -x "$clang" ] || [ ! -x "$bin/llvm-ar" ]; then
		echo "Android NDK tools missing for $target (expected $clang and $bin/llvm-ar)." >&2
		exit 1
	fi
	triple="${target//-/_}"
	echo "==> Rust libneo compile check ($target, Android API $api)"
	env "CC_$triple=$clang" "AR_$triple=$bin/llvm-ar" \
		cargo check --locked --release --jobs 1 -p neo-ffi -p neo-android --lib --target "$target" \
		--target-dir "$root/android/build/libneo-rs/cargo"
done
