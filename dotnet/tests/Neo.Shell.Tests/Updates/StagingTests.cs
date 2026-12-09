// Unpacking a verified zip beside the app: path traversal and links refused,
// one top-level folder flattened, the exe required, the marker that makes a
// directory the updater's to delete.

using Neo.Update;

namespace Neo.Shell.Tests.Updates;

public class StagingTests
{
    private static string WriteZip(Scratch s, byte[] zip)
    {
        var p = s.Sub("u.zip");
        File.WriteAllBytes(p, zip);
        return p;
    }

    [Fact]
    public void AnAppZipUnpacksWithTheMarker()
    {
        using var s = new Scratch();
        var staging = s.Sub("MumbleNeo.update-9");
        ZipStaging.Extract(WriteZip(s, Zips.App("9")), staging, "MumbleNeo.exe");
        Assert.Equal("exe 9", File.ReadAllText(Path.Combine(staging, "MumbleNeo.exe")));
        Assert.True(File.Exists(Path.Combine(staging, "Assets", "tray-idle.png")));
        Assert.True(File.Exists(Path.Combine(staging, AppDirectory.Marker)));
    }

    [Fact]
    public void BackslashNamesFromCompressArchiveAreFolders()
    {
        using var s = new Scratch();
        var staging = s.Sub("st");
        ZipStaging.Extract(WriteZip(s, Zips.Make(("MumbleNeo.exe", "x"), ("Assets\\tray-idle.png", "png"))), staging, "MumbleNeo.exe");
        Assert.True(File.Exists(Path.Combine(staging, "Assets", "tray-idle.png")));
    }

    [Fact]
    public void OneTopLevelFolderIsFlattened()
    {
        using var s = new Scratch();
        var staging = s.Sub("st");
        ZipStaging.Extract(WriteZip(s, Zips.Make(("MumbleNeo-1.0/", ""), ("MumbleNeo-1.0/MumbleNeo.exe", "x"), ("MumbleNeo-1.0/a/b.txt", "b"))),
            staging, "MumbleNeo.exe");
        Assert.True(File.Exists(Path.Combine(staging, "MumbleNeo.exe")));
        Assert.True(File.Exists(Path.Combine(staging, "a", "b.txt")));
    }

    [Theory]
    [InlineData("../evil.txt")]
    [InlineData("..\\evil.txt")]
    [InlineData("a/../../evil.txt")]
    [InlineData("/etc/evil.txt")]
    [InlineData("\\evil.txt")]
    [InlineData("C:\\evil.txt")]
    [InlineData("C:evil.txt")]
    [InlineData("MumbleNeo.exe:stream")]
    [InlineData("a/./b.txt")]
    [InlineData("trailing./x")]
    public void AnEntryThatLeavesTheFolderIsRefusedAndNothingIsLeft(string name)
    {
        using var s = new Scratch();
        var staging = s.Sub("inner", "st");
        var e = Assert.Throws<UpdateException>(() =>
            ZipStaging.Extract(WriteZip(s, Zips.Make(("MumbleNeo.exe", "x"), (name, "evil"))), staging, "MumbleNeo.exe"));
        Assert.Equal(UpdateError.BadPackage, e.Kind);
        Assert.False(Directory.Exists(staging));
        Assert.False(File.Exists(s.Sub("evil.txt")));
        Assert.False(File.Exists(s.Sub("inner", "evil.txt")));
    }

    [Fact]
    public void ASymlinkEntryIsRefused()
    {
        using var s = new Scratch();
        var zipPath = s.Sub("link.zip");
        using (var zip = System.IO.Compression.ZipFile.Open(zipPath, System.IO.Compression.ZipArchiveMode.Create))
        {
            using (var w = new StreamWriter(zip.CreateEntry("MumbleNeo.exe").Open())) w.Write("x");
            var link = zip.CreateEntry("evil");
            link.ExternalAttributes = unchecked((int)(0xA1FFu << 16)); // S_IFLNK | 0777
            using (var w = new StreamWriter(link.Open())) w.Write("/etc/passwd");
        }
        Assert.Throws<UpdateException>(() => ZipStaging.Extract(zipPath, s.Sub("st"), "MumbleNeo.exe"));
        Assert.False(Directory.Exists(s.Sub("st")));
    }

    [Fact]
    public void TheExeMustBeThere()
    {
        using var s = new Scratch();
        var e = Assert.Throws<UpdateException>(() => ZipStaging.Extract(WriteZip(s, Zips.Make(("other.exe", "x"))), s.Sub("st"), "MumbleNeo.exe"));
        Assert.Contains("MumbleNeo.exe", e.Message);
        Assert.False(Directory.Exists(s.Sub("st")));
    }

    [Fact]
    public void NotAZipIsABadPackage()
    {
        using var s = new Scratch();
        var e = Assert.Throws<UpdateException>(() => ZipStaging.Extract(WriteZip(s, [1, 2, 3, 4]), s.Sub("st"), "MumbleNeo.exe"));
        Assert.Equal(UpdateError.BadPackage, e.Kind);
    }

    [Fact]
    public void AStagingFolderNotMadeByTheUpdaterIsNeverDeleted()
    {
        using var s = new Scratch();
        var staging = s.Sub("st");
        Directory.CreateDirectory(staging);
        File.WriteAllText(Path.Combine(staging, "mine.txt"), "user data");
        Assert.Throws<UpdateException>(() => ZipStaging.Extract(WriteZip(s, Zips.App("1")), staging, "MumbleNeo.exe"));
        Assert.True(File.Exists(Path.Combine(staging, "mine.txt")));
    }

    [Fact]
    public void AnOldStagingFolderOfTheUpdaterIsReplaced()
    {
        using var s = new Scratch();
        var staging = s.Sub("st");
        ZipStaging.Extract(WriteZip(s, Zips.App("1")), staging, "MumbleNeo.exe");
        ZipStaging.Extract(WriteZip(s, Zips.App("2")), staging, "MumbleNeo.exe");
        Assert.Equal("exe 2", File.ReadAllText(Path.Combine(staging, "MumbleNeo.exe")));
    }

    [Fact]
    public void TheLayoutBesideTheApp()
    {
        using var s = new Scratch();
        var app = AppDirectory.Of(s.Sub("Apps", "Mumble Neo") + Path.DirectorySeparatorChar);
        Assert.Equal(s.Sub("Apps", "Mumble Neo"), app.Path);
        Assert.Equal(s.Sub("Apps", "Mumble Neo.update-900"), app.Staging(900));
        Assert.Equal(s.Sub("Apps", "Mumble Neo.old-848"), app.Backup(848));
    }

    [Fact]
    public void WritableFoldersAreWritable()
    {
        using var s = new Scratch();
        Directory.CreateDirectory(s.Sub("app"));
        Assert.Null(AppDirectory.Of(s.Sub("app")).Unwritable());
        Assert.DoesNotContain(Directory.GetFileSystemEntries(s.Path), p => p.Contains("probe"));
    }

    [Fact]
    public void AReadOnlyParentIsNotWritable()
    {
        if (OperatingSystem.IsWindows()) return; // ACLs, not modes, there: checked in the VM
        using var s = new Scratch();
        var parent = s.Sub("ro");
        Directory.CreateDirectory(Path.Combine(parent, "app"));
        File.SetUnixFileMode(parent, UnixFileMode.UserRead | UnixFileMode.UserExecute);
        try
        {
            var why = AppDirectory.Of(Path.Combine(parent, "app")).Unwritable();
            Assert.NotNull(why);
            Assert.Contains("not writable", why);
        }
        finally
        {
            File.SetUnixFileMode(parent, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
    }

    [Fact]
    public void LeftoversAreRemovedOnlyWhenMarked()
    {
        using var s = new Scratch();
        var app = AppDirectory.Of(s.Sub("MumbleNeo"));
        Directory.CreateDirectory(app.Path);
        foreach (var d in new[] { app.Staging(5), app.Backup(4), app.Staging(6) })
        {
            Directory.CreateDirectory(d);
            File.WriteAllText(Path.Combine(d, AppDirectory.Marker), "");
        }
        var unmarked = app.Backup(3);
        Directory.CreateDirectory(unmarked);
        var other = s.Sub("MumbleNeo.notes");
        Directory.CreateDirectory(other);
        var removed = app.CleanLeftovers(keepStagingBuild: 6);
        Assert.Equal([app.Backup(4), app.Staging(5)], removed.Order());
        Assert.True(Directory.Exists(app.Staging(6)));
        Assert.True(Directory.Exists(unmarked));
        Assert.True(Directory.Exists(other));
        Assert.True(Directory.Exists(app.Path));
    }

    [Fact]
    public void TheBackupOfTheUpdateThatStartedThisLaunchIsKept()
    {
        // The helper waits for the new build to say it is up before it removes "<app>.old-<build>" itself.
        using var s = new Scratch();
        var app = AppDirectory.Of(s.Sub("MumbleNeo"));
        Directory.CreateDirectory(app.Path);
        foreach (var d in new[] { app.Backup(2), app.Backup(1) })
        {
            Directory.CreateDirectory(d);
            File.WriteAllText(Path.Combine(d, AppDirectory.Marker), "");
        }
        Assert.Equal([app.Backup(1)], app.CleanLeftovers(keepBackupBuild: 2));
        Assert.True(Directory.Exists(app.Backup(2)));
    }
}
