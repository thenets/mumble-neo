// An app that is one AppImage file (the Linux app's AppImage; the type2
// runtime puts its path in $APPIMAGE) and the hidden siblings an update uses
// beside it:
//
//   <dir>/<name>                  the AppImage, wherever the user keeps it
//   <dir>/.<name>.update-<build>  the verified new AppImage, executable (staging)
//   <dir>/.<name>.old-<build>     the AppImage as it was (a hard link, or a
//                                 copy), until the new build says it is up
//
// Siblings in the same directory, so the swap is a rename(2) over the
// AppImage: atomic, and the path the user, a desktop entry or Gear Lever
// points at never goes missing. Hidden, so that a folder watcher that
// integrates every AppImage it sees (appimaged, AppImageLauncher) does not
// take them for apps. The updater only ever deletes a file of these names
// that is a regular file (not a link) and an AppImage (the type 2 magic):
// AppImage files have no room for a marker, so the magic stands in for the
// zip directories' marker file.
//
// Also: the environment an AppImage's process carries that points into its
// own mount, which a relaunch must not hand on (AppImageEnvironment).

namespace Neo.Update;

public sealed record AppImageFile(string Path, string Directory, string Name)
{
    /// <summary>The file at $APPIMAGE (links resolved: the rename replaces the real file).</summary>
    public static AppImageFile Of(string appImage)
    {
        var full = System.IO.Path.GetFullPath(appImage);
        try
        {
            if (new FileInfo(full).ResolveLinkTarget(returnFinalTarget: true) is { } target) full = target.FullName;
        }
        catch (IOException)
        {
        }
        var dir = System.IO.Path.GetDirectoryName(full) ?? throw new UpdateException(UpdateError.CannotInstall, $"{full} has no folder.");
        return new AppImageFile(full, dir, System.IO.Path.GetFileName(full));
    }

    public string Staging(long build) => Sibling("update", build);

    public string Backup(long build) => Sibling("old", build);

    private string Sibling(string kind, long build) => System.IO.Path.Combine(Directory, $".{Name}.{kind}-{build}");

    /// <summary>
    /// Null when the updater can replace this file, else why not: it must be
    /// there, and its folder must take a new file (the staged copy, the
    /// rename). A read-only medium, a system folder (/opt, /usr/local/bin
    /// without root) or a read-only mount fails here, before any download.
    /// </summary>
    public string? Unwritable()
    {
        if (!File.Exists(Path)) return $"The AppImage is not at {Path} any more.";
        var probe = System.IO.Path.Combine(Directory, $".mumble-neo-probe-{Environment.ProcessId}-{Guid.NewGuid():N}");
        try
        {
            using (File.Create(probe, 1, FileOptions.DeleteOnClose))
            {
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return $"Mumble Neo cannot update itself here: the folder it is in ({Directory}) is not writable.";
        }
        finally
        {
            UpdateClient.TryDelete(probe);
        }
        return null;
    }

    /// <summary>
    /// Copy a verified download next to the AppImage as the staged update
    /// (".part" first, renamed once whole), executable. Refuses a file that is
    /// not a type 2 AppImage: the signature proves who made it, this that it
    /// is what this kind of install can run.
    /// </summary>
    public StagedUpdate Stage(VerifiedFile file)
    {
        if (!IsAppImage(file.Path))
            throw new UpdateException(UpdateError.BadPackage, "The update is not an AppImage.");
        var staging = Staging(file.Manifest.Build);
        var part = staging + ".part";
        try
        {
            if (File.Exists(staging) && !DeleteOurs(staging))
                throw new UpdateException(UpdateError.CannotInstall, $"{staging} is in the way (not made by the updater); move it and try again.");
            UpdateClient.TryDelete(part);
            File.Copy(file.Path, part, overwrite: false);
            if (!OperatingSystem.IsWindows())
            {
                File.SetUnixFileMode(part, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
                    | UnixFileMode.GroupRead | UnixFileMode.GroupExecute | UnixFileMode.OtherRead | UnixFileMode.OtherExecute);
            }
            File.Move(part, staging, overwrite: false);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            UpdateClient.TryDelete(part);
            throw new UpdateException(UpdateError.CannotInstall, $"The update cannot be put beside the AppImage: {e.Message}", e);
        }
        return new StagedUpdate(file.Manifest.Version, file.Manifest.Build, staging, file.Manifest.Notes);
    }

    /// <summary>
    /// Remove what earlier updates left beside the AppImage (a staged copy, a
    /// backup). Best effort; returns what it removed.
    /// </summary>
    /// <param name="keepStagingBuild">A staged update still wanted.</param>
    /// <param name="keepBackupBuild">
    /// The running build: ".&lt;name&gt;.old-&lt;it&gt;" is the backup of the update
    /// that started this launch, which the helper keeps until it gives up
    /// waiting for this launch to say it is up.
    /// </param>
    public IReadOnlyList<string> CleanLeftovers(long? keepStagingBuild = null, long? keepBackupBuild = null)
    {
        var removed = new List<string>();
        IEnumerable<string> files;
        try
        {
            files = System.IO.Directory.EnumerateFiles(Directory, $".{Name}.*").ToList();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return removed;
        }
        foreach (var f in files)
        {
            if (Leftover(System.IO.Path.GetFileName(f)) is not { } leftover) continue;
            var (kind, build) = leftover;
            if (kind == "update" && build == keepStagingBuild) continue;
            if (kind == "old" && build == keepBackupBuild) continue;
            if (DeleteOurs(f)) removed.Add(f);
        }
        return removed;
    }

    /// <summary>("update"|"old", build) for one of this AppImage's sibling names, else null.</summary>
    public (string Kind, long Build)? Leftover(string fileName)
    {
        var prefix = $".{Name}.";
        if (!fileName.StartsWith(prefix, StringComparison.Ordinal)) return null;
        var rest = fileName[prefix.Length..];
        foreach (var kind in new[] { "update", "old" })
        {
            if (rest.StartsWith(kind + "-", StringComparison.Ordinal) && long.TryParse(rest[(kind.Length + 1)..], System.Globalization.NumberStyles.None,
                    System.Globalization.CultureInfo.InvariantCulture, out var build))
                return (kind, build);
        }
        return null;
    }

    /// <summary>Delete a file the updater made: a regular file, not a link, and an AppImage. False when it is not one, or it cannot.</summary>
    public static bool DeleteOurs(string path)
    {
        try
        {
            var info = new FileInfo(path);
            if (!info.Exists || info.LinkTarget is not null || !IsAppImage(path)) return false;
            info.Delete();
            return true;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }

    /// <summary>An ELF file with the AppImage type 2 magic ("AI" 0x02 at offset 8).</summary>
    public static bool IsAppImage(string path)
    {
        try
        {
            using var f = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            Span<byte> head = stackalloc byte[11];
            if (f.ReadAtLeast(head, head.Length, throwOnEndOfStream: false) < head.Length) return false;
            return head[0] == 0x7f && head[1] == (byte)'E' && head[2] == (byte)'L' && head[3] == (byte)'F'
                   && head[8] == (byte)'A' && head[9] == (byte)'I' && head[10] == 0x02;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }
}

/// <summary>
/// The environment for a process started outside the running AppImage (the
/// update helper, and through it the new build): the AppImage runtime's own
/// variables go, and so does every entry that points into its mount
/// ($APPDIR, gone once this process exits): the bundled usr/lib on
/// LD_LIBRARY_PATH, linuxdeploy's GTK hook (GTK_PATH, XDG_DATA_DIRS,
/// GSETTINGS_SCHEMA_DIR, GDK_PIXBUF_MODULE_FILE…). A path list keeps its
/// other entries (the user's own); a variable left empty is removed. The new
/// AppImage's runtime and AppRun set their own again.
/// </summary>
public static class AppImageEnvironment
{
    /// <summary>Set by the AppImage runtime for its payload (and AppRun's APPDIR fallback).</summary>
    public static readonly IReadOnlyList<string> RuntimeVariables = ["APPIMAGE", "APPDIR", "ARGV0", "OWD"];

    public static Dictionary<string, string> ForRelaunch(IReadOnlyDictionary<string, string> env)
    {
        var appDir = env.TryGetValue("APPDIR", out var d) && d.Length > 1 ? d.TrimEnd('/') : null;
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (key, value) in env)
        {
            if (RuntimeVariables.Contains(key)) continue;
            if (appDir is null || !value.Contains(appDir, StringComparison.Ordinal))
            {
                result[key] = value;
                continue;
            }
            var kept = value.Split(':').Where(p => !Inside(p, appDir)).ToList();
            // A single value inside the mount (a file path) goes; a list keeps what is outside it.
            if (kept.Count > 0 && kept.Any(p => p.Length > 0)) result[key] = string.Join(':', kept);
        }
        return result;
    }

    private static bool Inside(string path, string appDir) =>
        path == appDir || path.StartsWith(appDir + "/", StringComparison.Ordinal);
}
