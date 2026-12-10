#!/usr/bin/env bash
# Build macos/Frameworks/LibNeo.xcframework: server/cmd/libneo as a static
# library (go build -buildmode=c-archive) with the hand-written libneo.h and
# module.modulemap (module LibNeo) as its headers, not the header Go writes.
# The same xcframework serves the macOS app and the iPhone app (ios/).
#
#   macos/scripts/libneo.sh              the macOS slice, arm64 (the dev build)
#   UNIVERSAL=1 macos/scripts/libneo.sh  the macOS slice, arm64 + x86_64, lipo'd (make macos-dist)
#   IOS=1 macos/scripts/libneo.sh        the iOS slices: ios-arm64 (devices) and
#                                        ios-arm64-simulator (make ios-libneo)
#
# Each slice is built in macos/build/libneo/<slice>/ and kept there with a
# stamp (its build line: version, deployment target, archs). A slice is
# current when its stamp matches and no Go file of server/, go.mod, go.sum,
# server/cmd/libneo/ or this script is newer than its archive; a current
# slice is not rebuilt. The xcframework holds every current slice, the ones
# this run asked for and the other platform's: a macOS build keeps current
# iOS slices (and never needs the iOS SDK), an iOS build keeps a current
# macOS slice; a stale slice of the other platform is left out (its own
# build brings it back). One -create-xcframework call, only when a slice
# changed.
#
# After a macOS build, server/cmd/libneo/testdata/abi_check.c is compiled
# against libneo.h, linked with the archive and run: every prototype in the
# header must resolve, and the echo must come back through the dispatcher.
# For an iOS slice it is compiled and linked only (it cannot run here).
#
# Environment: GO (go), LIBNEO_VERSION (default: git describe),
# MACOSX_DEPLOYMENT_TARGET (15.0) and IPHONEOS_DEPLOYMENT_TARGET (18.0).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(cd "$here/.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"
GO="${GO:-go}"
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"
ios_min="${IPHONEOS_DEPLOYMENT_TARGET:-18.0}"
version="${LIBNEO_VERSION:-$(cd "$root" && git describe --tags --always --dirty 2>/dev/null || echo dev)}"

mac_archs=(arm64)
[ "${UNIVERSAL:-}" = 1 ] && mac_archs=(arm64 x86_64)
if [ "${IOS:-}" = 1 ]; then
	want=(ios-arm64 ios-arm64-simulator)
else
	want=(macos)
fi

work="$here/build/libneo"
out="$here/Frameworks/LibNeo.xcframework"
mkdir -p "$work"

# The stamp of a slice: what its archive was built from. The macOS slice's
# archs are stamped apart, so an iOS build keeps a universal or an arm64
# macOS slice alike.
line() {
	case "$1" in
	macos) echo "macos min=$MACOSX_DEPLOYMENT_TARGET version=$version" ;;
	*) echo "$1 min=$ios_min version=$version" ;;
	esac
}

# current SLICE [ARCHS]: the slice's archive exists, its stamp matches (and
# its archs, when given), and no input is newer than it.
current() {
	local dir="$work/$1"
	[ -f "$dir/libneo.a" ] && [ -f "$dir/line" ] && [ "$(cat "$dir/line")" = "$(line "$1")" ] || return 1
	[ -z "${2:-}" ] || { [ -f "$dir/archs" ] && [ "$(cat "$dir/archs")" = "$2" ]; } || return 1
	[ -z "$(find "$root/server" "$here/scripts/libneo.sh" \( -name '*.go' -o -name go.mod -o -name go.sum \
		-o -path "$root/server/cmd/libneo/*" -o -path "$here/scripts/libneo.sh" \) -type f -newer "$dir/libneo.a" -print -quit)" ]
}

# The headers every slice shares, refreshed each run (two small copies).
mkdir -p "$work/include"
cp "$root/server/cmd/libneo/libneo.h" "$root/server/cmd/libneo/module.modulemap" "$work/include/"

# go_build GOOS GOARCH CC CFLAGS LDFLAGS OUT
go_build() {
	(
		cd "$root/server"
		CGO_ENABLED=1 GOOS="$1" GOARCH="$2" CC="$3" CGO_CFLAGS="-O2 $4" CGO_LDFLAGS="$5" \
			"$GO" build -buildmode=c-archive -trimpath \
			-ldflags "-s -w -X main.version=$version" \
			-o "$6" ./cmd/libneo
	)
}

build_macos() {
	local dir="$work/macos" libs=() arch goarch min="-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET"
	safe_rm_dir "$dir" "$work"
	for arch in "${mac_archs[@]}"; do
		goarch="$arch"
		[ "$arch" = x86_64 ] && goarch=amd64
		echo "==> libneo: go build -buildmode=c-archive (macos $arch, $version)"
		go_build darwin "$goarch" "xcrun --sdk macosx clang -arch $arch" "$min" "$min" "$dir/$arch/libneo.a"
		libs+=("$dir/$arch/libneo.a")
	done
	if [ "${#libs[@]}" -gt 1 ]; then
		lipo -create "${libs[@]}" -output "$dir/libneo.tmp.a"
	else
		cp "${libs[0]}" "$dir/libneo.tmp.a"
	fi

	local host
	host="$(uname -m)"
	echo "==> libneo: ABI check (abi_check.c against libneo.h, $host)"
	xcrun clang -arch "$host" "$min" -Wall -Werror \
		-I "$work/include" "$root/server/cmd/libneo/testdata/abi_check.c" "$dir/libneo.tmp.a" \
		-framework CoreFoundation -framework Security -lresolv -o "$dir/abi_check"
	"$dir/abi_check"
	mv "$dir/libneo.tmp.a" "$dir/libneo.a"
	line macos >"$dir/line"
	echo "${mac_archs[*]}" >"$dir/archs"
}

build_ios() {
	local slice="$1" dir="$work/$1" sdk triple sysroot
	case "$slice" in
	ios-arm64) sdk=iphoneos triple="arm64-apple-ios$ios_min" ;;
	ios-arm64-simulator) sdk=iphonesimulator triple="arm64-apple-ios$ios_min-simulator" ;;
	esac
	sysroot="$(xcrun --sdk "$sdk" --show-sdk-path)" || {
		echo "libneo.sh: no $sdk SDK (Xcode's iOS platform: xcodebuild -downloadPlatform iOS)" >&2
		exit 1
	}
	safe_rm_dir "$dir" "$work"
	echo "==> libneo: go build -buildmode=c-archive ($slice, $version)"
	# GOOS=ios for both: the -target in CC picks the platform, and Go's linker
	# copies it (IOS or IOSSIMULATOR) from the cgo objects.
	go_build ios arm64 "$(xcrun --sdk "$sdk" -f clang)" "-target $triple -isysroot $sysroot" \
		"-target $triple -isysroot $sysroot" "$dir/libneo.tmp.a"
	echo "==> libneo: ABI check ($slice: abi_check.c compiled and linked, not run)"
	xcrun --sdk "$sdk" clang -target "$triple" -isysroot "$sysroot" -Wall -Werror \
		-I "$work/include" "$root/server/cmd/libneo/testdata/abi_check.c" "$dir/libneo.tmp.a" \
		-framework CoreFoundation -framework Security -lresolv -o "$dir/abi_check"
	mv "$dir/libneo.tmp.a" "$dir/libneo.a"
	line "$slice" >"$dir/line"
}

changed=0
for slice in "${want[@]}"; do
	if [ "$slice" = macos ] && current macos "${mac_archs[*]}"; then
		echo "==> libneo: macos slice up to date ($(cat "$work/macos/archs"), $version)"
	elif [ "$slice" != macos ] && current "$slice"; then
		echo "==> libneo: $slice slice up to date ($version)"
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
	elif [ -e "$work/$slice/libneo.a" ]; then
		echo "==> libneo: leaving out the stale $slice slice (its own build brings it back)"
	fi
done

# The xcframework is current when it holds exactly these slices and is newer
# than each of their archives.
have="$(cat "$work/slices" 2>/dev/null || true)"
if [ "$changed" = 0 ] && [ -f "$out/Info.plist" ] && [ "$have" = "${slices[*]}" ] &&
	[ -z "$(for s in "${slices[@]}"; do find "$work/$s/libneo.a" -newer "$out/Info.plist"; done)" ]; then
	echo "==> libneo: ${out#"$root"/} up to date (${slices[*]})"
	exit 0
fi

args=()
for slice in "${slices[@]}"; do
	args+=(-library "$work/$slice/libneo.a" -headers "$work/include")
done
mkdir -p "$here/Frameworks"
safe_rm_dir "$out" "$here/Frameworks"
xcodebuild -create-xcframework "${args[@]}" -output "$out" >/dev/null
echo "${slices[*]}" >"$work/slices"
echo "==> libneo: ${out#"$root"/} (${slices[*]})"
