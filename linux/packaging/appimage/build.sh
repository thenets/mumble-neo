#!/usr/bin/env bash
# Build the AppImage of the native Linux client. Runs on Linux (the VM: make
# linux-appimage), from a checkout that has dotnet/native/linux-<rid>/.
#
#   linux/packaging/appimage/build.sh [aarch64|x86_64]
#       -> linux/dist/MumbleNeo-<version>-<arch>.AppImage
#
# Two steps:
#   1. dotnet publish -r linux-<rid> --self-contained here, with this
#      machine's .NET SDK (a cross-RID publish, so the x86_64 one needs no
#      emulated dotnet), plus libneo.so, libopus.so and libneovpx.so;
#   2. container.sh in a podman Debian 13 container of the target arch (an
#      x86_64 one runs under qemu-user): GTK 4.18 + libadwaita 1.7 from
#      Debian, libneo_apm.so built against Debian's webrtc-audio-processing,
#      linuxdeploy + linuxdeploy-plugin-gtk bundle them, the AppImage is written.
#
# Why Debian 13 and not Ubuntu 24.04: the app needs libadwaita >= 1.7
# (Adw.ToggleGroup), and 24.04 has 1.5. Debian 13 has 1.7 and GTK 4.18, with
# glibc 2.41, which is the floor for the AppImage (docs/linux.md, "Packaging").
#
# The update information (docs/linux.md "Updates"): the AppImage carries
# zsync|https://dist.thenets.org/mumble-neo/<channel>/MumbleNeo-<arch>.AppImage.zsync
# (<arch> as the site names it: arm64, x86_64), so AppImageUpdate and Gear
# Lever can update it too; the app's own updater reads the signed manifest
# instead.
#
# Environment: VERSION (as flatpak.sh), NEO_BUILD (the release build the app
# compares with the manifest's; 0 = a development build), APPIMAGE_CHANNEL
# (the channel in the update information: stable, beta, or none to embed
# none; default stable), APPIMAGE_BASE (debian:trixie).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
arch="${1:-$(uname -m)}"
case "$arch" in
aarch64 | arm64) arch=aarch64 rid=linux-arm64 podarch=arm64 sitearch=arm64 ;;
x86_64 | amd64 | x64) arch=x86_64 rid=linux-x64 podarch=amd64 sitearch=x86_64 ;;
*) echo "appimage/build.sh: unsupported arch $arch" >&2; exit 2 ;;
esac
[ "$(uname -s)" = Linux ] || { echo "appimage/build.sh: builds on Linux only (make linux-appimage runs it in the VM)" >&2; exit 1; }
for f in libneo.so libopus.so libneovpx.so; do
	[ -f "$root/dotnet/native/$rid/$f" ] || { echo "appimage/build.sh: dotnet/native/$rid/$f missing (dotnet/scripts/native.sh $rid on the host)" >&2; exit 1; }
done
. "$root/scripts/lib/safe-rm.sh"

version="${VERSION:-}"
[ -n "$version" ] || version="$(git -C "$root" describe --tags --always --dirty 2>/dev/null || true)"
[ -n "$version" ] || version=dev
version="${version#v}"
base="${APPIMAGE_BASE:-docker.io/library/debian:trixie}"
neo_build="${NEO_BUILD:-0}"
case "$neo_build" in '' | *[!0-9]*) echo "appimage/build.sh: NEO_BUILD must be a number (got '$neo_build')" >&2; exit 2 ;; esac
channel="${APPIMAGE_CHANNEL:-stable}"
case "$channel" in
none) update_info="" ;;
stable | beta) update_info="zsync|https://dist.thenets.org/mumble-neo/$channel/MumbleNeo-$sitearch.AppImage.zsync" ;;
*) echo "appimage/build.sh: APPIMAGE_CHANNEL must be stable, beta or none (got '$channel')" >&2; exit 2 ;;
esac
echo "appimage/build.sh: $version, build $neo_build, update information: ${update_info:-none}"

build="$root/linux/packaging/build/appimage"
work="$build/$arch"
mkdir -p "$build" "$root/linux/dist"
safe_rm_dir "$work" "$build"
mkdir -p "$work"

# 1. The self-contained publish.
dotnet_version="$(printf '%s' "$version" | sed 's/[^0-9.].*//; s/^$/0.0.0/')"
DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 MSBUILDDISABLENODEREUSE=1 DOTNET_CLI_USE_MSBUILD_SERVER=0 \
	dotnet publish "$root/linux/src/Neo.Linux.App/Neo.Linux.App.csproj" -c Release -r "$rid" --self-contained \
	-p:DebugType=None -p:Version="$dotnet_version" -p:InformationalVersion="$version" -p:NeoBuild="$neo_build" \
	-nodeReuse:false -clp:ErrorsOnly -v:q -o "$work/publish"
install -m0755 "$root/dotnet/native/$rid/libneo.so" "$root/dotnet/native/$rid/libopus.so" "$root/dotnet/native/$rid/libneovpx.so" "$work/publish/"

# 2. The AppDir and the AppImage, in the container.
if [ "$arch" != "$(uname -m)" ] && [ ! -e "/proc/sys/fs/binfmt_misc/qemu-$arch" ]; then
	echo "appimage/build.sh: no qemu-$arch binfmt handler (dnf install qemu-user-static)" >&2
	exit 1
fi
podman run --rm --arch "$podarch" --security-opt label=disable \
	-v "$root:/src" "$base" \
	bash /src/linux/packaging/appimage/container.sh "$arch" "$version" "/src/linux/packaging/build/appimage/$arch" "$update_info"

out="$root/linux/dist/MumbleNeo-$version-$arch.AppImage"
mv "$work/MumbleNeo-$version-$arch.AppImage" "$out"
echo "built $out ($(du -h "$out" | cut -f1))"
