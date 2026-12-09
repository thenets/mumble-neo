// apply-update.sh, the AppImage swap of a self-update, run for real: a fake
// "AppImage" (a shell script that records its launch and writes the ready
// file, or exits early like a build that cannot start) in a scratch folder,
// the embedded script run as AppImageUpdateInstaller starts it, and the files
// and the outcome checked after each path: the swap, an app that does not
// quit (nothing changes), a backup that cannot be made, a staged file that
// cannot be renamed (nothing changes), a new build that exits (put back).
// POSIX sh and coreutils only, so it runs on any Unix host (the Mac's
// `dotnet test` included), not just in the VM.
//
// Also the pieces around it: how the install is detected, the helper's
// environment and arguments, the Flatpak's and an unpackaged copy's answers.

using System.Diagnostics;
using System.Text.Json;
using Neo.Platform.Linux.Updates;
using Neo.Update;

namespace Neo.Platform.Linux.Tests.Updates;

/// <summary>Any Unix (the helper is POSIX sh).</summary>
public sealed class UnixFactAttribute : FactAttribute
{
    public UnixFactAttribute()
    {
        if (OperatingSystem.IsWindows()) Skip = "needs /bin/sh";
    }
}

public sealed class AppImageSwapTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "neo-appimage-swap-tests", Guid.NewGuid().ToString("N"));
    private readonly string _launches;
    private readonly AppImageFile _file;

    public AppImageSwapTests()
    {
        Directory.CreateDirectory(Path.Combine(_root, "Applications"));
        _launches = Path.Combine(_root, "launched.txt");
        var path = Path.Combine(_root, "Applications", "MumbleNeo-0.1.0-aarch64.AppImage");
        FakeApp(path, "old");
        _file = AppImageFile.Of(path);
    }

    public void Dispose()
    {
        try
        {
            Directory.Delete(_root, recursive: true);
        }
        catch (IOException)
        {
        }
    }

    /// <summary>
    /// A fake AppImage: appends "&lt;version&gt; &lt;ready|-&gt; &lt;result file&gt;" to
    /// launched.txt, exits 3 when told to crash (or when it is a broken
    /// build), else writes the ready file it was given.
    /// </summary>
    private void FakeApp(string path, string version, bool broken = false)
    {
        File.WriteAllText(path,
            "#!/bin/sh\n" +
            $"v='{version}'\n" +
            "r=-; [ -n \"${NEO_UPDATE_READY_FILE:-}\" ] && r=ready\n" +
            $"echo \"$v $r ${{NEO_UPDATE_RESULT:-}}\" >> '{_launches}'\n" +
            (broken ? "exit 3\n" : "") +
            "[ \"${NEO_UPDATE_TEST_CRASH:-}\" = 1 ] && exit 3\n" +
            "[ -n \"${NEO_UPDATE_READY_FILE:-}\" ] && echo up > \"$NEO_UPDATE_READY_FILE\"\n" +
            "exit 0\n");
        File.SetUnixFileMode(path, (UnixFileMode)0b111_101_101);
    }

    private StagedUpdate Stage(long build, bool broken = false)
    {
        var staging = _file.Staging(build);
        FakeApp(staging, $"new-{build}", broken);
        return new StagedUpdate($"0.{build}.0", build, staging, null);
    }

    private static string Version(string path) =>
        File.ReadAllText(path).Split('\n')[1].Split('\'')[1];

    /// <summary>The launches so far, once there are <paramref name="expect"/> (the relaunched fake app runs in the background), or after 10 s.</summary>
    private List<string> Launches(int expect = 1)
    {
        var deadline = DateTime.UtcNow.AddSeconds(expect == 0 ? 1 : 10);
        List<string> lines = [];
        while (DateTime.UtcNow < deadline)
        {
            lines = File.Exists(_launches) ? [.. File.ReadAllLines(_launches)] : [];
            if (expect > 0 && lines.Count >= expect) break;
            Thread.Sleep(50);
        }
        // Nothing more should come.
        Thread.Sleep(200);
        return File.Exists(_launches) ? [.. File.ReadAllLines(_launches)] : [];
    }

    private sealed record Run(int Exit, UpdateOutcome? Outcome, string Log, string Work);

    private Run Apply(StagedUpdate staged, string? failAt = null, int? appPid = null, int waitSeconds = 60, int readySeconds = 20)
    {
        var work = Path.Combine(_root, "work");
        Directory.CreateDirectory(work);
        var script = Path.Combine(work, "apply-update.sh");
        File.WriteAllBytes(script, AppImageUpdateInstaller.Script());
        var installer = new AppImageUpdateInstaller(_file, "arm64", Path.Combine(_root, "cache"));
        int pid;
        if (appPid is { } p) pid = p;
        else
        {
            // The "app" that quits: a process that is already gone by the time the script looks.
            using var gone = Process.Start(new ProcessStartInfo("/bin/sh", "-c true") { UseShellExecute = false })!;
            gone.WaitForExit();
            pid = gone.Id;
        }
        var args = installer.Arguments(staged, work, pid).Concat(["--wait-seconds", $"{waitSeconds}", "--ready-seconds", $"{readySeconds}"]).ToList();
        var psi = AppImageUpdateInstaller.HelperStart(script, args, work);
        if (failAt is not null) psi.Environment["NEO_UPDATE_TEST_FAIL"] = failAt;
        using var proc = Process.Start(psi)!;
        Assert.True(proc.WaitForExit(120_000), "apply-update.sh did not finish");
        var log = Path.Combine(work, "apply.log");
        var result = Path.Combine(work, "result.json");
        var outcome = File.Exists(result) ? JsonSerializer.Deserialize<UpdateOutcome>(File.ReadAllBytes(result)) : null;
        return new Run(proc.ExitCode, outcome, File.Exists(log) ? File.ReadAllText(log) : "", work);
    }

    [UnixFact]
    public void TheNewBuildTakesThePlaceAndStarts()
    {
        var staged = Stage(900);
        var r = Apply(staged);
        Assert.True(r.Exit == 0, r.Log);
        Assert.Equal("new-900", Version(_file.Path));
        Assert.True(r.Outcome!.Ok, r.Log);
        Assert.Equal((900L, "0.900.0"), (r.Outcome.Build, r.Outcome.Version));
        Assert.False(File.Exists(staged.Path));
        Assert.False(File.Exists(_file.Backup(900)), r.Log); // removed once the new one was up
        Assert.True(File.Exists(Path.Combine(r.Work, "started"))); // what the app waits for before it quits
        var l = Assert.Single(Launches());
        Assert.Equal($"new-900 ready {Path.Combine(r.Work, "result.json")}", l);
        // Still executable, at the same path.
        Assert.True(File.GetUnixFileMode(_file.Path).HasFlag(UnixFileMode.UserExecute));
    }

    [UnixFact]
    public void ANewBuildThatExitsIsRolledBackAndTheOldOneStarts()
    {
        var staged = Stage(901, broken: true);
        var r = Apply(staged);
        Assert.Equal(1, r.Exit);
        Assert.Equal("old", Version(_file.Path));
        Assert.False(r.Outcome!.Ok);
        Assert.Equal("launch", r.Outcome.Step);
        Assert.Contains("put back", r.Outcome.Message);
        Assert.False(File.Exists(_file.Backup(901)), r.Log);
        Assert.Contains("new version: exited (exit code 3)", r.Log);
        var launches = Launches(2);
        Assert.Equal(2, launches.Count);
        Assert.StartsWith("new-901 ready", launches[0]);
        Assert.StartsWith("old -", launches[1]);
    }

    [UnixFact]
    public void TheTestSwitchMakesTheNewBuildExitBeforeItIsUp()
    {
        var staged = Stage(902);
        var r = Apply(staged, failAt: "launch");
        Assert.Equal(("launch", false), (r.Outcome!.Step, r.Outcome.Ok));
        Assert.Equal("old", Version(_file.Path));
        Assert.Equal(["new-902 ready", "old -"], Launches(2).Select(l => string.Join(' ', l.Split(' ').Take(2))));
    }

    [UnixFact]
    public void AFailedBackupChangesNothing()
    {
        var staged = Stage(903);
        var r = Apply(staged, failAt: "backup");
        Assert.Equal(("backup", false), (r.Outcome!.Step, r.Outcome.Ok));
        Assert.Equal("old", Version(_file.Path));
        Assert.True(File.Exists(staged.Path));
        Assert.False(File.Exists(_file.Backup(903)));
        Assert.StartsWith("old -", Assert.Single(Launches()));
    }

    [UnixFact]
    public void AFailedSwapChangesNothing()
    {
        var staged = Stage(904);
        var r = Apply(staged, failAt: "swap");
        Assert.Equal(("swap", false), (r.Outcome!.Step, r.Outcome.Ok));
        Assert.Equal("old", Version(_file.Path));
        Assert.False(File.Exists(_file.Backup(904)), r.Log);
        Assert.StartsWith("old -", Assert.Single(Launches()));
    }

    [UnixFact]
    public void AnAppThatDoesNotQuitIsLeftAlone()
    {
        var staged = Stage(905);
        using var app = Process.Start(new ProcessStartInfo("/bin/sleep", "30") { UseShellExecute = false })!;
        try
        {
            var r = Apply(staged, appPid: app.Id, waitSeconds: 1);
            Assert.Equal(("wait", false), (r.Outcome!.Step, r.Outcome.Ok));
            Assert.Equal("old", Version(_file.Path));
            Assert.True(File.Exists(staged.Path));
            Assert.Empty(Launches(0));
        }
        finally
        {
            app.Kill();
        }
    }

    [UnixFact]
    public void AMissingStagedFileStartsTheOldOne()
    {
        var staged = new StagedUpdate("0.906.0", 906, _file.Staging(906), null);
        var r = Apply(staged);
        Assert.Equal(("backup", false), (r.Outcome!.Step, r.Outcome.Ok));
        Assert.Equal("old", Version(_file.Path));
        Assert.StartsWith("old -", Assert.Single(Launches()));
    }

    [UnixFact]
    public void ABackupIsASecondNameOfTheOldFileWhileTheNewOneStarts()
    {
        // A new build that never says it is up (within the 1 s allowed): the backup stays for a rollback by hand.
        var staging = _file.Staging(907);
        File.WriteAllText(staging, "#!/bin/sh\nsleep 5\n");
        File.SetUnixFileMode(staging, (UnixFileMode)0b111_101_101);
        var oldInode = Inode(_file.Path);
        var r = Apply(new StagedUpdate("0.907.0", 907, staging, null), readySeconds: 1);
        Assert.Equal(0, r.Exit);
        Assert.Contains("keeping", r.Log);
        Assert.True(File.Exists(_file.Backup(907)));
        Assert.Equal("old", Version(_file.Backup(907)));
        if (oldInode is not null) Assert.Equal(oldInode, Inode(_file.Backup(907)));
    }

    private static string? Inode(string path)
    {
        try
        {
            var psi = new ProcessStartInfo("/bin/ls", ["-i", path]) { RedirectStandardOutput = true, UseShellExecute = false };
            using var p = Process.Start(psi)!;
            var o = p.StandardOutput.ReadToEnd();
            p.WaitForExit();
            return o.Trim().Split(' ')[0];
        }
        catch (System.ComponentModel.Win32Exception)
        {
            return null;
        }
    }

    [Fact]
    public void TheHelperIsEmbedded()
    {
        var s = System.Text.Encoding.UTF8.GetString(AppImageUpdateInstaller.Script());
        Assert.StartsWith("#!/bin/sh", s);
        Assert.Contains("NEO_UPDATE_READY_FILE", s);
    }

    [Fact]
    public void TheHelperGetsTheSiblingsAndItsWorkFiles()
    {
        var installer = new AppImageUpdateInstaller(_file, "arm64", "/cache/update");
        var args = installer.Arguments(new StagedUpdate("0.2.0", 900, _file.Staging(900), null), "/cache/update/apply-900-x", 4242);
        var map = Enumerable.Range(0, args.Count / 2).ToDictionary(i => args[2 * i], i => args[2 * i + 1]);
        Assert.Equal("4242", map["--app-pid"]);
        Assert.Equal(_file.Path, map["--appimage"]);
        Assert.Equal(_file.Staging(900), map["--staging"]);
        Assert.Equal(_file.Backup(900), map["--backup"]);
        Assert.Equal(("0.2.0", "900"), (map["--version"], map["--build"]));
        Assert.Equal("/cache/update/apply-900-x/ready", map["--ready-file"]);
        Assert.Equal(new UpdateTarget("linux", "arm64", ["appimage"]).Kinds, installer.Target.Kinds);
        Assert.Equal("/cache/update/downloads", installer.DownloadDirectory);
    }

    [Fact]
    public void TheHelperInheritsNeitherTheMountNorThisLaunchsUpdateFiles()
    {
        var env = AppImageUpdateInstaller.HelperEnvironment(new Dictionary<string, string>
        {
            ["APPDIR"] = "/tmp/.mount_x",
            ["APPIMAGE"] = "/a/M.AppImage",
            ["LD_LIBRARY_PATH"] = "/tmp/.mount_x/usr/lib",
            ["NEO_UPDATE_READY_FILE"] = "/c/ready",
            ["NEO_UPDATE_RESULT"] = "/c/result.json",
            ["NEO_UPDATE_TEST_CRASH"] = "1",
            ["NEO_UPDATE_PUBKEY"] = "k",
            ["PATH"] = "/usr/bin:/bin",
        });
        Assert.Equal(new Dictionary<string, string> { ["NEO_UPDATE_PUBKEY"] = "k", ["PATH"] = "/usr/bin:/bin" }, env);
    }

    [Fact]
    public void TheInstallIsTheFlatpakThenAnAppImageThenNeither()
    {
        static Func<string, string?> Env(params (string K, string V)[] kv) => k => kv.FirstOrDefault(x => x.K == k).V;
        var none = LinuxInstall.Detect(Env(), _ => false);
        Assert.Equal(LinuxInstallKind.Other, none.Kind);
        Assert.Null(none.Installer());
        Assert.Equal(LinuxInstallKind.Flatpak, LinuxInstall.Detect(Env(), p => p == LinuxInstall.FlatpakInfo).Kind);
        Assert.Equal(LinuxInstallKind.Flatpak, LinuxInstall.Detect(Env(("FLATPAK_ID", "org.thenets.MumbleNeo")), _ => false).Kind);
        // Inside a sandbox, an AppImage path is still the sandbox's.
        Assert.Equal(LinuxInstallKind.Flatpak, LinuxInstall.Detect(Env(("APPIMAGE", "/a/M.AppImage")), _ => true).Kind);
        var a = LinuxInstall.Detect(Env(("APPIMAGE", "/a/M.AppImage")), p => p == "/a/M.AppImage");
        Assert.Equal((LinuxInstallKind.AppImage, "/a/M.AppImage"), (a.Kind, a.AppImagePath));
        // A stale or relative $APPIMAGE is no AppImage.
        Assert.Equal(LinuxInstallKind.Other, LinuxInstall.Detect(Env(("APPIMAGE", "/a/M.AppImage")), _ => false).Kind);
        Assert.Equal(LinuxInstallKind.Other, LinuxInstall.Detect(Env(("APPIMAGE", "M.AppImage")), p => p == "M.AppImage").Kind);
    }

    [Fact]
    public void TheFlatpakLooksForItsBundleAndNeverInstalls()
    {
        var f = new FlatpakUpdateInstaller("arm64");
        Assert.Equal(["flatpak"], f.Target.Kinds);
        Assert.Contains("download page", f.CannotInstallReason());
        Assert.Throws<UpdateException>(() => f.Apply(new StagedUpdate("1", 1, "/x", null)));
        Assert.Contains("not an AppImage", new UnpackagedUpdateInstaller("arm64").CannotInstallReason());
    }
}
