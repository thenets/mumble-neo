#!/usr/bin/env bash
# provision-guest.sh: runs inside the VM as neo (passwordless sudo), sent by
# provision.sh. Idempotent: re-running updates what is outdated and changes
# nothing else. Prints NEO_REBOOT_NEEDED when a reboot is due (first switch
# to the graphical target, or a changed GDM / dconf / extension setup).
#
# Expects the neo-shot extension unpacked in /tmp/neo-provision/.
set -euo pipefail
user="$(id -un)"
stage=/tmp/neo-provision
reboot=0
log() { printf '\n== %s\n' "$*"; }

# Writes stdin to a root-owned file, and flags a reboot if it changed.
put() {
	local path="$1" mode="${2:-0644}" tmp
	tmp="$(mktemp)"; cat > "$tmp"
	if ! sudo cmp -s "$tmp" "$path" 2>/dev/null; then
		sudo install -D -m "$mode" "$tmp" "$path"
		echo "  wrote $path"
		reboot=1
	fi
	rm -f "$tmp"
}

log "DNS"
# Tart's NAT forwarder (192.168.64.1) did not answer from the macOS VM; check
# it here and fall back to public resolvers if it does not resolve.
if timeout 8 getent hosts dl.fedoraproject.org >/dev/null && timeout 8 getent hosts dl.flathub.org >/dev/null; then
	echo "  the DHCP resolver works"
else
	echo "  the DHCP resolver does not answer: using 1.1.1.1 and 9.9.9.9"
	r="$reboot"   # takes effect with the restart below, no reboot needed
	printf '[Resolve]\nDNS=1.1.1.1 9.9.9.9\nDomains=~.\n' | put /etc/systemd/resolved.conf.d/10-neo-dns.conf
	reboot="$r"
	sudo systemctl restart systemd-resolved
	timeout 15 getent hosts dl.fedoraproject.org >/dev/null || { echo "provision: still no DNS" >&2; exit 1; }
fi

log "root filesystem"
# The image's disk is 20 GB; create.sh grows the disk to 60 GB. Fedora's
# cloud image grows the partition and btrfs at boot, but make sure.
root_src="$(findmnt -no SOURCE / | sed 's/\[.*//')"
root_fs="$(findmnt -no FSTYPE /)"
disk="/dev/$(lsblk -no PKNAME "$root_src")"
part="$(cat "/sys/class/block/${root_src##*/}/partition")"
sudo growpart "$disk" "$part" >/dev/null 2>&1 || true
case "$root_fs" in
	btrfs) sudo btrfs filesystem resize max / >/dev/null ;;
	xfs) sudo xfs_growfs / >/dev/null ;;
	ext4) sudo resize2fs "$root_src" >/dev/null ;;
esac
df -h / | tail -1

log "packages"
sudo dnf -y -q install dnf-plugins-core >/dev/null
pkgs=(
	# GNOME on Wayland, GDM
	@workstation-product-environment
	gnome-shell-extension-appindicator libnotify
	# build tools
	dotnet-sdk-9.0 golang gcc gcc-c++ make meson ninja-build cmake pkgconf-pkg-config git rsync
	tar xz unzip zstd which file jq
	gtk4-devel libadwaita-devel libsecret-devel webrtc-audio-processing-devel
	pipewire-pulseaudio pulseaudio-utils
	# packaging
	flatpak flatpak-builder podman qemu-user-static fuse fuse-libs desktop-file-utils appstream
	# e2e helpers
	nodejs npm
)
sudo dnf -y install --setopt=install_weak_deps=True "${pkgs[@]}"

log "appimagetool"
arch="$(uname -m)"
if [ ! -x /usr/local/bin/appimagetool ] || [ "${NEO_UPDATE:-}" = 1 ]; then
	api=https://api.github.com/repos/AppImage/appimagetool/releases/tags/continuous
	asset="appimagetool-$arch.AppImage"
	meta="$(curl -fsSL "$api")"
	url="$(jq -r --arg n "$asset" '.assets[] | select(.name == $n) | .browser_download_url' <<<"$meta")"
	digest="$(jq -r --arg n "$asset" '.assets[] | select(.name == $n) | .digest // empty' <<<"$meta")"
	[ -n "$url" ] || { echo "provision: no $asset in appimagetool's continuous release" >&2; exit 1; }
	curl -fsSL -o /tmp/appimagetool "$url"
	if [ -n "$digest" ]; then
		echo "${digest#sha256:}  /tmp/appimagetool" | sha256sum -c --quiet
	else
		echo "  (GitHub published no digest for $asset; not verified)"
	fi
	sudo install -m 0755 /tmp/appimagetool /usr/local/bin/appimagetool
	rm -f /tmp/appimagetool
fi
appimagetool --appimage-extract-and-run --version 2>&1 | tail -1 || true

log "flatpak: Flathub, GNOME 48 runtime and SDK, .NET 9 SDK extension"
sudo flatpak remote-add --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
# GNOME 48 is built on the freedesktop 24.08 base, so its SDK extensions are
# the //24.08 branch.
sudo flatpak install -y --noninteractive flathub \
	org.gnome.Platform//48 org.gnome.Sdk//48 org.freedesktop.Sdk.Extension.dotnet9//24.08
flatpak list --runtime --columns=application,branch | grep -E 'org.gnome.(Platform|Sdk)|dotnet9' || true

log "graphical session: GDM auto-login of $user on Wayland"
if [ "$(systemctl get-default)" != graphical.target ]; then
	sudo systemctl set-default graphical.target
	reboot=1
fi
sudo systemctl enable gdm >/dev/null 2>&1 || true
put /etc/gdm/custom.conf <<EOF
# Written by mumble-neo linux/vm/provision-guest.sh
[daemon]
AutomaticLoginEnable=True
AutomaticLogin=$user
WaylandEnable=true

[security]

[xdmcp]

[chooser]

[debug]
EOF
# No first-login wizard or tour.
mkdir -p "$HOME/.config"
[ -f "$HOME/.config/gnome-initial-setup-done" ] || echo yes > "$HOME/.config/gnome-initial-setup-done"

log "an unencrypted login keyring (libsecret's default collection, never prompting)"
# GDM's auto-login has no password to unlock a login keyring with, and none
# exists yet: the first secret stored in the default collection would make
# GNOME Keyring ask for a new keyring's password. A keyring in its textual
# (unencrypted) format is always unlocked; test VM only.
keyrings="$HOME/.local/share/keyrings"
mkdir -p "$keyrings" && chmod 700 "$keyrings"
if [ ! -e "$keyrings/login.keyring" ]; then
	printf '[keyring]\ndisplay-name=Login\nctime=%s\nmtime=0\nlock-on-idle=false\nlock-after=false\n' "$(date +%s)" > "$keyrings/login.keyring"
	chmod 600 "$keyrings/login.keyring"
fi
[ -s "$keyrings/default" ] || printf 'login' > "$keyrings/default"

log "dconf defaults: extensions on, no lock / blank / idle / sleep, no update nags"
put /etc/dconf/profile/user <<'EOF'
user-db:user
system-db:local
EOF
put /etc/dconf/db/local.d/00-mumble-neo <<'EOF'
# Written by mumble-neo linux/vm/provision-guest.sh (test VM only)
[org/gnome/shell]
enabled-extensions=['appindicatorsupport@rgcjonas.gmail.com', 'neo-shot@mumble-neo']
disable-user-extensions=false
welcome-dialog-last-shown-version='999'

[org/gnome/desktop/session]
idle-delay=uint32 0

[org/gnome/desktop/screensaver]
lock-enabled=false
idle-activation-enabled=false
lock-delay=uint32 0

[org/gnome/desktop/lockdown]
disable-lock-screen=true

[org/gnome/desktop/notifications]
show-in-lock-screen=false

[org/gnome/settings-daemon/plugins/power]
sleep-inactive-ac-type='nothing'
sleep-inactive-battery-type='nothing'
idle-dim=false
power-button-action='nothing'

[org/gnome/software]
download-updates=false
allow-updates=false
download-updates-notify=false
EOF
sudo dconf update

log "neo-shot extension (prompt-free screenshots over D-Bus)"
ext=/usr/share/gnome-shell/extensions/neo-shot@mumble-neo
for f in metadata.json extension.js; do
	put "$ext/$f" < "$stage/neo-shot@mumble-neo/$f"
done

log "work dirs"
mkdir -p "$HOME/neo/tmp" "$HOME/neo/bin"

log "versions"
dotnet --version
go version
gnome-shell --version 2>/dev/null || true
pkg-config --modversion gtk4 libadwaita-1 webrtc-audio-processing-1 2>/dev/null | paste -sd' ' - || true
flatpak --version; flatpak-builder --version; podman --version | head -1

# A running GDM / Shell only picks the new setup up after a restart.
if [ "$reboot" = 1 ] || ! systemctl is-active -q gdm; then
	echo NEO_REBOOT_NEEDED
fi
echo "provision: done"
