// The Linux half of self-update (docs/linux.md "Updates"), by how the app
// was installed (LinuxInstall.Detect):
//
//   - AppImage ($APPIMAGE, set by the type2 runtime): AppImageUpdateInstaller.
//     Staging: Neo.Update's AppImageFile copies the verified AppImage next to
//     the running one as ".<name>.update-<build>", executable. Apply: the
//     AppImage could be renamed over while it runs (the running image keeps
//     its inode), but the new build must not start before this one has quit
//     (a unique GApplication hands a second launch to the first), and someone
//     has to put the old file back if the new one does not start. So, as on
//     Windows, a helper does it: apply-update.sh (embedded) is written to
//     ~/.cache/mumble-neo/update/apply-<build>-<time>/ and started with the
//     host's /bin/sh in a systemd user scope of its own (else under setsid),
//     and the app waits until it says it started; with an environment cleaned of
//     everything that points into this AppImage's mount
//     (AppImageEnvironment); the app then quits. The helper waits for it,
//     hard-links the AppImage to ".<name>.old-<build>", renames the staged
//     file over it, starts it and waits for NEO_UPDATE_READY_FILE, else
//     renames the backup back and starts the old one. Its outcome reaches the
//     relaunched app as NEO_UPDATE_RESULT.
//   - Flatpak (/.flatpak-info): a sandboxed app cannot replace itself (its
//     /app is read-only, and installing from inside needs
//     --talk-name=org.freedesktop.Flatpak, which defeats the sandbox).
//     FlatpakUpdateInstaller checks the manifest for a newer "flatpak"
//     artifact and only says so: the new bundle comes from the download page.
//   - anything else (a development build, a publish run by hand): no
//     installer; with NEO_UPDATER=1 it checks and says it cannot install.
//
// User data is never in the AppImage (~/.local/share/mumble-neo, the Secret
// Service, ~/.cache/mumble-neo), so replacing the file touches nothing the
// user owns. No root is ever asked for: a folder the user cannot write is
// found before any download, and the UI offers the download page.

using System.Diagnostics;
using System.Globalization;
using Neo.Update;

namespace Neo.Platform.Linux.Updates;

/// <summary>How this copy of the app was installed.</summary>
public enum LinuxInstallKind { Other, AppImage, Flatpak }

public sealed record LinuxInstall(LinuxInstallKind Kind, string? AppImagePath)
{
    /// <summary>The file Flatpak puts at the root of every sandbox.</summary>
    public const string FlatpakInfo = "/.flatpak-info";

    public static LinuxInstall Current() =>
        Detect(Environment.GetEnvironmentVariable, File.Exists);

    /// <summary>Flatpak first (an AppImage run inside a sandbox is still sandboxed), then $APPIMAGE when it names a file.</summary>
    public static LinuxInstall Detect(Func<string, string?> env, Func<string, bool> exists)
    {
        if (exists(FlatpakInfo) || env("FLATPAK_ID") is { Length: > 0 }) return new(LinuxInstallKind.Flatpak, null);
        if (env("APPIMAGE") is { Length: > 0 } a && Path.IsPathRooted(a) && exists(a)) return new(LinuxInstallKind.AppImage, a);
        return new(LinuxInstallKind.Other, null);
    }

    /// <summary>The installer for this kind (null for Other: the updater stays off unless forced, see ForcedInstaller).</summary>
    public IUpdateInstaller? Installer() => Kind switch
    {
        LinuxInstallKind.AppImage => AppImageUpdateInstaller.For(AppImagePath!),
        LinuxInstallKind.Flatpak => new FlatpakUpdateInstaller(UpdateTarget.ProcessArch),
        _ => null,
    };
}

/// <summary>~/.cache/mumble-neo/update: downloads, and each apply's script, log and outcome.</summary>
public static class LinuxUpdateDirs
{
    public static string WorkRoot
    {
        get
        {
            var cache = Environment.GetEnvironmentVariable("XDG_CACHE_HOME") is { Length: > 0 } c && Path.IsPathRooted(c)
                ? c
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cache");
            return Path.Combine(cache, "mumble-neo", "update");
        }
    }
}

public sealed class AppImageUpdateInstaller : IUpdateInstaller
{
    /// <summary>The variable the new app writes its "I am up" file to (AppUpdates.SignalReady).</summary>
    public const string ReadyVariable = "NEO_UPDATE_READY_FILE";

    /// <summary>The shell the helper runs with: the host's, never the AppImage's.</summary>
    public const string Shell = "/bin/sh";

    public AppImageFile File { get; }
    public UpdateTarget Target { get; }
    public string DownloadDirectory { get; }
    public string WorkRoot { get; }

    public AppImageUpdateInstaller(AppImageFile file, string arch, string workRoot)
    {
        File = file;
        Target = new UpdateTarget("linux", arch, ["appimage"]);
        WorkRoot = workRoot;
        DownloadDirectory = Path.Combine(workRoot, "downloads");
    }

    public static AppImageUpdateInstaller For(string appImage) =>
        new(AppImageFile.Of(appImage), UpdateTarget.ProcessArch, LinuxUpdateDirs.WorkRoot);

    public string? CannotInstallReason()
    {
        if (!System.IO.File.Exists(Shell)) return $"{Shell} is missing, and Mumble Neo needs it to replace itself.";
        return File.Unwritable();
    }

    public StagedUpdate Stage(VerifiedFile file) => File.Stage(file);

    public void Discard(StagedUpdate staged) => AppImageFile.DeleteOurs(staged.Path);

    public void Apply(StagedUpdate staged)
    {
        if (!System.IO.File.Exists(staged.Path) || !AppImageFile.IsAppImage(staged.Path))
            throw new UpdateException(UpdateError.BadPackage, "The downloaded update is missing; check for updates again.");
        var work = Path.Combine(WorkRoot, $"apply-{staged.Build}-{DateTime.UtcNow:yyyyMMddHHmmss}");
        Directory.CreateDirectory(work);
        var script = Path.Combine(work, "apply-update.sh");
        System.IO.File.WriteAllBytes(script, Script());
        var args = Arguments(staged, work, Environment.ProcessId);
        var started = Path.Combine(work, "started");
        // In a systemd scope of its own first, else under setsid: the first one that says it started.
        foreach (var scope in UserScopeAvailable() ? new[] { true, false } : [false])
        {
            Process? p;
            try
            {
                p = Process.Start(HelperStart(script, args, work, scope));
            }
            catch (System.ComponentModel.Win32Exception)
            {
                continue;
            }
            if (p is null) continue;
            using (p)
            {
                // The app quits right after this returns: it must know the helper is running.
                var deadline = DateTime.UtcNow.AddSeconds(5);
                while (DateTime.UtcNow < deadline && !System.IO.File.Exists(started) && !p.HasExited) Thread.Sleep(50);
                if (System.IO.File.Exists(started) || !p.HasExited) return;
            }
        }
        throw new UpdateException(UpdateError.CannotInstall, "The update helper did not start.");
    }

    /// <summary>
    /// A systemd user manager to ask for a scope: the app may itself run as a
    /// transient service (systemd-run, a user unit), whose processes systemd
    /// all stops when its main process exits, the helper with them, setsid or
    /// not. In a scope of its own the helper outlives the app. (A desktop
    /// launch is a scope already, which does not do that, but a helper in its
    /// own scope is right either way.)
    /// </summary>
    public static bool UserScopeAvailable() =>
        SystemdRun is not null && Environment.GetEnvironmentVariable("XDG_RUNTIME_DIR") is { Length: > 0 } run
        && System.IO.File.Exists(Path.Combine(run, "systemd", "private"));

    private static string? SystemdRun => new[] { "/usr/bin/systemd-run", "/bin/systemd-run" }.FirstOrDefault(System.IO.File.Exists);

    /// <summary>The helper's arguments (after the script's path).</summary>
    public IReadOnlyList<string> Arguments(StagedUpdate staged, string work, int appPid) =>
    [
        "--app-pid", appPid.ToString(CultureInfo.InvariantCulture),
        "--appimage", File.Path,
        "--staging", staged.Path,
        "--backup", File.Backup(staged.Build),
        "--version", staged.Version,
        "--build", staged.Build.ToString(CultureInfo.InvariantCulture),
        "--result", Path.Combine(work, "result.json"),
        "--log", Path.Combine(work, "apply.log"),
        "--ready-file", Path.Combine(work, "ready"),
        "--app-log", Path.Combine(work, "app.log"),
        "--started-file", Path.Combine(work, "started"),
    ];

    /// <summary>
    /// /bin/sh script args…: in a systemd user scope of its own (scope:
    /// systemd-run --user --scope, which keeps this environment) or under
    /// setsid when there is one (a session of its own: closing the terminal
    /// the app ran from does not end it), in the work folder (nothing inside
    /// the AppImage's mount stays open), with the environment cleaned for a
    /// relaunch.
    /// </summary>
    public static ProcessStartInfo HelperStart(string script, IReadOnlyList<string> args, string work, bool scope = false)
    {
        var setsid = new[] { "/usr/bin/setsid", "/bin/setsid" }.FirstOrDefault(System.IO.File.Exists);
        var command = new List<string>();
        if (scope && SystemdRun is { } run)
            command.AddRange([run, "--user", "--scope", "--quiet", "--collect", $"--unit=mumble-neo-update-{Environment.ProcessId}-{DateTime.UtcNow.Ticks}", "--"]);
        if (setsid is not null) command.Add(setsid);
        command.Add(Shell);
        command.Add(script);
        command.AddRange(args);
        var psi = new ProcessStartInfo(command[0]) { UseShellExecute = false, WorkingDirectory = work };
        foreach (var a in command.Skip(1)) psi.ArgumentList.Add(a);
        var env = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (System.Collections.DictionaryEntry e in Environment.GetEnvironmentVariables())
        {
            if (e.Key is string k && e.Value is string v) env[k] = v;
        }
        psi.Environment.Clear();
        foreach (var (k, v) in HelperEnvironment(env)) psi.Environment[k] = v;
        return psi;
    }

    /// <summary>The app's environment minus the AppImage's mount and this launch's update variables.</summary>
    public static Dictionary<string, string> HelperEnvironment(IReadOnlyDictionary<string, string> env)
    {
        var clean = AppImageEnvironment.ForRelaunch(env);
        // The helper must not inherit a ready file or a result meant for this launch.
        foreach (var k in new[] { ReadyVariable, UpdateOutcome.Variable, "NEO_UPDATE_TEST_CRASH" }) clean.Remove(k);
        return clean;
    }

    /// <summary>apply-update.sh, embedded in this assembly.</summary>
    public static byte[] Script()
    {
        using var s = typeof(AppImageUpdateInstaller).Assembly.GetManifestResourceStream("Neo.Platform.Linux.Updates.apply-update.sh")
            ?? throw new UpdateException(UpdateError.CannotInstall, "The update helper is missing from this build.");
        using var ms = new MemoryStream();
        s.CopyTo(ms);
        return ms.ToArray();
    }

    /// <summary>
    /// At startup: remove what earlier updates left (a staged or backup copy
    /// beside the AppImage, apply folders older than a day: a helper may still
    /// be waiting in a newer one). Best effort. Skipped when started by the
    /// helper: it still holds the backup until this launch says it is up.
    /// </summary>
    public void CleanUp(Action<string>? log = null)
    {
        if (Environment.GetEnvironmentVariable(ReadyVariable) is { Length: > 0 }) return;
        foreach (var f in File.CleanLeftovers(keepBackupBuild: AppBuild.Current.Build)) log?.Invoke($"removed {f}");
        try
        {
            if (!Directory.Exists(WorkRoot)) return;
            foreach (var d in Directory.EnumerateDirectories(WorkRoot, "apply-*"))
            {
                if (DateTime.UtcNow - Directory.GetCreationTimeUtc(d) < TimeSpan.FromDays(1)) continue;
                var info = new DirectoryInfo(d);
                if (info.LinkTarget is not null) continue;
                info.Delete(recursive: true);
                log?.Invoke($"removed {d}");
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
        }
    }
}

/// <summary>
/// The Flatpak: checks the channel for a newer bundle and says so, never
/// installs (CannotInstallReason is always a sentence, so the updater stops
/// at CannotInstall before any download).
/// </summary>
public sealed class FlatpakUpdateInstaller(string arch) : IUpdateInstaller
{
    public const string Reason =
        "This is the Flatpak, which cannot replace itself: install the new bundle from the download page (flatpak install --user --bundle).";

    public UpdateTarget Target { get; } = new("linux", arch, ["flatpak"]);
    public string DownloadDirectory => Path.Combine(LinuxUpdateDirs.WorkRoot, "downloads");
    public string? CannotInstallReason() => Reason;
    public StagedUpdate Stage(VerifiedFile file) => throw new UpdateException(UpdateError.CannotInstall, Reason);
    public void Discard(StagedUpdate staged) { }
    public void Apply(StagedUpdate staged) => throw new UpdateException(UpdateError.CannotInstall, Reason);
}

/// <summary>A copy that is neither an AppImage nor a Flatpak, with the updater forced on (NEO_UPDATER=1): it checks, and says it cannot install.</summary>
public sealed class UnpackagedUpdateInstaller(string arch) : IUpdateInstaller
{
    public const string Reason = "This copy of Mumble Neo is not an AppImage, so it cannot replace itself: download the new version from the download page.";

    public UpdateTarget Target { get; } = new("linux", arch, ["appimage"]);
    public string DownloadDirectory => Path.Combine(LinuxUpdateDirs.WorkRoot, "downloads");
    public string? CannotInstallReason() => Reason;
    public StagedUpdate Stage(VerifiedFile file) => throw new UpdateException(UpdateError.CannotInstall, Reason);
    public void Discard(StagedUpdate staged) { }
    public void Apply(StagedUpdate staged) => throw new UpdateException(UpdateError.CannotInstall, Reason);
}
