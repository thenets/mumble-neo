#!/usr/bin/env bash
# Print the path of a protoc 3.21.12, the version the committed generated code
# was made with (`make proto`, `make proto-check`).
#
# A protoc on PATH that reports exactly that version is used as it is (CI
# installs Ubuntu Noble's protobuf-compiler, which is 3.21.12). Otherwise the
# official release zip for this OS and architecture is downloaded from
# GitHub, checked against the SHA-256 below, and unpacked into
# .tools/protoc-3.21.12/ at the repository root; later runs reuse it.
# Homebrew's protoc is newer and stamps a different version into every
# generated file, so it is never used.
#
# Progress goes to stderr; stdout is only the path. Exit 1 when no protoc can
# be had (unsupported platform, no network, digest mismatch).
set -euo pipefail

VERSION=3.21.12
# The release tags drop the "3." since protobuf 21.
TAG=21.12

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$root/scripts/lib/safe-rm.sh"
dir="$root/.tools/protoc-$VERSION"
bin="$dir/bin/protoc"

if command -v protoc >/dev/null 2>&1 && [ "$(protoc --version 2>/dev/null)" = "libprotoc $VERSION" ]; then
	command -v protoc
	exit 0
fi
if [ -x "$bin" ] && [ "$("$bin" --version 2>/dev/null)" = "libprotoc $VERSION" ]; then
	echo "$bin"
	exit 0
fi

case "$(uname -s)-$(uname -m)" in
	Linux-x86_64) plat=linux-x86_64 sum=3a4c1e5f2516c639d3079b1586e703fc7bcfa2136d58bda24d1d54f949c315e8 ;;
	Linux-aarch64 | Linux-arm64) plat=linux-aarch_64 sum=2dd17f75d66a682640b136e31848da9fb2eefe68d55303baf8b32617374f6711 ;;
	Darwin-arm64) plat=osx-aarch_64 sum=96839af0caed64352442fc8236f4bdf7c1cd6efcfaa98fa5db37307a73fc7c70 ;;
	Darwin-x86_64) plat=osx-x86_64 sum=9448ff40278504a7ae5139bb70c962acc78c32d8fc54b4890a55c14c68b9d10a ;;
	*) echo "protoc.sh: no protoc $VERSION build for $(uname -s) $(uname -m); install it and put it on PATH" >&2; exit 1 ;;
esac

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{ print $1 }'; }

zip="protoc-$TAG-$plat.zip"
url="https://github.com/protocolbuffers/protobuf/releases/download/v$TAG/$zip"
tmp="$(safe_mktemp_dir)"
trap 'safe_rm_tmp "$tmp"' EXIT
echo "protoc.sh: downloading $url" >&2
curl -fsSL --retry 3 -o "$tmp/$zip" "$url"
got="$(sha256 "$tmp/$zip")"
if [ "$got" != "$sum" ]; then
	echo "protoc.sh: $zip has SHA-256 $got, expected $sum; refusing it" >&2
	exit 1
fi
mkdir -p "$tmp/x"
if command -v unzip >/dev/null 2>&1; then
	unzip -q "$tmp/$zip" -d "$tmp/x"
else
	python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$tmp/$zip" "$tmp/x"
fi
chmod +x "$tmp/x/bin/protoc"
mkdir -p "$root/.tools"
safe_rm_dir "$dir" "$root/.tools"
mv "$tmp/x" "$dir"
echo "protoc.sh: installed $("$bin" --version) in ${dir#"$root"/}" >&2
echo "$bin"
