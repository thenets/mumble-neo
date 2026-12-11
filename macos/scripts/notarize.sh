#!/usr/bin/env bash
# Sends a Developer ID signed .dmg to Apple's notary service, waits for the
# verdict, staples the ticket to the image and checks that Gatekeeper accepts
# both the image and the app inside it.
#
#   MACOS_NOTARY_PROFILE=<profile> macos/scripts/notarize.sh <file.dmg>
#   MACOS_NOTARY_KEY=<AuthKey.p8> MACOS_NOTARY_KEY_ID=<id> MACOS_NOTARY_ISSUER=<issuer> \
#       macos/scripts/notarize.sh <file.dmg>
#
# <profile> is a notarytool keychain profile, made once with
#   xcrun notarytool store-credentials <profile> --key <AuthKey.p8> --key-id <id> --issuer <issuer>
# (an App Store Connect API key), so no password is in the environment or in
# this repository. Without a profile, the same API key can be given directly:
# MACOS_NOTARY_KEY is the path of the .p8 file (CI writes the secret to a
# temporary file, native-release.yml). Stapling rewrites the image: run this
# before the file is hashed or signed for the update feed (make macos-dist
# does).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(cd "$here/.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"

dmg="${1:?usage: notarize.sh <file.dmg>}"
# notarytool's credentials: the keychain profile, else the API key's three parts.
if [ -n "${MACOS_NOTARY_PROFILE:-}" ]; then
	auth=(--keychain-profile "$MACOS_NOTARY_PROFILE")
elif [ -n "${MACOS_NOTARY_KEY:-}" ]; then
	[ -f "$MACOS_NOTARY_KEY" ] || { echo "notarize.sh: MACOS_NOTARY_KEY: no file $MACOS_NOTARY_KEY" >&2; exit 1; }
	[ -n "${MACOS_NOTARY_KEY_ID:-}" ] && [ -n "${MACOS_NOTARY_ISSUER:-}" ] ||
		{ echo "notarize.sh: MACOS_NOTARY_KEY needs MACOS_NOTARY_KEY_ID and MACOS_NOTARY_ISSUER" >&2; exit 1; }
	auth=(--key "$MACOS_NOTARY_KEY" --key-id "$MACOS_NOTARY_KEY_ID" --issuer "$MACOS_NOTARY_ISSUER")
else
	echo "notarize.sh: set MACOS_NOTARY_PROFILE (a notarytool keychain profile) or MACOS_NOTARY_KEY, MACOS_NOTARY_KEY_ID and MACOS_NOTARY_ISSUER (an App Store Connect API key)" >&2
	exit 1
fi
[ -f "$dmg" ] || { echo "notarize.sh: no $dmg" >&2; exit 1; }

# The service only accepts a Developer ID signature with a secure timestamp;
# say so here instead of after the upload.
# (Into a variable first: grep -q in a pipeline would end codesign early,
# and pipefail would then report a failure for a correctly signed image.)
signature="$(codesign -dvv "$dmg" 2>&1 || true)"
if ! grep -q '^Authority=Developer ID Application' <<<"$signature"; then
	echo "notarize.sh: $dmg is not signed with a Developer ID Application certificate (build with MACOS_SIGN_IDENTITY)" >&2
	exit 1
fi

tmp="$(safe_mktemp_dir)"
trap 'safe_rm_tmp "$tmp"' EXIT

echo "==> notarizing ${dmg##*/} (this waits for Apple, usually a few minutes)"
xcrun notarytool submit "$dmg" "${auth[@]}" --wait --output-format json >"$tmp/submit.json" || true
id="$(/usr/bin/plutil -extract id raw -o - "$tmp/submit.json" 2>/dev/null || true)"
status="$(/usr/bin/plutil -extract status raw -o - "$tmp/submit.json" 2>/dev/null || true)"
if [ "$status" != Accepted ]; then
	echo "notarize.sh: not accepted (status: ${status:-none})" >&2
	cat "$tmp/submit.json" >&2 || true
	# Apple's log names each file it refused and why.
	[ -n "$id" ] && xcrun notarytool log "$id" "${auth[@]}" >&2 || true
	exit 1
fi

xcrun stapler staple "$dmg"
xcrun stapler validate "$dmg"

# What a user's Mac will decide: the image, then the app in it.
spctl --assess --type open --context context:primary-signature --verbose=2 "$dmg"
mnt="$tmp/mnt"
mkdir "$mnt"
hdiutil attach -quiet -nobrowse -readonly -mountpoint "$mnt" "$dmg"
ok=0
spctl --assess --type execute --verbose=2 "$mnt/Mumble Neo.app" || ok=1
hdiutil detach -quiet "$mnt"
[ "$ok" = 0 ] || { echo "notarize.sh: Gatekeeper refuses the app inside the image" >&2; exit 1; }
echo "==> ${dmg##*/}: notarized, stapled, accepted by Gatekeeper"
