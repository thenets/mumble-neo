#!/usr/bin/env bash
# wait-ssh.sh [timeout-seconds]: waits until the VM has a DHCP lease and its
# sshd accepts the host key. Default timeout 600 s; exit 1 on timeout.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

timeout="${1:-600}"
deadline=$(($(date +%s) + timeout))
last=""
while [ "$(date +%s)" -lt "$deadline" ]; do
	if ip="$(winvm_ip 2>/dev/null)"; then
		[ "$ip" = "$last" ] || { echo "lease: $ip"; last="$ip"; }
		if ssh "${NEO_WINVM_SSH_OPTS[@]}" -o ConnectTimeout=5 "$NEO_WINVM_USER@$ip" 'exit 0' </dev/null >/dev/null 2>&1; then
			exit 0
		fi
	fi
	sleep 10
done
echo "winvm: no SSH after ${timeout}s (lease: ${last:-none})" >&2
exit 1
