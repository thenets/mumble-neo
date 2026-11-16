// The blob cache: content-addressed bytes (avatars, long comments) kept by
// their SHA-256, so a picture fetched once is not fetched again on the next
// launch or the next reconnect. A port of
// macos/Sources/NeoKit/Blobs/BlobCache.swift.
//
//   DiskBlobCache    one file per blob (%LOCALAPPDATA%\Mumble Neo\blobs\<64 hex>
//                    in the app), least recently used evicted past a size cap
//   MemoryBlobCache  the same in memory (NEO_EPHEMERAL, test mode, tests)
//
// Everything read back is checked against its name (a damaged file is a
// miss), and nothing is stored under a name that is not its hash.
//
// Deleting is narrow on purpose: the cache removes only regular files whose
// name is exactly 64 lowercase hex digits, directly inside its own
// directory, each through CachePath.Checked. It never deletes a directory,
// never recurses, never follows a symlink, and never touches a file it did
// not name.

using System.Security.Cryptography;
using Google.Protobuf;

namespace Neo.Core;

public static class BlobHash
{
    /// <summary>Lowercase hex of a hash.</summary>
    public static string Hex(ReadOnlySpan<byte> d) => Convert.ToHexStringLower(d);

    public static string Hex(ByteString d) => Hex(d.Span);

    /// <summary>The SHA-256 of some bytes.</summary>
    public static ByteString Sha256(ReadOnlySpan<byte> d) => ByteString.CopyFrom(SHA256.HashData(d));

    /// <summary>A file name the cache may own: exactly 64 lowercase hex digits.</summary>
    public static bool IsName(string s) => s.Length == 64 && s.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');
}

/// <summary>A second-level store for verified blobs (Swift's BlobCaching). Thread-safe.</summary>
public interface IBlobCache
{
    /// <summary>The bytes stored for this hash, verified; null on a miss.</summary>
    byte[]? Get(ByteString hash);

    /// <summary>Store bytes under their hash; ignored when they do not match it.</summary>
    void Put(ByteString hash, byte[] data);
}

public sealed class MemoryBlobCache(int capBytes = 32 << 20) : IBlobCache
{
    private readonly object _lock = new();
    private readonly Dictionary<ByteString, byte[]> _items = [];
    private readonly LinkedList<ByteString> _order = [];
    private long _total;

    public int CapBytes { get; } = capBytes;

    public byte[]? Get(ByteString hash)
    {
        lock (_lock)
        {
            if (!_items.TryGetValue(hash, out var d)) return null;
            _order.Remove(hash);
            _order.AddLast(hash);
            return d;
        }
    }

    public void Put(ByteString hash, byte[] data)
    {
        if (data.Length > CapBytes || BlobHash.Sha256(data) != hash) return;
        lock (_lock)
        {
            if (!_items.ContainsKey(hash)) _total += data.Length;
            _items[hash] = data;
            _order.Remove(hash);
            _order.AddLast(hash);
            while (_total > CapBytes && _order.First is { } old)
            {
                _order.RemoveFirst();
                if (_items.Remove(old.Value, out var gone)) _total -= gone.Length;
            }
        }
    }
}

/// <summary>The only way the disk cache turns a name into a path it reads, writes or deletes.</summary>
public static class CachePath
{
    /// <summary>
    /// directory/name when name is a cache name (64 lowercase hex digits) and
    /// the result is directly inside directory; null otherwise.
    /// </summary>
    public static string? Checked(string directory, string name)
    {
        if (!BlobHash.IsName(name)) return null;
        var dir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        var path = Path.GetFullPath(Path.Combine(dir, name));
        if (Path.GetDirectoryName(path) != dir || Path.GetFileName(path) != name) return null;
        return path;
    }
}

public sealed class DiskBlobCache : IBlobCache
{
    public const int DefaultCap = 64 << 20;

    private readonly object _lock = new();

    /// <summary>name -> (size, last use); built from the directory on first use.</summary>
    private Dictionary<string, (long Size, DateTime Used)>? _index;
    private long _total;

    /// <summary>Where the files are (a symlinked directory resolved once, at construction).</summary>
    public string Directory { get; }

    public int CapBytes { get; }

    /// <summary>The default place under the app's data directory (%LOCALAPPDATA%\Mumble Neo): its blobs folder.</summary>
    public static string DefaultDirectory(string appDataDirectory) => Path.Combine(appDataDirectory, "blobs");

    public DiskBlobCache(string directory, int capBytes = DefaultCap)
    {
        System.IO.Directory.CreateDirectory(directory);
        var info = new DirectoryInfo(Path.GetFullPath(directory));
        var resolved = info.LinkTarget is not null ? info.ResolveLinkTarget(true)?.FullName ?? info.FullName : info.FullName;
        if (!System.IO.Directory.Exists(resolved)) throw new IOException($"not a directory: {directory}");
        Directory = Path.TrimEndingDirectorySeparator(resolved);
        CapBytes = capBytes;
    }

    public byte[]? Get(ByteString hash)
    {
        var name = BlobHash.Hex(hash);
        if (CachePath.Checked(Directory, name) is not { } path) return null;
        lock (_lock)
        {
            LoadIndex();
            if (!_index!.ContainsKey(name) || !IsRegularFile(path)) return null;
            byte[] d;
            try
            {
                d = File.ReadAllBytes(path);
            }
            catch (IOException)
            {
                return null;
            }
            if (BlobHash.Sha256(d) != hash)
            {
                // Damaged on disk: drop it, fetch it again.
                Remove(name);
                return null;
            }
            var now = DateTime.UtcNow;
            _index[name] = (_index[name].Size, now);
            try
            {
                File.SetLastWriteTimeUtc(path, now);
            }
            catch (IOException)
            {
            }
            return d;
        }
    }

    public void Put(ByteString hash, byte[] data)
    {
        var name = BlobHash.Hex(hash);
        if (data.Length > CapBytes || BlobHash.Sha256(data) != hash || CachePath.Checked(Directory, name) is not { } path) return;
        lock (_lock)
        {
            LoadIndex();
            if (_index!.ContainsKey(name)) return;
            try
            {
                var tmp = Path.Combine(Directory, "." + name + ".tmp");
                File.WriteAllBytes(tmp, data);
                File.Move(tmp, path, overwrite: true);
            }
            catch (IOException)
            {
                return;
            }
            catch (UnauthorizedAccessException)
            {
                return;
            }
            _index[name] = (data.Length, DateTime.UtcNow);
            _total += data.Length;
            EvictLocked();
        }
    }

    /// <summary>Bytes on disk the cache accounts for.</summary>
    public long Size
    {
        get
        {
            lock (_lock)
            {
                LoadIndex();
                return _total;
            }
        }
    }

    /// <summary>Remove least recently used files until the total is under the cap.</summary>
    public void Evict()
    {
        lock (_lock)
        {
            LoadIndex();
            EvictLocked();
        }
    }

    private void EvictLocked()
    {
        if (_total <= CapBytes || _index is null) return;
        foreach (var (name, _) in _index.OrderBy(p => p.Value.Used).ToList())
        {
            if (_total <= CapBytes) break;
            Remove(name);
        }
    }

    /// <summary>Delete one cache file: a checked name, a regular file (not a link, not a directory).</summary>
    private void Remove(string name)
    {
        if (_index is not null && _index.Remove(name, out var e)) _total -= e.Size;
        if (CachePath.Checked(Directory, name) is not { } path || !IsRegularFile(path)) return;
        try
        {
            File.Delete(path);
        }
        catch (IOException)
        {
        }
    }

    /// <summary>lstat semantics: the item itself, a symlink is not followed.</summary>
    private static bool IsRegularFile(string path)
    {
        var f = new FileInfo(path);
        return f.Exists && f.LinkTarget is null && (f.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == 0;
    }

    private void LoadIndex()
    {
        if (_index is not null) return;
        var idx = new Dictionary<string, (long, DateTime)>();
        _total = 0;
        IEnumerable<FileSystemInfo> items;
        try
        {
            items = new DirectoryInfo(Directory).EnumerateFileSystemInfos().ToList();
        }
        catch (IOException)
        {
            items = [];
        }
        foreach (var item in items)
        {
            if (!BlobHash.IsName(item.Name) || item is not FileInfo f || f.LinkTarget is not null
                || (f.Attributes & FileAttributes.ReparsePoint) != 0) continue;
            idx[item.Name] = (f.Length, f.LastWriteTimeUtc);
            _total += f.Length;
        }
        _index = idx;
    }
}
