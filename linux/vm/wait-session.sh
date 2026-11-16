#!/usr/bin/env bash
# wait-session.sh [timeout-seconds]: waits until neo's GNOME session is up:
# the user manager exports WAYLAND_DISPLAY and the neo-shot extension owns
# its bus name. Default timeout 180 s; exit 1 on timeout.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

timeout="${1:-180}"
deadline=$(($(date +%s) + timeout))
probe='export XDG_RUNTIME_DIR=/run/user/$(id -u) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus
systemctl --user show-environment 2>/dev/null | grep -q "^WAYLAND_DISPLAY=" &&
gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
	--method org.freedesktop.DBus.NameHasOwner org.mumbleneo.Shot 2>/dev/null | grep -q true'
while [ "$(date +%s)" -lt "$deadline" ]; do
	if "$NEO_LINUXVM_DIR/ssh.sh" "$probe" >/dev/null 2>&1; then
		exit 0
	fi
	sleep 3
done
echo "linuxvm: no GNOME session (WAYLAND_DISPLAY + org.mumbleneo.Shot) after ${timeout}s" >&2
exit 1
