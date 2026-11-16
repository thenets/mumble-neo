#!/usr/bin/env bash
# Runs bash in the Linux test VM over SSH, as neo (passwordless sudo).
#
#   ssh.sh 'dotnet --info; go version'      run a command (bash -lc)
#   ssh.sh -f script.sh [args...]           run a local script in the VM (bash -s)
#   ssh.sh -                                run the bash read from stdin
#   ssh.sh                                  interactive login shell
#   ssh.sh --raw <ssh args...>              plain ssh to the VM (e.g. pipe stdin to tar)
#
# The exit status is the command's. The SSH session is not the desktop
# session: for anything that needs the screen, use run-session.sh.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

ip="$(linuxvm_ip)" || linuxvm_die "no IP for $NEO_LINUXVM_NAME: is the VM running? (NEO_LINUXVM_IP overrides)"
target="$NEO_LINUXVM_USER@$ip"

# Quote each argument for the remote shell.
quote() { local out="" a; for a in "$@"; do out="$out $(printf '%q' "$a")"; done; printf '%s' "$out"; }

case "${1:-}" in
	"") exec ssh "${NEO_LINUXVM_SSH_OPTS[@]}" -t "$target" ;;
	--raw) shift; exec ssh "${NEO_LINUXVM_SSH_OPTS[@]}" "$target" "$@" ;;
	-) exec ssh "${NEO_LINUXVM_SSH_OPTS[@]}" "$target" "bash -s" ;;
	-f)
		[ $# -ge 2 ] || linuxvm_die "usage: ssh.sh -f script.sh [args...]"
		script="$2"; shift 2
		[ -f "$script" ] || linuxvm_die "no such file: $script"
		exec ssh "${NEO_LINUXVM_SSH_OPTS[@]}" "$target" "bash -s --$(quote "$@")" < "$script"
		;;
	*) exec ssh "${NEO_LINUXVM_SSH_OPTS[@]}" "$target" "bash -lc $(printf '%q' "$*")" </dev/null ;;
esac
