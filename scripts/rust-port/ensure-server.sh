#!/usr/bin/env bash
# Build the chosen implementation if missing. An explicit NEO_SERVER_BIN
# must already exist, as enforced by the resolver before it returns code 2.
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
"$root/scripts/rust-port/server-bin.sh" >/dev/null
rc=$?
case "$rc" in
	0) exit 0 ;;
	2)
		case "${SERVER_IMPL:-rust}" in
			go) exec make -C "$root" --no-print-directory go-server ;;
			rust) exec make -C "$root" --no-print-directory server ;;
		esac
		;;
	*) exit 1 ;;
esac
