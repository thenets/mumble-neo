#!/usr/bin/env bash
# End-to-end test with the real Mumble desktop client, headless.
#
# For each scenario it starts a fresh server under test (mumble-neo with its
# classic gateway, or murmur), a PulseAudio daemon and a Mumble client with
# its own HOME, settings, certificate and database, under one shared Xvfb, and
# runs the Go driver (server/test/mumble-e2e) that connects a classictest
# peer, counts and blocks the client's UDP with nftables, sends and checks the
# tones, and judges the run. See README.md beside this file.
#
# Knobs (environment):
#   MUMBLE_E2E_SERVER     neo (default) | murmur
#   MUMBLE_E2E_SCENARIOS  comma list, default udp,udp-blocked,udp-lost
#   MUMBLE_E2E_SOAK       main phase length per scenario, default 2m
#   MUMBLE_E2E_FALLBACK   settle time after UDP is blocked/unblocked, default 30s
#   MUMBLE_E2E_KEEP       1: keep the work directory even when everything passed
#   NEO_SERVER_BIN        the neo server binary, default server/bin/mumble-neo (make server)
#   MUMBLE_SERVER_BIN     murmur binary, default mumble-server (or murmurd)
#   MUMBLE_CLIENT_BIN     default mumble
#
# Exit: 0 passed, 1 failed, 2 nothing to test (missing tool, or a mumble-neo
# build without the classic gateway).
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"

server_kind="${MUMBLE_E2E_SERVER:-neo}"
scenarios="${MUMBLE_E2E_SCENARIOS:-udp,udp-blocked,udp-lost}"
soak="${MUMBLE_E2E_SOAK:-2m}"
fallback="${MUMBLE_E2E_FALLBACK:-30s}"
neo_bin=""   # set from NEO_SERVER_BIN (scripts/rust-port/server-bin.sh) when the server is neo
client_bin="${MUMBLE_CLIENT_BIN:-mumble}"
client_name="mumble-e2e"

log() { printf '==> %s\n' "$*"; }
skip() { printf 'SKIP: %s\n' "$*"; exit 2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# --- prerequisites ----------------------------------------------------------------

need() { command -v "$1" >/dev/null 2>&1 || skip "$1 is not installed ($2)"; }
need "$client_bin" "sudo apt-get install -y mumble"
need Xvfb "sudo apt-get install -y xvfb"
need pulseaudio "sudo apt-get install -y pulseaudio"
need pactl "sudo apt-get install -y pulseaudio-utils"
need parec "sudo apt-get install -y pulseaudio-utils"
need openssl "sudo apt-get install -y openssl"
need sqlite3 "sudo apt-get install -y sqlite3"
need python3 "sudo apt-get install -y python3"
need go "https://go.dev/dl/"
if [ "$(id -u)" = 0 ]; then
	sudo_prefix=""
	need nft "apt-get install -y nftables"
else
	sudo -n true 2>/dev/null || skip "passwordless sudo is needed for nft (UDP counters and blocks)"
	sudo_prefix="sudo -n"
	sudo -n nft list tables >/dev/null 2>&1 || skip "nft does not work (sudo apt-get install -y nftables)"
fi
/sbin/ldconfig -p 2>/dev/null | grep -q 'libopus\.so' || skip "libopus is missing (sudo apt-get install -y libopus0)"

case "$server_kind" in
murmur)
	murmur_bin="${MUMBLE_SERVER_BIN:-$(command -v mumble-server || command -v murmurd || true)}"
	[ -n "$murmur_bin" ] && [ -x "$murmur_bin" ] || skip "no murmur (sudo apt-get install -y mumble-server)"
	;;
neo)
	. "$root/scripts/lib/neo-server-bin.sh"
	rc=0; neo_resolve_server_bin || rc=$?
	case "$rc" in 0) ;; 2) skip "the server binary does not exist; run: make server" ;; *) exit 1 ;; esac
	neo_bin="$NEO_SERVER_BIN"
	neo_announce_server
	"$neo_bin" -h 2>&1 | grep -q -- -mumble-classic-listen ||
		skip "$neo_bin has no -mumble-classic-listen flag (built before the classic gateway); run: make server"
	;;
*) die "MUMBLE_E2E_SERVER must be neo or murmur, not $server_kind" ;;
esac

# --- work directory and cleanup -----------------------------------------------------

work="$(mktemp -d /tmp/mumble-client-e2e.XXXXXX)"
pids=()
keep="${MUMBLE_E2E_KEEP:-0}"
failed=()
cleanup() {
	local p
	for p in "${pids[@]}"; do kill "$p" 2>/dev/null; done
	sleep 0.5
	for p in "${pids[@]}"; do kill -9 "$p" 2>/dev/null; done
	$sudo_prefix nft delete table inet "mne2e_$$" 2>/dev/null
	if [ "$keep" = 1 ] || [ "${#failed[@]}" -gt 0 ]; then
		log "logs kept in $work"
	else
		rm -rf "$work"
	fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

free_port() {
	python3 - <<'EOF'
import socket
while True:
    t = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    t.bind(("127.0.0.1", 0))
    port = t.getsockname()[1]
    u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        u.bind(("127.0.0.1", port))
    except OSError:
        t.close(); continue
    u.close(); t.close()
    if port not in (4096, 5173):
        print(port); break
EOF
}

wait_tcp() { # host port seconds pid
	local i
	for ((i = 0; i < $3 * 10; i++)); do
		kill -0 "$4" 2>/dev/null || return 2
		(exec 3<>"/dev/tcp/$1/$2") 2>/dev/null && return 0
		sleep 0.1
	done
	return 1
}

# --- the driver ---------------------------------------------------------------------

log "building the driver (server/test/mumble-e2e)"
(cd "$root/server" && go build -o "$work/mumble-e2e" ./test/mumble-e2e) || die "driver build failed"

# --- Xvfb, shared by every client -----------------------------------------------------

dnum=""
for n in $(seq 140 400); do
	[ -e "/tmp/.X$n-lock" ] || [ -e "/tmp/.X11-unix/X$n" ] || { dnum=$n; break; }
done
[ -n "$dnum" ] || die "no free X display number"
Xvfb ":$dnum" -screen 0 1024x768x24 -nolisten tcp >"$work/xvfb.log" 2>&1 &
pids+=($!)
for _ in $(seq 100); do
	[ -e "/tmp/.X11-unix/X$dnum" ] && break
	sleep 0.1
done
[ -e "/tmp/.X11-unix/X$dnum" ] || { cat "$work/xvfb.log"; die "Xvfb did not start"; }
display=":$dnum"
log "Xvfb on $display"

# --- one scenario ------------------------------------------------------------------------

start_server() { # dir -> sets server_pid, server_addr, server_log, healthz
	local dir="$1"
	mkdir -p "$dir"
	local cport hport
	cport="$(free_port)"
	server_addr="127.0.0.1:$cport"
	server_log="$dir/server.log"
	healthz=""
	case "$server_kind" in
	murmur)
		cat >"$dir/murmur.ini" <<EOF
database=$dir/murmur.sqlite
host=127.0.0.1
port=$cport
ice=""
pidfile=
welcometext="mumble-client-e2e"
users=100
allowping=true
autobanAttempts=0
registerName=
opusthreshold=0
timeout=30
EOF
		"$murmur_bin" -fg -ini "$dir/murmur.ini" >"$server_log" 2>&1 &
		server_pid=$!
		;;
	neo)
		hport="$(free_port)"
		mkdir -p "$dir/data"
		"$neo_bin" -listen "127.0.0.1:$hport" -data-dir "$dir/data" \
			-mumble-classic-listen "$server_addr" >"$server_log" 2>&1 &
		server_pid=$!
		healthz="https://127.0.0.1:$hport/healthz"
		;;
	esac
	pids+=("$server_pid")
	wait_tcp 127.0.0.1 "$cport" 20 "$server_pid"
	case $? in
	0) ;;
	2) tail -30 "$server_log"; die "the $server_kind server exited at start" ;;
	*)
		if [ "$server_kind" = neo ]; then
			tail -20 "$server_log"
			skip "mumble-neo does not listen on $server_addr: this build has no classic Mumble gateway yet"
		fi
		die "murmur does not listen on $server_addr"
		;;
	esac
	log "$server_kind server up: classic port $server_addr${healthz:+, $healthz}"
}

seed_client() { # dir digest port
	local dir="$1" digest="$2" port="$3"
	mkdir -p "$dir/home" "$dir/certs" "$dir/run"
	chmod 700 "$dir/run"

	# Client certificate: an RSA self-signed one like Mumble makes itself, as
	# the automatic certificate backup Mumble imports at start instead of
	# running its certificate wizard (--default-certificate-dir).
	openssl req -x509 -newkey rsa:2048 -nodes -keyout "$dir/certs/key.pem" -out "$dir/certs/cert.pem" \
		-days 7 -subj "/CN=$client_name" >/dev/null 2>&1 || die "openssl req failed"
	openssl pkcs12 -export -inkey "$dir/certs/key.pem" -in "$dir/certs/cert.pem" \
		-out "$dir/certs/MumbleAutomaticCertificateBackup.p12" -passout pass: >/dev/null 2>&1 || die "openssl pkcs12 failed"

	# The database with the server's certificate digest already accepted, so
	# Mumble does not ask (table and index as Mumble's Database.cpp makes them).
	sqlite3 "$dir/home/mumble.sqlite" <<EOF || die "sqlite3 failed"
CREATE TABLE \`cert\` (\`id\` INTEGER PRIMARY KEY AUTOINCREMENT, \`hostname\` TEXT, \`port\` INTEGER, \`digest\` TEXT);
CREATE UNIQUE INDEX \`cert_host_port\` ON \`cert\`(\`hostname\`,\`port\`);
INSERT INTO \`cert\` (\`hostname\`, \`port\`, \`digest\`) VALUES ('127.0.0.1', $port, '$digest');
EOF

	# Settings (Mumble 1.5 JSON; keys from src/mumble/SettingsKeys.h): no audio
	# wizard, PulseAudio both ways (in: the monitor of the "mic" null sink the
	# tone is played into; out: the "out" null sink that is recorded),
	# continuous transmission with no noise suppression or echo cancellation
	# (they would eat a steady tone), no cues, TTS, update checks or quit prompt.
	cat >"$dir/home/mumble_settings.json" <<EOF
{
  "settings_version": 1,
  "mumble_has_quit_normally": true,
  "misc": {
    "database_location": "$dir/home/mumble.sqlite",
    "audio_wizard_has_been_shown": true,
    "viewed_server_ping_consent_message": true
  },
  "audio": {
    "input_system": "PulseAudio",
    "output_system": "PulseAudio",
    "transmit_mode": "Continuous",
    "noise_cancel_mode": "Off",
    "echo_cancel_mode": "Disabled",
    "transmit_cue_when_vad": false,
    "transmit_cue_when_ptt": false,
    "play_mute_cue": false,
    "mute_cue_popup_shown": true
  },
  "audio_backend": { "pulseaudio_input": "mic.monitor", "pulseaudio_output": "out" },
  "tts": { "enable_tts": false },
  "ui": { "quit_behavior": "AlwaysQuit", "send_usage_statistics": false, "disable_public_server_list": true },
  "update": { "check_for_updates": false, "check_for_plugin_updates": false, "auto_update_plugins": false },
  "network": { "reconnect_automatically": true }
}
EOF

	# The client's environment, used by the PulseAudio daemon, the launcher and
	# the recorder alike. No session D-Bus: PulseAudio and Mumble must not
	# meet the user's own.
	cat >"$dir/env.sh" <<EOF
unset DBUS_SESSION_BUS_ADDRESS
export HOME="$dir/home"
export XDG_RUNTIME_DIR="$dir/run"
export XDG_CONFIG_HOME="$dir/home/.config"
export XDG_DATA_HOME="$dir/home/.local/share"
export XDG_CACHE_HOME="$dir/home/.cache"
export PULSE_SERVER="unix:$dir/run/pulse.sock"
export DISPLAY="$display"
export QT_QPA_PLATFORM=xcb
EOF
	cat >"$dir/mumble.sh" <<EOF
. "$dir/env.sh"
exec "$client_bin" -m -c "$dir/home/mumble_settings.json" --default-certificate-dir "$dir/certs" \\
	"mumble://$client_name@127.0.0.1:$port/?version=1.5.0" >>"$dir/mumble.log" 2>&1
EOF
	# The microphone: a 440 Hz tone played into the "mic" null sink at 20 ms
	# latency (see toneMain in the driver for why not module-sine-source).
	cat >"$dir/feed.sh" <<EOF
. "$dir/env.sh"
"$work/mumble-e2e" tone 440 | exec pacat -d mic --raw --format=s16le --rate=48000 --channels=1 --latency-msec=20
EOF
	cat >"$dir/record.sh" <<EOF
. "$dir/env.sh"
exec parec -d out.monitor --raw --format=s16le --rate=48000 --channels=1 --latency-msec=100
EOF
	cat >"$dir/pulse.sh" <<EOF
. "$dir/env.sh"
exec pulseaudio -n --daemonize=no --exit-idle-time=-1 --use-pid-file=no \\
	--load="module-native-protocol-unix socket=$dir/run/pulse.sock auth-anonymous=1" \\
	--load="module-null-sink sink_name=out rate=48000 channels=2" \\
	--load="module-null-sink sink_name=mic rate=48000 channels=1" \\
	--log-target=file:"$dir/pulse.log"
EOF
}

run_scenario() { # name
	local name="$1" dir="$work/$1"
	mkdir -p "$dir"
	log "scenario $name: server"
	start_server "$dir/server"
	local digest
	digest="$(openssl s_client -connect "$server_addr" </dev/null 2>/dev/null |
		openssl x509 -noout -fingerprint -sha1 | sed 's/.*=//; s/://g' | tr 'A-F' 'a-f')"
	[ -n "$digest" ] || die "could not read the server certificate on $server_addr"
	log "server certificate SHA-1 $digest (pre-trusted in the client's database)"

	seed_client "$dir/client" "$digest" "${server_addr##*:}"
	bash "$dir/client/pulse.sh" &
	local pulse_pid=$!
	pids+=("$pulse_pid")
	local ok=""
	for _ in $(seq 50); do
		if (. "$dir/client/env.sh" && pactl info >/dev/null 2>&1); then ok=1; break; fi
		sleep 0.1
	done
	[ -n "$ok" ] || { cat "$dir/client/pulse.log"; die "PulseAudio did not start"; }

	log "scenario $name: running (soak $soak)"
	"$work/mumble-e2e" -addr "$server_addr" -client-name "$client_name" -scenario "$name" \
		-soak "$soak" -fallback "$fallback" \
		-launch "$dir/client/mumble.sh" -feed "$dir/client/feed.sh" -record "$dir/client/record.sh" -recording "$dir/client/output.raw" \
		-nft-table "mne2e_$$" -sudo "$sudo_prefix" ${healthz:+-healthz "$healthz"} \
		-report "$dir/report.json" 2>&1 | tee "$dir/driver.log"
	local rc=${PIPESTATUS[0]}

	kill "$pulse_pid" "$server_pid" 2>/dev/null
	wait "$pulse_pid" "$server_pid" 2>/dev/null
	if [ "$rc" -ne 0 ]; then
		failed+=("$name")
		echo
		echo "---- $name: Mumble client log (last 40 lines) ----"
		grep -v 'pw.conf' "$dir/client/mumble.log" | tail -40
		echo "---- $name: server log (last 40 lines) ----"
		tail -40 "$server_log"
		echo "---- $name: PulseAudio log (last 10 lines) ----"
		tail -10 "$dir/client/pulse.log"
		echo "---- report: $dir/report.json, recording: $dir/client/output.raw ----"
	else
		rm -f "$dir/client/output.raw" # large; the report has its analysis
	fi
}

IFS=, read -r -a list <<<"$scenarios"
for s in "${list[@]}"; do
	run_scenario "$s"
done

echo
echo "================ mumble-client-e2e ($server_kind, soak $soak) ================"
for s in "${list[@]}"; do
	if printf '%s\n' "${failed[@]}" | grep -qx "$s"; then
		echo "  FAIL  $s"
	else
		echo "  PASS  $s"
	fi
done
if [ "${#failed[@]}" -gt 0 ]; then
	echo "mumble-client-e2e: FAILED (${failed[*]})"
	exit 1
fi
echo "mumble-client-e2e: all scenarios passed"
