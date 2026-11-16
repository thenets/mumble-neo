#!/usr/bin/env bash
# provision.sh: installs and configures everything in the running VM, over
# SSH as neo (see provision-guest.sh for the list), and reboots it when the
# desktop setup changed. Idempotent; safe to re-run at any time.
# NEO_UPDATE=1 also re-fetches appimagetool.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

ip="$(linuxvm_ip)" || linuxvm_die "no IP: is the VM running?"
target="$NEO_LINUXVM_USER@$ip"

# The extension goes over as a tar; the guest script reads it from there.
(cd "$NEO_LINUXVM_DIR" && COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -cf - neo-shot@mumble-neo) |
	ssh "${NEO_LINUXVM_SSH_OPTS[@]}" "$target" 'mkdir -p /tmp/neo-provision && tar -xf - -C /tmp/neo-provision'

out="$(mktemp "${TMPDIR:-/tmp}/neo-provision.XXXXXX")"
trap 'rm -f "$out"' EXIT
ssh "${NEO_LINUXVM_SSH_OPTS[@]}" "$target" "NEO_UPDATE='${NEO_UPDATE:-}' bash -s" \
	< "$NEO_LINUXVM_DIR/provision-guest.sh" | tee "$out"

if grep -q '^NEO_REBOOT_NEEDED$' "$out"; then
	echo "provision: rebooting the VM"
	ssh "${NEO_LINUXVM_SSH_OPTS[@]}" "$target" 'sudo systemctl reboot' </dev/null || true
	sleep 10
	"$NEO_LINUXVM_DIR/wait-ssh.sh" 300
	"$NEO_LINUXVM_DIR/wait-session.sh" 180
fi
