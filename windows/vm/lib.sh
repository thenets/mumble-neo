# shellcheck shell=bash disable=SC2034
# Shared settings for the Windows test VM scripts (windows/vm/*.sh).
# Source it: . "$(dirname "$0")/lib.sh"
#
# Everything can be overridden from the environment:
#   NEO_WINVM_NAME   UTM VM name                     (mumble-neo-win)
#   NEO_WINVM_KEY    host SSH private key            (~/.ssh/neo_winvm_ed25519)
#   NEO_WINVM_CACHE  ISO cache, outside any worktree (~/Library/Caches/mumble-neo/winvm)
#   NEO_WINVM_MAC    fixed MAC of the VM's NIC       (52:54:00:4e:45:4f, "NEO")
#   NEO_WINVM_IP     skip discovery, use this address
#   NEO_WINVM_USER   Windows account                 (neo)

NEO_WINVM_DIR="$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
NEO_WINVM_NAME="${NEO_WINVM_NAME:-mumble-neo-win}"
NEO_WINVM_KEY="${NEO_WINVM_KEY:-$HOME/.ssh/neo_winvm_ed25519}"
NEO_WINVM_CACHE="${NEO_WINVM_CACHE:-$HOME/Library/Caches/mumble-neo/winvm}"
NEO_WINVM_MAC="${NEO_WINVM_MAC:-52:54:00:4e:45:4f}"
NEO_WINVM_USER="${NEO_WINVM_USER:-neo}"
# The local account's password. It only matters on the VM's private,
# host-only-reachable NAT network; SSH itself is key-only.
NEO_WINVM_PASSWORD="${NEO_WINVM_PASSWORD:-neo}"

winvm_die() { echo "winvm: $*" >&2; exit 1; }

# Creates the dedicated, passphrase-less host key if it is missing.
winvm_ensure_key() {
	if [ ! -f "$NEO_WINVM_KEY" ]; then
		ssh-keygen -q -t ed25519 -N '' -C "neo-winvm@$(hostname -s)" -f "$NEO_WINVM_KEY"
	fi
}

# Normalises a MAC the way bootpd writes it in /var/db/dhcpd_leases:
# lower case, no leading zero in an octet (52:54:0:4e:45:4f).
_winvm_lease_mac() {
	echo "$1" | tr 'A-F' 'a-f' | awk -F: '{for(i=1;i<=NF;i++){sub(/^0/,"",$i)}; OFS=":"; $1=$1; print}'
}

# Prints the VM's IPv4 address. UTM's "shared" network is macOS vmnet, whose
# DHCP server (bootpd) records every lease in /var/db/dhcpd_leases; the VM's
# NIC has a fixed MAC, so the newest lease for that MAC is the VM.
winvm_ip() {
	if [ -n "${NEO_WINVM_IP:-}" ]; then echo "$NEO_WINVM_IP"; return 0; fi
	local mac
	mac="$(_winvm_lease_mac "$NEO_WINVM_MAC")"
	[ -r /var/db/dhcpd_leases ] || return 1
	awk -v mac="1,$mac" '
		/^\{/ { ip=""; hw=""; lease="" }
		/ip_address=/ { sub(/.*ip_address=/, ""); ip=$0 }
		/hw_address=/ { sub(/.*hw_address=/, ""); hw=$0 }
		/lease=/ { sub(/.*lease=/, ""); lease=$0 }
		/^\}/ { if (hw == mac && lease > best) { best=lease; bestip=ip } }
		END { if (bestip == "") exit 1; print bestip }
	' /var/db/dhcpd_leases
}

# ssh options shared by ssh.sh, sync.sh, shot.sh. IdentitiesOnly keeps the
# user's default config from offering its hardware key first; the VM's host
# key changes on every reinstall, so it is not pinned.
NEO_WINVM_SSH_OPTS=(-i "$NEO_WINVM_KEY" -o IdentitiesOnly=yes -o BatchMode=yes
	-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR
	-o ConnectTimeout=10 -o ServerAliveInterval=15)

winvm_utm() { osascript -e "tell application \"UTM\" to $1"; }
