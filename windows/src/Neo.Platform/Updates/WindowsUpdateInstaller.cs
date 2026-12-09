// The Windows half of self-update (docs/windows.md "Updates"). The app is
// the unpacked release zip, wherever the user put it; there is no installer
// and no code signing. So:
//
//   - staging: Neo.Update's ZipDirectoryInstaller unpacks the verified zip
//     into "<app>.update-<build>" beside the app folder (same volume);
//   - apply: a running exe cannot replace its own folder, so this writes
//     apply-update.ps1 (embedded) to a folder of its own under
//     %TEMP%\mumble-neo-update and starts it with Windows PowerShell,
//     hidden, outside the app folder; the app then quits. The script waits
//     for it to exit, swaps the folders by two renames with a rollback at
//     every step, starts the new exe and waits for it to say it is up
//     (NEO_UPDATE_READY_FILE), else puts the old one back. Its outcome
//     reaches the relaunched app as NEO_UPDATE_RESULT.
//
// User data is not in the app folder (%LOCALAPPDATA%\Mumble Neo, the
// Credential Manager, the CNG key store), so a swap never touches it. Files
// the user put into the app folder themselves go with the old version.
//
// A folder the user cannot write (Program Files without elevation, a
// read-only share) is found before any download: the updater says so and the
// UI offers the download page instead. No elevation is ever asked for.

using System.Diagnostics;
using Neo.Update;

namespace Neo.Platform.Updates;

public sealed class WindowsUpdateInstaller : ZipDirectoryInstaller
{
    /// <summary>%TEMP%\mumble-neo-update: downloads and each apply's script, log and outcome.</summary>
    public static string WorkRoot => Path.Combine(Path.GetTempPath(), "mumble-neo-update");

    /// <summary>The variable the new app writes its "I am up" file to (AppUpdates.SignalReady).</summary>
    public const string ReadyVariable = "NEO_UPDATE_READY_FILE";

    public WindowsUpdateInstaller(string appDir, string exeName, string arch)
        : base(AppDirectory.Of(appDir), exeName, new UpdateTarget("windows", arch, ["zip"]), Path.Combine(WorkRoot, "downloads"))
    {
    }

    /// <summary>The running app: its folder, its exe's name, its architecture.</summary>
    public static WindowsUpdateInstaller ForThisProcess()
    {
        var exe = Environment.ProcessPath is { } p ? Path.GetFileName(p) : "MumbleNeo.exe";
        return new WindowsUpdateInstaller(AppContext.BaseDirectory, exe, UpdateTarget.ProcessArch);
    }

    /// <summary>Windows PowerShell 5.1, part of Windows 11.</summary>
    public static string PowerShellPath =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");

    public override string? CannotInstallReason()
    {
        if (!File.Exists(PowerShellPath)) return "Windows PowerShell is not installed, and Mumble Neo needs it to replace itself.";
        return base.CannotInstallReason();
    }

    public override void Apply(StagedUpdate staged)
    {
        if (!File.Exists(Path.Combine(staged.Path, ExeName)))
            throw new UpdateException(UpdateError.BadPackage, "The unpacked update is missing; check for updates again.");
        var work = Path.Combine(WorkRoot, $"apply-{staged.Build}-{DateTime.UtcNow:yyyyMMddHHmmss}");
        Directory.CreateDirectory(work);
        var script = Path.Combine(work, "apply-update.ps1");
        File.WriteAllBytes(script, Script());
        var psi = new ProcessStartInfo(PowerShellPath)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = work,
        };
        foreach (var a in new[]
        {
            "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", script,
            "-AppPid", Environment.ProcessId.ToString(System.Globalization.CultureInfo.InvariantCulture),
            "-AppDir", App.Path,
            "-Staging", staged.Path,
            "-Backup", App.Backup(staged.Build),
            "-Exe", ExeName,
            "-Version", staged.Version,
            "-Build", staged.Build.ToString(System.Globalization.CultureInfo.InvariantCulture),
            "-Result", Path.Combine(work, "result.json"),
            "-Log", Path.Combine(work, "apply.log"),
            "-ReadyFile", Path.Combine(work, "ready"),
        })
        {
            psi.ArgumentList.Add(a);
        }
        // The helper must not inherit a ready file or a result meant for this launch.
        psi.Environment.Remove(ReadyVariable);
        psi.Environment.Remove(UpdateOutcome.Variable);
        try
        {
            using var p = Process.Start(psi) ?? throw new UpdateException(UpdateError.CannotInstall, "Windows PowerShell did not start.");
        }
        catch (System.ComponentModel.Win32Exception e)
        {
            throw new UpdateException(UpdateError.CannotInstall, $"Windows PowerShell did not start ({e.Message}).", e);
        }
    }

    /// <summary>apply-update.ps1, embedded in this assembly.</summary>
    public static byte[] Script()
    {
        using var s = typeof(WindowsUpdateInstaller).Assembly.GetManifestResourceStream("Neo.Platform.Updates.apply-update.ps1")
            ?? throw new UpdateException(UpdateError.CannotInstall, "The update helper is missing from this build.");
        using var ms = new MemoryStream();
        s.CopyTo(ms);
        return ms.ToArray();
    }

    /// <summary>
    /// At startup: remove what earlier updates left (marked folders beside the
    /// app, apply folders under %TEMP% older than a day: a helper may still be
    /// waiting in a newer one). Best effort.
    /// </summary>
    public void CleanUp(Action<string>? log = null)
    {
        // Started by the helper: it still holds the backup for a rollback until this launch says it is up.
        if (Environment.GetEnvironmentVariable(ReadyVariable) is { Length: > 0 }) return;
        foreach (var d in App.CleanLeftovers(keepBackupBuild: AppBuild.Current.Build)) log?.Invoke($"removed {d}");
        try
        {
            if (!Directory.Exists(WorkRoot)) return;
            foreach (var d in Directory.EnumerateDirectories(WorkRoot, "apply-*"))
            {
                if (DateTime.UtcNow - Directory.GetCreationTimeUtc(d) < TimeSpan.FromDays(1)) continue;
                var info = new DirectoryInfo(d);
                if ((info.Attributes & FileAttributes.ReparsePoint) != 0) continue;
                info.Delete(recursive: true);
                log?.Invoke($"removed {d}");
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
        }
    }
}
