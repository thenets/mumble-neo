#!/usr/bin/env bash
# Assemble macos/build/Mumble Neo.app from the SwiftPM build of NeoApp and
# sign it with the hardened runtime.
#
#   macos/scripts/bundle.sh                       the debug build (make macos)
#   CONFIG=release UNIVERSAL=1 macos/scripts/bundle.sh   (make macos-dist)
#
# It does not build: run `swift build` with the same CONFIG / UNIVERSAL first
# (the Makefile does). The signature is ad hoc unless MACOS_SIGN_IDENTITY
# names a certificate; in the test VM a stable identity keeps the Keychain's
# per-app access across rebuilds.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(cd "$here/.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"
CONFIG="${CONFIG:-debug}"

flags=(-c "$CONFIG")
[ "${UNIVERSAL:-}" = 1 ] && flags+=(--arch arm64 --arch x86_64)
bin="$(cd "$here" && swift build "${flags[@]}" --show-bin-path)"
[ -x "$bin/NeoApp" ] || { echo "bundle.sh: no $bin/NeoApp; run swift build ${flags[*]} first" >&2; exit 1; }

app="$here/build/Mumble Neo.app"
mkdir -p "$here/build"
safe_rm_dir "$app" "$here/build"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$bin/NeoApp" "$app/Contents/MacOS/MumbleNeo"
cp "$here/Resources/Info.plist" "$app/Contents/Info.plist"
cp "$here/Resources/AppIcon.icns" "$app/Contents/Resources/"
# SwiftPM resource bundles of the dependencies (privacy manifests).
for b in "$bin"/*.bundle; do
	[ -e "$b" ] && cp -R "$b" "$app/Contents/Resources/"
done

# The version: NEO_VERSION (make release-build), else the newest tag.
tag="$(cd "$root" && git describe --tags --abbrev=0 2>/dev/null || true)"
short="${NEO_VERSION:-${tag#v}}"
[[ "$short" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]] || short=0.0.0
build="$(cd "$root" && git rev-list --count HEAD 2>/dev/null || echo 0)"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $short" -c "Set :CFBundleVersion $build" "$app/Contents/Info.plist"
printf 'APPL????' >"$app/Contents/PkgInfo"

identity="${MACOS_SIGN_IDENTITY:--}"
codesign --force --options runtime --timestamp=none \
	--entitlements "$here/Resources/NeoApp.entitlements" -s "$identity" "$app"
codesign --verify --strict "$app"
echo "==> ${app#"$root"/} ($CONFIG, $(lipo -archs "$app/Contents/MacOS/MumbleNeo"), signed: ${identity/#-/ad hoc})"
