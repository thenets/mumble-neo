#!/usr/bin/env bash
# Build macos/Frameworks/NeoVpx.xcframework, the native apps' VP9 codec
# (VideoToolbox has no VP9 encoder): libvpx (the pinned release
# dotnet/scripts/vpx-source.sh fetches into dotnet/native/src/, shared with
# the .NET clients' dotnet/scripts/native.sh) plus the shim
# dotnet/scripts/neo_vpx.c, merged into one static library libneovpx.a, with
# neo_vpx.h and a module.modulemap (module NeoVpx) as its headers. The same
# xcframework serves the macOS app and the iPhone app (ios/).
#
#   macos/scripts/vpx.sh              the macOS slice, arm64 (the dev build)
#   UNIVERSAL=1 macos/scripts/vpx.sh  the macOS slice, arm64 + x86_64, lipo'd (make macos-dist)
#   IOS=1 macos/scripts/vpx.sh        the iOS slices: ios-arm64 (devices) and
#                                     ios-arm64-simulator (make ios-vpx)
#
# libvpx is configured as native.sh does it: VP9 only, realtime only, no
# tools, examples, docs or unit tests, pic, pthreads. arm64 is
# arm64-darwin20-gcc with Neon (intrinsics, no assembler needed); x86_64 is
# generic-gnu, portable C, since libvpx's x86 SIMD needs nasm or yasm, which
# a stock Mac with Xcode does not have. libvpx has no arm64 simulator target,
# so both iOS slices use arm64-darwin20-gcc too, with a compiler wrapper
# (macos/build/vpx/ios-cc, written below) that drops the macOS -isysroot
# configure adds and compiles for the iOS SDK and target instead. Passing the
# iOS SDK through --extra-cflags instead silently turns Neon off, so every
# arm64 build must come out with HAVE_NEON 1, or the script fails.
#
# Each build (macOS arch or iOS slice) stays in macos/build/vpx/<name>/ and is
# reconfigured only when the configure line or the source changes. A slice
# (macos, ios-arm64, ios-arm64-simulator) is current when its stamp matches
# and its libneovpx.a is newer than every input (libvpx's source, the shim,
# its test, these scripts); a current slice is not rebuilt. The xcframework
# holds every current slice, the ones this run asked for and the other
# platform's: a macOS build keeps current iOS slices (and never needs the iOS
# SDK), an iOS build keeps a current macOS slice; a stale slice of the other
# platform is left out (its own build brings it back). One
# -create-xcframework call, only when a slice changed.
#
# After a macOS build, dotnet/scripts/neo_vpx_test.c (encode, temporal layers,
# decode) is compiled against neo_vpx.h, linked with the archive and run on
# this host's arch; for an iOS slice it is compiled and linked only.
#
# Environment: JOBS (parallel compiles, default: CPU count),
# MACOSX_DEPLOYMENT_TARGET (15.0) and IPHONEOS_DEPLOYMENT_TARGET (18.0).
# Needs curl (the libvpx tarball, once).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(cd "$here/.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"
. "$root/dotnet/scripts/vpx-source.sh"
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"
ios_min="${IPHONEOS_DEPLOYMENT_TARGET:-18.0}"
jobs="${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"
shim="$root/dotnet/scripts"

mac_archs=(arm64)
[ "${UNIVERSAL:-}" = 1 ] && mac_archs=(arm64 x86_64)
if [ "${IOS:-}" = 1 ]; then
	want=(ios-arm64 ios-arm64-simulator)
else
	want=(macos)
fi

work="$here/build/vpx"
out="$here/Frameworks/NeoVpx.xcframework"
mkdir -p "$work"

fetch_vpx

# The iOS compiler wrapper, rewritten only when its text changes (configure
# records its path, not its contents).
ios_cc="$work/ios-cc"
ios_cc_text='#!/usr/bin/env bash
# clang for an iOS slice of libvpx (written by macos/scripts/vpx.sh): drops
# the -isysroot (and any -mmacosx-version-min) configure adds for
# arm64-darwin20-gcc, and compiles for $IOS_SDK with -target $IOS_TRIPLE.
args=()
while [ $# -gt 0 ]; do
	case "$1" in
	-isysroot) shift 2; continue ;;
	-mmacosx-version-min=*) shift; continue ;;
	esac
	args+=("$1")
	shift
done
exec xcrun --sdk "$IOS_SDK" clang -target "$IOS_TRIPLE" -isysroot "$(xcrun --sdk "$IOS_SDK" --show-sdk-path)" "${args[@]}"'
if [ ! -f "$ios_cc" ] || [ "$(cat "$ios_cc")" != "$ios_cc_text" ]; then
	printf '%s\n' "$ios_cc_text" >"$ios_cc"
	chmod +x "$ios_cc"
fi

# The stamp of a slice. The macOS slice's archs are stamped apart, so an iOS
# build keeps a universal or an arm64 macOS slice alike.
line() {
	case "$1" in
	macos) echo "macos min=$MACOSX_DEPLOYMENT_TARGET src=$vpx_version" ;;
	*) echo "$1 min=$ios_min src=$vpx_version" ;;
	esac
}

# current SLICE [ARCHS]: the slice's archive exists, its stamp matches (and
# its archs, when given), and no input is newer than it.
current() {
	local dir="$work/$1"
	[ -f "$dir/libneovpx.a" ] && [ -f "$dir/line" ] && [ "$(cat "$dir/line")" = "$(line "$1")" ] || return 1
	[ -z "${2:-}" ] || { [ -f "$dir/archs" ] && [ "$(cat "$dir/archs")" = "$2" ]; } || return 1
	[ -z "$(find "$vpx_src/.extracted" "$shim/neo_vpx.c" "$shim/neo_vpx.h" "$shim/neo_vpx_test.c" \
		"$shim/vpx-source.sh" "$here/scripts/vpx.sh" -newer "$dir/libneovpx.a" -print -quit)" ]
}

# libvpx with hidden visibility: in the app only the shim's neo_vpx_* keep
# default visibility.
conf_common=(--disable-vp8 --enable-vp9 --disable-vp9-highbitdepth --disable-examples --disable-tools
	--disable-docs --disable-unit-tests --disable-install-docs --disable-install-bins --enable-pic --enable-static
	--disable-shared --enable-realtime-only --disable-webm-io --disable-libyuv --disable-sve --disable-sve2
	--enable-multithread --disable-debug)

# build_lib NAME TARGET CFLAGS CC...: configure (when needed) and make libvpx
# in macos/build/vpx/NAME/, then merge it with the shim into libneovpx.a there.
build_lib() {
	local name="$1" target="$2" cflags="$3"
	shift 3
	local cc=("$@") objdir="$work/$name"
	local conf=(--target="$target" "${conf_common[@]}" --extra-cflags="$cflags")
	local line="$(printf '%q ' "${cc[@]}" "${conf[@]}") src=$vpx_version"
	if [ ! -f "$objdir/config.line" ] || [ "$(cat "$objdir/config.line")" != "$line" ] ||
		[ "$vpx_src/.extracted" -nt "$objdir/config.line" ]; then
		echo "==> vpx ($name): configure libvpx $vpx_version --target=$target"
		[ ! -e "$objdir" ] || safe_rm_dir "$objdir" "$work"
		mkdir -p "$objdir"
		if ! (cd "$objdir" && CC="${cc[*]}" CXX="${cc[*]}" LD="${cc[*]}" AS="${cc[*]}" STRIP=true \
			"$vpx_src/configure" "${conf[@]}" >"$objdir/configure.log" 2>&1); then
			tail -30 "$objdir/configure.log" >&2
			echo "vpx.sh: libvpx configure failed ($name); see ${objdir#"$root"/}/configure.log and config.log" >&2
			exit 1
		fi
		if [ "$target" = arm64-darwin20-gcc ] && ! grep -q '^#define HAVE_NEON 1$' "$objdir/vpx_config.h"; then
			echo "vpx.sh: libvpx configured without Neon ($name); see ${objdir#"$root"/}/configure.log" >&2
			exit 1
		fi
		echo "$line" >"$objdir/config.line"
	fi
	echo "==> vpx ($name): make libvpx ($(awk '/^#define (HAVE_NEON|CONFIG_MULTITHREAD|HAVE_PTHREAD_H) / { printf "%s=%s ", $2, $3 }' "$objdir/vpx_config.h" | sed 's/ $//'), $jobs jobs)"
	if ! make -C "$objdir" -j "$jobs" libvpx.a >"$objdir/make.log" 2>&1; then
		tail -30 "$objdir/make.log" >&2
		echo "vpx.sh: libvpx make failed ($name); see ${objdir#"$root"/}/make.log" >&2
		exit 1
	fi
	"${cc[@]}" -O2 -Wall -Werror -fPIC $cflags -I"$objdir" -I"$vpx_src" -c "$shim/neo_vpx.c" -o "$objdir/neo_vpx.o"
	# One archive: libvpx's members plus the shim.
	xcrun libtool -static -no_warning_for_no_symbols -o "$objdir/libneovpx.a" "$objdir/libvpx.a" "$objdir/neo_vpx.o"
}

# The headers every slice shares. In a subfolder: LibNeo.xcframework's
# module.modulemap sits at its headers' root, and SwiftPM copies the headers
# of both into one include/ directory.
mkdir -p "$work/include/NeoVpx"
cp "$shim/neo_vpx.h" "$work/include/NeoVpx/"
printf 'module NeoVpx {\n    header "neo_vpx.h"\n    export *\n}\n' >"$work/include/NeoVpx/module.modulemap"

build_macos() {
	local dir="$work/macos" libs=() arch target
	for arch in "${mac_archs[@]}"; do
		case "$arch" in
		arm64) target=arm64-darwin20-gcc ;;
		x86_64) target=generic-gnu ;;
		esac
		build_lib "$arch" "$target" "-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET -fvisibility=hidden" \
			xcrun --sdk macosx clang -arch "$arch"
		libs+=("$work/$arch/libneovpx.a")
	done
	mkdir -p "$dir"
	if [ "${#libs[@]}" -gt 1 ]; then
		lipo -create "${libs[@]}" -output "$dir/libneovpx.tmp.a"
	else
		cp "${libs[0]}" "$dir/libneovpx.tmp.a"
	fi

	local host
	host="$(uname -m)"
	echo "==> vpx: neo_vpx_test.c against libneovpx.a (macos, $host)"
	xcrun clang -arch "$host" -mmacosx-version-min="$MACOSX_DEPLOYMENT_TARGET" -O2 -Wall -Werror \
		-I "$work/include/NeoVpx" "$shim/neo_vpx_test.c" "$dir/libneovpx.tmp.a" -o "$dir/neo_vpx_test"
	"$dir/neo_vpx_test"
	mv "$dir/libneovpx.tmp.a" "$dir/libneovpx.a"
	line macos >"$dir/line"
	echo "${mac_archs[*]}" >"$dir/archs"
}

build_ios() {
	local slice="$1" dir="$work/$1" sdk triple
	case "$slice" in
	ios-arm64) sdk=iphoneos triple="arm64-apple-ios$ios_min" ;;
	ios-arm64-simulator) sdk=iphonesimulator triple="arm64-apple-ios$ios_min-simulator" ;;
	esac
	xcrun --sdk "$sdk" --show-sdk-path >/dev/null || {
		echo "vpx.sh: no $sdk SDK (Xcode's iOS platform: xcodebuild -downloadPlatform iOS)" >&2
		exit 1
	}
	export IOS_SDK="$sdk" IOS_TRIPLE="$triple"
	# The objects stay in $dir, next to the slice's stamp and archive.
	build_lib "$slice" arm64-darwin20-gcc "-fvisibility=hidden" "$ios_cc"
	echo "==> vpx: neo_vpx_test.c against libneovpx.a ($slice: compiled and linked, not run)"
	"$ios_cc" -O2 -Wall -Werror -I "$work/include/NeoVpx" "$shim/neo_vpx_test.c" "$dir/libneovpx.a" -o "$dir/neo_vpx_test"
	line "$slice" >"$dir/line"
}

changed=0
for slice in "${want[@]}"; do
	if [ "$slice" = macos ] && current macos "${mac_archs[*]}"; then
		echo "==> vpx: macos slice up to date ($(cat "$work/macos/archs") $MACOSX_DEPLOYMENT_TARGET)"
	elif [ "$slice" != macos ] && current "$slice"; then
		echo "==> vpx: $slice slice up to date ($ios_min)"
	else
		case "$slice" in macos) build_macos ;; *) build_ios "$slice" ;; esac
		changed=1
	fi
done

# In a fixed order, so that the slice list compares equal across builds.
slices=()
for slice in macos ios-arm64 ios-arm64-simulator; do
	case " ${want[*]} " in *" $slice "*) slices+=("$slice"); continue ;; esac
	if current "$slice"; then
		slices+=("$slice")
	elif [ -e "$work/$slice/libneovpx.a" ]; then
		echo "==> vpx: leaving out the stale $slice slice (its own build brings it back)"
	fi
done

# The xcframework is current when it holds exactly these slices and is newer
# than each of their archives.
have="$(cat "$work/slices" 2>/dev/null || true)"
if [ "$changed" = 0 ] && [ -f "$out/Info.plist" ] && [ "$have" = "${slices[*]}" ] &&
	[ -z "$(for s in "${slices[@]}"; do find "$work/$s/libneovpx.a" -newer "$out/Info.plist"; done)" ]; then
	echo "==> vpx: ${out#"$root"/} up to date (${slices[*]})"
	exit 0
fi

args=()
for slice in "${slices[@]}"; do
	args+=(-library "$work/$slice/libneovpx.a" -headers "$work/include")
done
mkdir -p "$here/Frameworks"
[ ! -e "$out" ] || safe_rm_dir "$out" "$here/Frameworks"
xcodebuild -create-xcframework "${args[@]}" -output "$out" >/dev/null
echo "${slices[*]}" >"$work/slices"
echo "==> vpx: ${out#"$root"/} (${slices[*]})"
