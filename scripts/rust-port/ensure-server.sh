#!/usr/bin/env bash
# The make guard "build the server if it is missing", for the chosen binary:
#
#   NEO_SERVER_BIN set / SERVER_IMPL=rust   check it exists (never build Go
#                                           in its place; a wrong path fails)
#   default                                 `make server` when
#                                           server/bin/mumble-neo is missing
#
# Replaces `[ -x server/bin/mumble-neo ] || make server` in the Makefile, which
# built (and then tested) the Go server whatever was asked for.
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
"$root/scripts/rust-port/server-bin.sh" >/dev/null
rc=$?
case "$rc" in
	0) exit 0 ;;
	2)
		if [ -n "${SERVER_IMPL:-}" ] && [ "$SERVER_IMPL" != go ]; then
			echo "ensure-server: the $SERVER_IMPL server binary is not built; run: scripts/rust-port/server-bin.sh --build" >&2
			exit 1
		fi
		exec make -C "$root" --no-print-directory server
		;;
	*) exit 1 ;;
esac
