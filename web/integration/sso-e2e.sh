#!/usr/bin/env bash
# Single sign-on end to end, against a real Pocket ID.
#
# Everything here is real: Pocket ID from its published image (via the harness in
# pocketid/), a murmur with a server password and a "#mods"-only channel, the
# shipped gateway binary configured through its flags and MUMBLE_NEO_* environment,
# and real Chromiums signing in with passkeys and talking to each other. See
# sso-e2e.mjs for the checks.
#
# This script owns murmur and the admin tool; the node script owns Pocket ID and
# the gateway, because the gateway has to be restarted in a second mode and needs
# Pocket ID's address before it can start.
#
# Exit codes:
#   0  everything passed
#   1  a check failed, or something went wrong
#   2  nothing to test with -- no docker, no mumble-server, no build
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"

log() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- prerequisites
command -v node >/dev/null || die "node is not on PATH"
command -v go >/dev/null || die "go is not on PATH"
if ! command -v mumble-server >/dev/null; then
	echo "SKIP: mumble-server is not installed"
	echo "  Debian/Ubuntu: sudo apt-get install -y mumble-server"
	exit 2
fi
if ! command -v docker >/dev/null; then
	echo "SKIP: docker is not installed (Pocket ID runs in a container)"
	exit 2
fi
if ! docker version --format '{{.Server.Version}}' >/dev/null 2>&1; then
	echo "SKIP: docker is not usable by this user (is the daemon running? are you in the docker group?)"
	exit 2
fi
[ -d "$root/web/node_modules/playwright" ] ||
	{ echo "SKIP: web/node_modules is not installed; run: cd web && npm install"; exit 2; }
binary="$root/gateway/bin/mumble-neo-gateway"
[ -x "$binary" ] || { echo "SKIP: $binary does not exist; run: make gateway"; exit 2; }

free_port() {
	python3 - <<'EOF'
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
EOF
}

# ------------------------------------------------------------------ the stack
workdir="$(mktemp -d "${TMPDIR:-/tmp}/mumble-neo-sso-e2e.XXXXXX")"
mkdir -p "$workdir/data"

# Every Pocket ID container this run starts carries this label value, so even a
# node process killed outright leaves nothing behind once the trap runs.
export MN_POCKETID_RUN_ID="sso-e2e-$$"

mumble_pid=""
cleanup() {
	[ -n "$mumble_pid" ] && kill "$mumble_pid" 2>/dev/null
	wait 2>/dev/null
	ids="$(docker ps -aq --filter "label=mumble-neo.pocketid=$MN_POCKETID_RUN_ID" 2>/dev/null)"
	[ -n "$ids" ] && docker rm -f $ids >/dev/null 2>&1
	rm -rf "$workdir"
}
trap cleanup EXIT INT TERM

log "building the murmur admin tool"
(cd "$root/gateway" && go build -o "$workdir/murmuradmin" ./test/murmuradmin) || die "could not build gateway/test/murmuradmin"

mumble_port="$(free_port)"
server_password="sso-e2e-$(python3 -c 'import secrets; print(secrets.token_hex(6))')"

# As run.sh, plus a server password: the point of several checks is that a
# signed-in user never types it and a guest must.
cat > "$workdir/murmur.ini" <<EOF
logfile=
dbDriver=QSQLITE
database=data/mumble.sqlite
port=$mumble_port
host=127.0.0.1
users=100
allowping=true
serverpassword=$server_password
opusthreshold=0
messageburst=10
messagelimit=20
autobanAttempts=0
autobanTimeframe=0
logLevel=warning
EOF

log "murmur on 127.0.0.1:$mumble_port (with a server password)"
(cd "$workdir" && exec mumble-server -ini "$workdir/murmur.ini" -fg) > "$workdir/murmur.log" 2>&1 &
mumble_pid=$!

ready=0
for _ in $(seq 1 100); do
	if grep -q "Server listening on" "$workdir/murmur.log" 2>/dev/null &&
		grep -q "Generating new server certificate" "$workdir/murmur.log" 2>/dev/null &&
		grep -q "Password for 'SuperUser' set to" "$workdir/murmur.log" 2>/dev/null; then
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
# A password murmur did not accept would leave the server open, and every
# "a guest must type it" check would then be vacuous.
if grep -q '"serverpassword" is of invalid format' "$workdir/murmur.log"; then
	cat "$workdir/murmur.log"
	die "murmur rejected the server password"
fi
# Murmur generates SuperUser's password on a first boot and logs it; the
# database is new, so this is always a first boot.
MURMUR_SUPW="$(sed -n "s/.*Password for 'SuperUser' set to '\([^']*\)'.*/\1/p" "$workdir/murmur.log" | head -1)"
[ -n "$MURMUR_SUPW" ] || die "could not read SuperUser's password from murmur's log"
export MURMUR_SUPW

# ------------------------------------------------------------------------- run
cd "$root/web"
node integration/sso-e2e.mjs \
	--murmur "127.0.0.1:$mumble_port" \
	--server-password "$server_password" \
	--gateway "$binary" \
	--admin "$workdir/murmuradmin" \
	--workdir "$workdir" \
	--timeout "${E2E_TIMEOUT:-45000}" \
	--settle "${E2E_SETTLE:-20000}" \
	"$@"
status=$?

if [ "$status" != 0 ]; then
	echo ""
	echo "--- murmur output ---"
	cat "$workdir/murmur.log"
fi
exit "$status"
