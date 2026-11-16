#!/usr/bin/env bash
# Downloads what the Windows test VM is installed from, into
# $NEO_WINVM_CACHE (see lib.sh), and checks them:
#
#   win11-arm64.iso  Windows 11 ARM64, English (United States), straight from
#                    Microsoft's software-download API (the flow Fido/Mido use),
#                    checked against the SHA-256 Microsoft publishes on
#                    microsoft.com/software-download/windows11arm64.
#   virtio-win.iso   the virtio drivers (NetKVM for the NIC, ARM64 builds),
#                    a pinned release from fedorapeople.org, checked against
#                    the SHA-256 pinned below.
#   OpenSSH-ARM64.msi  Win32-OpenSSH (Microsoft's GitHub release), installed by
#                    the first-logon script from the unattend ISO, so SSH needs
#                    neither Windows Update nor the network. Pinned, checked
#                    against the SHA-256 GitHub records for the release asset.
#
# The downloads are data: nothing inside them is executed on the host.
# Re-running is cheap: a file that already verifies is kept.
#
# If Microsoft refuses the scripted download ("Sentinel marked this request as
# rejected", usually by IP reputation), the script stops and says where to save
# a browser-downloaded ISO; it never falls back to a mirror.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

LANG_SKU="${NEO_WINVM_LANG:-English}"           # Skus[].Language in the API
LANG_HASH="${NEO_WINVM_LANG_HASH:-English}"     # first column of the hash table
VIRTIO_VER="0.1.302"
# fedorapeople publishes no hash for the ISO itself: this pin is the SHA-256 of
# the file as first downloaded over HTTPS (2026-11-16). Bump both together.
VIRTIO_SHA256="${NEO_VIRTIO_SHA256:-303f7ae40dad495d6ae474fdc571df58958a4dbc5c37a522d80f9a203867949d}"

OPENSSH_URL="https://github.com/PowerShell/Win32-OpenSSH/releases/download/10.4.0.0p1-Preview/OpenSSH-ARM64-v10.4.0.0.msi"
OPENSSH_SHA256="75fa139d8975eedb706d9180f454e2148af09d417692825f383fe00610b00e21"

PAGE="https://www.microsoft.com/en-us/software-download/windows11arm64"
API="https://www.microsoft.com/software-download-connector/api"
PROFILE="606624d44113"
UA="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"

mkdir -p "$NEO_WINVM_CACHE"
work="$NEO_WINVM_CACHE/.fetch"
mkdir -p "$work"

sha256() { shasum -a 256 "$1" | awk '{print toupper($1)}'; }
json() { python3 -I -c "$1" "$2"; }
# A progress bar on a terminal, quiet in logs.
progress() { if [ -t 2 ]; then echo --progress-bar; else echo -sS; fi; }

# fetch_pinned URL FILE SHA256: downloads URL to FILE unless FILE already has SHA256.
fetch_pinned() {
	local url="$1" out="$2" want
	want="$(echo "$3" | tr 'a-f' 'A-F')"
	if [ -f "$out" ] && [ "$(sha256 "$out")" = "$want" ]; then
		echo "   $out already verified"; return 0
	fi
	curl -fL $(progress) -C - --retry 5 --retry-all-errors -o "$out.part" "$url"
	local got
	got="$(sha256 "$out.part")"
	[ "$got" = "$want" ] || winvm_die "SHA-256 mismatch for $out.part: got $got, want $want"
	mv "$out.part" "$out"
	echo "   verified $out"
}

fetch_windows() {
	local iso="$NEO_WINVM_CACHE/win11-arm64.iso"
	echo "== Windows 11 ARM64 ($LANG_SKU)"
	curl -fsSL -A "$UA" -o "$work/page.html" "$PAGE"
	local edition want
	edition="$(grep -oE '<option value="[0-9]+">Windows 11[^<]*Arm64' "$work/page.html" | head -1 | grep -oE '[0-9]+' | head -1)"
	[ -n "$edition" ] || winvm_die "no product edition on $PAGE (page layout changed?)"
	want="$(grep -oE "<td>$LANG_HASH +64-bit</td><td>[A-F0-9]{64}" "$work/page.html" | grep -oE '[A-F0-9]{64}' | head -1)"
	[ -n "$want" ] || winvm_die "no published SHA-256 for '$LANG_HASH' on $PAGE"
	echo "   edition $edition, published SHA-256 $want"

	if [ -f "$iso" ] && [ "$(sha256 "$iso")" = "$want" ]; then
		echo "   $iso already verified"; return 0
	fi

	# Session: register it with the tags and ov-df endpoints first, or the
	# link request is rejected by Microsoft's "Sentinel".
	local sid inst w rticks
	sid="$(uuidgen | tr 'A-Z' 'a-z')"
	inst="560dc9f3-1aa5-4a2f-b63c-9e18f8d0e175"
	curl -fsS -A "$UA" -o /dev/null "https://vlscppe.microsoft.com/tags?org_id=y6jn8c31&session_id=$sid"
	curl -fsS -A "$UA" -o "$work/mdt.js" "https://ov-df.microsoft.com/mdt.js?instanceId=$inst&PageId=si&session_id=$sid"
	w="$(grep -oE '[?&]w=[A-F0-9]+' "$work/mdt.js" | head -1 | cut -d= -f2)"
	rticks="$(grep -oE 'rticks="?\+?[0-9]+' "$work/mdt.js" | head -1 | grep -oE '[0-9]+$')"
	curl -fsS -A "$UA" -o /dev/null \
		"https://ov-df.microsoft.com/?session_id=$sid&CustomerId=$inst&PageId=si&w=$w&mdt=$(($(date +%s) * 1000))&rticks=$rticks"

	curl -fsS -A "$UA" -e "$PAGE" -o "$work/sku.json" \
		"$API/getskuinformationbyproductedition?profile=$PROFILE&ProductEditionId=$edition&SKU=undefined&friendlyFileName=undefined&Locale=en-US&sessionID=$sid"
	local sku
	sku="$(LANG_SKU="$LANG_SKU" json 'import json,os,sys
d=json.load(open(sys.argv[1]))
print(next((s["Id"] for s in d.get("Skus",[]) if s["Language"]==os.environ["LANG_SKU"]),""))' "$work/sku.json")"
	[ -n "$sku" ] || winvm_die "no SKU for language '$LANG_SKU' (see $work/sku.json)"

	curl -fsS -A "$UA" -e "$PAGE" -o "$work/links.json" \
		"$API/GetProductDownloadLinksBySku?profile=$PROFILE&productEditionId=undefined&SKU=$sku&friendlyFileName=undefined&Locale=en-US&sessionID=$sid"
	local url
	url="$(json 'import json,sys
d=json.load(open(sys.argv[1]))
print(next((o["Uri"] for o in d.get("ProductDownloadOptions",[]) if o["Uri"].split("?")[0].endswith(".iso")),""))' "$work/links.json")"
	if [ -z "$url" ]; then
		cat >&2 <<-EOF
		winvm: Microsoft refused the scripted download:
		$(cat "$work/links.json")

		Download "Windows 11 (multi-edition ISO for Arm64)", $LANG_SKU, in a browser from
		  $PAGE
		and save it as
		  $iso
		then run this script again: it verifies the file and fetches the drivers.
		EOF
		exit 2
	fi
	echo "   downloading ${url%%\?*}"
	# The link is only valid for 24 hours; -C - resumes a partial file.
	curl -fL $(progress) -A "$UA" -C - --retry 5 --retry-all-errors -o "$iso.part" "$url"
	local got
	got="$(sha256 "$iso.part")"
	[ "$got" = "$want" ] || winvm_die "SHA-256 mismatch for $iso.part: got $got, want $want"
	mv "$iso.part" "$iso"
	echo "   verified $iso"
}

fetch_virtio() {
	echo "== virtio-win $VIRTIO_VER"
	fetch_pinned "https://fedorapeople.org/groups/virt/virtio-win/direct-downloads/archive-virtio/virtio-win-$VIRTIO_VER-1/virtio-win-$VIRTIO_VER.iso" \
		"$NEO_WINVM_CACHE/virtio-win.iso" "$VIRTIO_SHA256"
}

fetch_openssh() {
	echo "== Win32-OpenSSH ARM64"
	fetch_pinned "$OPENSSH_URL" "$NEO_WINVM_CACHE/OpenSSH-ARM64.msi" "$OPENSSH_SHA256"
}

case "${1:-all}" in
	windows) fetch_windows ;;
	virtio) fetch_virtio ;;
	openssh) fetch_openssh ;;
	all) fetch_windows; fetch_virtio; fetch_openssh ;;
	*) winvm_die "usage: $0 [windows|virtio|openssh|all]" ;;
esac
