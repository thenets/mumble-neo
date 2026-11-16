# First logon of the Windows test VM: runs once, as neo, from neo-unattend.iso
# (autounattend.xml's FirstLogonCommands). Everything the host needs to drive
# the VM over SSH happens here, offline; provision.ps1 does the rest over SSH.
#
#   - virtio drivers from the ISO (in case Setup's $WinPEDriver$ missed one)
#   - Win32-OpenSSH server from the bundled MSI, key-only, PowerShell shell,
#     the host key in administrators_authorized_keys with the ACL sshd demands
#   - firewall open for SSH, network profile Private
#   - Defender exclusion for C:\neo, no sleep/hibernate/lock/screen saver,
#     permanent auto-logon, no automatic Windows Update reboots
#
# The log goes to C:\neo\setup\firstlogon.log; C:\neo\setup\firstlogon.done
# marks success.
$ErrorActionPreference = 'Continue'
$src = Split-Path -Parent $MyInvocation.MyCommand.Path
New-Item -ItemType Directory -Force C:\neo\setup | Out-Null
Start-Transcript -Path C:\neo\setup\firstlogon.log -Append

function Step($name, [scriptblock]$body) {
    Write-Host "== $name"
    try { & $body } catch { Write-Host "!! $name failed: $_" }
}

Step 'drivers' {
    $drv = Join-Path (Split-Path -Parent $src) '$WinPEDriver$'
    if (Test-Path -LiteralPath $drv) {
        pnputil /add-driver "$drv\*.inf" /subdirs /install
    }
}

Step 'network profile Private' {
    Get-NetConnectionProfile | Set-NetConnectionProfile -NetworkCategory Private
}

Step 'OpenSSH server' {
    $msi = Join-Path $src 'OpenSSH-ARM64.msi'
    $p = Start-Process msiexec.exe -Wait -PassThru -ArgumentList @('/i', "`"$msi`"", '/qn', '/norestart', '/l*v', 'C:\neo\setup\openssh-msi.log')
    Write-Host "msiexec exit $($p.ExitCode)"

    New-Item -ItemType Directory -Force C:\ProgramData\ssh | Out-Null
    $keys = 'C:\ProgramData\ssh\administrators_authorized_keys'
    Copy-Item -Force (Join-Path $src 'authorized_keys') $keys
    # sshd ignores the file unless only Administrators and SYSTEM can touch it.
    icacls $keys /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F'

    $cfg = 'C:\ProgramData\ssh\sshd_config'
    if (-not (Test-Path $cfg)) { Start-Service sshd; Stop-Service sshd }   # first start writes the default config
    $text = Get-Content -Raw $cfg
    $text = $text -replace '(?m)^#?PasswordAuthentication .*$', 'PasswordAuthentication no'
    $text = $text -replace '(?m)^#?PubkeyAuthentication .*$', 'PubkeyAuthentication yes'
    Set-Content -Path $cfg -Value $text -Encoding ascii

    New-Item -Force -Path HKLM:\SOFTWARE\OpenSSH | Out-Null
    Set-ItemProperty HKLM:\SOFTWARE\OpenSSH DefaultShell 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    Set-ItemProperty HKLM:\SOFTWARE\OpenSSH DefaultShellCommandOption '-Command'

    Set-Service sshd -StartupType Automatic
    Restart-Service sshd -Force
    if (-not (Get-NetFirewallRule -Name neo-sshd -ErrorAction SilentlyContinue)) {
        New-NetFirewallRule -Name neo-sshd -DisplayName 'OpenSSH Server (neo)' -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow -Profile Any | Out-Null
    }
}

Step 'RTC is UTC' {
    # The VM's clock (QEMU's RTC) runs in UTC; without this Windows reads it
    # as local time and jumps at every boot until the time service corrects it.
    Set-ItemProperty HKLM:\SYSTEM\CurrentControlSet\Control\TimeZoneInformation RealTimeIsUniversal 1 -Type DWord
}

Step 'Defender exclusion C:\neo' {
    Add-MpPreference -ExclusionPath 'C:\neo'
}

Step 'power: no sleep, hibernate, monitor off' {
    powercfg /hibernate off
    foreach ($s in 'standby-timeout-ac', 'standby-timeout-dc', 'hibernate-timeout-ac', 'hibernate-timeout-dc', 'monitor-timeout-ac', 'monitor-timeout-dc', 'disk-timeout-ac') {
        powercfg /change $s 0
    }
}

Step 'no lock screen, screen saver or sign-in on wake' {
    New-Item -Force -Path HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization | Out-Null
    Set-ItemProperty HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization NoLockScreen 1 -Type DWord
    Set-ItemProperty 'HKCU:\Control Panel\Desktop' ScreenSaveActive '0'
    Set-ItemProperty 'HKCU:\Control Panel\Desktop' ScreenSaverIsSecure '0'
    Set-ItemProperty HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System InactivityTimeoutSecs 0 -Type DWord
    powercfg /setacvalueindex SCHEME_CURRENT SUB_NONE CONSOLELOCK 0
    powercfg /setdcvalueindex SCHEME_CURRENT SUB_NONE CONSOLELOCK 0
    powercfg /setactive SCHEME_CURRENT
}

Step 'permanent auto-logon' {
    $wl = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
    Set-ItemProperty $wl AutoAdminLogon '1'
    Set-ItemProperty $wl DefaultUserName $env:USERNAME
    Set-ItemProperty $wl DefaultDomainName $env:COMPUTERNAME
    $pw = Get-Content -Raw (Join-Path $src 'password.txt')
    Set-ItemProperty $wl DefaultPassword $pw.Trim()
    Remove-ItemProperty $wl AutoLogonCount -ErrorAction SilentlyContinue
}

Step 'UAC: elevate without prompting' {
    # Keeps UAC (unpackaged WinUI apps want it on) but no consent dialog can
    # block the desktop session the GUI tests run in.
    Set-ItemProperty HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System ConsentPromptBehaviorAdmin 0 -Type DWord
}

Step 'Windows Update: no automatic install or reboot' {
    $au = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'
    New-Item -Force -Path $au | Out-Null
    Set-ItemProperty $au NoAutoUpdate 1 -Type DWord
    Set-ItemProperty $au NoAutoRebootWithLoggedOnUsers 1 -Type DWord
}

Step 'no first-run noise' {
    New-Item -Force -Path HKLM:\SOFTWARE\Policies\Microsoft\Windows\CloudContent | Out-Null
    Set-ItemProperty HKLM:\SOFTWARE\Policies\Microsoft\Windows\CloudContent DisableWindowsConsumerFeatures 1 -Type DWord
    New-Item -Force -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\UserProfileEngagement' | Out-Null
    Set-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\UserProfileEngagement' ScoobeSystemSettingEnabled 0 -Type DWord
}

if ((Get-Service sshd -ErrorAction SilentlyContinue).Status -eq 'Running') {
    Set-Content C:\neo\setup\firstlogon.done (Get-Date -Format o)
}
Stop-Transcript
