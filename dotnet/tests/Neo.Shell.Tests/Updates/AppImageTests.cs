// The AppImage pieces of Neo.Update (the Linux app's installer builds on
// them): the hidden sibling names, the writability probe before any
// download, staging (an AppImage only, executable, never over a file the
// updater did not make), the clean-up of leftovers (only regular files with
// the AppImage magic), the environment a relaunch must not inherit from the
// running AppImage's mount, and the whole flow through the Updater with an
// AppImage artifact from a signed manifest.

using Neo.Update;

namespace Neo.Shell.Tests.Updates;

public class AppImageTests
{
    /// <summary>Bytes that pass for a type 2 AppImage: ELF magic, then "AI" 0x02 at offset 8.</summary>
    internal static byte[] FakeAppImage(string marker)
    {
        var head = new byte[] { 0x7f, (byte)'E', (byte)'L', (byte)'F', 2, 1, 1, 0, (byte)'A', (byte)'I', 2, 0, 0, 0, 0, 0 };
        return [.. head, .. System.Text.Encoding.ASCII.GetBytes($"appimage {marker}\n")];
    }

    private static AppImageFile Place(Scratch s, string name = "MumbleNeo-0.1.0-aarch64.AppImage", string marker = "old")
    {
        Directory.CreateDirectory(s.Sub("Applications"));
        var path = s.Sub("Applications", name);
        File.WriteAllBytes(path, FakeAppImage(marker));
        return AppImageFile.Of(path);
    }

    private static VerifiedFile Download(Scratch s, byte[] bytes, long build = 900)
    {
        Directory.CreateDirectory(s.Sub("downloads"));
        var p = s.Sub("downloads", "MumbleNeo-0.2.0-aarch64.AppImage");
        File.WriteAllBytes(p, bytes);
        var m = new ReleaseManifest { Version = "0.2.0", Build = build, Notes = "n" };
        return new VerifiedFile(p, m, new ReleaseArtifact { Platform = "linux", Arch = "arm64", Kind = "appimage" });
    }

    [Fact]
    public void SiblingsAreHiddenAndInTheSameFolder()
    {
        using var s = new Scratch();
        var a = Place(s);
        Assert.Equal(s.Sub("Applications"), a.Directory);
        Assert.Equal(s.Sub("Applications", ".MumbleNeo-0.1.0-aarch64.AppImage.update-900"), a.Staging(900));
        Assert.Equal(s.Sub("Applications", ".MumbleNeo-0.1.0-aarch64.AppImage.old-900"), a.Backup(900));
        Assert.Equal(("update", 900L), a.Leftover(".MumbleNeo-0.1.0-aarch64.AppImage.update-900"));
        Assert.Equal(("old", 12L), a.Leftover(".MumbleNeo-0.1.0-aarch64.AppImage.old-12"));
        Assert.Null(a.Leftover(".MumbleNeo-0.1.0-aarch64.AppImage.old-12.part"));
        Assert.Null(a.Leftover(".MumbleNeo-0.1.0-aarch64.AppImage.old--1"));
        Assert.Null(a.Leftover(".Other.AppImage.old-12"));
        Assert.Null(a.Leftover("MumbleNeo-0.1.0-aarch64.AppImage.old-12"));
    }

    [Fact]
    public void ALinkIsFollowedToTheRealFile()
    {
        if (OperatingSystem.IsWindows()) return;
        using var s = new Scratch();
        var real = Place(s);
        var link = s.Sub("MumbleNeo.AppImage");
        File.CreateSymbolicLink(link, real.Path);
        var a = AppImageFile.Of(link);
        Assert.Equal(real.Path, a.Path);
        Assert.Equal(real.Directory, a.Directory);
    }

    [Fact]
    public void TheMagicTellsAnAppImage()
    {
        using var s = new Scratch();
        var a = Place(s);
        Assert.True(AppImageFile.IsAppImage(a.Path));
        File.WriteAllText(s.Sub("script"), "#!/bin/sh\necho hi\n");
        Assert.False(AppImageFile.IsAppImage(s.Sub("script")));
        // A plain ELF (an AppImage's magic zeroed, as container.sh does to the tools) is not one.
        var elf = FakeAppImage("x");
        elf[8] = elf[9] = elf[10] = 0;
        File.WriteAllBytes(s.Sub("elf"), elf);
        Assert.False(AppImageFile.IsAppImage(s.Sub("elf")));
        Assert.False(AppImageFile.IsAppImage(s.Sub("missing")));
        File.WriteAllBytes(s.Sub("short"), [0x7f, (byte)'E']);
        Assert.False(AppImageFile.IsAppImage(s.Sub("short")));
    }

    [Fact]
    public void AWritableFolderCanBeUpdatedAndAReadOnlyOneSaysSo()
    {
        if (OperatingSystem.IsWindows()) return;
        using var s = new Scratch();
        var a = Place(s);
        Assert.Null(a.Unwritable());
        var dir = new DirectoryInfo(a.Directory);
        dir.UnixFileMode = UnixFileMode.UserRead | UnixFileMode.UserExecute;
        try
        {
            if (Environment.UserName == "root") return; // root writes anywhere
            var why = a.Unwritable();
            Assert.NotNull(why);
            Assert.Contains("not writable", why);
            Assert.Contains(a.Directory, why);
            Assert.Empty(Directory.GetFiles(a.Directory, ".mumble-neo-probe-*"));
        }
        finally
        {
            dir.UnixFileMode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
        }
    }

    [Fact]
    public void AnAppImageThatIsGoneCannotBeUpdated()
    {
        using var s = new Scratch();
        var a = Place(s);
        File.Delete(a.Path);
        Assert.Contains("not at", a.Unwritable());
    }

    [Fact]
    public void StagingCopiesTheDownloadBesideTheAppImageExecutable()
    {
        using var s = new Scratch();
        var a = Place(s);
        var staged = a.Stage(Download(s, FakeAppImage("new")));
        Assert.Equal(a.Staging(900), staged.Path);
        Assert.Equal((900L, "0.2.0", "n"), (staged.Build, staged.Version, staged.Notes));
        Assert.Equal(FakeAppImage("new"), File.ReadAllBytes(staged.Path));
        Assert.False(File.Exists(staged.Path + ".part"));
        if (!OperatingSystem.IsWindows()) Assert.True(File.GetUnixFileMode(staged.Path).HasFlag(UnixFileMode.UserExecute | UnixFileMode.OtherExecute));
        // The running AppImage is untouched until the helper swaps it.
        Assert.Equal(FakeAppImage("old"), File.ReadAllBytes(a.Path));
    }

    [Fact]
    public void StagingAgainReplacesAnEarlierStagedCopy()
    {
        using var s = new Scratch();
        var a = Place(s);
        File.WriteAllBytes(a.Staging(900), FakeAppImage("earlier"));
        var staged = a.Stage(Download(s, FakeAppImage("new")));
        Assert.Equal(FakeAppImage("new"), File.ReadAllBytes(staged.Path));
    }

    [Fact]
    public void ADownloadThatIsNotAnAppImageIsRefused()
    {
        using var s = new Scratch();
        var a = Place(s);
        var e = Assert.Throws<UpdateException>(() => a.Stage(Download(s, "#!/bin/sh\necho not an AppImage\n"u8.ToArray())));
        Assert.Equal(UpdateError.BadPackage, e.Kind);
        Assert.False(File.Exists(a.Staging(900)));
    }

    [Fact]
    public void AFileInTheWayThatTheUpdaterDidNotMakeIsKept()
    {
        using var s = new Scratch();
        var a = Place(s);
        File.WriteAllText(a.Staging(900), "the user's notes");
        var e = Assert.Throws<UpdateException>(() => a.Stage(Download(s, FakeAppImage("new"))));
        Assert.Equal(UpdateError.CannotInstall, e.Kind);
        Assert.Equal("the user's notes", File.ReadAllText(a.Staging(900)));
    }

    [Fact]
    public void LeftoversGoExceptTheOnesStillWanted()
    {
        using var s = new Scratch();
        var a = Place(s);
        foreach (var p in new[] { a.Staging(900), a.Staging(901), a.Backup(848), a.Backup(900) }) File.WriteAllBytes(p, FakeAppImage("x"));
        // Not the updater's: a file of the right name that is no AppImage, another app's sibling, a link.
        File.WriteAllText(a.Backup(10), "not an AppImage");
        var other = s.Sub("Applications", ".Other.AppImage.old-5");
        File.WriteAllBytes(other, FakeAppImage("other"));
        if (!OperatingSystem.IsWindows()) File.CreateSymbolicLink(a.Backup(11), a.Path);

        var removed = a.CleanLeftovers(keepStagingBuild: 901, keepBackupBuild: 900);
        Assert.Equal(new[] { a.Backup(848), a.Staging(900) }.Order(), removed.Order());
        Assert.True(File.Exists(a.Staging(901)));
        Assert.True(File.Exists(a.Backup(900)));
        Assert.True(File.Exists(a.Backup(10)));
        Assert.True(File.Exists(other));
        Assert.True(File.Exists(a.Path));
        if (!OperatingSystem.IsWindows()) Assert.NotNull(new FileInfo(a.Backup(11)).LinkTarget);
    }

    [Fact]
    public void ARelaunchDropsTheMountButKeepsTheUsersEntries()
    {
        var env = new Dictionary<string, string>
        {
            ["APPIMAGE"] = "/home/u/Apps/MumbleNeo.AppImage",
            ["APPDIR"] = "/tmp/.mount_MumbleabCdEf",
            ["ARGV0"] = "./MumbleNeo.AppImage",
            ["OWD"] = "/home/u",
            ["LD_LIBRARY_PATH"] = "/tmp/.mount_MumbleabCdEf/usr/lib:/opt/mine/lib",
            ["XDG_DATA_DIRS"] = "/tmp/.mount_MumbleabCdEf/usr/share:/usr/local/share:/usr/share",
            ["GDK_PIXBUF_MODULE_FILE"] = "/tmp/.mount_MumbleabCdEf/usr/lib/gdk-pixbuf-2.0/loaders.cache",
            ["GTK_PATH"] = "/tmp/.mount_MumbleabCdEf/usr/lib/gtk-4.0",
            // A sibling mount whose name starts the same is not inside it.
            ["OTHER"] = "/tmp/.mount_MumbleabCdEfX/thing",
            ["HOME"] = "/home/u",
            ["WAYLAND_DISPLAY"] = "wayland-0",
            ["NEO_UPDATE_FEED"] = "http://192.168.64.1:8765/mumble-neo",
        };
        var clean = AppImageEnvironment.ForRelaunch(env);
        foreach (var k in new[] { "APPIMAGE", "APPDIR", "ARGV0", "OWD", "GDK_PIXBUF_MODULE_FILE", "GTK_PATH" }) Assert.False(clean.ContainsKey(k), k);
        Assert.Equal("/opt/mine/lib", clean["LD_LIBRARY_PATH"]);
        Assert.Equal("/usr/local/share:/usr/share", clean["XDG_DATA_DIRS"]);
        Assert.Equal("/tmp/.mount_MumbleabCdEfX/thing", clean["OTHER"]);
        Assert.Equal(("/home/u", "wayland-0", "http://192.168.64.1:8765/mumble-neo"), (clean["HOME"], clean["WAYLAND_DISPLAY"], clean["NEO_UPDATE_FEED"]));
    }

    [Fact]
    public void WithoutAnAppDirOnlyTheRuntimeVariablesGo()
    {
        var clean = AppImageEnvironment.ForRelaunch(new Dictionary<string, string> { ["APPIMAGE"] = "/x", ["LD_LIBRARY_PATH"] = "/a:/b" });
        Assert.Equal(new Dictionary<string, string> { ["LD_LIBRARY_PATH"] = "/a:/b" }, clean);
    }

    /// <summary>The Linux installer's shape, over AppImageFile: the Updater's flow with an AppImage artifact.</summary>
    private sealed class AppImageInstaller(AppImageFile file, Scratch s) : IUpdateInstaller
    {
        public UpdateTarget Target { get; } = new("linux", "arm64", ["appimage"]);
        public string DownloadDirectory => s.Sub("cache", "downloads");
        public List<string> Applied { get; } = [];
        public string? CannotInstallReason() => file.Unwritable();
        public StagedUpdate Stage(VerifiedFile f) => file.Stage(f);
        public void Discard(StagedUpdate staged) => AppImageFile.DeleteOurs(staged.Path);
        public void Apply(StagedUpdate staged) => Applied.Add(staged.Path);
    }

    [Fact]
    public async Task TheUpdaterStagesAnAppImageFromASignedManifest()
    {
        using var s = new Scratch();
        var a = Place(s);
        var site = new FakeSite();
        var key = new TestKey();
        var prefs = new UpdatePrefs(new MemoryUpdatePrefsStore()) { Channel = UpdateChannel.Beta };
        var installer = new AppImageInstaller(a, s);
        var quits = 0;
        var u = new Updater(new UpdaterSwitch(true, UpdaterSwitch.Reason.None), new AppBuild("0.1.0", 848),
            new UpdateClient(site.Client(), [key.Public], TimeSpan.FromMilliseconds(5)), installer, prefs, () => false, () => quits++, FakeSite.Base);
        var prompts = new List<StagedUpdate>();
        u.Prompt += prompts.Add;
        site.Publish(key, "beta", "0.2.0", 900, FakeAppImage("new"), platform: "linux", arch: "arm64", kind: "appimage",
            fileName: "MumbleNeo-0.2.0-aarch64.AppImage");

        await u.CheckAsync(manual: false);
        Assert.Equal(UpdatePhase.Ready, u.Status.Phase);
        var p = Assert.Single(prompts);
        Assert.Equal(a.Staging(900), p.Path);
        Assert.Equal(FakeAppImage("new"), File.ReadAllBytes(p.Path));
        Assert.Empty(Directory.GetFiles(installer.DownloadDirectory));
        Assert.Equal(RestartResult.Applying, u.RestartNow());
        Assert.Equal([a.Staging(900)], installer.Applied);
        Assert.Equal(1, quits);
    }

    [Fact]
    public async Task ATamperedAppImageIsRefusedAndNothingIsStaged()
    {
        using var s = new Scratch();
        var a = Place(s);
        var site = new FakeSite();
        var key = new TestKey();
        var prefs = new UpdatePrefs(new MemoryUpdatePrefsStore()) { Channel = UpdateChannel.Beta };
        var installer = new AppImageInstaller(a, s);
        var u = new Updater(new UpdaterSwitch(true, UpdaterSwitch.Reason.None), new AppBuild("0.1.0", 848),
            new UpdateClient(site.Client(), [key.Public], TimeSpan.FromMilliseconds(5)), installer, prefs, () => false, () => { }, FakeSite.Base);
        site.Publish(key, "beta", "0.2.0", 900, FakeAppImage("new"), platform: "linux", arch: "arm64", kind: "appimage",
            fileName: "MumbleNeo-0.2.0-aarch64.AppImage");
        // One byte flipped after signing: the same size, another hash.
        var bad = FakeAppImage("new");
        bad[^2] ^= 1;
        site.Put("/mumble-neo/releases/0.2.0/MumbleNeo-0.2.0-aarch64.AppImage", bad);

        await u.CheckAsync(manual: true);
        Assert.Equal(UpdatePhase.Failed, u.Status.Phase);
        Assert.Contains("SHA-256", u.Status.Message);
        Assert.Null(u.Staged);
        Assert.False(File.Exists(a.Staging(900)));
        Assert.Empty(Directory.GetFiles(installer.DownloadDirectory));
    }

    [Fact]
    public async Task AReleaseWithoutThisArchsAppImageIsNotAnUpdate()
    {
        using var s = new Scratch();
        var a = Place(s);
        var site = new FakeSite();
        var key = new TestKey();
        var prefs = new UpdatePrefs(new MemoryUpdatePrefsStore()) { Channel = UpdateChannel.Beta };
        var u = new Updater(new UpdaterSwitch(true, UpdaterSwitch.Reason.None), new AppBuild("0.1.0", 848),
            new UpdateClient(site.Client(), [key.Public], TimeSpan.FromMilliseconds(5)), new AppImageInstaller(a, s), prefs, () => false, () => { }, FakeSite.Base);
        // Only the Flatpak of this arch: an AppImage install takes none.
        site.Publish(key, "beta", "0.2.0", 900, FakeAppImage("new"), platform: "linux", arch: "arm64", kind: "flatpak",
            fileName: "MumbleNeo-0.2.0-aarch64.flatpak");
        await u.CheckAsync(manual: true);
        Assert.Equal(UpdatePhase.UpToDate, u.Status.Phase);
        Assert.Contains("no download for linux arm64", u.Status.Message);
    }
}
