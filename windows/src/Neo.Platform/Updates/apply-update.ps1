# Applies a staged Mumble Neo update (WindowsUpdateInstaller.cs writes this
# file to a folder of its own under %TEMP% and starts it with Windows
# PowerShell, hidden, just before the app quits). Kept ASCII: Windows
# PowerShell 5.1 reads a file without a BOM in the ANSI code page.
#
#   1. wait  for the app (AppPid) to quit                  fail: nothing changed; no relaunch (it still runs)
#   2. backup  rename AppDir -> Backup                     fail: nothing changed; relaunch AppDir
#   3. swap    rename Staging -> AppDir                    fail: rename Backup -> AppDir back; relaunch it
#   4. launch  start the new exe, wait for its ready file  exits first: put the old one back; relaunch it
#      ready: remove Backup (it carries the marker); done.
#
# Two renames on one volume: each is atomic, so at every moment AppDir is
# either the old app, the new app, or (between 2 and 3, a few milliseconds)
# missing with the old app whole in Backup. If even putting it back fails,
# the old app is started from Backup and the outcome says where it is.
#
# The outcome goes to Result as JSON (ok, version, build, step, message,
# log) and the relaunched app (old or new) gets its path as
# NEO_UPDATE_RESULT. NEO_UPDATE_TEST_FAIL=backup|swap|launch makes that step
# fail on purpose (the VM test of the rollbacks); the app never sets it.
param(
    [Parameter(Mandatory = $true)][int]$AppPid,
    [Parameter(Mandatory = $true)][string]$AppDir,
    [Parameter(Mandatory = $true)][string]$Staging,
    [Parameter(Mandatory = $true)][string]$Backup,
    [Parameter(Mandatory = $true)][string]$Exe,
    [Parameter(Mandatory = $true)][string]$Version,
    [Parameter(Mandatory = $true)][long]$Build,
    [Parameter(Mandatory = $true)][string]$Result,
    [Parameter(Mandatory = $true)][string]$Log,
    [Parameter(Mandatory = $true)][string]$ReadyFile,
    [int]$WaitSeconds = 60,
    [int]$ReadySeconds = 90
)
$ErrorActionPreference = "Stop"
$Marker = ".mumble-neo-update"
$FailAt = $env:NEO_UPDATE_TEST_FAIL
Remove-Item Env:\NEO_UPDATE_TEST_FAIL -ErrorAction SilentlyContinue

function Say([string]$text) {
    $line = "{0} {1}" -f (Get-Date).ToString("o"), $text
    try { Add-Content -LiteralPath $Log -Value $line -Encoding UTF8 } catch { }
}

function Write-Outcome([bool]$ok, [string]$step, [string]$message) {
    $o = [ordered]@{ ok = $ok; version = $Version; build = $Build; step = $step; message = $message; log = $Log }
    $json = $o | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($Result, $json, (New-Object System.Text.UTF8Encoding($false)))
}

# Start an app folder's exe with the outcome (and optionally the ready file) in its environment.
function Start-App([string]$dir, [bool]$wantReady) {
    $env:NEO_UPDATE_RESULT = $Result
    if ($wantReady) { $env:NEO_UPDATE_READY_FILE = $ReadyFile } else { Remove-Item Env:\NEO_UPDATE_READY_FILE -ErrorAction SilentlyContinue }
    if ($wantReady -and $FailAt -eq "launch") { $env:NEO_UPDATE_TEST_CRASH = "1" } else { Remove-Item Env:\NEO_UPDATE_TEST_CRASH -ErrorAction SilentlyContinue }
    $path = Join-Path $dir $Exe
    Say "start $path"
    return Start-Process -FilePath $path -WorkingDirectory $dir -PassThru
}

# A rename, retried for a while: an antivirus scan or the search indexer can hold a handle for a moment.
function Move-Folder([string]$from, [string]$to, [string]$step) {
    $last = $null
    for ($i = 0; $i -lt 40; $i++) {
        try {
            if ($FailAt -eq $step) { throw "NEO_UPDATE_TEST_FAIL=$step" }
            [System.IO.Directory]::Move($from, $to)
            Say "renamed $from -> $to"
            return $null
        } catch {
            $last = $_.Exception.Message
            if ($FailAt -eq $step) { break }
            Start-Sleep -Milliseconds 250
        }
    }
    Say "cannot rename $from -> ${to}: $last"
    return $last
}

function Remove-Marked([string]$dir) {
    if (-not (Test-Path -LiteralPath (Join-Path $dir $Marker))) { Say "not removing $dir (no marker)"; return }
    $item = Get-Item -LiteralPath $dir -Force
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { Say "not removing $dir (a link)"; return }
    try { Remove-Item -LiteralPath $dir -Recurse -Force; Say "removed $dir" } catch { Say "cannot remove ${dir}: $($_.Exception.Message)" }
}

Say "update to $Version ($Build): app $AppDir, staging $Staging, pid $AppPid$(if ($FailAt) { ", failing at $FailAt" })"

# 1. Wait for the app to quit.
try {
    $p = Get-Process -Id $AppPid -ErrorAction Stop
    if (-not $p.WaitForExit($WaitSeconds * 1000)) {
        Say "the app did not quit within $WaitSeconds s"
        Write-Outcome $false "wait" "Mumble Neo did not quit, so the update was not installed."
        exit 1
    }
} catch [Microsoft.PowerShell.Commands.ProcessCommandException] {
    # Already gone.
}
Start-Sleep -Milliseconds 300

if (-not (Test-Path -LiteralPath (Join-Path $Staging $Exe))) {
    Say "staging has no $Exe"
    Write-Outcome $false "backup" "The unpacked update is missing."
    Start-App $AppDir $false | Out-Null
    exit 1
}
if (Test-Path -LiteralPath $Backup) { Remove-Marked $Backup }

# 2. The app folder aside.
$err = Move-Folder $AppDir $Backup "backup"
if ($null -ne $err) {
    Write-Outcome $false "backup" "Its folder is in use by another program ($err)."
    Start-App $AppDir $false | Out-Null
    exit 1
}
try { Set-Content -LiteralPath (Join-Path $Backup $Marker) -Value "the previous Mumble Neo, kept during an update; safe to delete" } catch { }

# 3. The new app in its place.
$err = Move-Folder $Staging $AppDir "swap"
if ($null -ne $err) {
    $back = Move-Folder $Backup $AppDir "rollback"
    if ($null -eq $back) {
        Remove-Item -LiteralPath (Join-Path $AppDir $Marker) -Force -ErrorAction SilentlyContinue
        Write-Outcome $false "swap" "The new version could not be put in place ($err)."
        Start-App $AppDir $false | Out-Null
    } else {
        Write-Outcome $false "swap" "The new version could not be put in place, and the old one is now in $Backup ($err)."
        Start-App $Backup $false | Out-Null
    }
    exit 1
}
Remove-Item -LiteralPath (Join-Path $AppDir $Marker) -Force -ErrorAction SilentlyContinue

# 4. Start it; it writes ReadyFile once its window is up.
Remove-Item -LiteralPath $ReadyFile -Force -ErrorAction SilentlyContinue
Write-Outcome $true "" ""
try {
    $new = Start-App $AppDir $true
} catch {
    $new = $null
    Say "cannot start the new version: $($_.Exception.Message)"
}
$deadline = (Get-Date).AddSeconds($ReadySeconds)
$state = "timeout"
while ((Get-Date) -lt $deadline) {
    if (Test-Path -LiteralPath $ReadyFile) { $state = "ready"; break }
    if ($null -eq $new -or $new.HasExited) { $state = "exited"; break }
    Start-Sleep -Milliseconds 250
}
Say "new version: $state$(if ($state -eq 'exited' -and $null -ne $new) { " (exit code $($new.ExitCode))" })"

if ($state -eq "exited") {
    # Put the old one back. The new one is kept beside it (marked) for a look, until the next update cleans it.
    $failed = "$AppDir.failed-$Build"
    if (Test-Path -LiteralPath $failed) { Remove-Marked $failed }
    $err = Move-Folder $AppDir $failed "aside"
    if ($null -eq $err) {
        try { Set-Content -LiteralPath (Join-Path $failed $Marker) -Value "a Mumble Neo update that did not start; safe to delete" } catch { }
        $back = Move-Folder $Backup $AppDir "rollback"
    } else {
        $back = $err
    }
    if ($null -eq $back) {
        Remove-Item -LiteralPath (Join-Path $AppDir $Marker) -Force -ErrorAction SilentlyContinue
        Write-Outcome $false "launch" "The new version did not start, so the previous one was put back."
        Start-App $AppDir $false | Out-Null
    } else {
        Write-Outcome $false "launch" "The new version did not start; the previous one is in $Backup."
        Start-App $Backup $false | Out-Null
    }
    exit 1
}

# Ready (or still starting after ReadySeconds: keep the backup then, the next update removes it).
if ($state -eq "ready") { Remove-Marked $Backup }
Say "done"
exit 0
