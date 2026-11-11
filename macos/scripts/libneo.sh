#!/usr/bin/env bash
# Build macos/Frameworks/LibNeo.xcframework: server/cmd/libneo as a static
# library (go build -buildmode=c-archive) with the hand-written libneo.h and
# module.modulemap (module LibNeo) as its headers, not the header Go writes.
#
#   macos/scripts/libneo.sh              arm64 (the dev build)
#   UNIVERSAL=1 macos/scripts/libneo.sh  arm64 + x86_64, lipo'd (make macos-dist)
#
# After the build, server/cmd/libneo/testdata/abi_check.c is compiled against
# libneo.h, linked with the archive and run: every prototype in the header
# must resolve, and the echo must come back through the dispatcher.
#
# Environment: GO (go), LIBNEO_VERSION (default: git describe), and
# MACOSX_DEPLOYMENT_TARGET (15.0).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(cd "$here/.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"
GO="${GO:-go}"
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"
version="${LIBNEO_VERSION:-$(cd "$root" && git describe --tags --always --dirty 2>/dev/null || echo dev)}"

archs=(arm64)
[ "${UNIVERSAL:-}" = 1 ] && archs=(arm64 x86_64)

work="$here/build/libneo"
out="$here/Frameworks/LibNeo.xcframework"
mkdir -p "$here/build"
safe_rm_dir "$work" "$here/build"
mkdir -p "$work/include"

libs=()
for arch in "${archs[@]}"; do
	goarch="$arch"
	[ "$arch" = x86_64 ] && goarch=amd64
	echo "==> libneo: go build -buildmode=c-archive ($arch, $version)"
	(
		cd "$root/server"
		CGO_ENABLED=1 GOOS=darwin GOARCH="$goarch" \
			CC="xcrun --sdk macosx clang -arch $arch" \
			CGO_CFLAGS="-O2 -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" \
			CGO_LDFLAGS="-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" \
			"$GO" build -buildmode=c-archive -trimpath \
			-ldflags "-s -w -X main.version=$version" \
			-o "$work/$arch/libneo.a" ./cmd/libneo
	)
	libs+=("$work/$arch/libneo.a")
done

if [ "${#libs[@]}" -gt 1 ]; then
	mkdir -p "$work/universal"
	lipo -create "${libs[@]}" -output "$work/universal/libneo.a"
	lib="$work/universal/libneo.a"
else
	lib="${libs[0]}"
fi

cp "$root/server/cmd/libneo/libneo.h" "$root/server/cmd/libneo/module.modulemap" "$work/include/"

host="$(uname -m)"
echo "==> libneo: ABI check (abi_check.c against libneo.h, $host)"
xcrun clang -arch "$host" -mmacosx-version-min="$MACOSX_DEPLOYMENT_TARGET" -Wall -Werror \
	-I "$work/include" "$root/server/cmd/libneo/testdata/abi_check.c" "$lib" \
	-framework CoreFoundation -framework Security -lresolv -o "$work/abi_check"
"$work/abi_check"

mkdir -p "$here/Frameworks"
safe_rm_dir "$out" "$here/Frameworks"
xcodebuild -create-xcframework -library "$lib" -headers "$work/include" -output "$out" >/dev/null
echo "==> libneo: ${out#"$root"/} ($(lipo -archs "$lib"))"
