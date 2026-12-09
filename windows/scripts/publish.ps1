# Release zips of the Windows app, run on Windows (make windows-dist runs it in
# the VM, from C:\neo\<lane>\windows): for each RID, a self-contained publish
# (.NET and the Windows App SDK both inside, unpackaged) of Neo.App with
# libneo.dll, opus.dll and neovpx.dll (libvpx's VP9: camera video) from
# ..\dotnet\native\<rid>\ (built on the host by dotnet/scripts/native.sh and
# synced in), zipped as dist\MumbleNeo-<version>-<rid>.zip. A release without
# neovpx.dll would have cameras off, so it is required here (a dev build only
# copies it when present).
#
# -Build is the release's build number (`git rev-list --count HEAD` on the
# host: the VM's tree is a git archive with no history), stamped into the app
# as NeoBuild: the updater compares it with the manifest's `build`
# (docs/windows.md "Updates"). 0 = a development build.
#
#   powershell -File scripts\publish.ps1 [-Version 1.2.3] [-Build 848] [-Rids win-arm64,win-x64]
param(
    [string]$Version = "dev",
    [long]$Build = 0,
    [string[]]$Rids = @("win-arm64", "win-x64")
)
$ErrorActionPreference = "Stop"

$windows = Split-Path -Parent $PSScriptRoot
$project = Join-Path $windows "src\Neo.App\Neo.App.csproj"
$dist = Join-Path $windows "dist"
$native = Join-Path (Split-Path -Parent $windows) "dotnet\native"
New-Item -ItemType Directory -Force -Path $dist | Out-Null

# The assembly version wants numbers only: "v1.2.3-4-gabc" -> 1.2.3.
$numeric = if ($Version -match '(\d+)\.(\d+)\.(\d+)') { $Matches[0] } else { "0.0.0" }

foreach ($rid in $Rids) {
    foreach ($lib in "libneo.dll", "opus.dll", "neovpx.dll") {
        $path = Join-Path $native "$rid\$lib"
        if (-not (Test-Path $path)) { throw "publish.ps1: $path is missing (run make dotnet-native on the host)" }
    }
    $out = Join-Path $windows "publish\Release\$rid"
    # Only ever this one folder under windows\publish.
    if ((Test-Path $out) -and ((Resolve-Path $out).Path.StartsWith((Join-Path $windows "publish\Release\")))) {
        Remove-Item -LiteralPath $out -Recurse -Force
    }
    Write-Host "==> dotnet publish $rid ($Version, build $Build)"
    dotnet publish $project -c Release -r $rid --self-contained true `
        -p:WindowsAppSDKSelfContained=true -p:Version=$numeric -p:InformationalVersion=$Version -p:NeoBuild=$Build -o $out
    if ($LASTEXITCODE -ne 0) { throw "publish.ps1: dotnet publish $rid failed ($LASTEXITCODE)" }
    foreach ($lib in "libneo.dll", "opus.dll", "neovpx.dll") {
        if (-not (Test-Path (Join-Path $out $lib))) { throw "publish.ps1: $lib is not in the $rid publish folder" }
    }

    $zip = Join-Path $dist "MumbleNeo-$Version-$rid.zip"
    if (Test-Path $zip) { Remove-Item -LiteralPath $zip -Force }
    Compress-Archive -Path (Join-Path $out "*") -DestinationPath $zip
    Write-Host "==> $zip ($([math]::Round((Get-Item $zip).Length / 1MB, 1)) MB)"
}
