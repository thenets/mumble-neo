# shellcheck shell=bash disable=SC2034
# Shared settings for the Linux test VM scripts (linux/vm/*.sh).
# Source it: . "$(dirname "$0")/lib.sh"
#
# Everything can be overridden from the environment:
#   NEO_LINUXVM_NAME   Tart VM name                         (mumble-neo-linux)
#   NEO_LINUXVM_IMAGE  image it is cloned from              (ghcr.io/cirruslabs/fedora:42)
#   NEO_LINUXVM_CACHE  host cache: key, locks, tart log     (~/Library/Caches/mumble-neo/linuxvm)
#   NEO_LINUXVM_KEY    host SSH private key                 ($NEO_LINUXVM_CACHE/id_ed25519)
#   NEO_LINUXVM_IP     skip discovery, use this address
#   NEO_LINUXVM_USER   the desktop account                  (neo)
#
# The cache dir is not the Windows VM's (winvm/), so the two VMs' locks
# never contend.

NEO_LINUXVM_DIR="$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
NEO_LINUXVM_NAME="${NEO_LINUXVM_NAME:-mumble-neo-linux}"
NEO_LINUXVM_IMAGE="${NEO_LINUXVM_IMAGE:-ghcr.io/cirruslabs/fedora:42}"
NEO_LINUXVM_CACHE="${NEO_LINUXVM_CACHE:-$HOME/Library/Caches/mumble-neo/linuxvm}"
NEO_LINUXVM_KEY="${NEO_LINUXVM_KEY:-$NEO_LINUXVM_CACHE/id_ed25519}"
NEO_LINUXVM_USER="${NEO_LINUXVM_USER:-neo}"
# neo's password. It only matters on the VM's private NAT network (sudo is
# passwordless, SSH is key-only); GDM logs neo in automatically.
NEO_LINUXVM_PASSWORD="${NEO_LINUXVM_PASSWORD:-neo}"

linuxvm_die() { echo "linuxvm: $*" >&2; exit 1; }

# Creates the dedicated, passphrase-less host key if it is missing.
linuxvm_ensure_key() {
	mkdir -p "$NEO_LINUXVM_CACHE"
	if [ ! -f "$NEO_LINUXVM_KEY" ]; then
		ssh-keygen -q -t ed25519 -N '' -C "neo-linuxvm@$(hostname -s)" -f "$NEO_LINUXVM_KEY"
	fi
}

# Prints the VM's IPv4 address. Tart's NAT network is macOS vmnet; `tart ip`
# reads the DHCP lease of the VM's MAC from /var/db/dhcpd_leases.
linuxvm_ip() {
	if [ -n "${NEO_LINUXVM_IP:-}" ]; then echo "$NEO_LINUXVM_IP"; return 0; fi
	tart ip "$NEO_LINUXVM_NAME" 2>/dev/null
}

linuxvm_running() { tart list --format json 2>/dev/null | python3 -I -c '
import json, sys
name = sys.argv[1]
sys.exit(0 if any(v.get("Name") == name and v.get("Running") for v in json.load(sys.stdin)) else 1)' "$NEO_LINUXVM_NAME"; }

# ssh options shared by ssh.sh, sync.sh, shot.sh. IdentitiesOnly keeps the
# user's default config from offering its hardware key first; the VM's host
# key changes on every recreate, so it is not pinned.
NEO_LINUXVM_SSH_OPTS=(-i "$NEO_LINUXVM_KEY" -o IdentitiesOnly=yes -o BatchMode=yes
	-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR
	-o ConnectTimeout=10 -o ServerAliveInterval=15)
# NEO_LINUXVM_VIA_TART=1: reach sshd through the Tart guest agent (`tart exec
# -i <vm> nc 127.0.0.1 22`) instead of the NAT address. For when the host
# cannot route to 192.168.64.0/24 (a VPN such as Tailscale accepting a peer's
# route for that subnet takes it over); it covers ssh, scp and sync only, not
# the e2e suite's TCP control ports or the server's UDP to the guest.
if [ "${NEO_LINUXVM_VIA_TART:-}" = 1 ]; then
	NEO_LINUXVM_SSH_OPTS+=(-o "ProxyCommand=tart exec -i $NEO_LINUXVM_NAME nc 127.0.0.1 22")
fi
