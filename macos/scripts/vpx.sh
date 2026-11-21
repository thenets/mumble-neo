#!/usr/bin/env bash
# Build macos/Frameworks/NeoVpx.xcframework, the macOS app's VP9 codec
# (VideoToolbox has no VP9 encoder): libvpx (the pinned release
# dotnet/scripts/vpx-source.sh fetches into dotnet/native/src/, shared with
# the .NET clients' dotnet/scripts/native.sh) plus the shim
# dotnet/scripts/neo_vpx.c, merged into one static library libneovpx.a, with
# neo_vpx.h and a module.modulemap (module NeoVpx) as its headers.
#
#   macos/scripts/vpx.sh              arm64 (the dev build)
#   UNIVERSAL=1 macos/scripts/vpx.sh  arm64 + x86_64, lipo'd (make macos-dist)
#
# libvpx is configured as native.sh does it: VP9 only, realtime only, no
# tools, examples, docs or unit tests, pic, pthreads. arm64 is
# arm64-darwin20-gcc with Neon (intrinsics, no assembler needed); x86_64 is
# generic-gnu, portable C, since libvpx's x86 SIMD needs nasm or yasm, which
# a stock Mac with Xcode does not have. Each arch's libvpx build stays in
# macos/build/vpx/<arch>/ and is reconfigured only when the configure line
# or the source changes. The whole build is skipped when the xcframework is
# newer than every input and has the same arch set.
#
# After the build, dotnet/scripts/neo_vpx_test.c (encode, temporal layers,
# decode) is compiled against neo_vpx.h, linked with the archive and run on
# this host's arch.
#
# Environment: JOBS (parallel compiles, default: CPU count) and
# MACOSX_DEPLOYMENT_TARGET (15.0). Needs curl (the libvpx tarball, once).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(cd "$here/.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"
. "$root/dotnet/scripts/vpx-source.sh"
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"
jobs="${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"
shim="$root/dotnet/scripts"

archs=(arm64)
[ "${UNIVERSAL:-}" = 1 ] && archs=(arm64 x86_64)

work="$here/build/vpx"
out="$here/Frameworks/NeoVpx.xcframework"
stamp="$out/Info.plist"
mkdir -p "$work"

fetch_vpx

# Up to date: the xcframework exists, was built for these archs and is newer
# than libvpx's source, the shim, its test and these scripts.
if [ -f "$stamp" ] && [ -f "$work/archs" ] && [ "$(cat "$work/archs")" = "${archs[*]} $MACOSX_DEPLOYMENT_TARGET" ] &&
	[ -z "$(find "$vpx_src/.extracted" "$shim/neo_vpx.c" "$shim/neo_vpx.h" "$shim/neo_vpx_test.c" \
		"$shim/vpx-source.sh" "$here/scripts/vpx.sh" -newer "$stamp" -print -quit)" ]; then
	echo "==> vpx: ${out#"$root"/} up to date ($(cat "$work/archs"))"
	exit 0
fi

libs=()
for arch in "${archs[@]}"; do
	objdir="$work/$arch"
	cc=(xcrun --sdk macosx clang -arch "$arch")
	case "$arch" in
	arm64) target=arm64-darwin20-gcc ;;
	x86_64) target=generic-gnu ;;
	esac
	# libvpx with hidden visibility: in the app only the shim's neo_vpx_*
	# keep default visibility.
	cflags="-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET -fvisibility=hidden"
	conf=(--target="$target" --disable-vp8 --enable-vp9 --disable-vp9-highbitdepth --disable-examples --disable-tools
		--disable-docs --disable-unit-tests --disable-install-docs --disable-install-bins --enable-pic --enable-static
		--disable-shared --enable-realtime-only --disable-webm-io --disable-libyuv --disable-sve --disable-sve2
		--enable-multithread --disable-debug --extra-cflags="$cflags")
	line="$(printf '%q ' "${cc[@]}" "${conf[@]}") src=$vpx_version"
	if [ ! -f "$objdir/config.line" ] || [ "$(cat "$objdir/config.line")" != "$line" ] ||
		[ "$vpx_src/.extracted" -nt "$objdir/config.line" ]; then
		echo "==> vpx ($arch): configure libvpx $vpx_version --target=$target"
		[ ! -e "$objdir" ] || safe_rm_dir "$objdir" "$work"
		mkdir -p "$objdir"
		if ! (cd "$objdir" && CC="${cc[*]}" CXX="${cc[*]}" LD="${cc[*]}" AS="${cc[*]}" STRIP=true \
			"$vpx_src/configure" "${conf[@]}" >"$objdir/configure.log" 2>&1); then
			tail -30 "$objdir/configure.log" >&2
			echo "vpx.sh: libvpx configure failed ($arch); see ${objdir#"$root"/}/configure.log and config.log" >&2
			exit 1
		fi
		echo "$line" >"$objdir/config.line"
	fi
	echo "==> vpx ($arch): make libvpx ($(awk '/^#define (HAVE_NEON|CONFIG_MULTITHREAD|HAVE_PTHREAD_H) / { printf "%s=%s ", $2, $3 }' "$objdir/vpx_config.h" | sed 's/ $//'), $jobs jobs)"
	if ! make -C "$objdir" -j "$jobs" libvpx.a >"$objdir/make.log" 2>&1; then
		tail -30 "$objdir/make.log" >&2
		echo "vpx.sh: libvpx make failed ($arch); see ${objdir#"$root"/}/make.log" >&2
		exit 1
	fi
	"${cc[@]}" -O2 -Wall -Werror -fPIC -mmacosx-version-min="$MACOSX_DEPLOYMENT_TARGET" -fvisibility=hidden \
		-I"$objdir" -I"$vpx_src" -c "$shim/neo_vpx.c" -o "$objdir/neo_vpx.o"
	# One archive: libvpx's members plus the shim.
	xcrun libtool -static -no_warning_for_no_symbols -o "$objdir/libneovpx.a" "$objdir/libvpx.a" "$objdir/neo_vpx.o"
	libs+=("$objdir/libneovpx.a")
done

if [ "${#libs[@]}" -gt 1 ]; then
	mkdir -p "$work/universal"
	lipo -create "${libs[@]}" -output "$work/universal/libneovpx.a"
	lib="$work/universal/libneovpx.a"
else
	lib="${libs[0]}"
fi

[ ! -e "$work/include" ] || safe_rm_dir "$work/include" "$work"
# In a subfolder: LibNeo.xcframework's module.modulemap sits at its headers'
# root, and SwiftPM copies the headers of both into one include/ directory.
mkdir -p "$work/include/NeoVpx"
cp "$shim/neo_vpx.h" "$work/include/NeoVpx/"
printf 'module NeoVpx {\n    header "neo_vpx.h"\n    export *\n}\n' >"$work/include/NeoVpx/module.modulemap"

host="$(uname -m)"
echo "==> vpx: neo_vpx_test.c against libneovpx.a ($host)"
xcrun clang -arch "$host" -mmacosx-version-min="$MACOSX_DEPLOYMENT_TARGET" -O2 -Wall -Werror \
	-I "$work/include/NeoVpx" "$shim/neo_vpx_test.c" "$lib" -o "$work/neo_vpx_test"
"$work/neo_vpx_test"

mkdir -p "$here/Frameworks"
[ ! -e "$out" ] || safe_rm_dir "$out" "$here/Frameworks"
xcodebuild -create-xcframework -library "$lib" -headers "$work/include" -output "$out" >/dev/null
echo "${archs[*]} $MACOSX_DEPLOYMENT_TARGET" >"$work/archs"
echo "==> vpx: ${out#"$root"/} ($(lipo -archs "$lib"))"
