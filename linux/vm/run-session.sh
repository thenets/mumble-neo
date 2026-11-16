#!/usr/bin/env bash
# run-session.sh: runs a command inside neo's logged-in GNOME (Wayland)
# session in the VM, so its windows appear on the desktop. An SSH session has
# no display; this one runs as a transient unit of neo's systemd user manager
# (systemd-run --user), with the session's WAYLAND_DISPLAY, DISPLAY,
# DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR and XDG_* taken from
# `systemctl --user show-environment`.
#
#   run-session.sh [options] -- command [args...]
#
#   (default)        wait for the command; its stdout/stderr come back, and
#                    the exit status is the command's
#   -d, --detach     start it and return; prints the unit name. Output goes
#                    to ~/neo/tmp/<unit>.log in the VM (or --log)
#   -t, --timeout S  kill it after S seconds (RuntimeMaxSec)
#   -u, --unit NAME  the unit name (default neo-run-<random>), e.g. to stop it
#   -C, --cwd DIR    working directory in the VM (default: neo's home)
#   -e, --env K=V    an extra environment variable (repeatable)
#   -l, --log PATH   with --detach, where output goes in the VM
#   --stop NAME      stop a unit started earlier, and exit
#
# The command line is a list of words, each passed as is (no shell): for
# pipes or redirections, use -- bash -c '...'.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

detach=0 timeout="" unit="" cwd="" log="" envs=()
while [ $# -gt 0 ]; do
	case "$1" in
		-d | --detach) detach=1; shift ;;
		-t | --timeout) timeout="$2"; shift 2 ;;
		-u | --unit) unit="$2"; shift 2 ;;
		-C | --cwd) cwd="$2"; shift 2 ;;
		-e | --env) envs+=("$2"); shift 2 ;;
		-l | --log) log="$2"; shift 2 ;;
		--stop)
			exec "$NEO_LINUXVM_DIR/ssh.sh" "systemctl --user stop $(printf '%q' "$2") 2>/dev/null; systemctl --user reset-failed $(printf '%q' "$2") 2>/dev/null; true" ;;
		--) shift; break ;;
		-*) linuxvm_die "run-session.sh: unknown option $1" ;;
		*) break ;;
	esac
done
[ $# -gt 0 ] || linuxvm_die "usage: run-session.sh [options] -- command [args...]"
unit="${unit:-neo-run-$$-$RANDOM}"
case "$unit" in *[!A-Za-z0-9._@-]*) linuxvm_die "unit must be [A-Za-z0-9._@-]+" ;; esac

q() { printf '%q' "$1"; }
cmd="" ; for a in "$@"; do cmd="$cmd $(q "$a")"; done
extra="" ; for e in ${envs[@]+"${envs[@]}"}; do extra="$extra --setenv=$(q "$e")"; done
[ -n "$timeout" ] && extra="$extra -p RuntimeMaxSec=$(q "$timeout")"
[ -n "$cwd" ] && extra="$extra --working-directory=$(q "$cwd")" || extra="$extra --working-directory=\$HOME"
if [ "$detach" = 1 ]; then
	log="${log:-\$HOME/neo/tmp/$unit.log}"
	mode="-p StandardOutput=truncate:$log -p StandardError=inherit"
else
	mode="--wait --pipe --quiet"
fi

remote='
set -e
export XDG_RUNTIME_DIR=/run/user/$(id -u)
export DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus
mkdir -p "$HOME/neo/tmp"
sets=()
envtxt="$(systemctl --user show-environment)"
grep -q "^WAYLAND_DISPLAY=" <<<"$envtxt" || { echo "run-session: no GNOME session for $(id -un) (no WAYLAND_DISPLAY in the user manager)" >&2; exit 69; }
while IFS= read -r kv; do
	case "$kv" in
		WAYLAND_DISPLAY=*|DISPLAY=*|XAUTHORITY=*|XDG_*=*|DBUS_SESSION_BUS_ADDRESS=*|DESKTOP_SESSION=*|GNOME_SETUP_DISPLAY=*) sets+=("--setenv=$kv") ;;
	esac
done <<<"$envtxt"
exec systemd-run --user --collect --unit='"$(q "$unit")"' "${sets[@]}"'"$extra $mode -- $cmd"
if [ "$detach" = 1 ]; then
	"$NEO_LINUXVM_DIR/ssh.sh" "$remote" >&2
	echo "$unit"
else
	exec "$NEO_LINUXVM_DIR/ssh.sh" "$remote"
fi
