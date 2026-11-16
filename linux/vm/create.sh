#!/usr/bin/env bash
# Creates the Linux test VM with Tart and provisions it. From zero:
#
#   linux/vm/create.sh
#
# The VM: Cirrus Labs' Fedora 42 image (ghcr.io/cirruslabs/fedora:42, a
# cloud image with the Tart guest agent and the user admin/admin), cloned as
# mumble-neo-linux, 4 CPUs, 6 GB, a 60 GB disk, a 1280x800 display, on Tart's
# NAT network (macOS vmnet, 192.168.64.0/24). Then:
#   1. boots it headless (start.sh) and, through `tart exec` (the guest agent;
#      no password needed), runs bootstrap.sh as admin: user neo, passwordless
#      sudo, the host key $NEO_LINUXVM_KEY, sshd key-only;
#   2. provision.sh over SSH as neo: GNOME on Wayland with GDM auto-login,
#      the build and packaging tools, Flathub runtimes, the neo-shot extension;
#      then a reboot into the desktop.
#
# Options:
#   --no-provision  stop once neo can log in over SSH
#   --replace       delete an existing VM of that name first (its disk too!)
#
# The provisioning downloads about 3 GB (GNOME, .NET, the Flatpak runtimes)
# and takes 15-30 minutes.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

provision=1 replace=0
for a in "$@"; do
	case "$a" in
		--no-provision) provision=0 ;;
		--replace) replace=1 ;;
		*) linuxvm_die "unknown option $a" ;;
	esac
done

linuxvm_ensure_key

if tart get "$NEO_LINUXVM_NAME" >/dev/null 2>&1; then
	if [ "$replace" = 1 ]; then
		linuxvm_running && tart stop "$NEO_LINUXVM_NAME"
		tart delete "$NEO_LINUXVM_NAME"
	else
		echo "$NEO_LINUXVM_NAME exists; reusing it (--replace starts over)"
	fi
fi
if ! tart get "$NEO_LINUXVM_NAME" >/dev/null 2>&1; then
	tart clone "$NEO_LINUXVM_IMAGE" "$NEO_LINUXVM_NAME"
fi
if ! linuxvm_running; then
	# Only while stopped. The disk only grows (tart refuses to shrink it).
	tart set "$NEO_LINUXVM_NAME" --cpu 4 --memory 6144 --display 1280x800
	tart set "$NEO_LINUXVM_NAME" --disk-size 60 2>/dev/null || true
fi

NEO_NO_SESSION_WAIT=1 "$NEO_LINUXVM_DIR/start.sh" 1 2>/dev/null || true

# Wait for the guest agent, then bootstrap neo (idempotent).
for _ in $(seq 1 60); do
	tart exec "$NEO_LINUXVM_NAME" true >/dev/null 2>&1 && break
	sleep 3
done
tart exec -i "$NEO_LINUXVM_NAME" bash -s -- "$(cat "$NEO_LINUXVM_KEY.pub")" < "$NEO_LINUXVM_DIR/bootstrap.sh"
"$NEO_LINUXVM_DIR/wait-ssh.sh" 120
echo "neo@$(linuxvm_ip) answers over SSH"

[ "$provision" = 1 ] || exit 0
"$NEO_LINUXVM_DIR/provision.sh"
"$NEO_LINUXVM_DIR/wait-session.sh" 180
echo "create: $NEO_LINUXVM_NAME is provisioned; try linux/vm/smoke.sh"
