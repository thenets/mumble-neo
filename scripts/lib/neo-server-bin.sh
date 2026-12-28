# shellcheck shell=bash
# Source it, with $root set to the repository root:  . "$root/scripts/lib/neo-server-bin.sh"
#
#   neo_resolve_server_bin   decides the server binary through
#                            scripts/rust-port/server-bin.sh, exports it as
#                            NEO_SERVER_BIN (absolute) so every child of the
#                            caller uses the same one. Returns 0; 2 when the
#                            default binary is not built (caller: SKIP); 1
#                            when the choice is wrong (the message is on stderr,
#                            caller: fail).
#   neo_announce_server      prints which binary it is and what it says its
#                            version is, so a log always shows what was tested.

neo_resolve_server_bin() {
	local out rc=0
	out="$("$root/scripts/rust-port/server-bin.sh")" || rc=$?
	case "$rc" in
		0) NEO_SERVER_BIN="$out"; export NEO_SERVER_BIN; return 0 ;;
		2) return 2 ;;
		*) return 1 ;;
	esac
}

neo_announce_server() {
	printf '==> server binary: %s (%s)\n' "$NEO_SERVER_BIN" "$("$NEO_SERVER_BIN" -version 2>&1 | head -1)"
}
