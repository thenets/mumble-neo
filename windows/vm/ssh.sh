#!/usr/bin/env bash
# Runs PowerShell in the Windows test VM over SSH, as neo (an elevated admin).
#
#   ssh.sh 'dotnet --info; go version'      run a command
#   ssh.sh -f script.ps1 [args...]          copy a local .ps1 to C:\neo\tmp and run it
#   ssh.sh -                                run the PowerShell read from stdin
#   ssh.sh                                  interactive PowerShell
#   ssh.sh --raw <ssh args...>              plain ssh to the VM (e.g. pipe stdin to tar)
#
# Commands travel as -EncodedCommand, so quotes, $ and backslashes arrive as
# written. The exit status is the command's: a failing native program's
# $LASTEXITCODE, or 1 if the last PowerShell statement failed.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

ip="$(winvm_ip)" || winvm_die "no DHCP lease for $NEO_WINVM_MAC: is the VM running? (NEO_WINVM_IP overrides)"
target="$NEO_WINVM_USER@$ip"

# b64 of UTF-16LE, as powershell -EncodedCommand wants it.
encode() { python3 -I -c 'import base64,sys; print(base64.b64encode(sys.stdin.read().encode("utf-16-le")).decode())'; }

run_ps() {
	local body="$1"
	local enc
	enc="$( { printf '%s\n' "\$ProgressPreference='SilentlyContinue'" "$body"
		printf '%s\n' '$__ok = $?' 'if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }' 'if (-not $__ok) { exit 1 }' 'exit 0'
	} | encode)"
	# Long scripts would exceed Windows' 32K command line: go through a file.
	if [ "${#enc}" -gt 30000 ]; then
		local tmp="C:/neo/tmp/ssh-$$-$RANDOM.ps1"
		ssh "${NEO_WINVM_SSH_OPTS[@]}" "$target" 'New-Item -Force -ItemType Directory C:\neo\tmp | Out-Null' </dev/null
		printf '%s\n' "\$ProgressPreference='SilentlyContinue'" "$body" |
			ssh "${NEO_WINVM_SSH_OPTS[@]}" "$target" "\$input | Set-Content -Encoding UTF8 '$tmp'"
		exec ssh "${NEO_WINVM_SSH_OPTS[@]}" "$target" "powershell -NoProfile -ExecutionPolicy Bypass -OutputFormat Text -File '$tmp'; \$c=\$LASTEXITCODE; Remove-Item '$tmp'; exit \$c"
	fi
	# Not -EncodedCommand: with redirected output it serialises Write-Host,
	# warnings and errors to stderr as CLIXML (even with -OutputFormat Text).
	# The same base64 decoded by a plain -Command prints them as text.
	# Both PowerShells (sshd's DefaultShell and this one) would turn a nonzero
	# code into 1: each ends with an explicit exit $LASTEXITCODE.
	exec ssh "${NEO_WINVM_SSH_OPTS[@]}" "$target" "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \"& ([scriptblock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('$enc')))); exit \$LASTEXITCODE\"; exit \$LASTEXITCODE"
}

case "${1:-}" in
	"") exec ssh "${NEO_WINVM_SSH_OPTS[@]}" -o BatchMode=yes -t "$target" ;;
	--raw) shift; exec ssh "${NEO_WINVM_SSH_OPTS[@]}" "$target" "$@" ;;
	-) run_ps "$(cat)" ;;
	-f)
		[ $# -ge 2 ] || winvm_die "usage: ssh.sh -f script.ps1 [args...]"
		script="$2"; shift 2
		[ -f "$script" ] || winvm_die "no such file: $script"
		name="$(basename "$script")"
		ssh "${NEO_WINVM_SSH_OPTS[@]}" "$target" 'New-Item -Force -ItemType Directory C:\neo\tmp | Out-Null' </dev/null
		scp -q "${NEO_WINVM_SSH_OPTS[@]}" "$script" "$target:C:/neo/tmp/$name"
		# Arguments are passed as PowerShell single-quoted literals.
		args=""
		for a in "$@"; do
			case "$a" in
				-[A-Za-z]*) args="$args $a" ;;   # a parameter name stays bare
				*) args="$args '${a//\'/\'\'}'" ;;
			esac
		done
		run_ps "& 'C:\\neo\\tmp\\$name'$args"
		;;
	*) run_ps "$*" ;;
esac
