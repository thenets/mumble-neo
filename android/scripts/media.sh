#!/usr/bin/env bash
# Build the Android Opus, RNNoise and VP9 JNI library with the pinned NDK.
set -euo pipefail

android="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(cd "$android/.." && pwd)"
# shellcheck source=scripts/lib/safe-rm.sh
. "$root/scripts/lib/safe-rm.sh"
# shellcheck source=dotnet/scripts/vpx-source.sh
. "$root/dotnet/scripts/vpx-source.sh"

ndk_version=28.2.13676358
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}
ndk=${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-$sdk/ndk/$ndk_version}}
case "$(uname -s)" in
	Darwin) host=darwin-x86_64 ;;
	Linux) host=linux-x86_64 ;;
	*) echo "media.sh: unsupported NDK build host" >&2; exit 1 ;;
esac
toolchain="$ndk/toolchains/llvm/prebuilt/$host/bin"
if [ ! -x "$toolchain/llvm-ar" ] ||
	! grep -qE "^Pkg.Revision *= *${ndk_version//./\\.}$" "$ndk/source.properties"; then
	echo "media.sh: install Android NDK $ndk_version under ANDROID_HOME" >&2
	exit 1
fi

opus="$root/macos/Sources/COpus"
vpx_shim="$root/dotnet/scripts"
work="$android/build/media"
out="$work/jniLibs"
input="$android/media/media_jni.c"
jobs="${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"
mkdir -p "$work"
fetch_vpx

# Native builds use the same pinned model as the browser's RNNoise WASM.
rnnoise_version=0.2
rnnoise_sha=90fce4b00b9ff24c08dbfe31b82ffd43bae383d85c5535676d28b0a2b11c0d37
rnnoise_archive="$work/sources/rnnoise-$rnnoise_version.tar.gz"
rnnoise="$work/sources/rnnoise-$rnnoise_version"
mkdir -p "$work/sources"
if [ ! -f "$rnnoise_archive" ] || [ "$(sha256 "$rnnoise_archive")" != "$rnnoise_sha" ]; then
	url="https://github.com/xiph/rnnoise/releases/download/v$rnnoise_version/rnnoise-$rnnoise_version.tar.gz"
	curl -fsSL --retry 3 -o "$rnnoise_archive.part" "$url"
	if [ "$(sha256 "$rnnoise_archive.part")" != "$rnnoise_sha" ]; then
		echo "media.sh: RNNoise archive checksum mismatch" >&2
		exit 1
	fi
	mv "$rnnoise_archive.part" "$rnnoise_archive"
fi
if [ ! -f "$rnnoise/.extracted" ] || [ "$rnnoise_archive" -nt "$rnnoise/.extracted" ]; then
	safe_rm_dir "$rnnoise" "$work/sources"
	tar -xzf "$rnnoise_archive" -C "$work/sources"
	touch "$rnnoise/.extracted"
fi

# A checked-in list is unnecessary here: COpus vendors only the portable
# float build, with no stand-alone tools or sources outside that build.
opus_sources=()
while IFS= read -r file; do opus_sources+=("$file"); done < <(find "$opus/celt" "$opus/silk" "$opus/src" -name '*.c' | sort)

if [ "$#" -eq 0 ]; then set -- arm64-v8a x86_64; fi
for arch in "$@"; do
	case "$arch" in
		arm64-v8a)
			triple=aarch64-linux-android29
			vpx_arch=(--target=arm64-android-gcc --disable-sve --disable-sve2)
			;;
		x86_64)
			triple=x86_64-linux-android29
			vpx_arch=(--target=generic-gnu)
			;;
		*) echo "media.sh: unsupported Android ABI $arch" >&2; exit 1 ;;
	esac
	cc="$toolchain/$triple-clang"
	obj="$work/$arch"
	dest="$out/$arch/libneomedia.so"
	mkdir -p "$obj" "$out/$arch"
	flags=("${vpx_arch[@]}" --disable-vp8 --enable-vp9 --disable-vp9-highbitdepth
		--enable-pic --disable-examples --disable-tools --disable-docs --disable-unit-tests
		--disable-shared --enable-realtime-only --disable-webm-io --disable-libyuv --enable-multithread)
	stamp="$obj/config.line"
	config="$(printf '%q ' "$cc" "$vpx_version" "${flags[@]}")"
	if [ ! -f "$stamp" ] || [ "$(cat "$stamp")" != "$config" ] || [ "$vpx_src/.extracted" -nt "$stamp" ]; then
		safe_rm_dir "$obj" "$work"
		mkdir -p "$obj"
		echo "==> Android $arch: configure libvpx $vpx_version"
		if ! (cd "$obj" && CC="$cc" LD="$cc" AS="$cc" AR="$toolchain/llvm-ar" STRIP="$toolchain/llvm-strip" \
			"$vpx_src/configure" "${flags[@]}" > configure.log 2>&1); then
			tail -40 "$obj/configure.log" >&2
			exit 1
		fi
		echo "$config" > "$stamp"
	fi
	if [ -f "$dest" ] && [ -z "$(find "$opus" "$input" "$vpx_shim/neo_vpx.c" "$vpx_shim/neo_vpx.h" \
		"$vpx_src/.extracted" "$rnnoise/.extracted" "${BASH_SOURCE[0]}" "$stamp" -newer "$dest")" ]; then
		continue
	fi
	echo "==> Android $arch: build Opus, RNNoise and VP9 codecs"
	if ! make -C "$obj" -j "$jobs" libvpx.a > "$obj/make.log" 2>&1; then
		tail -40 "$obj/make.log" >&2
		exit 1
	fi
	# The Opus and RNNoise distributions have different internal arch.h files.
	# Compile RNNoise with its own source headers and link its objects afterward.
	rnn_objects=()
	for source in denoise rnn pitch kiss_fft celt_lpc nnet nnet_default parse_lpcnet_weights rnnoise_data rnnoise_tables; do
		object="$obj/rnn-$source.o"
		"$cc" -std=c11 -O3 -fPIC -fvisibility=hidden -Wno-\#warnings \
			-I"$rnnoise/include" -I"$rnnoise/src" -I"$opus/include" -I"$opus/celt" \
			-c "$rnnoise/src/$source.c" -o "$object"
		rnn_objects+=("$object")
	done
	"$cc" -std=c11 -O2 -fPIC -fvisibility=hidden -DHAVE_CONFIG_H \
		-I"$opus/config" -I"$opus/include" -I"$opus/celt" -I"$opus/silk" -I"$opus/silk/float" -I"$opus/src" \
		-I"$rnnoise/include" -I"$vpx_shim" -I"$obj" -I"$vpx_src" \
		-shared -Wl,-z,max-page-size=16384 -Wl,--exclude-libs,ALL -Wl,-soname,libneomedia.so \
		"$input" "$vpx_shim/neo_vpx.c" "${opus_sources[@]}" "${rnn_objects[@]}" "$obj/libvpx.a" -lm -o "$dest.tmp"
	mv "$dest.tmp" "$dest"
done
