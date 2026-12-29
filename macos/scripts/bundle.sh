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
resources="$app/Contents/Resources"
# The Rust client core's notices last (rust-core.yml compares the tail).
reports=("$root/licenses/native/THIRD_PARTY_NOTICES.txt" "$root/licenses/apple/SWIFT_NOTICES.txt" "$root/licenses/apple/SPARKLE_NOTICES.txt"
	"$root/licenses/core/RUST_NOTICES.txt")
cat "${reports[@]}" > "$resources/THIRD_PARTY_NOTICES.txt"
textutil -convert rtf -format txt -encoding UTF-8 -output "$resources/Credits.rtf" "$resources/THIRD_PARTY_NOTICES.txt"
# SwiftPM resource bundles of the dependencies (privacy manifests).
for b in "$bin"/*.bundle; do
	[ -e "$b" ] && cp -R "$b" "$app/Contents/Resources/"
done

# The version: NEO_VERSION (make release-build), else the newest tag.
tag="$(cd "$root" && git describe --tags --abbrev=0 2>/dev/null || true)"
short="${NEO_VERSION:-${tag#v}}"
[[ "$short" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]] || short=0.0.0
# The build number (CFBundleVersion, what Sparkle compares): the commit
# count, or NEO_BUILD to make an older or newer build for an update test.
build="${NEO_BUILD:-$(cd "$root" && git rev-list --count HEAD 2>/dev/null || echo 0)}"
[[ "$build" =~ ^[0-9]+$ ]] || { echo "bundle.sh: NEO_BUILD must be a number, not $build" >&2; exit 1; }
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $short" -c "Set :CFBundleVersion $build" "$app/Contents/Info.plist"
printf 'APPL????' >"$app/Contents/PkgInfo"

identity="${MACOS_SIGN_IDENTITY:--}"
# A secure timestamp (Apple's server, so it needs the network) only with a
# certificate: notarization requires one, and an ad hoc signature has no use
# for it.
timestamp=--timestamp
[ "$identity" = - ] && timestamp=--timestamp=none
sign() { codesign --force --options runtime "$timestamp" -s "$identity" "$@"; }

# Sparkle (self-update, docs/macos.md "Updates"): SwiftPM leaves the
# framework next to the binary, and the app finds it through the rpath
# @executable_path/../Frameworks (Package.swift). ditto keeps the
# framework's symlinks. The XPC services are only for sandboxed apps
# (SUEnableInstallerLauncherService / SUEnableDownloaderService, both off
# here), so they are left out, as Sparkle's docs allow.
fw="$app/Contents/Frameworks/Sparkle.framework"
[ -d "$bin/Sparkle.framework" ] || { echo "bundle.sh: no $bin/Sparkle.framework; run swift build ${flags[*]} first" >&2; exit 1; }
mkdir -p "$app/Contents/Frameworks"
ditto "$bin/Sparkle.framework" "$fw"
[ -d "$fw/Versions/B/XPCServices" ] && safe_rm_dir "$fw/Versions/B/XPCServices" "$fw/Versions/B"
[ -L "$fw/XPCServices" ] && rm "$fw/XPCServices"
# Inside out, never --deep (Sparkle's "Sandboxing" guide): the helpers,
# then the framework, then the app. Each gets the same identity, so with a
# Developer ID they all carry the app's Team ID.
sign "$fw/Versions/B/Autoupdate"
sign "$fw/Versions/B/Updater.app"
sign "$fw"

# Entitlements. An ad hoc signature has no Team ID, and the hardened
# runtime's library validation then refuses to map the ad hoc Sparkle
# framework into the app ("different Team IDs"). So only an ad hoc build
# adds com.apple.security.cs.disable-library-validation, and only to the
# app's main executable; a build signed with MACOS_SIGN_IDENTITY signs the
# framework with the same Team ID and keeps library validation.
entitlements="$here/Resources/NeoApp.entitlements"
if [ "$identity" = - ]; then
	adhoc="$(safe_mktemp_dir)"
	trap 'safe_rm_tmp "$adhoc"' EXIT
	cp "$entitlements" "$adhoc/NeoApp.entitlements"
	/usr/libexec/PlistBuddy -c "Add :com.apple.security.cs.disable-library-validation bool true" "$adhoc/NeoApp.entitlements" >/dev/null
	entitlements="$adhoc/NeoApp.entitlements"
fi
sign --entitlements "$entitlements" "$app"
codesign --verify --deep --strict "$app"
echo "==> ${app#"$root"/} ($CONFIG, $(lipo -archs "$app/Contents/MacOS/MumbleNeo"), signed: ${identity/#-/ad hoc})"
