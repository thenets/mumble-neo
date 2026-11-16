// A port of macos/Tests/NeoKitTests/BlobCacheTests.swift.

using Google.Protobuf;
using Neo.Core;

namespace Neo.Core.Tests;

public sealed class BlobCacheTests : IDisposable
{
    private readonly List<string> _dirs = [];

    private static (ByteString Hash, byte[] Data) Blob(int n, byte seed)
    {
        var d = Enumerable.Range(0, n).Select(i => unchecked((byte)(i * 31 + seed))).ToArray();
        return (BlobHash.Sha256(d), d);
    }

    /// <summary>A fresh directory under the temporary folder; Dispose removes only what the tests made.</summary>
    private string TempDir()
    {
        var u = Path.Combine(Path.GetTempPath(), "neo-blobcache-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(u);
        _dirs.Add(u);
        return u;
    }

    private static HashSet<string> Names(string dir) =>
        Directory.EnumerateFileSystemEntries(dir).Select(p => Path.GetFileName(p)!).ToHashSet();

    public void Dispose()
    {
        // Only files and directories these tests created, one level deep, never through a link.
        foreach (var dir in _dirs)
        {
            if (!Directory.Exists(dir)) continue;
            foreach (var e in new DirectoryInfo(dir).EnumerateFileSystemInfos())
            {
                if (e.LinkTarget is not null || e is FileInfo) e.Delete();
                else if (e is DirectoryInfo d)
                {
                    foreach (var f in d.EnumerateFiles()) f.Delete();
                    d.Delete();
                }
            }
            Directory.Delete(dir);
        }
    }

    [Fact]
    public void CheckedPathsAreCacheNamesDirectlyInside()
    {
        var dir = Path.GetFullPath(Path.Combine(Path.GetTempPath(), "cache"));
        var good = string.Concat(Enumerable.Repeat("ab", 32));
        Assert.Equal(Path.Combine(dir, good), CachePath.Checked(dir, good));
        Assert.Null(CachePath.Checked(dir, good.ToUpperInvariant()));
        Assert.Null(CachePath.Checked(dir, good[..^1]));
        Assert.Null(CachePath.Checked(dir, good + "0"));
        Assert.Null(CachePath.Checked(dir, "../" + good[3..]));
        Assert.Null(CachePath.Checked(dir, ".."));
        Assert.Null(CachePath.Checked(dir, ""));
        Assert.Null(CachePath.Checked(dir, new string('a', 31) + "/" + new string('a', 32)));
        Assert.Null(CachePath.Checked(dir, new string('g', 64)));
    }

    [Fact]
    public void RoundTripsAndPersists()
    {
        var dir = TempDir();
        var c = new DiskBlobCache(dir, 1 << 20);
        var (h, d) = Blob(1000, 1);
        Assert.Null(c.Get(h));
        c.Put(h, d);
        Assert.Equal(d, c.Get(h));
        Assert.Contains(BlobHash.Hex(h), Names(c.Directory));
        // A new instance finds it on disk.
        var again = new DiskBlobCache(dir, 1 << 20);
        Assert.Equal(d, again.Get(h));
        Assert.Equal(1000, again.Size);
    }

    [Fact]
    public void RefusesBytesThatAreNotTheirHashAndDropsDamagedFiles()
    {
        var c = new DiskBlobCache(TempDir());
        var (h, d) = Blob(500, 2);
        c.Put(h, d.Reverse().ToArray());
        Assert.Null(c.Get(h));
        Assert.DoesNotContain(BlobHash.Hex(h), Names(c.Directory));
        c.Put(h, d);
        File.WriteAllText(Path.Combine(c.Directory, BlobHash.Hex(h)), "garbage");
        Assert.Null(c.Get(h));
        Assert.DoesNotContain(BlobHash.Hex(h), Names(c.Directory));
    }

    [Fact]
    public void EvictsTheLeastRecentlyUsed()
    {
        var c = new DiskBlobCache(TempDir(), 3000);
        var a = Blob(1200, 1);
        var b = Blob(1200, 2);
        var x = Blob(1200, 3);
        c.Put(a.Hash, a.Data);
        Thread.Sleep(10);
        c.Put(b.Hash, b.Data);
        Thread.Sleep(10);
        Assert.Equal(a.Data, c.Get(a.Hash)); // a is now the most recent
        Thread.Sleep(10);
        c.Put(x.Hash, x.Data);
        Assert.True(c.Size <= 3000);
        Assert.Null(c.Get(b.Hash));
        Assert.Equal(a.Data, c.Get(a.Hash));
        Assert.Equal(x.Data, c.Get(x.Hash));
        Assert.DoesNotContain(BlobHash.Hex(b.Hash), Names(c.Directory));
    }

    [Fact]
    public void EvictionNeverTouchesWhatItDidNotName()
    {
        var dir = TempDir();
        // Foreign things in the cache directory: a file, a directory with a
        // cache-like name, and a symlink with a cache name to a file outside.
        var outside = Path.Combine(TempDir(), "keep.bin");
        File.WriteAllBytes(outside, Enumerable.Repeat((byte)7, 5000).ToArray());
        File.WriteAllBytes(Path.Combine(dir, "notes.txt"), Enumerable.Repeat((byte)1, 5000).ToArray());
        var dirName = new string('c', 64);
        Directory.CreateDirectory(Path.Combine(dir, dirName));
        File.WriteAllBytes(Path.Combine(dir, dirName, "inner"), new byte[10]);
        var linkName = new string('d', 64);
        File.CreateSymbolicLink(Path.Combine(dir, linkName), outside);

        var c = new DiskBlobCache(dir, 2000);
        Assert.Equal(0, c.Size);
        for (var i = 0; i < 6; i++)
        {
            var (h, d) = Blob(900, (byte)(10 + i));
            c.Put(h, d);
        }
        c.Evict();
        Assert.True(c.Size <= 2000);
        var left = Names(c.Directory);
        Assert.Contains("notes.txt", left);
        Assert.Contains(dirName, left);
        Assert.Contains(linkName, left);
        Assert.True(File.Exists(Path.Combine(dir, dirName, "inner")));
        Assert.Equal(Enumerable.Repeat((byte)7, 5000).ToArray(), File.ReadAllBytes(outside));
        // Reading through the symlink's name is a miss, never the outside file.
        Assert.Null(c.Get(ByteString.CopyFrom(Enumerable.Repeat((byte)0xdd, 32).ToArray())));
    }

    [Fact]
    public void MemoryCacheIsAnLRUToo()
    {
        var c = new MemoryBlobCache(2500);
        var a = Blob(1000, 1);
        var b = Blob(1000, 2);
        var x = Blob(1000, 3);
        c.Put(a.Hash, a.Data);
        c.Put(b.Hash, b.Data);
        c.Get(a.Hash);
        c.Put(x.Hash, x.Data);
        Assert.Null(c.Get(b.Hash));
        Assert.Equal(a.Data, c.Get(a.Hash));
        Assert.Equal(x.Data, c.Get(x.Hash));
        c.Put(a.Hash, b.Data); // not its hash
        Assert.Equal(a.Data, c.Get(a.Hash));
    }
}
