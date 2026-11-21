# libvpx's source, shared by dotnet/scripts/native.sh (the .NET clients'
# neovpx) and macos/scripts/vpx.sh (the macOS app's NeoVpx.xcframework):
# a pinned release tarball, fetched once into dotnet/native/src/ (checked
# against its SHA-256) and extracted there once per version.
#
# Sourced, not run. Needs $root (the repository) and scripts/lib/safe-rm.sh
# already sourced; defines vpx_version, vpx_sha256, vpx_url, vpx_src, sha256
# and fetch_vpx.

vpx_version=1.17.0
vpx_sha256=1020f184046187baa2985dbde38e0691f49c44088bca7a1842b0236c6081dc0a
vpx_url="https://github.com/webmproject/libvpx/archive/refs/tags/v$vpx_version.tar.gz"
vpx_cache="$root/dotnet/native/src"
vpx_src="$vpx_cache/libvpx-$vpx_version"

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{ print $1 }'; }

fetch_vpx() {
	local tar="$vpx_cache/libvpx-$vpx_version.tar.gz" tmp
	mkdir -p "$vpx_cache"
	if [ ! -f "$tar" ] || [ "$(sha256 "$tar")" != "$vpx_sha256" ]; then
		echo "==> libvpx $vpx_version: downloading $vpx_url"
		curl -fsSL --retry 3 -o "$tar.part" "$vpx_url"
		if [ "$(sha256 "$tar.part")" != "$vpx_sha256" ]; then
			echo "${0##*/}: $vpx_url: SHA-256 $(sha256 "$tar.part"), want $vpx_sha256" >&2
			return 1
		fi
		mv "$tar.part" "$tar"
		[ ! -e "$vpx_src" ] || safe_rm_dir "$vpx_src" "$vpx_cache"
	fi
	# .extracted marks a complete extraction (and is the source's mtime for stale).
	if [ ! -f "$vpx_src/.extracted" ]; then
		[ ! -e "$vpx_src" ] || safe_rm_dir "$vpx_src" "$vpx_cache"
		tmp="$vpx_cache/.extract-$$"
		mkdir -p "$tmp"
		tar -xzf "$tar" -C "$tmp"
		mv "$tmp/libvpx-$vpx_version" "$vpx_src"
		safe_rm_dir "$tmp" "$vpx_cache"
		touch "$vpx_src/.extracted"
	fi
}
