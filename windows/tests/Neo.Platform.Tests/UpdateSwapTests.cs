// apply-update.ps1, the folder swap of a self-update, on real NTFS: a fake
// app (a .cmd that writes the ready file, or exits early like a crash) in a
// scratch folder, the script run as WindowsUpdateInstaller starts it, and the
// folders and the outcome checked after each path: the swap, a folder held
// open by another program (nothing changes), a staging folder that cannot be
// moved (rolled back), a new version that does not start (put back).

using System.Diagnostics;
using System.Text.Json;
using Neo.Platform.Updates;
using Neo.Update;

namespace Neo.Platform.Tests;

public sealed class UpdateSwapTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "neo-swap-tests", Guid.NewGuid().ToString("N"));
    private readonly string _app;
    private readonly AppDirectory _dir;
    private const string Exe = "app.cmd";

    public UpdateSwapTests()
    {
        _app = Path.Combine(_root, "Mumble Neo");
        _dir = AppDirectory.Of(_app);
        Directory.CreateDirectory(_app);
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

    /// <summary>A fake app: says which version it is, writes the ready file unless told to crash.</summary>
    private static void FakeApp(string dir, string version)
    {
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, "version.txt"), version);
        File.WriteAllText(Path.Combine(dir, Exe),
            "@echo off\r\n" +
            "echo %NEO_UPDATE_RESULT%> \"%~dp0launched.txt\"\r\n" +
            "if \"%NEO_UPDATE_TEST_CRASH%\"==\"1\" exit /b 3\r\n" +
            "if not \"%NEO_UPDATE_READY_FILE%\"==\"\" echo up> \"%NEO_UPDATE_READY_FILE%\"\r\n");
    }

    private string Stage(long build)
    {
        var staging = _dir.Staging(build);
        FakeApp(staging, $"new-{build}");
        File.WriteAllText(Path.Combine(staging, AppDirectory.Marker), "");
        return staging;
    }

    private sealed record Run(int Exit, UpdateOutcome? Outcome, string Log);

    private Run Apply(long build, string? failAt = null)
    {
        var work = Path.Combine(_root, "work");
        Directory.CreateDirectory(work);
        var script = Path.Combine(work, "apply-update.ps1");
        File.WriteAllBytes(script, WindowsUpdateInstaller.Script());
        // The "app" that quits: a process that is already gone by the time the script looks.
        using var gone = Process.Start(new ProcessStartInfo("cmd.exe", "/c exit 0") { UseShellExecute = false, CreateNoWindow = true })!;
        gone.WaitForExit();
        var result = Path.Combine(work, "result.json");
        var log = Path.Combine(work, "apply.log");
        var psi = new ProcessStartInfo(WindowsUpdateInstaller.PowerShellPath) { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = work };
        foreach (var a in new[]
        {
            "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-AppPid", gone.Id.ToString(),
            "-AppDir", _app, "-Staging", _dir.Staging(build), "-Backup", _dir.Backup(build), "-Exe", Exe, "-Version", $"0.{build}.0",
            "-Build", build.ToString(), "-Result", result, "-Log", log, "-ReadyFile", Path.Combine(work, "ready"), "-ReadySeconds", "20",
        })
        {
            psi.ArgumentList.Add(a);
        }
        if (failAt is not null) psi.Environment["NEO_UPDATE_TEST_FAIL"] = failAt;
        using var p = Process.Start(psi)!;
        Assert.True(p.WaitForExit(120_000), "apply-update.ps1 did not finish");
        // The relaunched fake app writes launched.txt; give it a moment.
        Thread.Sleep(1500);
        var outcome = File.Exists(result) ? JsonSerializer.Deserialize<UpdateOutcome>(File.ReadAllBytes(result)) : null;
        return new Run(p.ExitCode, outcome, File.Exists(log) ? File.ReadAllText(log) : "");
    }

    private string Version(string dir) => File.ReadAllText(Path.Combine(dir, "version.txt"));

    private bool Launched(string dir) => File.Exists(Path.Combine(dir, "launched.txt"));

    [WindowsFact]
    public void TheNewVersionTakesThePlaceAndStarts()
    {
        FakeApp(_app, "old");
        File.WriteAllText(Path.Combine(_app, "user-dropped.txt"), "x");
        Stage(900);
        var r = Apply(900);
        Assert.True(r.Exit == 0, r.Log);
        Assert.Equal("new-900", Version(_app));
        Assert.True(Launched(_app), r.Log);
        Assert.True(r.Outcome!.Ok);
        Assert.Equal((900L, "0.900.0"), (r.Outcome.Build, r.Outcome.Version));
        Assert.False(Directory.Exists(_dir.Staging(900)));
        Assert.False(Directory.Exists(_dir.Backup(900)), r.Log); // removed once the new one was up
        Assert.False(File.Exists(Path.Combine(_app, AppDirectory.Marker)));
    }

    [WindowsFact]
    public void AFolderHeldOpenElsewhereChangesNothing()
    {
        FakeApp(_app, "old");
        Stage(901);
        // Another program holds a file in the app folder: the folder cannot be renamed.
        using (new FileStream(Path.Combine(_app, "version.txt"), FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            var r = Apply(901);
            Assert.Equal(1, r.Exit);
            Assert.False(r.Outcome!.Ok);
            Assert.Equal("backup", r.Outcome.Step);
            Assert.Equal("old", Version(_app));
            Assert.True(Launched(_app), r.Log);
            Assert.True(Directory.Exists(_dir.Staging(901)));
            Assert.False(Directory.Exists(_dir.Backup(901)));
        }
    }

    [WindowsFact]
    public void AStagingFolderThatCannotMoveIsRolledBack()
    {
        FakeApp(_app, "old");
        var staging = Stage(902);
        using (new FileStream(Path.Combine(staging, "version.txt"), FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            var r = Apply(902);
            Assert.Equal(1, r.Exit);
            Assert.Equal("swap", r.Outcome!.Step);
            Assert.Equal("old", Version(_app));
            Assert.True(Launched(_app), r.Log);
            Assert.False(Directory.Exists(_dir.Backup(902)));
            Assert.False(File.Exists(Path.Combine(_app, AppDirectory.Marker)));
        }
    }

    [WindowsFact]
    public void TheSwapFailingOnPurposeIsRolledBack()
    {
        FakeApp(_app, "old");
        Stage(903);
        var r = Apply(903, failAt: "swap");
        Assert.Equal("swap", r.Outcome!.Step);
        Assert.Equal("old", Version(_app));
        Assert.True(Launched(_app), r.Log);
        Assert.Contains($"renamed {_dir.Backup(903)} -> {_app}", r.Log);
    }

    [WindowsFact]
    public void ANewVersionThatDoesNotStartIsPutBack()
    {
        FakeApp(_app, "old");
        Stage(904);
        var r = Apply(904, failAt: "launch");
        Assert.Equal(1, r.Exit);
        Assert.False(r.Outcome!.Ok);
        Assert.Equal("launch", r.Outcome.Step);
        Assert.Equal("old", Version(_app));
        Assert.True(Launched(_app), r.Log);
        var failed = $"{_app}.failed-904";
        Assert.Equal("new-904", Version(failed));
        Assert.True(File.Exists(Path.Combine(failed, AppDirectory.Marker)));
        // The next start's clean-up removes it (it carries the marker).
        Assert.Contains(failed, _dir.CleanLeftovers());
    }
}
