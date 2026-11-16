#!/usr/bin/env bash
# wait-ssh.sh [timeout-seconds]: waits until the VM has an IP and its sshd
# accepts neo's key. Default timeout 300 s; exit 1 on timeout.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

timeout="${1:-300}"
deadline=$(($(date +%s) + timeout))
last=""
while [ "$(date +%s)" -lt "$deadline" ]; do
	if ip="$(linuxvm_ip)" && [ -n "$ip" ]; then
		[ "$ip" = "$last" ] || { echo "ip: $ip"; last="$ip"; }
		if ssh "${NEO_LINUXVM_SSH_OPTS[@]}" -o ConnectTimeout=5 "$NEO_LINUXVM_USER@$ip" 'exit 0' </dev/null >/dev/null 2>&1; then
			exit 0
		fi
	fi
	sleep 3
done
echo "linuxvm: no SSH after ${timeout}s (ip: ${last:-none})" >&2
exit 1
