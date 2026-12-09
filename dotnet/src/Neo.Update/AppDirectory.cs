// An app that is an unpacked directory (the Windows zip; a Linux tarball
// would be the same) and the siblings an update uses beside it:
//
//   <parent>\<name>                  the app, wherever the user unpacked it
//   <parent>\<name>.update-<build>   the verified zip, unpacked (staging)
//   <parent>\<name>.old-<build>      the app as it was, during the swap
//   <parent>\<name>.failed-<build>   an update that did not start, set aside
//
// Siblings, so that the swap is two renames on one volume: atomic each, and
// quick. Each directory the updater makes carries a marker file, and only a
// directory with that marker is ever deleted by it (never one that merely
// has a matching name).

using System.IO.Compression;

namespace Neo.Update;

public sealed record AppDirectory(string Path, string Parent, string Name)
{
    /// <summary>The file each directory made by the updater carries.</summary>
    public const string Marker = ".mumble-neo-update";

    public static AppDirectory Of(string appDir)
    {
        var full = System.IO.Path.TrimEndingDirectorySeparator(System.IO.Path.GetFullPath(appDir));
        var parent = System.IO.Path.GetDirectoryName(full);
        if (parent is null) throw new UpdateException(UpdateError.CannotInstall, $"{full} is a drive's root: Mumble Neo cannot replace it.");
        return new AppDirectory(full, parent, System.IO.Path.GetFileName(full));
    }

    public string Staging(long build) => System.IO.Path.Combine(Parent, $"{Name}.update-{build}");

    public string Backup(long build) => System.IO.Path.Combine(Parent, $"{Name}.old-{build}");

    /// <summary>
    /// Null when the updater can replace this directory, else why not: the
    /// parent must take a new directory (the staging one, and the renames),
    /// and the app directory a new file. Program Files without elevation, a
    /// read-only share or a read-only medium fail here, before any download.
    /// </summary>
    public string? Unwritable()
    {
        foreach (var (dir, what) in new[] { (Parent, "the folder it is in"), (Path, "its own folder") })
        {
            var probe = System.IO.Path.Combine(dir, $".mumble-neo-probe-{Environment.ProcessId}-{Guid.NewGuid():N}");
            try
            {
                Directory.CreateDirectory(probe);
                Directory.Delete(probe);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                return $"Mumble Neo cannot update itself here: {what} ({dir}) is not writable.";
            }
        }
        return null;
    }

    /// <summary>
    /// Remove what an earlier update left beside the app (a staging, backup
    /// or failed directory with the marker). Best effort; returns what it removed.
    /// </summary>
    /// <param name="keepStagingBuild">A staging directory still wanted (an update ready to apply).</param>
    /// <param name="keepBackupBuild">
    /// The running build: "&lt;name&gt;.old-&lt;it&gt;" is the backup of the update that
    /// started this launch, which its helper still needs until this launch
    /// says it is up (it removes it itself then).
    /// </param>
    public IReadOnlyList<string> CleanLeftovers(long? keepStagingBuild = null, long? keepBackupBuild = null)
    {
        var removed = new List<string>();
        IEnumerable<string> dirs;
        try
        {
            dirs = Directory.EnumerateDirectories(Parent, Name + ".*").ToList();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return removed;
        }
        foreach (var d in dirs)
        {
            var name = System.IO.Path.GetFileName(d);
            if (name.Length <= Name.Length + 1 || !name.StartsWith(Name + ".", StringComparison.Ordinal)) continue;
            var rest = name[(Name.Length + 1)..];
            var kind = new[] { "update-", "old-", "failed-" }.FirstOrDefault(k => rest.StartsWith(k, StringComparison.Ordinal));
            if (kind is null || !long.TryParse(rest[kind.Length..], out var build)) continue;
            if (kind == "update-" && build == keepStagingBuild) continue;
            if (kind == "old-" && build == keepBackupBuild) continue;
            if (DeleteMarked(d)) removed.Add(d);
        }
        return removed;
    }

    /// <summary>Delete a directory the updater made (it has the marker, it is not a link). False when it is not one, or it cannot.</summary>
    public static bool DeleteMarked(string dir)
    {
        try
        {
            var info = new DirectoryInfo(dir);
            if (!info.Exists || info.LinkTarget is not null || (info.Attributes & FileAttributes.ReparsePoint) != 0) return false;
            if (!File.Exists(System.IO.Path.Combine(dir, Marker))) return false;
            info.Delete(recursive: true);
            return true;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }
}

/// <summary>Unpacks a verified release zip into a staging directory, refusing anything that would land outside it.</summary>
public static class ZipStaging
{
    /// <summary>Caps against a zip bomb (a release zip unpacks to ~250 MB in ~1000 files).</summary>
    public const long MaxBytes = 4L << 30;
    public const int MaxEntries = 50_000;

    /// <summary>
    /// Unpack zip into staging (made fresh; an old one with the marker is
    /// removed first), with the marker file in it. The zip's files may sit
    /// at its root or in one top-level folder; either way they land directly
    /// in staging. requiredFile (the app's exe) must be among them.
    /// </summary>
    /// <exception cref="UpdateException">A path that escapes, a link, too much data, or no requiredFile; staging is removed then.</exception>
    public static void Extract(string zipPath, string staging, string requiredFile)
    {
        staging = Path.TrimEndingDirectorySeparator(Path.GetFullPath(staging));
        if (Directory.Exists(staging) && !AppDirectory.DeleteMarked(staging))
            throw new UpdateException(UpdateError.CannotInstall, $"{staging} is in the way (not made by the updater); move it and try again.");
        try
        {
            using var zip = ZipFile.OpenRead(zipPath);
            if (zip.Entries.Count > MaxEntries) throw Bad($"it has {zip.Entries.Count} entries");
            var names = zip.Entries.Select(e => (Entry: e, Name: Normalize(e.FullName))).ToList();
            var prefix = CommonFolder(names.Select(n => n.Name).ToList(), requiredFile);
            Directory.CreateDirectory(staging);
            File.WriteAllText(Path.Combine(staging, AppDirectory.Marker), "staging directory of a Mumble Neo update; safe to delete\n");
            var root = staging + Path.DirectorySeparatorChar;
            long total = 0;
            foreach (var (entry, raw) in names)
            {
                var name = prefix.Length > 0 && raw.StartsWith(prefix, StringComparison.Ordinal) ? raw[prefix.Length..] : raw;
                if (name.Length == 0) continue;
                CheckName(name, entry.FullName);
                // A Unix symlink entry (mode 0120000 in the high bits): refused, never followed.
                if (((entry.ExternalAttributes >> 16) & 0xF000) == 0xA000) throw Bad($"{entry.FullName} is a symbolic link");
                var target = Path.GetFullPath(Path.Combine(staging, name.Replace('/', Path.DirectorySeparatorChar)));
                if (!target.StartsWith(root, StringComparison.Ordinal)) throw Bad($"{entry.FullName} points outside the folder");
                if (name.EndsWith('/'))
                {
                    Directory.CreateDirectory(target);
                    continue;
                }
                total += entry.Length;
                if (total > MaxBytes) throw Bad("it unpacks to more than 4 GB");
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                entry.ExtractToFile(target, overwrite: false);
            }
            if (!File.Exists(Path.Combine(staging, requiredFile))) throw Bad($"{requiredFile} is not in it");
        }
        catch (Exception e)
        {
            AppDirectory.DeleteMarked(staging);
            if (e is UpdateException) throw;
            throw new UpdateException(UpdateError.BadPackage, $"The update cannot be unpacked: {e.Message}", e);
        }
    }

    private static UpdateException Bad(string why) => new(UpdateError.BadPackage, $"The update package is not acceptable: {why}.");

    /// <summary>Windows PowerShell's Compress-Archive writes backslashes: both are separators here.</summary>
    internal static string Normalize(string name) => name.Replace('\\', '/');

    /// <summary>"Folder/" when every entry is under one folder and requiredFile is not at the root; else "".</summary>
    internal static string CommonFolder(IReadOnlyList<string> names, string requiredFile)
    {
        if (names.Contains(requiredFile)) return "";
        var first = names.FirstOrDefault(n => n.Contains('/'));
        if (first is null) return "";
        var prefix = first[..(first.IndexOf('/') + 1)];
        return names.All(n => n.StartsWith(prefix, StringComparison.Ordinal)) ? prefix : "";
    }

    /// <summary>A relative path of plain segments: no root, drive, "..", ".", colon (an NTFS stream) or control character.</summary>
    internal static void CheckName(string name, string original)
    {
        if (name.StartsWith('/') || Path.IsPathRooted(name) || name.Contains(':'))
            throw Bad($"{original} is an absolute path");
        foreach (var seg in name.TrimEnd('/').Split('/'))
        {
            if (seg is "" or "." or ".." || seg.Any(char.IsControl) || seg.EndsWith('.') || seg.EndsWith(' '))
                throw Bad($"{original} is not a plain relative path");
        }
    }
}
