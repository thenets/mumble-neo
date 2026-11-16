#!/usr/bin/env bash
# Build libneo_apm.so, the C shim over webrtc-audio-processing-1 that gives
# the Linux client echo cancellation, noise suppression and gain control
# (linux/native/neo_apm.cc; bound by Neo.Platform.Linux's WebRtcApm.cs).
#
# Runs on Linux, with a C++17 compiler, pkg-config and the
# webrtc-audio-processing-1 development files (Fedora:
# webrtc-audio-processing-devel; Debian/Ubuntu: libwebrtc-audio-processing-dev
# 1.x). The library links the system's libwebrtc-audio-processing-1.so
# dynamically.
#
#   linux/native/build.sh              -> linux/native/out/<rid>/libneo_apm.so
#   OUT=/app/lib linux/native/build.sh -> /app/lib/libneo_apm.so (Flatpak module, AppDir)
#
# Where the app finds it (WebRtcApm.cs): NEO_APM_LIB (a path), next to the
# executable (Neo.Platform.Linux copies linux/native/out/<rid>/libneo_apm.so
# into every build output when it exists), runtimes/<rid>/native/, the
# nearest linux/native/out/<rid>/ above the executable, then the loader's own
# search (LD_LIBRARY_PATH, /app/lib in a Flatpak, ...). Without it the app
# runs with processing reported unavailable.
#
# Environment: CXX (c++), OUT (the output directory), PKG_CONFIG (pkg-config).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "$(uname -m)" in aarch64 | arm64) arch=arm64 ;; x86_64) arch=x64 ;; *) echo "build.sh: unsupported arch $(uname -m)" >&2; exit 1 ;; esac
[ "$(uname -s)" = Linux ] || { echo "build.sh: builds on Linux only (the Linux VM: make linux)" >&2; exit 1; }
out="${OUT:-$here/out/linux-$arch}"
cxx="${CXX:-c++}"
pc="${PKG_CONFIG:-pkg-config}"

"$pc" --exists webrtc-audio-processing-1 || {
	echo "build.sh: webrtc-audio-processing-1 not found by $pc (Fedora: dnf install webrtc-audio-processing-devel)" >&2
	exit 1
}
mkdir -p "$out"
# shellcheck disable=SC2046
"$cxx" -std=c++17 -O2 -fPIC -shared -fvisibility=hidden -Wall -Wextra -Wno-unused-parameter \
	$("$pc" --cflags webrtc-audio-processing-1) \
	-o "$out/libneo_apm.so.tmp" "$here/neo_apm.cc" \
	-Wl,--no-undefined -Wl,-soname,libneo_apm.so \
	$("$pc" --libs webrtc-audio-processing-1)
mv "$out/libneo_apm.so.tmp" "$out/libneo_apm.so"

# Every neo_apm_* the binding needs must be exported.
missing=""
for f in neo_apm_abi neo_apm_create neo_apm_destroy neo_apm_frames neo_apm_process_reverse neo_apm_process_capture neo_apm_stats; do
	nm -D --defined-only "$out/libneo_apm.so" | grep -qw "$f" || missing="$missing $f"
done
[ -z "$missing" ] || { echo "build.sh: libneo_apm.so does not export:$missing" >&2; exit 1; }
echo "built $out/libneo_apm.so (webrtc-audio-processing-1 $("$pc" --modversion webrtc-audio-processing-1))"
