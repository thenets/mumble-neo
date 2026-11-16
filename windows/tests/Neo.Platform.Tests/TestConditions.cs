// When the Windows-only tests can run. They all need Windows; the rest is by
// what the machine has:
//   AudioFact    an active input and output endpoint (opens them, plays silence)
//   DeviceFact   NEO_DEVICE_TESTS=1 as well: audible tests (a 440 Hz tone
//                through the default output), the Mac's "Audio engine
//                (devices)" suite. Run them in the VM.
//   CredentialFact  a credential vault in this logon session (not over SSH)
//   DesktopFact  NEO_DESKTOP_TESTS=1: needs the interactive desktop session
//                (SendInput, the taskbar), i.e. run through run-interactive.ps1.

using Neo.Platform.Audio;

namespace Neo.Platform.Tests;

internal static class Conditions
{
    private static readonly Lazy<(bool In, bool Out)> s_devices = new(() =>
    {
        if (!OperatingSystem.IsWindows()) return (false, false);
        try
        {
            var all = new WasapiBackend().Devices();
            return (all.Any(d => d.HasInput), all.Any(d => d.HasOutput));
        }
        catch (Exception)
        {
            return (false, false);
        }
    });

    public static bool HasAudio => s_devices.Value.In && s_devices.Value.Out;

    /// <summary>
    /// Whether this logon session has a credential vault: an SSH key logon
    /// has none (ERROR_NO_SUCH_LOGON_SESSION, 1312); the desktop session has.
    /// </summary>
    public static readonly Lazy<bool> HasCredentialVault = new(() =>
    {
        if (!OperatingSystem.IsWindows()) return false;
        try
        {
            // Reading is not enough: a scheduled task's logon can read but not write LOCAL_MACHINE credentials.
            var probe = new Secrets.CredentialStore("Mumble Neo probe");
            probe.SetSecret("probe", "probe");
            probe.SetSecret(null, "probe");
            return true;
        }
        catch (System.ComponentModel.Win32Exception e) when (e.NativeErrorCode == 1312)
        {
            return false;
        }
    });

    public static bool Env(string name) => Environment.GetEnvironmentVariable(name) == "1";
}

public sealed class WindowsFactAttribute : FactAttribute
{
    public WindowsFactAttribute()
    {
        if (!OperatingSystem.IsWindows()) Skip = "Windows only";
    }
}

public sealed class CredentialFactAttribute : FactAttribute
{
    public CredentialFactAttribute()
    {
        if (!OperatingSystem.IsWindows()) Skip = "Windows only";
        else if (!Conditions.HasCredentialVault.Value)
            Skip = "no credential vault in this logon session (SSH key logon, scheduled task): run from the user's own session";
    }
}

public sealed class AudioFactAttribute : FactAttribute
{
    public AudioFactAttribute()
    {
        if (!Conditions.HasAudio) Skip = "no active audio input and output endpoint";
    }
}

public sealed class DeviceFactAttribute : FactAttribute
{
    public DeviceFactAttribute()
    {
        if (!Conditions.Env("NEO_DEVICE_TESTS")) Skip = "NEO_DEVICE_TESTS=1 (audible; in the VM)";
        else if (!Conditions.HasAudio) Skip = "no active audio input and output endpoint";
    }
}

public sealed class DesktopFactAttribute : FactAttribute
{
    public DesktopFactAttribute()
    {
        if (!Conditions.Env("NEO_DESKTOP_TESTS")) Skip = "NEO_DESKTOP_TESTS=1 (the interactive desktop: run-interactive.ps1)";
    }
}
