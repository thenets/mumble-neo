#!/usr/bin/env bash
# Run the real-browser voice test against a stack this script owns.
#
# The existing `make e2e` expects a gateway somebody started by hand. That is fine
# for a quick check and unusable as a test: it depends on what is already running,
# cannot tell you which version you just tested, and leaves a mess when it fails
# halfway. This script starts its own murmur and gateway on free ports, runs the
# browsers against them, and tears everything down whatever happens.
#
# It exists because the browser layer is the only one that can prove the sound
# comes out of the speakers. It is worth being able to run that with one command.
#
# Exit codes:
#   0  everything passed
#   1  a check failed, or something went wrong
#   2  nothing to test against -- no mumble-server, or no built frontend
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"

log() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- prerequisites
command -v node >/dev/null || die "node is not on PATH"
if ! command -v mumble-server >/dev/null; then
	echo "SKIP: mumble-server is not installed"
	echo "  Debian/Ubuntu: sudo apt-get install -y mumble-server"
	exit 2
fi

[ -d "$root/web/node_modules/playwright" ] ||
	{ echo "SKIP: web/node_modules is not installed; run: cd web && npm install"; exit 2; }
[ -d "$root/web/dist" ] ||
	{ echo "SKIP: the frontend has not been built; run: make web"; exit 2; }

binary="$root/gateway/bin/mumble-neo-gateway"
[ -x "$binary" ] || { echo "SKIP: $binary does not exist; run: make gateway"; exit 2; }

# ------------------------------------------------------------------- free ports
# Asked of the kernel rather than picked, so two runs cannot collide. There is an
# unavoidable race between this returning and the process binding; on a developer
# machine or a CI runner nothing else is going to take a specific random port in
# the microseconds in between.
free_port() {
	python3 - <<'EOF'
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
EOF
}

mumble_port="$(free_port)"
gateway_port="$(free_port)"
while [ "$gateway_port" = "$mumble_port" ]; do gateway_port="$(free_port)"; done

# --------------------------------------------------------------------- the stack
workdir="$(mktemp -d "${TMPDIR:-/tmp}/mumble-neo-e2e.XXXXXX")"
mkdir -p "$workdir/data"

# The configuration mirrors server/murmur.ini. The two entries that matter here:
# autoban off, because the test opens and closes several sessions from 127.0.0.1 and
# would otherwise lock itself out; and a temporary database, so nothing this run
# does outlives it.
cat > "$workdir/murmur.ini" <<EOF
logfile=
dbDriver=QSQLITE
database=data/mumble.sqlite
port=$mumble_port
host=127.0.0.1
users=100
allowping=true
serverpassword=
opusthreshold=0
messageburst=10
messagelimit=20
autobanAttempts=0
autobanTimeframe=0
logLevel=warning
EOF

mumble_pid=""
gateway_pid=""
cleanup() {
	[ -n "$gateway_pid" ] && kill "$gateway_pid" 2>/dev/null
	[ -n "$mumble_pid" ] && kill "$mumble_pid" 2>/dev/null
	wait 2>/dev/null
	rm -rf "$workdir"
}
trap cleanup EXIT INT TERM

log "murmur on 127.0.0.1:$mumble_port"
mumble-server -ini "$workdir/murmur.ini" -fg > "$workdir/murmur.log" 2>&1 &
mumble_pid=$!

# Wait for the voice path, not just the port. Murmur binds and logs "Server
# listening" before it generates its TLS certificate, so a port probe succeeds while
# a handshake would still fail. Connecting for real is the only honest gate.
ready=0
for _ in $(seq 1 100); do
	if grep -q "Server listening on" "$workdir/murmur.log" 2>/dev/null &&
		grep -q "Generating new server certificate" "$workdir/murmur.log" 2>/dev/null; then
		ready=1
		break
	fi
	sleep 0.2
done
if [ "$ready" != 1 ]; then
	echo "--- murmur output ---"
	cat "$workdir/murmur.log"
	die "murmur did not start"
fi

log "gateway on 127.0.0.1:$gateway_port"
"$binary" \
	-listen "127.0.0.1:$gateway_port" \
	-mumble "127.0.0.1:$mumble_port" \
	-dev -web "$root/web/dist" \
	-log-level warn > "$workdir/gateway.log" 2>&1 &
gateway_pid=$!

ready=0
for _ in $(seq 1 100); do
	if curl -fsS "http://127.0.0.1:$gateway_port/healthz" >/dev/null 2>&1; then
		ready=1
		break
	fi
	sleep 0.2
done
if [ "$ready" != 1 ]; then
	echo "--- gateway output ---"
	cat "$workdir/gateway.log"
	die "the gateway did not start"
fi

# ------------------------------------------------------------------------- run
# E2E_TARGET picks which script drives the browsers, so both browser suites run
# against a stack this script owns instead of one of them needing a hand-started
# gateway. voice-e2e.mjs is the default because it is the older and broader one.
log "driving two real browsers (${E2E_TARGET:-voice-e2e.mjs})"
cd "$root/web"
node "integration/${E2E_TARGET:-voice-e2e.mjs}" \
	--url "http://127.0.0.1:$gateway_port" \
	--timeout "${E2E_TIMEOUT:-45000}" \
	--settle "${E2E_SETTLE:-20000}"
status=$?

if [ "$status" != 0 ]; then
	echo ""
	echo "--- gateway output ---"
	cat "$workdir/gateway.log"
	echo "--- murmur output ---"
	cat "$workdir/murmur.log"
fi

exit "$status"