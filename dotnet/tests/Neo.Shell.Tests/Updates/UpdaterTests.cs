// The Updater's flow against an in-memory site and a recording installer:
// detected, downloaded, verified, staged, prompted (or held while a session
// is live), applied; the quiet 404; channel switches; a copy that cannot
// install itself.

using System.Net;
using Neo.Update;

namespace Neo.Shell.Tests.Updates;

public class UpdaterTests
{
    private sealed class Installer(Scratch s, string? cannot = null) : IUpdateInstaller
    {
        public UpdateTarget Target { get; } = new("windows", "arm64", ["zip"]);
        public string DownloadDirectory => s.Sub("downloads");
        public List<string> Log { get; } = [];
        public bool FailApply { get; set; }

        public string? CannotInstallReason() => cannot;

        public StagedUpdate Stage(VerifiedFile file)
        {
            var dir = s.Sub($"app.update-{file.Manifest.Build}");
            ZipStaging.Extract(file.Path, dir, "MumbleNeo.exe");
            Log.Add($"stage {file.Manifest.Build}");
            return new StagedUpdate(file.Manifest.Version, file.Manifest.Build, dir, file.Manifest.Notes);
        }

        public void Discard(StagedUpdate staged)
        {
            Log.Add($"discard {staged.Build}");
            AppDirectory.DeleteMarked(staged.Path);
        }

        public void Apply(StagedUpdate staged)
        {
            if (FailApply) throw new UpdateException(UpdateError.CannotInstall, "no helper");
            Log.Add($"apply {staged.Build}");
        }
    }

    private sealed class Rig : IDisposable
    {
        public Scratch S { get; } = new();
        public FakeSite Site { get; } = new();
        public TestKey Key { get; }
        public Installer Installer { get; }
        public UpdatePrefs Prefs { get; }
        public Updater Updater { get; }
        public bool Busy { get; set; }
        public int Quits { get; private set; }
        public List<StagedUpdate> Prompts { get; } = [];
        public List<string> Lines { get; } = [];
        public DateTimeOffset Now { get; set; } = new(2026, 12, 9, 12, 0, 0, TimeSpan.Zero);

        public Rig(long build = 848, string? cannot = null, bool on = true, IUpdatePrefsStore? store = null, TestKey? key = null)
        {
            Installer = new Installer(S, cannot);
            Prefs = new UpdatePrefs(store ?? new MemoryUpdatePrefsStore());
            Key = key ?? new TestKey();
            Updater = new Updater(new UpdaterSwitch(on, on ? UpdaterSwitch.Reason.None : UpdaterSwitch.Reason.DebugBuild),
                new AppBuild("0.1.0", build), new UpdateClient(Site.Client(), [Key.Public], TimeSpan.FromMilliseconds(5)),
                Installer, Prefs, () => Busy, () => Quits++, FakeSite.Base, Lines.Add, () => Now);
            Updater.Prompt += Prompts.Add;
        }

        public void Dispose() => S.Dispose();
    }

    [Fact]
    public async Task ANewerBuildIsDownloadedVerifiedStagedAndPrompted()
    {
        using var r = new Rig();
        r.Prefs.Channel = UpdateChannel.Beta;
        r.Site.Publish(r.Key, "beta", "0.2.0", 900, Zips.App("900"));
        await r.Updater.CheckAsync(manual: true);
        Assert.Equal((UpdatePhase.Ready, "0.2.0", 900L), (r.Updater.Status.Phase, r.Updater.Status.Version, r.Updater.Status.Build));
        var p = Assert.Single(r.Prompts);
        Assert.Equal("exe 900", File.ReadAllText(Path.Combine(p.Path, "MumbleNeo.exe")));
        Assert.Equal("Notes for 0.2.0.", p.Notes);
        Assert.Equal(r.Now, r.Updater.LastCheck);
        // The download itself is gone once staged.
        Assert.Empty(Directory.GetFiles(r.Installer.DownloadDirectory));

        Assert.Equal(RestartResult.Applying, r.Updater.RestartNow());
        Assert.Equal(["stage 900", "apply 900"], r.Installer.Log);
        Assert.Equal(1, r.Quits);
        Assert.Equal(UpdatePhase.Applying, r.Updater.Status.Phase);
    }

    [Fact]
    public async Task ReplayedSignedManifestIsRejectedAfterRelaunchForItsOwnChannel()
    {
        var store = new MemoryUpdatePrefsStore();
        var key = new TestKey();
        using (var previous = new Rig(store: store, key: key))
        {
            previous.Prefs.Channel = UpdateChannel.Beta;
            previous.Site.Publish(previous.Key, "beta", "0.3.0", 950, Zips.App("950"));
            await previous.Updater.CheckAsync(manual: true);
            Assert.Equal(UpdatePhase.Ready, previous.Updater.Status.Phase);
        }

        using var current = new Rig(store: store, key: key);
        current.Site.Publish(current.Key, "beta", "0.2.0", 900, Zips.App("900"));
        await current.Updater.CheckAsync(manual: true);
        Assert.Equal(UpdatePhase.Failed, current.Updater.Status.Phase);
        Assert.Contains("older than the verified Beta build 950", current.Updater.Status.Message);
        Assert.DoesNotContain(current.Site.Requests, q => q.Contains("/releases/"));

        current.Prefs.Channel = UpdateChannel.Stable;
        current.Site.Publish(current.Key, "stable", "0.2.0", 900, Zips.App("900"));
        await current.Updater.CheckAsync(manual: true);
        Assert.Equal(UpdatePhase.Ready, current.Updater.Status.Phase);
    }

    [Fact]
    public async Task TheSameOrAnOlderBuildIsUpToDate()
    {
        using var r = new Rig(build: 900);
        r.Site.Publish(r.Key, "stable", "0.2.0", 900, Zips.App("900"));
        await r.Updater.CheckAsync(manual: true);
        Assert.Equal(UpdatePhase.UpToDate, r.Updater.Status.Phase);
        Assert.Empty(r.Prompts);
        Assert.Empty(r.Installer.Log);
        Assert.DoesNotContain(r.Site.Requests, q => q.Contains("/releases/"));
    }

    [Fact]
    public async Task StableWithNothingOnItSaysSoQuietly()
    {
        using var r = new Rig();
        r.Site.Status("/mumble-neo/stable/manifest.json", HttpStatusCode.NotFound);
        await r.Updater.CheckAsync(manual: false);
        Assert.Equal(UpdatePhase.NotPublished, r.Updater.Status.Phase);
        Assert.Contains("No releases at", r.Updater.Status.Message); // the override's wording
        Assert.Empty(r.Prompts);
        Assert.NotNull(r.Updater.LastCheck);
    }

    [Fact]
    public async Task AScheduledUpdateIsHeldDuringASessionAndShownWhenItEnds()
    {
        using var r = new Rig { Busy = true };
        r.Site.Publish(r.Key, "stable", "0.2.0", 900, Zips.App("900"));
        await r.Updater.TickAsync();
        Assert.Equal(UpdatePhase.Ready, r.Updater.Status.Phase);
        Assert.Empty(r.Prompts);
        Assert.True(r.Updater.Held);
        r.Updater.SessionChanged(); // still busy
        Assert.Empty(r.Prompts);
        r.Busy = false;
        r.Updater.SessionChanged();
        Assert.Single(r.Prompts);
        Assert.False(r.Updater.Held);
        r.Updater.SessionChanged();
        Assert.Single(r.Prompts);
    }

    [Fact]
    public async Task AManualCheckPromptsEvenDuringASession()
    {
        using var r = new Rig { Busy = true };
        r.Site.Publish(r.Key, "stable", "0.2.0", 900, Zips.App("900"));
        await r.Updater.CheckAsync(manual: true);
        Assert.Single(r.Prompts);
    }

    [Fact]
    public async Task RestartDuringASessionAsksAndCanWaitForTheDisconnect()
    {
        using var r = new Rig();
        r.Site.Publish(r.Key, "stable", "0.2.0", 900, Zips.App("900"));
        await r.Updater.CheckAsync(manual: true);
        r.Busy = true;
        Assert.Equal(RestartResult.NeedsConfirmation, r.Updater.RestartNow());
        Assert.Equal(0, r.Quits);
        r.Updater.RestartWhenIdle();
        Assert.True(r.Updater.RestartPending);
        Assert.Equal(0, r.Quits);
        r.Busy = false;
        r.Updater.SessionChanged();
        Assert.Equal(1, r.Quits);
        Assert.Contains("apply 900", r.Installer.Log);
    }

    [Fact]
    public async Task RestartNowConfirmedCutsTheSession()
    {
        using var r = new Rig();
        r.Site.Publish(r.Key, "stable", "0.2.0", 900, Zips.App("900"));
        await r.Updater.CheckAsync(manual: true);
        r.Busy = true;
        Assert.Equal(RestartResult.Applying, r.Updater.RestartNow(confirmed: true));
        Assert.Equal(1, r.Quits);
    }

    [Fact]
    public async Task AFailedApplyKeepsTheAppRunning()
    {
        using var r = new Rig();
        r.Site.Publish(r.Key, "stable", "0.2.0", 900, Zips.App("900"));
        await r.Updater.CheckAsync(manual: true);
        r.Installer.FailApply = true;
        Assert.Equal(RestartResult.Failed, r.Updater.RestartNow());
        Assert.Equal(0, r.Quits);
        Assert.Equal(UpdatePhase.Failed, r.Updater.Status.Phase);
        Assert.Equal("no helper", r.Updater.Status.Message);
    }

    [Fact]
    public async Task LaterForgetsTheHeldPromptAndAPendingRestart()
    {
        using var r = new Rig { Busy = true };
        r.Site.Publish(r.Key, "stable", "0.2.0", 900, Zips.App("900"));
        await r.Updater.TickAsync();
        r.Updater.RestartWhenIdle();
        r.Updater.Later();
        r.Busy = false;
        r.Updater.SessionChanged();
        Assert.Empty(r.Prompts);
        Assert.Equal(0, r.Quits);
        Assert.Equal(RestartResult.Applying, r.Updater.RestartNow()); // still staged: the menu brings it back
    }

    [Fact]
    public async Task ATamperedZipIsRefusedAndNothingIsStaged()
    {
        using var r = new Rig();
        var good = Zips.App("900");
        r.Site.Publish(r.Key, "stable", "0.2.0", 900, good);
        var bad = (byte[])good.Clone();
        bad[10] ^= 0x55;
        r.Site.Put("/mumble-neo/releases/0.2.0/MumbleNeo-0.2.0-win-arm64.zip", bad);
        await r.Updater.CheckAsync(manual: true);
        Assert.Equal(UpdatePhase.Failed, r.Updater.Status.Phase);
        Assert.Contains("SHA-256", r.Updater.Status.Message);
        Assert.Empty(r.Prompts);
        Assert.Empty(r.Installer.Log);
        Assert.Equal(RestartResult.NothingReady, r.Updater.RestartNow());
        Assert.Empty(Directory.GetFiles(r.Installer.DownloadDirectory));
    }

    [Fact]
    public async Task ACopyThatCannotInstallSaysWhyWithoutDownloading()
    {
        using var r = new Rig(cannot: "Mumble Neo cannot update itself here: C:\\Program Files is not writable.");
        r.Site.Publish(r.Key, "stable", "0.2.0", 900, Zips.App("900"));
        await r.Updater.CheckAsync(manual: true);
        Assert.Equal((UpdatePhase.CannotInstall, "0.2.0"), (r.Updater.Status.Phase, r.Updater.Status.Version));
        Assert.Contains("not writable", r.Updater.Status.Message);
        Assert.DoesNotContain(r.Site.Requests, q => q.Contains("/releases/"));
    }

    [Fact]
    public async Task AReleaseWithNothingForThisArchIsNoUpdate()
    {
        using var r = new Rig();
        r.Site.Publish(r.Key, "stable", "0.2.0", 900, Zips.App("900"), arch: "x86_64");
        await r.Updater.CheckAsync(manual: true);
        Assert.Equal(UpdatePhase.UpToDate, r.Updater.Status.Phase);
        Assert.Contains("no download for windows arm64", r.Updater.Status.Message);
    }

    [Fact]
    public async Task SwitchingChannelDiscardsWhatTheOtherOneStaged()
    {
        using var r = new Rig();
        r.Prefs.Channel = UpdateChannel.Beta;
        r.Site.Publish(r.Key, "beta", "0.2.0", 900, Zips.App("900"));
        r.Site.Status("/mumble-neo/stable/manifest.json", HttpStatusCode.NotFound);
        await r.Updater.CheckAsync(manual: true);
        var staged = r.Updater.Staged!;
        r.Updater.Channel = UpdateChannel.Stable;
        Assert.Null(r.Updater.Staged);
        Assert.False(Directory.Exists(staged.Path));
        Assert.Equal(UpdatePhase.Idle, r.Updater.Status.Phase);
        Assert.Equal(UpdateChannel.Stable, r.Prefs.Channel);
        await r.Updater.CheckAsync(manual: true);
        Assert.Equal(UpdatePhase.NotPublished, r.Updater.Status.Phase);
    }

    [Fact]
    public async Task ANewerReleaseReplacesAnOlderStagedOne()
    {
        using var r = new Rig();
        r.Site.Publish(r.Key, "stable", "0.2.0", 900, Zips.App("900"));
        await r.Updater.CheckAsync(manual: true);
        var first = r.Updater.Staged!;
        await r.Updater.CheckAsync(manual: false); // same build: nothing downloaded again
        Assert.Equal(["stage 900"], r.Installer.Log);
        r.Site.Publish(r.Key, "stable", "0.3.0", 950, Zips.App("950"));
        await r.Updater.CheckAsync(manual: false);
        Assert.Equal(["stage 900", "stage 950", "discard 900"], r.Installer.Log);
        Assert.False(Directory.Exists(first.Path));
        Assert.Equal(950, r.Updater.Staged!.Build);
    }

    [Fact]
    public async Task TheDailyScheduleAndTheSwitch()
    {
        using var r = new Rig();
        r.Site.Publish(r.Key, "stable", "0.1.0", 848, Zips.App("848"));
        await r.Updater.TickAsync();
        Assert.Equal(UpdatePhase.UpToDate, r.Updater.Status.Phase);
        var requests = r.Site.Requests.Count;
        r.Now = r.Now.AddHours(5);
        await r.Updater.TickAsync();
        Assert.Equal(requests, r.Site.Requests.Count);
        r.Now = r.Now.AddHours(20);
        await r.Updater.TickAsync();
        Assert.True(r.Site.Requests.Count > requests);
        r.Updater.AutomaticChecks = false;
        r.Now = r.Now.AddDays(3);
        var before = r.Site.Requests.Count;
        await r.Updater.TickAsync();
        Assert.Equal(before, r.Site.Requests.Count);

        using var off = new Rig(on: false);
        await off.Updater.CheckAsync(manual: true);
        await off.Updater.TickAsync();
        Assert.Empty(off.Site.Requests);
    }

    [Fact]
    public async Task BusyHoldsFromTheFirstChangeOfACheckToItsLast()
    {
        // A shell that waits for "not busy" to report a manual check's result must not see it early.
        using var r = new Rig();
        r.Site.Publish(r.Key, "stable", "0.1.0", 848, Zips.App("848"));
        var seen = new List<(UpdatePhase, bool)>();
        r.Updater.Changed += () => seen.Add((r.Updater.Status.Phase, r.Updater.Busy));
        await r.Updater.CheckAsync(manual: true);
        Assert.Equal((UpdatePhase.Checking, true), seen[0]);
        Assert.Equal((UpdatePhase.UpToDate, false), seen[^1]);
        Assert.All(seen.Where(x => x.Item1 == UpdatePhase.UpToDate).SkipLast(1), x => Assert.True(x.Item2));
    }

    [Fact]
    public async Task ACheckWhileOneRunsJoinsIt()
    {
        using var r = new Rig();
        r.Site.Publish(r.Key, "stable", "0.2.0", 900, Zips.App("900"));
        var a = r.Updater.CheckAsync(manual: false);
        var b = r.Updater.CheckAsync(manual: true);
        await Task.WhenAll(a, b);
        Assert.Single(r.Site.Requests, q => q == "/mumble-neo/stable/manifest.json");
        Assert.Single(r.Prompts);
    }
}
