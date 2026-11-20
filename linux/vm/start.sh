#!/usr/bin/env bash
# start.sh: boots the VM headless (no window, no host audio) if it is not
# running, then waits for SSH and the GNOME session. tart's output goes to
# $NEO_LINUXVM_CACHE/tart-run.log. Stop it with stop.sh (or tart stop).
set -euo pipefail
. "$(dirname "$0")/lib.sh"

mkdir -p "$NEO_LINUXVM_CACHE"
if ! linuxvm_running; then
	# --no-audio: no host audio pass-through (and so no host microphone
	# prompt); audio tests use PulseAudio null sinks inside the guest.
	# Every descriptor above 2 is closed first: started under lock.sh, tart
	# would otherwise inherit the lock's fd and hold the VM lock for as long
	# as the VM runs.
	(
		for fd in $(ls /dev/fd); do
			[ "$fd" -gt 2 ] 2>/dev/null && eval "exec $fd>&-" 2>/dev/null || true
		done
		exec nohup tart run --no-graphics --no-audio "$NEO_LINUXVM_NAME" \
			>"$NEO_LINUXVM_CACHE/tart-run.log" 2>&1 </dev/null
	) &
	disown
	echo "started $NEO_LINUXVM_NAME (log: $NEO_LINUXVM_CACHE/tart-run.log)"
fi
"$NEO_LINUXVM_DIR/wait-ssh.sh" "${1:-300}"
[ "${NEO_NO_SESSION_WAIT:-}" = 1 ] || "$NEO_LINUXVM_DIR/wait-session.sh" 180
