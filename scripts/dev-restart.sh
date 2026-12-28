#!/usr/bin/env bash
# Rebuild mumble-neo and (re)start it in the background, then wait until it
# answers and print the URLs to open from another machine on the LAN.
#
#   make dev                      # what you normally run
#   LISTEN=0.0.0.0:9443 make dev  # another port (TCP and UDP)
#   SKIP_BUILD=1 scripts/dev-restart.sh
#
# State lives in DATA_DIR (default server/data): neo.db, the development TLS
# certificate (accept it once in the browser), the pid file and the log.
# On the first start with an empty database the server logs a one-time admin
# bootstrap token; this script prints it.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

LISTEN="${LISTEN:-0.0.0.0:8443}"
DATA_DIR="${DATA_DIR:-server/data}"
root="$ROOT"
. "$ROOT/scripts/lib/neo-server-bin.sh"
rc=0; neo_resolve_server_bin || rc=$?
# 2 only means the default Go binary is not built yet: make server below builds it.
[ "$rc" != 1 ] || exit 1
# make server below rebuilds the Go binary; with NEO_SERVER_BIN set, that file is what runs.
BIN="${NEO_SERVER_BIN:-$ROOT/server/bin/mumble-neo}"
PORT="${LISTEN##*:}"
HOST="${LISTEN%:*}"

mkdir -p "$DATA_DIR"
DATA_DIR="$(cd "$DATA_DIR" && pwd)"
PIDFILE="$DATA_DIR/mumble-neo.pid"
LOG="$DATA_DIR/mumble-neo.log"

if [ "$PORT" = 4096 ]; then
	echo "port 4096 belongs to this machine's opencode server; pick another" >&2
	exit 1
fi

if [ -z "${SKIP_BUILD:-}" ]; then
	echo "==> build (make server)"
	make --no-print-directory server
fi

# Stop the previous instance: the one in the pid file, if it is still ours.
if [ -f "$PIDFILE" ]; then
	old="$(cat "$PIDFILE")"
	if [ -n "$old" ] && kill -0 "$old" 2>/dev/null && grep -q mumble-neo "/proc/$old/cmdline" 2>/dev/null; then
		echo "==> stopping pid $old"
		kill "$old"
		for _ in $(seq 1 50); do
			kill -0 "$old" 2>/dev/null || break
			sleep 0.1
		done
		if kill -0 "$old" 2>/dev/null; then
			echo "    still running after 5 s; killing it"
			kill -9 "$old" 2>/dev/null || true
		fi
	fi
	rm -f "$PIDFILE"
fi

echo "==> starting on $LISTEN (tcp + udp), data in $DATA_DIR"
# Keep earlier runs' logs (the bootstrap token is only logged on the first
# start) in $LOG.old.
[ -s "$LOG" ] && cat "$LOG" >>"$LOG.old"
: >"$LOG"
setsid "$BIN" -listen "$LISTEN" -data-dir "$DATA_DIR" ${MUMBLE_NEO_ARGS:-} >>"$LOG" 2>&1 </dev/null &
pid=$!
echo "$pid" >"$PIDFILE"

probe="https://127.0.0.1:$PORT/healthz"
case "$HOST" in "" | 0.0.0.0 | "[::]" | "::") ;; *) probe="https://$HOST:$PORT/healthz" ;; esac

up=""
for _ in $(seq 1 50); do
	if ! kill -0 "$pid" 2>/dev/null; then
		echo "mumble-neo exited; tail of $LOG:" >&2
		tail -20 "$LOG" >&2
		exit 1
	fi
	if curl -fsk -m 2 "$probe" >/dev/null 2>&1; then
		up=1
		break
	fi
	sleep 0.2
done
if [ -z "$up" ]; then
	echo "mumble-neo did not answer $probe within 10 s; tail of $LOG:" >&2
	tail -20 "$LOG" >&2
	exit 1
fi

echo "==> up (pid $pid, log $LOG): $(curl -fsk -m 2 "$probe")"

# LAN URLs: every non-loopback IPv4 address when listening on all interfaces.
case "$HOST" in
"" | 0.0.0.0 | "[::]" | "::")
	# Skip container bridges (docker0, br-*, veth*, virbr*): not the LAN.
	addrs="$(ip -4 -o addr show scope global 2>/dev/null |
		awk '$2 !~ /^(docker|br-|veth|virbr|cni|flannel|podman)/ {sub(/\/.*/, "", $4); print $4}')"
	[ -n "$addrs" ] || addrs="$(hostname -I 2>/dev/null || true)"
	;;
*) addrs="$HOST" ;;
esac
echo "==> open from the LAN (accept the self-signed certificate once):"
for a in $addrs; do
	case "$a" in *:*) continue ;; esac # skip IPv6
	echo "    https://$a:$PORT"
done
echo "    UDP $PORT must be reachable too: voice and control ride HTTP/3 (QUIC)."

tok="$(grep -o 'admin_bootstrap_token=[^ ]*' "$LOG" | tail -1 | cut -d= -f2 || true)"
if [ -z "$tok" ] && grep -q 'admin bootstrap token pending' "$LOG"; then
	# Not spent yet, but only logged on the first start: look in older logs.
	tok="$(grep -ho 'admin_bootstrap_token=[^ ]*' "$LOG.old" 2>/dev/null | tail -1 | cut -d= -f2 || true)"
fi
if [ -n "$tok" ]; then
	echo "==> admin bootstrap token (first start only; enter it once from the join screen):"
	echo "    $tok"
fi
