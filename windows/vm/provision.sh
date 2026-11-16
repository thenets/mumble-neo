#!/usr/bin/env bash
# Provisions the running VM: copies the in-VM helpers to C:\neo\bin, runs
# provision.ps1 with the host's Go version, then reboots once so the guest
# tools' drivers and the machine PATH take effect for the desktop session.
#   provision.sh [--no-reboot]
set -euo pipefail
. "$(dirname "$0")/lib.sh"

go_version="$(go version | awk '{print $3}')"
"$NEO_WINVM_DIR/ssh.sh" 'New-Item -Force -ItemType Directory C:\neo\bin, C:\neo\tmp | Out-Null'
scp -q "${NEO_WINVM_SSH_OPTS[@]}" "$NEO_WINVM_DIR/run-interactive.ps1" "$NEO_WINVM_USER@$(winvm_ip):C:/neo/bin/run-interactive.ps1"
"$NEO_WINVM_DIR/ssh.sh" -f "$NEO_WINVM_DIR/provision.ps1" -GoVersion "$go_version"

if [ "${1:-}" != --no-reboot ]; then
	echo "rebooting the VM"
	"$NEO_WINVM_DIR/ssh.sh" 'shutdown /r /t 0' || true
	sleep 30
	"$NEO_WINVM_DIR/wait-ssh.sh" 600
	# Auto-logon has to bring the desktop back before GUI work can start.
	for _ in $(seq 30); do
		"$NEO_WINVM_DIR/ssh.sh" 'if (Get-Process explorer -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }' && break
		sleep 5
	done
	# The VirtIO GPU driver shows two outputs (1280x800 and a stray 800x600 to
	# its right), which widens every screenshot: keep only the primary.
	"$NEO_WINVM_DIR/ssh.sh" -f "$NEO_WINVM_DIR/run-interactive.ps1" -Command 'DisplaySwitch.exe /internal; Start-Sleep 5'
fi
"$NEO_WINVM_DIR/ssh.sh" 'dotnet --version; go version; git --version'
