#!/usr/bin/env bash
# Collect the Debian source packages and upstream AppImage runtime used by
# container.sh, using the same APT index as the binary package installation.
set -euo pipefail
export LC_ALL=C
appdir="$1" work="$2" archive="$3" runtime="$4" multiarch="$5"
doc="$appdir/usr/share/doc"
sources="$work/sources"
mkdir -p "$doc" "$sources/debian" "$sources/appimage-runtime"

# linuxdeploy supplies documentation for most of its bundled libraries. Add
# their owners and resolve library copies by their installed path because
# some Debian copyright files are symlinks into different packages.
awk '
	FNR == 1 {
		package = FILENAME
		sub(/^.*\//, "", package)
		sub(/\.list$/, "", package)
	}
	{ print $0 "\t" package }
' /var/lib/dpkg/info/*.list > "$work/ownership"
{
	for dir in "$doc"/*; do
		[ -e "$dir" ] && dpkg-query -W -f '${binary:Package}\n' "${dir##*/}" 2>/dev/null || true
	done
	(cd "$appdir" && find usr -type f -printf '/%p\n') |
	awk -F '\t' -v arch="$multiarch" '
		NR == FNR { owners[$1] = $2; next }
		$0 in owners { print owners[$0]; next }
		/^\/usr\/lib\// {
			path = $0
			sub(/^.*\//, "", path)
			if ("/usr/lib/" arch "/" path in owners)
				print owners["/usr/lib/" arch "/" path]
			else if ("/lib/" arch "/" path in owners)
				print owners["/lib/" arch "/" path]
		}
	' "$work/ownership" -
	# The plugin copies compiled caches and theme assets, which can have no
	# individually registered owner. These packages supply those inputs.
	printf '%s\n' adwaita-icon-theme hicolor-icon-theme shared-mime-info
} | sort -u > "$work/binary-packages"

{
	echo "Source packages for this Mumble Neo AppImage"
	echo
	echo "These exact source versions are distributed in $archive."
	echo "Debian package archive: https://snapshot.debian.org/package/"
	echo "The AppImage runtime and its build recipe are included separately in the archive."
	echo "Runtime source: https://github.com/AppImage/type2-runtime/tree/dd6cebedcbddde9c82f89b011e8e1d40b6e43868"
	echo
	while IFS= read -r package; do
		dpkg-query -W -f '${binary:Package}\t${Version}\t${source:Package}\t${source:Version}\n' "$package"
		copyright="/usr/share/doc/${package%%:*}/copyright"
		if [ -f "$copyright" ]; then
			install -Dm0644 "$copyright" "$doc/debian/$package/copyright"
		fi
	done < "$work/binary-packages" | awk -F '\t' '{print $1 " " $2 " -> " $3 " " $4 }'
} > "$doc/SOURCES.txt"

while IFS= read -r package; do
	dpkg-query -W -f '${source:Package}=${source:Version}\n' "$package"
done < "$work/binary-packages" | sort -u > "$work/source-packages"
(
	cd "$sources/debian"
	while IFS= read -r package; do
		apt-get source --download-only -qq "$package"
	done < "$work/source-packages"
)

download() {
	local url="$1" file="$2" sha="$3"
	curl -fLsS --retry 3 -o "$file" "$url"
	printf '%s  %s\n' "$sha" "$file" | sha256sum -c -
}
download https://codeload.github.com/AppImage/type2-runtime/tar.gz/dd6cebedcbddde9c82f89b011e8e1d40b6e43868 \
	"$sources/appimage-runtime/type2-runtime-20251108.tar.gz" f5fec23be76e50e2445ed2d018bac49b367490fc483c62c4637e99ec705d27ba
download https://github.com/libfuse/libfuse/releases/download/fuse-3.15.0/fuse-3.15.0.tar.xz \
	"$sources/appimage-runtime/fuse-3.15.0.tar.xz" 70589cfd5e1cff7ccd6ac91c86c01be340b227285c5e200baa284e401eea2ca0
download https://codeload.github.com/vasi/squashfuse/tar.gz/0.5.2 \
	"$sources/appimage-runtime/squashfuse-0.5.2.tar.gz" db0238c5981dabbd80ee09ae15387f390091668ca060a7bc38047912491443d3
printf '\nRuntime SHA-256\n' >> "$doc/SOURCES.txt"
sha256sum "$runtime" | sed 's|  .*/|  |' >> "$doc/SOURCES.txt"
cp "$doc/SOURCES.txt" "$sources/"
(
	cd "$sources"
	find . -type f -print0 | sort -z | xargs -0 sha256sum > "$work/SHA256SUMS"
	mv "$work/SHA256SUMS" .
	# Most inputs are already compressed upstream archives.
	tar --sort=name --mtime=@0 --numeric-owner --owner=0 --group=0 -cf - . |
		xz -T2 -1 > "$work/$archive"
)
