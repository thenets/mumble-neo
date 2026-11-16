<#
.SYNOPSIS
Runs a command in the logged-on desktop session of the VM and returns its
exit code, stdout and stderr.

.DESCRIPTION
An SSH session has no desktop: a window it opens is invisible and GUI tests
cannot see it. This runs the command through a one-off scheduled task with an
interactive token (LogonType Interactive = "run only when the user is logged
on"), so it starts inside neo's auto-logged-on desktop, hidden console and all.
The command's stdout and stderr are captured to files and replayed here; the
exit code is the command's.

From the host:
  windows/vm/ssh.sh -f windows/vm/run-interactive.ps1 -Command 'C:\neo\x\app.exe --flag' -TimeoutSec 60
  windows/vm/ssh.sh -f windows/vm/run-interactive.ps1 -Command '& C:\neo\x\App.exe' -NoWait
In the VM (provision.sh installs a copy):
  C:\neo\bin\run-interactive.ps1 -Command '...'

.PARAMETER Command
PowerShell to run (a script block's text). Native programs are fine:
'& "C:\path\app.exe" arg1'. The exit code is $LASTEXITCODE of the last native
program, or 1 if the last statement failed.

.PARAMETER WorkingDirectory
Directory to run in (default C:\neo).

.PARAMETER TimeoutSec
How long to wait (default 600). On timeout the task is stopped and the exit
code is 124.

.PARAMETER NoWait
Start the command and return at once (exit 0), leaving it running: for a GUI
app that a test or shot.sh looks at next. Output files stay in -OutDir.

.PARAMETER Limited
Run without elevation (the task's RunLevel Limited instead of Highest), as a
user-started app runs: what Windows App SDK notifications need, since they
are not supported in an elevated unpackaged process.

.PARAMETER OutDir
Where stdout.txt, stderr.txt and exitcode.txt go (default a fresh
C:\neo\tmp\ri-<id>, removed afterwards unless -NoWait or -Keep).
#>
param(
    [Parameter(Mandatory = $true)][string]$Command,
    [string]$WorkingDirectory = 'C:\neo',
    [int]$TimeoutSec = 600,
    [switch]$NoWait,
    [string]$OutDir,
    [switch]$Keep,
    [switch]$Limited
)
$ErrorActionPreference = 'Stop'
$id = [guid]::NewGuid().ToString('N').Substring(0, 12)
if (-not $OutDir) { $OutDir = "C:\neo\tmp\ri-$id" }
New-Item -ItemType Directory -Force $OutDir | Out-Null
New-Item -ItemType Directory -Force $WorkingDirectory | Out-Null

$user = (Get-CimInstance Win32_ComputerSystem).UserName   # DOMAIN\user on the console
if (-not $user) { [Console]::Error.WriteLine('run-interactive: nobody is logged on to the desktop (auto-logon not done yet?)'); exit 125 }

# The command, wrapped so its exit code is meaningful, as an encoded script.
# MSBuild's reused nodes and build servers would outlive a dotnet command and
# keep the task (and this script) waiting: off for whatever runs here.
$body = @"
`$ProgressPreference = 'SilentlyContinue'
`$env:MSBUILDDISABLENODEREUSE = '1'
`$env:DOTNET_CLI_USE_MSBUILD_SERVER = '0'
`$env:UseSharedCompilation = 'false'
Set-Location -LiteralPath '$($WorkingDirectory -replace "'", "''")'
$Command
`$__ok = `$?
if (`$null -ne `$LASTEXITCODE -and `$LASTEXITCODE -ne 0) { exit `$LASTEXITCODE }
if (-not `$__ok) { exit 1 }
exit 0
"@
$enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($body))

# The task runs this wrapper in a hidden window: it runs the command with
# redirected output, then writes the exit code last (its appearance = done).
$wrapper = Join-Path $OutDir 'run.ps1'
@"
`$p = Start-Process -FilePath powershell.exe -NoNewWindow -PassThru -Wait ``
    -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','$enc' ``
    -RedirectStandardOutput '$OutDir\stdout.txt' -RedirectStandardError '$OutDir\stderr.txt'
Set-Content -LiteralPath '$OutDir\exitcode.tmp' -Value `$p.ExitCode
Move-Item -Force -LiteralPath '$OutDir\exitcode.tmp' -Destination '$OutDir\exitcode.txt'
"@ | Set-Content -Encoding UTF8 -LiteralPath $wrapper

$task = "neo-ri-$id"
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$wrapper`"" -WorkingDirectory $WorkingDirectory
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel $(if ($Limited) { 'Limited' } else { 'Highest' })
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances Parallel
Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Settings $settings -Force | Out-Null
try {
    Start-ScheduledTask -TaskName $task
    if ($NoWait) {
        Write-Output "started in the desktop session; output in $OutDir"
        exit 0
    }
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while (-not (Test-Path -LiteralPath "$OutDir\exitcode.txt")) {
        if ((Get-Date) -gt $deadline) {
            Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
            [Console]::Error.WriteLine("run-interactive: timed out after ${TimeoutSec}s")
            $code = 124
            break
        }
        Start-Sleep -Milliseconds 250
    }
    if (Test-Path -LiteralPath "$OutDir\exitcode.txt") {
        $code = [int](Get-Content -LiteralPath "$OutDir\exitcode.txt" | Select-Object -First 1)
    }
    if (Test-Path "$OutDir\stdout.txt") { Get-Content -LiteralPath "$OutDir\stdout.txt" | Write-Output }
    if (Test-Path "$OutDir\stderr.txt") { Get-Content -LiteralPath "$OutDir\stderr.txt" | ForEach-Object { [Console]::Error.WriteLine($_) } }
    exit $code
} finally {
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
    if (-not $NoWait -and -not $Keep -and $OutDir -like 'C:\neo\tmp\ri-*') {
        Remove-Item -Recurse -Force -LiteralPath $OutDir -ErrorAction SilentlyContinue
    }
}
