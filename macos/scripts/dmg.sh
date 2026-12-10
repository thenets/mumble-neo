#!/usr/bin/env bash
# Packs the bundled app (macos/build/Mumble Neo.app, from bundle.sh) into
# macos/dist/MumbleNeo-<version>.dmg, with an /Applications link beside it.
# The staging folder is a fresh scratch directory, removed through safe-rm.sh.
#
#   macos/scripts/dmg.sh <version>
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(cd "$here/.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"

version="${1:?usage: dmg.sh <version>}"
app="$here/build/Mumble Neo.app"
[ -d "$app" ] || { echo "dmg.sh: no $app; run bundle.sh first" >&2; exit 1; }

stage="$(safe_mktemp_dir)"
trap 'safe_rm_tmp "$stage"' EXIT
cp -R "$app" "$stage/"
ln -s /Applications "$stage/Applications"

mkdir -p "$here/dist"
out="$here/dist/MumbleNeo-$version.dmg"
hdiutil create -quiet -ov -fs HFS+ -format UDZO -volname "Mumble Neo" -srcfolder "$stage" "$out"
# With a certificate the image is signed too, so Gatekeeper can check it
# before it is opened and the notarization ticket can be stapled to it
# (notarize.sh). An ad hoc build leaves it unsigned, as before.
if [ -n "${MACOS_SIGN_IDENTITY:-}" ] && [ "$MACOS_SIGN_IDENTITY" != - ]; then
	codesign --force --timestamp -s "$MACOS_SIGN_IDENTITY" "$out"
	codesign --verify --strict "$out"
fi
du -sh "$out"
