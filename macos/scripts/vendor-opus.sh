#!/usr/bin/env bash
# Re-vendor libopus into macos/Sources/COpus from the official release tarball.
#
# Downloads opus-$VERSION.tar.gz from downloads.xiph.org, checks it against
# the SHA-256 below, and copies in only what a float build of the library
# needs (the source lists of celt_sources.mk, silk_sources.mk and
# opus_sources.mk without the x86 / ARM / DNN extras, and the headers next to
# them). config/config.h, module notes and the Swift package settings are
# ours and are left alone. Run it only to move to a new release (then update
# VERSION, SHA256 and COpus/VERSION's text).
set -euo pipefail

VERSION=1.5.2
SHA256=65c1d2f78b9f2fb20082c38cbe47c951ad5839345876e46941612ee87f9a7ce1

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dst="$here/Sources/COpus"
. "$here/../scripts/lib/safe-rm.sh"
tmp="$(safe_mktemp_dir)"
trap 'safe_rm_tmp "$tmp"' EXIT

tarball="opus-$VERSION.tar.gz"
curl -fsSL --retry 3 -o "$tmp/$tarball" "https://downloads.xiph.org/releases/opus/$tarball"
got="$(shasum -a 256 "$tmp/$tarball" | awk '{ print $1 }')"
[ "$got" = "$SHA256" ] || { echo "vendor-opus.sh: $tarball has SHA-256 $got, expected $SHA256" >&2; exit 1; }
tar -C "$tmp" -xzf "$tmp/$tarball"
src="$tmp/opus-$VERSION"

# The names in one variable of an automake source list (VAR = \ a.c \ b.c).
list() { awk -v v="$2" '$1 == v && $2 == "=" { on = 1; next } on { if ($1 == "") exit; gsub(/\\/, ""); if ($1 != "") print $1 }' "$src/$1"; }

# include/neo_opus_ctl.h is ours (typed ctl wrappers for Swift): keep it.
find "$dst/include" -name 'opus*.h' -delete 2>/dev/null || true
for d in celt silk src; do safe_rm_dir "$dst/$d" "$dst"; done
mkdir -p "$dst/include" "$dst/celt" "$dst/silk/float" "$dst/src"
for f in $(list celt_sources.mk CELT_SOURCES) $(list silk_sources.mk SILK_SOURCES) \
	$(list silk_sources.mk SILK_SOURCES_FLOAT) $(list opus_sources.mk OPUS_SOURCES) \
	$(list opus_sources.mk OPUS_SOURCES_FLOAT); do
	cp "$src/$f" "$dst/$f"
done
cp "$src"/celt/*.h "$dst/celt/"
cp "$src"/silk/*.h "$dst/silk/"
cp "$src"/silk/float/*.h "$dst/silk/float/"
cp "$src"/src/*.h "$dst/src/"
# The public API (the module's umbrella directory)...
cp "$src"/include/{opus.h,opus_defines.h,opus_types.h,opus_multistream.h,opus_projection.h} "$dst/include/"
# ...but not the custom-modes API, which this build leaves out: celt.h
# includes it, so it sits beside it instead.
cp "$src/include/opus_custom.h" "$dst/celt/"
cp "$src/COPYING" "$dst/COPYING"
cat >"$dst/VERSION" <<EOF
libopus $VERSION
source: https://downloads.xiph.org/releases/opus/$tarball
sha256: $SHA256
vendored by macos/scripts/vendor-opus.sh (float build, no SIMD, no DNN; config/config.h)
EOF
echo "vendored libopus $VERSION into ${dst#"$here"/}"
