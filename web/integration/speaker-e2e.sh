#!/usr/bin/env bash
# Prove what actually comes out of the speakers, in a container with a real audio output.
#
# The other browser suites tap the app's 'neo-playback' worklets from inside the
# page (tap.mjs): the decoded audio, before the AudioContext's output device.
# That cannot see an AudioContext left suspended for want of a gesture, or
# routed by setSinkId to a device that plays nothing. This script runs a headed
# Chromium whose output is a PulseAudio null sink, records the sink's monitor,
# and asks which fixture tones are in the WAV (speaker-e2e.mjs, speaker-audio.mjs).
#
# The app scenarios run against server/bin/mumble-neo, started here on
# 0.0.0.0:<free port> with a fresh data dir (run `make server` first); the
# container uses --network host and reaches it at https://127.0.0.1:<port>/.
#
# Usage:
#   ./web/integration/speaker-e2e.sh [--scenarios "a b"] [--keep-recordings DIR]
#
# Environment:
#   SPEAKER_SCENARIOS        same as --scenarios
#   SPEAKER_MUTE_TALKERS=false
#                            leave the talker browsers' output alone, which makes
#                            the contamination control fail -- the way to check
#                            that the control is testing something
#
# Exit codes:
#   0  every scenario passed
#   1  a scenario failed
#   2  nothing to test against -- no docker or no server binary
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"

log() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# The default run: first that the harness can hear anything at all and that a
# talker cannot pollute the recording, then what the application plays.
scenarios="${SPEAKER_SCENARIOS:-element-tone talker-output-is-silent app-one-talker app-two-talkers app-four-talkers app-late-talker app-no-gesture app-deafen app-output-device}"
recordings=""
while [ $# -gt 0 ]; do
	case "$1" in
	--scenarios) scenarios="$2"; shift 2 ;;
	--keep-recordings) recordings="$2"; shift 2 ;;
	*) die "unknown argument $1" ;;
	esac
done

# ---------------------------------------------------------------- prerequisites
command -v node >/dev/null || die "node is not on PATH"
command -v docker >/dev/null || {
	echo "SKIP: docker is not on PATH"
	exit 2
}
docker info >/dev/null 2>&1 || {
	echo "SKIP: the docker daemon is not answering"
	exit 2
}

# The two minimal-page scenarios need nothing but the browser; the app ones need a
# real stack in front of them. Both are checked up front so a missing prerequisite
# is a skip rather than a confusing failure halfway through.
needs_server=0
for scenario in $scenarios; do
	case "$scenario" in app-*) needs_server=1 ;;
	esac
done
if [ "$needs_server" = 1 ]; then
	. "$root/scripts/lib/neo-server-bin.sh"
	neo_resolve_server_bin
	case $? in
		0) neo_announce_server ;;
		2) echo "SKIP: the server binary does not exist; run: make server"; exit 2 ;;
		*) exit 1 ;;
	esac
fi

# ----------------------------------------------------------------------- the image
# Named mn-speaker-* so a stray container from an interrupted run is recognisable,
# and tagged with the Playwright release it has to match.
pw_version="$(node -p "require('$root/web/node_modules/playwright/package.json').version" 2>/dev/null)"
[ -n "$pw_version" ] || pw_version=1.63.0
image="mn-speaker-e2e:$pw_version"
log "building $image (skipped if it is already there)"
docker build -q -f "$here/speaker.Dockerfile" -t "$image" "$here" >/dev/null || die "could not build $image"

# --------------------------------------------------------------------- the server
free_port() {
	python3 - <<'EOF'
import socket
while True:
    t = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    t.bind(("0.0.0.0", 0))
    port = t.getsockname()[1]
    u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        u.bind(("0.0.0.0", port))
    except OSError:
        t.close(); continue
    u.close(); t.close()
    if port not in (4096, 5173):
        print(port); break
EOF
}

server_port=""
server_pid=""
workdir=""

start_stack() {
	server_port="$(free_port)"
	mkdir -p "$workdir/data"
	log "mumble-neo on 0.0.0.0:$server_port"
	"$NEO_SERVER_BIN" -listen "0.0.0.0:$server_port" -data-dir "$workdir/data" -mumble-classic=false \
		-log-level "${SPEAKER_LOG_LEVEL:-info}" > "$workdir/server.log" 2>&1 &
	server_pid=$!
	for _ in $(seq 1 100); do
		curl -fsSk "https://127.0.0.1:$server_port/healthz" >/dev/null 2>&1 && return 0
		sleep 0.1
	done
	cat "$workdir/server.log"
	die "the server did not start"
}

cleanup() {
	[ -n "$server_pid" ] && kill "$server_pid" 2>/dev/null
	wait 2>/dev/null
	if [ -n "$recordings" ]; then
		mkdir -p "$recordings" 2>/dev/null
		cp -r "$workdir"/run-*/. "$recordings" 2>/dev/null
		cp "$workdir/server.log" "$recordings" 2>/dev/null
	fi
	[ -n "$workdir" ] && [ -z "$recordings" ] && rm -rf "$workdir"
}
trap cleanup EXIT INT TERM

workdir="$(mktemp -d "${TMPDIR:-/tmp}/mumble-neo-speaker.XXXXXX")"
[ "$needs_server" = 1 ] && start_stack

# --------------------------------------------------------------------------- run
failures=()
for scenario in $scenarios; do
	# Which output device the settings scenario selects; anything else ignores it.
	case "$scenario" in
	app-output-device) output_target=sink ;;
	app-output-device-persisted) output_target=sink ;;
	*) output_target=none ;;
	esac
	# SPEAKER_MUTE_TALKERS=false shows that the contamination control fails without
	# the mute, which is the only way to know it is testing something.
	mute_talkers="${SPEAKER_MUTE_TALKERS:-true}"
	container="mn-speaker-$scenario"
	docker rm -f "$container" >/dev/null 2>&1
	log "scenario $scenario"
	mkdir -p "$workdir/run-$scenario"
	# A named container rather than --rm, so an interrupted run leaves something to
	# inspect. It also runs as the calling uid: anything the container writes into
	# the output directory then belongs to the caller, and the work directory can be
	# removed at the end without a fight over ownership.
	docker run --name "$container" --network host \
		--user "$(id -u):$(id -g)" \
		-v "$root/web:/web:ro" \
		-v "$workdir/run-$scenario:/out" \
		"$image" \
		bash /web/integration/speaker-container.sh /out \
		/web/integration/speaker-e2e.mjs --scenario "$scenario" \
		--output-target "$output_target" \
		--mute-talkers "$mute_talkers" \
		--url "https://127.0.0.1:$server_port/"
	status=$?
	docker cp "$container:/out/." "$workdir/run-$scenario" >/dev/null 2>&1
	docker rm -f "$container" >/dev/null 2>&1
	if [ "$status" != 0 ]; then
		failures+=("$scenario")
		echo ""
		echo "--- server output ---"
		tail -40 "$workdir/server.log" 2>/dev/null
	fi
done

echo ""
if [ "${#failures[@]}" = 0 ]; then
	echo "PASS: every speaker scenario rendered what it was given."
	exit 0
fi
echo "FAIL: ${#failures[@]} scenario(s) did not render what they were given:"
for f in "${failures[@]}"; do echo "  - $f"
done
exit 1