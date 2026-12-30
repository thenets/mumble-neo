#!/usr/bin/env bash
# Run one browser suite against a mumble-neo server this script owns.
#
# It builds nothing: run `make server` first. It starts the server binary
# (core/target/release/mumble-neo by default, or NEO_SERVER_BIN=<path> /
# SERVER_IMPL=go for the comparison; see scripts/rust-port/server-bin.sh)
# on 0.0.0.0:<free port> (TCP for the page, UDP for HTTP/3 + WebTransport) with a
# fresh data directory, waits for /healthz, runs the suite, and tears the server
# down whatever happens.
#
# The browsers trust the server's WebTransport certificate only through the
# serverCertificateHashes that /api/v1/info publishes, exactly as a real browser
# does: the suites set ignoreHTTPSErrors on the page context (for the
# self-signed TCP page certificate) and never pass --ignore-certificate-errors.
#
# What the suite gets, in its environment:
#
#   E2E_URL           https://<host>:<port>/ (host: E2E_HOST, else this
#                     machine's LAN address, else 127.0.0.1)
#   E2E_ADMIN_TOKEN   the admin bootstrap token the server logged on first start
#   E2E_SERVER_PID    the server's PID (changes on restart; read the pid file)
#   E2E_SERVER_CTL    a control script: stop | cont | kill | start [args...] |
#                     restart [args...] | pid | log. `start`/`restart` reuse the
#                     port and data directory; extra args are appended to the
#                     server's command line for that run only.
#   E2E_VOICE_TAP     a file where the server (NEO_E2E_VOICE_TAP) records
#                     every voice body it relays (e2ee-checks.mjs reads it)
#
# Knobs: E2E_TARGET (default voice-e2e.mjs; a path relative to web/integration,
# or ../join-test.mjs and friends), E2E_SERVER_ARGS (extra server flags),
# E2E_TIMEOUT, E2E_SETTLE, E2E_HOST, E2E_PORT.
#
# Exit codes: 0 passed, 1 failed, 2 nothing to test (no binary, no playwright).
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"

log() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null || die "node is not on PATH"
command -v curl >/dev/null || die "curl is not on PATH"
. "$root/scripts/lib/neo-server-bin.sh"
neo_resolve_server_bin
case $? in
	0) ;;
	2) echo "SKIP: the server binary does not exist; run: make server"; exit 2 ;;
	*) exit 1 ;;
esac
binary="$NEO_SERVER_BIN"
neo_announce_server
[ -d "$root/web/node_modules/playwright" ] ||
	{ echo "SKIP: web/node_modules is not installed; run: cd web && npm install"; exit 2; }

# A port free for both TCP and UDP (the server binds both), outside the
# kernel's ephemeral range so no outgoing socket of a suite running alongside
# (make gate) can hold it; never 4096 (this machine's opencode server) or 5173.
free_port() { "$root/scripts/free-port.sh"; }

lan_ip() {
	ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit }}'
}

port="${E2E_PORT:-$(free_port)}"
case "$port" in 4096 | 5173) die "port $port is reserved on this machine" ;; esac
host="${E2E_HOST:-$(lan_ip)}"
host="${host:-127.0.0.1}"

workdir="$(mktemp -d "${TMPDIR:-/tmp}/mumble-neo-e2e.XXXXXX")"
mkdir -p "$workdir/data"
serverlog="$workdir/server.log"
pidfile="$workdir/server.pid"
# The server's test hook: every voice body it relays, for the suites that
# check it is encrypted (e2ee-checks.mjs). Never set outside the tests.
voicetap="$workdir/voice-tap"

# The control script. Written out rather than a shell function so a node suite
# can call it (reconnect-e2e stops and restarts the server mid-call).
# The classic Mumble gateway stays off (-mumble-classic=false): its fixed
# default port, 64738, would collide between suites running side by side.
ctl="$workdir/ctl.sh"
# Written for $port; start/restart reuse that port for the rest of the run.
write_ctl() {
cat >"$ctl" <<EOF
#!/usr/bin/env bash
set -uo pipefail
pidfile="$pidfile"
start() {
	NEO_TEST_KNOBS=1 NEO_E2E_VOICE_TAP="$voicetap" "$binary" -listen "0.0.0.0:$port" -data-dir "$workdir/data" -log-level info -mumble-classic=false ${E2E_SERVER_ARGS:-} "\$@" >>"$serverlog" 2>&1 &
	echo \$! >"\$pidfile"
	for _ in \$(seq 1 100); do
		curl -fsSk "https://127.0.0.1:$port/healthz" >/dev/null 2>&1 && return 0
		kill -0 "\$(cat "\$pidfile")" 2>/dev/null || { echo "server exited" >&2; return 1; }
		sleep 0.1
	done
	echo "server did not answer /healthz" >&2
	return 1
}
stop_hard() {
	local pid; pid="\$(cat "\$pidfile" 2>/dev/null)" || return 0
	kill -CONT "\$pid" 2>/dev/null
	kill "\$pid" 2>/dev/null || return 0
	for _ in \$(seq 1 50); do kill -0 "\$pid" 2>/dev/null || return 0; sleep 0.1; done
	kill -9 "\$pid" 2>/dev/null
}
cmd="\${1:-}"; shift || true
case "\$cmd" in
	stop) kill -STOP "\$(cat "\$pidfile")" ;;
	cont) kill -CONT "\$(cat "\$pidfile")" ;;
	kill) stop_hard ;;
	start) start "\$@" ;;
	restart) stop_hard; start "\$@" ;;
	pid) cat "\$pidfile" ;;
	log) cat "$serverlog" ;;
	*) echo "usage: \$0 stop|cont|kill|start [args]|restart [args]|pid|log" >&2; exit 2 ;;
esac
EOF
chmod +x "$ctl"
}
write_ctl

cleanup() {
	"$ctl" kill 2>/dev/null
	rm -rf "$workdir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# With suites running side by side (make gate), the port picked above can
# still be taken before the server binds it: pick another and try again.
for attempt in 1 2 3 4 5; do
	log "mumble-neo on 0.0.0.0:$port (tcp + udp), data in $workdir/data"
	"$ctl" start && break
	if [ -z "${E2E_PORT:-}" ] && [ "$attempt" -lt 5 ] && grep -q 'address already in use' "$serverlog"; then
		log "port $port was taken meanwhile; trying another"
		: >"$serverlog"
		port="$(free_port)"
		write_ctl
		continue
	fi
	echo "--- server output ---"
	cat "$serverlog"
	die "the server did not start"
done

token="$(grep -o 'admin_bootstrap_token=[0-9a-f]*' "$serverlog" | head -1 | cut -d= -f2)"
[ -n "$token" ] || log "warning: no admin bootstrap token in the server log"

export E2E_URL="https://$host:$port/"
export E2E_ADMIN_TOKEN="$token"
export E2E_SERVER_PID="$(cat "$pidfile")"
export E2E_SERVER_CTL="$ctl"
export E2E_VOICE_TAP="$voicetap"

# Reachable on the address the browsers will use, not just loopback.
curl -fsSk "${E2E_URL}healthz" >/dev/null 2>&1 || die "the server answers on 127.0.0.1 but not on $E2E_URL"

export NODE_NO_WARNINGS=1
target="${E2E_TARGET:-voice-e2e.mjs}"
log "running $target against $E2E_URL"
cd "$root/web/integration"
node "$target" \
	--url "$E2E_URL" \
	--timeout "${E2E_TIMEOUT:-45000}" \
	--settle "${E2E_SETTLE:-20000}"
status=$?

if [ "$status" != 0 ]; then
	echo ""
	echo "--- server output (last 80 lines) ---"
	tail -n 80 "$serverlog"
fi
exit "$status"
