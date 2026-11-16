#!/usr/bin/env bash
# shot.sh <out.png>: a full-screen screenshot of the VM's GNOME desktop,
# saved on the host.
#
# GNOME restricts org.gnome.Shell.Screenshot to allowlisted callers, and the
# screenshot portal asks the user, so it goes through neo-shot, a VM-only
# Shell extension (linux/vm/neo-shot@mumble-neo, installed by provisioning)
# that calls Shell.Screenshot from inside gnome-shell and exports it on the
# session bus as org.mumbleneo.Shot. The PNG comes back over SSH.
# Hold lock.sh around it if another agent might be driving the GUI.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

[ $# -eq 1 ] || linuxvm_die "usage: shot.sh <out.png>"
out="$1"
mkdir -p "$(dirname "$out")"
remote="/tmp/neo-shot-$$-$RANDOM.png"

"$NEO_LINUXVM_DIR/ssh.sh" "
export XDG_RUNTIME_DIR=/run/user/\$(id -u) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/\$(id -u)/bus
gdbus call --session --timeout 30 --dest org.mumbleneo.Shot --object-path /org/mumbleneo/Shot \
	--method org.mumbleneo.Shot.Screenshot '$remote' >/dev/null ||
	{ echo 'shot.sh: org.mumbleneo.Shot failed; is neo logged in, the extension enabled? (gnome-extensions info neo-shot@mumble-neo)' >&2; exit 1; }
"
"$NEO_LINUXVM_DIR/ssh.sh" --raw "cat '$remote' && rm -f '$remote'" > "$out"
[ -s "$out" ] || linuxvm_die "empty screenshot"
echo "$out"
