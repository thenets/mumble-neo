#!/usr/bin/env bash
# Inside the AppImage build container (Debian 13, linux/packaging/appimage/build.sh
# starts it with the checkout at /src): installs GTK 4 + libadwaita and
# webrtc-audio-processing, builds libneo_apm.so against them, assembles the
# AppDir around the self-contained publish build.sh made, and lets linuxdeploy
# + linuxdeploy-plugin-gtk bundle the libraries and write the AppImage.
#
#   container.sh <arch> <version> <work dir under /src>
#
# The work dir holds publish/ (from build.sh); this writes AppDir/ and
# MumbleNeo-<version>-<arch>.AppImage there. linuxdeploy and its GTK plugin
# are downloaded once into <work>/../tools/<arch>/.
set -euo pipefail
arch="$1" version="$2" work="$3"
src=/src
tools="$work/../tools/$arch"
appdir="$work/AppDir"

export DEBIAN_FRONTEND=noninteractive
sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/debian.sources
apt-get update -qq
apt-get install -y -qq --no-install-recommends \
	ca-certificates curl dpkg-dev file g++ pkg-config patchelf desktop-file-utils xz-utils \
	libgtk-4-dev libadwaita-1-dev libpulse0 libwebrtc-audio-processing-dev \
	libglib2.0-bin librsvg2-common adwaita-icon-theme shared-mime-info >/dev/null
echo "container: gtk4 $(pkg-config --modversion gtk4), libadwaita $(pkg-config --modversion libadwaita-1)," \
	"webrtc-audio-processing-1 $(pkg-config --modversion webrtc-audio-processing-1), $(ldd --version | head -1)"

# linuxdeploy (continuous) and the GTK plugin, cached per arch.
mkdir -p "$tools"
[ -x "$tools/linuxdeploy" ] || {
	curl -fsSL -o "$tools/linuxdeploy.tmp" "https://github.com/linuxdeploy/linuxdeploy/releases/download/continuous/linuxdeploy-$arch.AppImage"
	chmod +x "$tools/linuxdeploy.tmp" && mv "$tools/linuxdeploy.tmp" "$tools/linuxdeploy"
}
[ -x "$tools/linuxdeploy-plugin-gtk.sh" ] || {
	curl -fsSL -o "$tools/linuxdeploy-plugin-gtk.sh.tmp" https://raw.githubusercontent.com/linuxdeploy/linuxdeploy-plugin-gtk/master/linuxdeploy-plugin-gtk.sh
	chmod +x "$tools/linuxdeploy-plugin-gtk.sh.tmp" && mv "$tools/linuxdeploy-plugin-gtk.sh.tmp" "$tools/linuxdeploy-plugin-gtk.sh"
}
[ -x "$tools/appimagetool" ] || {
	curl -fsSL -o "$tools/appimagetool.tmp" "https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-$arch.AppImage"
	chmod +x "$tools/appimagetool.tmp" && mv "$tools/appimagetool.tmp" "$tools/appimagetool"
}
sha256sum "$tools/linuxdeploy" "$tools/linuxdeploy-plugin-gtk.sh" "$tools/appimagetool"
# appimagetool accepts an explicit runtime. Pin the executable part of our
# AppImage so the binary, source archive and notices describe the same code.
runtime="$tools/runtime-20251108-$arch"
case "$arch" in
	aarch64) runtime_sha=00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444 ;;
	x86_64) runtime_sha=2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d ;;
	*) echo "unsupported AppImage runtime architecture: $arch" >&2; exit 2 ;;
esac
if ! printf '%s  %s\n' "$runtime_sha" "$runtime" | sha256sum -c --status; then
	curl -fsSL --retry 3 -o "$runtime.tmp" "https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-$arch"
	printf '%s  %s\n' "$runtime_sha" "$runtime.tmp" | sha256sum -c -
	mv "$runtime.tmp" "$runtime"
fi
# An AppImage's ELF header carries "AI\x02" in its padding bytes (8-10), which
# the qemu-user binfmt entries' magic does not match: an x86_64 tool would
# fail with "Exec format error" under emulation. Zeroed, it is a plain ELF
# again (and still unpacks itself).
for t in linuxdeploy appimagetool; do
	printf '\0\0\0' | dd of="$tools/$t" bs=1 seek=8 count=3 conv=notrunc status=none
done
export PATH="$tools:$PATH"
# No FUSE in the container: AppImages (linuxdeploy, appimagetool) unpack and run.
export APPIMAGE_EXTRACT_AND_RUN=1

# The AppDir: the publish in opt/mumble-neo, libneo_apm in usr/lib.
mkdir -p "$appdir/usr/lib" "$appdir/opt" "$appdir/usr/share/applications" "$appdir/usr/share/metainfo" \
	"$appdir/usr/share/icons/hicolor/512x512/apps" "$appdir/usr/share/icons/hicolor/scalable/apps"
cp -a "$work/publish" "$appdir/opt/mumble-neo"
rm -f "$appdir/opt/mumble-neo/libneo_apm.so" # a VM build may have been copied in; this one links the bundled library
OUT="$appdir/usr/lib" CXX=g++ "$src/linux/native/build.sh"

pkg="$src/linux/packaging"
install -m0644 "$pkg/org.thenets.MumbleNeo.desktop" "$appdir/usr/share/applications/"
sed -e "s/@VERSION@/$version/" -e "s/@DATE@/$(date -u +%Y-%m-%d)/" "$pkg/org.thenets.MumbleNeo.metainfo.xml" \
	>"$appdir/usr/share/metainfo/org.thenets.MumbleNeo.appdata.xml"
install -m0644 "$src/design/icons/icon.png" "$appdir/usr/share/icons/hicolor/512x512/apps/org.thenets.MumbleNeo.png"
install -m0644 "$src/design/icons/icon.svg" "$appdir/usr/share/icons/hicolor/scalable/apps/org.thenets.MumbleNeo.svg"
# The Adwaita icons (the app's symbolic icons) for hosts without them.
mkdir -p "$appdir/usr/share/icons"
cp -a /usr/share/icons/Adwaita "$appdir/usr/share/icons/"

# The libraries the app dlopens by name (Gir.Core, the P/Invokes), so
# linuxdeploy bundles them and their dependencies (its excludelist leaves out
# glibc, libGL/EGL, X11/Wayland client libraries and the like).
multiarch="$(gcc -print-multiarch)"
libs=()
for so in libgtk-4.so.1 libadwaita-1.so.0 libgraphene-1.0.so.0 libcairo-gobject.so.2 libpangocairo-1.0.so.0 \
	libharfbuzz-gobject.so.0 libpulse.so.0; do
	libs+=(--library "/usr/lib/$multiarch/$so")
done
libs+=(--library "$appdir/usr/lib/libneo_apm.so")

cd "$work"
rm -f ./*.AppImage
DEPLOY_GTK_VERSION=4 linuxdeploy --appdir "$appdir" "${libs[@]}" \
	--desktop-file "$appdir/usr/share/applications/org.thenets.MumbleNeo.desktop" \
	--icon-file "$appdir/usr/share/icons/hicolor/512x512/apps/org.thenets.MumbleNeo.png" \
	--custom-apprun "$pkg/appimage/AppRun" \
	--plugin gtk
# linuxdeploy wraps a custom AppRun (AppRun.wrapped) in its own, which
# sources the hooks first, so ours could not tell the user's GDK_BACKEND and
# GTK_THEME from the hook's. Ours goes back in place; it sources the hooks itself.
rm -f "$appdir/AppRun" "$appdir/AppRun.wrapped"
install -m0755 "$pkg/appimage/AppRun" "$appdir/AppRun"
# The top-level icon appimagetool makes .DirIcon from (plain files, not linuxdeploy's links).
rm -f "$appdir/org.thenets.MumbleNeo.png" "$appdir/.DirIcon"
install -m0644 "$appdir/usr/share/icons/hicolor/512x512/apps/org.thenets.MumbleNeo.png" "$appdir/org.thenets.MumbleNeo.png"
doc="$appdir/usr/share/doc"
mkdir -p "$doc"
mv "$appdir/opt/mumble-neo/licenses" "$doc/mumble-neo"
mkdir -p "$doc/appimage-runtime"
install -m0644 "$src/licenses/appimage/"* "$doc/appimage-runtime/"
bash "$pkg/appimage/sources.sh" "$appdir" "$work" "MumbleNeo-$version-$arch-sources.tar.xz" "$runtime" "$multiarch"
# Readable (and, where executable, runnable) by everyone: the publish comes out
# 0744 and linuxdeploy makes its directories 0700.
chmod -R a+rX "$appdir"
# No update information (-u): the app updates itself from the signed manifest,
# and an embedded zsync URL would be an unverified second path (build.sh).
ARCH="$arch" appimagetool --runtime-file "$runtime" --no-appstream "$appdir" "MumbleNeo-$version-$arch.AppImage"
ls -l "$work"/MumbleNeo-*.AppImage
