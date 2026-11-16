#!/usr/bin/env bash
# shot.sh <out.png>: a screenshot of the VM's desktop, saved on the host.
#
# The capture has to happen inside the logged-on desktop session (an SSH
# session has no screen), so it runs through run-interactive.ps1: a
# DPI-aware PowerShell copies the virtual screen into a PNG, which comes back
# over scp. Hold lock.sh around it if another agent might be driving the GUI.
set -euo pipefail
. "$(dirname "$0")/lib.sh"

[ $# -eq 1 ] || winvm_die "usage: shot.sh <out.png>"
out="$1"
ip="$(winvm_ip)" || winvm_die "no DHCP lease: is the VM running?"
remote="C:\\neo\\tmp\\shot-$$-$RANDOM.png"

capture="
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace Neo -Name Dpi -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware();'
[void][Neo.Dpi]::SetProcessDPIAware()
\$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
\$bmp = New-Object System.Drawing.Bitmap \$b.Width, \$b.Height
\$g = [System.Drawing.Graphics]::FromImage(\$bmp)
\$g.CopyFromScreen(\$b.Left, \$b.Top, 0, 0, \$bmp.Size)
\$bmp.Save('$remote', [System.Drawing.Imaging.ImageFormat]::Png)
\$g.Dispose(); \$bmp.Dispose()
Write-Output \"\$(\$b.Width)x\$(\$b.Height)\"
"
"$NEO_WINVM_DIR/ssh.sh" -f "$NEO_WINVM_DIR/run-interactive.ps1" -Command "$capture" -TimeoutSec 60
scp -q "${NEO_WINVM_SSH_OPTS[@]}" "$NEO_WINVM_USER@$ip:${remote//\\//}" "$out"
"$NEO_WINVM_DIR/ssh.sh" "Remove-Item -Force '$remote'" >/dev/null
echo "$out"
