#!/usr/bin/env bash
# smoke.sh [out.png]: end-to-end check of the VM. Under lock.sh it syncs this
# worktree to C:\neo\vm-smoke, builds the WinUI 3 sample (windows/vm/sample)
# with dotnet alone, starts it in the desktop session through
# run-interactive.ps1, takes a screenshot with shot.sh, then closes the app.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

out="${1:-$NEO_WINVM_DIR/evidence/smoke.png}"
mkdir -p "$(dirname "$out")"
repo="$(git -C "$NEO_WINVM_DIR" rev-parse --show-toplevel)"

if [ "${NEO_WINVM_LOCKED:-}" != 1 ]; then
	NEO_WINVM_LOCKED=1 exec "$NEO_WINVM_DIR/lock.sh" -- "$0" "$out"
fi

# sync.sh overlays; drop the sample's old sources so a deleted file cannot linger.
"$NEO_WINVM_DIR/ssh.sh" 'Remove-Item -Force -ErrorAction SilentlyContinue C:\neo\vm-smoke\windows\vm\sample\*.cs, C:\neo\vm-smoke\windows\vm\sample\*.xaml; exit 0'
"$NEO_WINVM_DIR/sync.sh" "$repo" vm-smoke --dirty
"$NEO_WINVM_DIR/ssh.sh" 'cd C:\neo\vm-smoke\windows\vm\sample; dotnet build -c Release -nologo -v:minimal'
exe='C:\neo\vm-smoke\windows\vm\sample\bin\ARM64\Release\net9.0-windows10.0.26100.0\win-arm64\NeoSmoke.exe'
"$NEO_WINVM_DIR/ssh.sh" "if (-not (Test-Path '$exe')) { Get-ChildItem -Recurse -Filter NeoSmoke.exe C:\\neo\\vm-smoke\\windows\\vm\\sample\\bin | Select-Object -ExpandProperty FullName; exit 1 }"
"$NEO_WINVM_DIR/ssh.sh" -f "$NEO_WINVM_DIR/run-interactive.ps1" -Command "& '$exe' --exit-after 60" -NoWait
sleep 8
"$NEO_WINVM_DIR/shot.sh" "$out"
# The app must still be up (it closes itself after 60 s); then close it.
"$NEO_WINVM_DIR/ssh.sh" '$p = Get-Process NeoSmoke -ErrorAction SilentlyContinue; if (-not $p) { Write-Error "NeoSmoke is not running (crashed?)"; exit 1 }; "NeoSmoke running: pid $($p.Id), session $($p.SessionId)"; Stop-Process -InputObject $p'
