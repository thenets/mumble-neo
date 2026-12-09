#!/usr/bin/env bash
# Build the Flatpak of the native Linux client and export it as a single-file
# bundle. Runs on Linux (the VM: make linux-flatpak), from a checkout that has
# dotnet/native/linux-<rid>/ (dotnet/scripts/native.sh; sync.sh sends it).
#
#   linux/packaging/flatpak.sh [aarch64|x86_64]
#       -> linux/dist/MumbleNeo-<version>-<arch>.flatpak
#
# x86_64 on an aarch64 machine builds under qemu-user (binfmt), against the
# x86_64 runtime, SDK and dotnet9 extension, which it installs (--user) when
# they are missing. Built, not run. The emulated dotnet fails there (MSBuild
# throws evaluating GetTargetFrameworkVersion under qemu), so for a cross
# build the app is published here first, with this machine's dotnet
# (-r linux-x64), into build/prebuilt-<arch>/, which the manifest copies in
# instead of running dotnet publish.
#
# State (gitignored) lives in linux/packaging/build/: flatpak-builder's cache
# and build dirs per arch, and the local OSTree repo the bundle comes from.
#
# Environment: VERSION (default: git describe, else build/meta/version as the
# caller wrote it, else "dev"), NEO_BUILD (the release build the app compares
# with the manifest's, written to build/meta/build for the manifest; 0 = a
# development build), FLATPAK_INSTALL=1 also installs the result for the user
# (flatpak install --user --reinstall the bundle).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
arch="${1:-$(uname -m)}"
case "$arch" in
aarch64 | arm64) arch=aarch64 rid=linux-arm64 ;;
x86_64 | amd64 | x64) arch=x86_64 rid=linux-x64 ;;
*) echo "flatpak.sh: unsupported arch $arch" >&2; exit 2 ;;
esac
[ "$(uname -s)" = Linux ] || { echo "flatpak.sh: builds on Linux only (make linux-flatpak runs it in the VM)" >&2; exit 1; }
for f in libneo.so libopus.so libneovpx.so; do
	[ -f "$root/dotnet/native/$rid/$f" ] || { echo "flatpak.sh: dotnet/native/$rid/$f missing (dotnet/scripts/native.sh $rid on the host)" >&2; exit 1; }
done

. "$root/scripts/lib/safe-rm.sh"
build="$here/build"
mkdir -p "$build/meta" "$root/linux/dist"
version="${VERSION:-}"
[ -n "$version" ] || version="$(git -C "$root" describe --tags --always --dirty 2>/dev/null || true)"
[ -n "$version" ] || version="$(cat "$build/meta/version" 2>/dev/null || true)"
[ -n "$version" ] || version=dev
version="${version#v}"
printf '%s\n' "$version" >"$build/meta/version"
neo_build="${NEO_BUILD:-0}"
case "$neo_build" in '' | *[!0-9]*) echo "flatpak.sh: NEO_BUILD must be a number (got '$neo_build')" >&2; exit 2 ;; esac
printf '%s\n' "$neo_build" >"$build/meta/build"
echo "flatpak.sh: $version, build $neo_build"

# The x86_64 runtime, SDK and extension, for a cross build.
if [ "$arch" != "$(uname -m)" ]; then
	[ -e "/proc/sys/fs/binfmt_misc/qemu-$arch" ] || { echo "flatpak.sh: no qemu-$arch binfmt handler (dnf install qemu-user-static)" >&2; exit 1; }
	for ref in org.gnome.Platform//48 org.gnome.Sdk//48 org.freedesktop.Sdk.Extension.dotnet9//24.08; do
		flatpak info --arch="$arch" "$ref" >/dev/null 2>&1 ||
			flatpak install --user --noninteractive --arch="$arch" flathub "$ref"
	done
fi

# The cross build's publish (see above); an empty directory otherwise.
prebuilt="$build/prebuilt-$arch"
safe_rm_dir "$prebuilt" "$build"
mkdir -p "$prebuilt"
if [ "$arch" != "$(uname -m)" ]; then
	DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 MSBUILDDISABLENODEREUSE=1 DOTNET_CLI_USE_MSBUILD_SERVER=0 \
		dotnet publish "$root/linux/src/Neo.Linux.App/Neo.Linux.App.csproj" -c Release -r "$rid" --self-contained \
		-p:DebugType=None -p:Version="$(printf '%s' "$version" | sed 's/[^0-9.].*//; s/^$/0.0.0/')" \
		-p:InformationalVersion="$version" -p:NeoBuild="$neo_build" -nodeReuse:false -clp:ErrorsOnly -v:q -o "$prebuilt"
	rm -f "$prebuilt/libneo_apm.so" # the manifest's own is in /app/lib
fi

cd "$here"
flatpak-builder --arch="$arch" --force-clean --disable-rofiles-fuse \
	--state-dir="$build/state" --repo="$build/repo" \
	"$build/build-dir-$arch" org.thenets.MumbleNeo.yml
out="$root/linux/dist/MumbleNeo-$version-$arch.flatpak"
flatpak build-bundle --arch="$arch" --runtime-repo=https://dl.flathub.org/repo/flathub.flatpakrepo \
	"$build/repo" "$out" org.thenets.MumbleNeo master
echo "built $out ($(du -h "$out" | cut -f1))"

if [ "${FLATPAK_INSTALL:-}" = 1 ] && [ "$arch" = "$(uname -m)" ]; then
	flatpak install --user --noninteractive --reinstall --bundle "$out"
fi
