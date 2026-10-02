#!/usr/bin/env bash
# Prove what actually comes out of the speakers, in a container with a real audio output.
#
# web/integration/run.sh is the closest thing this repo has, and it cannot answer
# the question a production user asks. It taps the RTCRtpReceiver tracks from
# inside the page, which is the audio *before* any element, mixer or device is
# involved -- so a browser that received four perfect voice slots and then played
# one of them (or none of them) passes it.
#
# This script drives a Chromium whose audio actually reaches a PulseAudio null
# sink, records the sink's monitor, and asks which of the known fixture tones are
# in the WAV. The app hands one <audio> element every voice slot at once, and the
# app scenarios prove that all of them -- up to four simultaneous speakers -- are
# rendered.
#
# The container is a Chromium with PulseAudio in it rather than a browser on the
# host, because the whole point is to have an output device that writes to a file.
# Nothing here needs a sound card, a login session or a desktop.
#
# Two more scenarios characterise Chromium rather than the app, and FAIL by design,
# so they are not in the default list; run them by name:
#
#   multitrack-one-element   a media element given a multi-track MediaStream of
#                            oscillator (non-WebRTC) tracks renders only the first
#   webrtc-one-mixed-stream  remote WebRTC tracks mixed through an AudioContext
#                            render silence
#
# They record why the app neither mixes through Web Audio nor should be assumed
# to render multi-track streams of any other origin. Remote WebRTC tracks on one
# element are all rendered; app-four-talkers is the proof.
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
#   SPEAKER_LOG_LEVEL        gateway log level, default warn
#   #
# Exit codes:
#   0  every scenario passed
#   1  a scenario failed
#   2  nothing to test against -- no docker, no mumble-server, or no built frontend
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"

log() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# The default run is the proof plus the reproduction, in the order that makes the
# result readable: first that the harness can hear anything at all, then what the
# browser does with several tracks, then what the application does with several
# speakers.
#
#   element-tone               the harness: one element, one tone, audible
#   talker-output-is-silent    the control: a browser that is only here to talk
#                              must not be able to contribute to the recording
#   multitrack-one-element     three tracks, one MediaStream, one element
#   multitrack-separate-...    the same three tracks, one element each
#   webrtc-separate-elements   the same over a real peer connection
#   webrtc-one-mixed-stream    the alternative: mixed in one AudioContext
#   app-one-talker             the application: one speaker
#   app-two-talkers            the application: two speakers   <- the reproduction
#   app-four-talkers           the application: four speakers
#   app-late-talker            a speaker who starts after the listener joined
#   app-no-gesture             the application joined without a user gesture
#   app-element-pause          the control: the element is the only output path
#   app-output-device          choosing an output device mid-conversation
#
# Not run by default, because each is a question rather than a claim:
# webrtc-recvonly-slots, webrtc-port9-slots, webrtc-five-slots,
# webaudio-oscillator, app-output-device-persisted.
scenarios="${SPEAKER_SCENARIOS:-element-tone talker-output-is-silent multitrack-separate-elements webrtc-separate-elements app-one-talker app-two-talkers app-four-talkers app-late-talker app-no-gesture app-element-pause app-output-device}"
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
needs_gateway=0
for scenario in $scenarios; do
	case "$scenario" in app-*) needs_gateway=1 ;;
	esac
done
if [ "$needs_gateway" = 1 ]; then
	command -v mumble-server >/dev/null || {
		echo "SKIP: mumble-server is not installed"
		exit 2
	}
	[ -d "$root/web/dist" ] || {
		echo "SKIP: the frontend has not been built; run: make web"
		exit 2
	}
	[ -x "$root/gateway/bin/mumble-neo-gateway" ] || {
		echo "SKIP: $root/gateway/bin/mumble-neo-gateway does not exist; run: make gateway"
		exit 2
	}
fi

# ----------------------------------------------------------------------- the image
# Named mn-speaker-* so a stray container from an interrupted run is recognisable,
# and tagged with the Playwright release it has to match.
pw_version="$(node -p "require('$root/web/node_modules/playwright/package.json').version" 2>/dev/null)"
[ -n "$pw_version" ] || pw_version=1.63.0
image="mn-speaker-e2e:$pw_version"
log "building $image (skipped if it is already there)"
docker build -q -f "$here/speaker.Dockerfile" -t "$image" "$here" >/dev/null || die "could not build $image"

# --------------------------------------------------------------------- free ports
free_port() {
	python3 - <<'EOF'
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
EOF
}

mumble_port=""
gateway_port=""
workdir=""

start_stack() {
	mumble_port="$(free_port)"
	gateway_port="$(free_port)"
	while [ "$gateway_port" = "$mumble_port" ]; do gateway_port="$(free_port)"; done

	mkdir -p "$workdir/data"
	# The same two entries run.sh needs: autoban off, because a test that opens and
	# closes several sessions from one address would otherwise lock itself out, and
	# a throwaway database so nothing this run does outlives it.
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

	log "murmur on 127.0.0.1:$mumble_port"
	mumble-server -ini "$workdir/murmur.ini" -fg > "$workdir/murmur.log" 2>&1 &
	murmur_pid=$!

	# Murmur binds before it has a certificate, so a port probe would pass while a
	# handshake still failed. Connecting for real is the only honest gate.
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
		cat "$workdir/murmur.log"
		die "murmur did not start"
	fi

	log "gateway on 127.0.0.1:$gateway_port"
	"$root/gateway/bin/mumble-neo-gateway" \
		-listen "127.0.0.1:$gateway_port" \
		-mumble "127.0.0.1:$mumble_port" \
		-dev -web "$root/web/dist" \
		-log-level "${SPEAKER_LOG_LEVEL:-warn}" > "$workdir/gateway.log" 2>&1 &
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
		cat "$workdir/gateway.log"
		die "the gateway did not start"
	fi
}

murmur_pid=""
gateway_pid=""
cleanup() {
	[ -n "$gateway_pid" ] && kill "$gateway_pid" 2>/dev/null
	[ -n "$murmur_pid" ] && kill "$murmur_pid" 2>/dev/null
	wait 2>/dev/null
	if [ -n "$recordings" ]; then
		mkdir -p "$recordings" 2>/dev/null
		cp -r "$workdir"/run-*/. "$recordings" 2>/dev/null
		cp "$workdir/gateway.log" "$workdir/murmur.log" "$recordings" 2>/dev/null
	fi
	[ -n "$workdir" ] && [ -z "$recordings" ] && rm -rf "$workdir"
}
trap cleanup EXIT INT TERM

workdir="$(mktemp -d "${TMPDIR:-/tmp}/mumble-neo-speaker.XXXXXX")"
[ "$needs_gateway" = 1 ] && start_stack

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
		--url "http://127.0.0.1:$gateway_port"
	status=$?
	docker cp "$container:/out/." "$workdir/run-$scenario" >/dev/null 2>&1
	docker rm -f "$container" >/dev/null 2>&1
	if [ "$status" != 0 ]; then
		failures+=("$scenario")
		echo ""
		echo "--- gateway output ---"
		tail -40 "$workdir/gateway.log" 2>/dev/null
		echo "--- murmur output ---"
		tail -20 "$workdir/murmur.log" 2>/dev/null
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