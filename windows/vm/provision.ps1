# Provisions the Windows test VM with the build toolchain. Run from the host:
#   windows/vm/provision.sh            (copies the helpers, then runs this)
# or directly:
#   windows/vm/ssh.sh -f windows/vm/provision.ps1 -GoVersion go1.27.2
#
# Installs, each from its vendor's official download, checked against the
# vendor's published hash, and skipped when already at that version:
#   - .NET 9 SDK (latest 9.0 SDK, win-arm64)     builds.dotnet.microsoft.com
#   - Git for Windows (latest, arm64)            github.com/git-for-windows
#   - Go, the host's version (windows-arm64)     go.dev/dl
#   - UTM guest tools (SPICE agent, qemu-ga)     getutm.app
# and turns Developer Mode on.
#
# winget is not used: on a fresh install it only appears once the Store has
# updated App Installer for the logged-on user, and it is unreliable in a
# non-interactive SSH session. The direct installers are deterministic.
param(
    [Parameter(Mandatory = $true)][string]$GoVersion,   # e.g. go1.27.2
    [switch]$SkipGuestTools
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$dl = 'C:\neo\setup\downloads'
New-Item -ItemType Directory -Force $dl | Out-Null

function Get-Checked($url, $file, $algo, $want) {
    $path = Join-Path $dl $file
    if (-not (Test-Path $path) -or (Get-FileHash -Algorithm $algo $path).Hash -ne $want.ToUpper()) {
        Write-Host "   downloading $url"
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $path
        $got = (Get-FileHash -Algorithm $algo $path).Hash
        if ($got -ne $want.ToUpper()) { Remove-Item $path; throw "$algo mismatch for ${file}: got $got, want $want" }
    }
    return $path
}

function Invoke-Installer($exe, [string[]]$argv) {
    $p = Start-Process -FilePath $exe -ArgumentList $argv -Wait -PassThru
    if ($p.ExitCode -notin 0, 3010) { throw "$exe exited $($p.ExitCode)" }
}

function Update-Path {
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

# --- .NET 9 SDK
Write-Host '== .NET 9 SDK'
$rel = Invoke-RestMethod 'https://builds.dotnet.microsoft.com/dotnet/release-metadata/9.0/releases.json'
$sdkVer = $rel.'latest-sdk'
$have = @()
if (Get-Command dotnet -ErrorAction SilentlyContinue) { $have = (& dotnet --list-sdks) -replace ' .*', '' }
if ($have -contains $sdkVer) {
    Write-Host "   $sdkVer already installed"
} else {
    $f = ($rel.releases | ForEach-Object { $_.sdk } | Where-Object { $_.version -eq $sdkVer } | Select-Object -First 1).files |
        Where-Object { $_.rid -eq 'win-arm64' -and $_.name -like '*.exe' } | Select-Object -First 1
    $exe = Get-Checked $f.url "dotnet-sdk-$sdkVer-win-arm64.exe" SHA512 $f.hash
    Invoke-Installer $exe @('/install', '/quiet', '/norestart')
    Write-Host "   installed $sdkVer"
}
[Environment]::SetEnvironmentVariable('DOTNET_CLI_TELEMETRY_OPTOUT', '1', 'Machine')
[Environment]::SetEnvironmentVariable('DOTNET_NOLOGO', '1', 'Machine')

# --- Git for Windows
Write-Host '== Git for Windows'
$gr = Invoke-RestMethod -Headers @{ 'User-Agent' = 'mumble-neo-winvm' } 'https://api.github.com/repos/git-for-windows/git/releases/latest'
$asset = $gr.assets | Where-Object { $_.name -match '^Git-[\d.]+-arm64\.exe$' } | Select-Object -First 1
$gitVer = ($asset.name -replace '^Git-([\d.]+)-arm64\.exe$', '$1')
Update-Path
$haveGit = if (Get-Command git -ErrorAction SilentlyContinue) { (& git --version) } else { '' }
if ($haveGit -like "*$gitVer*") {
    Write-Host "   $haveGit already installed"
} else {
    if (-not $asset.digest) { throw "no digest for $($asset.name) in the GitHub release" }
    $exe = Get-Checked $asset.browser_download_url $asset.name SHA256 ($asset.digest -replace '^sha256:', '')
    Invoke-Installer $exe @('/VERYSILENT', '/NORESTART', '/NOCANCEL', '/SP-', '/SUPPRESSMSGBOXES', '/COMPONENTS=gitlfs,assoc,assoc_sh')
    Write-Host "   installed $gitVer"
}

# --- Go
Write-Host "== Go $GoVersion"
Update-Path
$haveGo = if (Get-Command go -ErrorAction SilentlyContinue) { (& go version) } else { '' }
if ($haveGo -like "go version $GoVersion *") {
    Write-Host "   $haveGo already installed"
} else {
    $rels = Invoke-RestMethod 'https://go.dev/dl/?mode=json&include=all'
    $gf = ($rels | Where-Object { $_.version -eq $GoVersion }).files |
        Where-Object { $_.os -eq 'windows' -and $_.arch -eq 'arm64' -and $_.kind -eq 'installer' } | Select-Object -First 1
    if (-not $gf) { throw "no windows-arm64 installer for $GoVersion on go.dev" }
    $msi = Get-Checked "https://go.dev/dl/$($gf.filename)" $gf.filename SHA256 $gf.sha256
    Invoke-Installer msiexec.exe @('/i', "`"$msi`"", '/qn', '/norestart')
    Write-Host "   installed $GoVersion"
}

# --- UTM guest tools
if (-not $SkipGuestTools) {
    Write-Host '== UTM guest tools'
    if (Get-Service spice-agent, vdservice -ErrorAction SilentlyContinue) {
        Write-Host '   already installed'
    } else {
        # The installer is a release asset of UTM's QEMU fork; GitHub records its SHA-256.
        $ur = Invoke-RestMethod -Headers @{ 'User-Agent' = 'mumble-neo-winvm' } 'https://api.github.com/repos/utmapp/qemu/releases/latest'
        $ua = $ur.assets | Where-Object { $_.name -match '^utm-guest-tools-[\d.]+\.exe$' } |
            Sort-Object { [version]($_.name -replace '^utm-guest-tools-([\d.]+)\.exe$', '$1') } -Descending | Select-Object -First 1
        if (-not $ua -or -not $ua.digest) { throw 'no utm-guest-tools .exe with a digest in the utmapp/qemu latest release' }
        $exe = Get-Checked $ua.browser_download_url $ua.name SHA256 ($ua.digest -replace '^sha256:', '')
        # NSIS, silent. It may want a reboot for the drivers; provision.sh reboots.
        Invoke-Installer $exe @('/S')
        Write-Host "   installed $($ua.name)"
    }
}

# --- Developer Mode
Write-Host '== Developer Mode'
$k = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock'
New-Item -Force -Path $k | Out-Null
Set-ItemProperty $k AllowDevelopmentWithoutDevLicense 1 -Type DWord
Set-ItemProperty $k AllowAllTrustedApps 1 -Type DWord

New-Item -ItemType Directory -Force C:\neo\bin, C:\neo\tmp | Out-Null
Set-Content C:\neo\setup\provision.done (Get-Date -Format o)
Write-Host '== done'
