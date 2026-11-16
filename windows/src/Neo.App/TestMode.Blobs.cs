// Test mode for avatars and comments (lane 3.5), the Windows part: what the
// avatar views on screen show. The Mac's words (avatar, avatar-dialog,
// comment, comment-dialog, inspect, close-dialog; the avatar and comment
// lines) are Neo.Shell's TestModeCore.Blobs.cs.
//
//   blobs                   what is cached and what the avatar views show (Windows only)
//
//   neotest blobs cache=disk|memory files=<n> size=<bytes> loaded=<n> views=<n> pictures=<n>
//   neotest shown session=<n> name=<name> views=<n> pictures=<n>   (one per user, after blobs)

using Neo.Core;

namespace Neo.App;

public sealed partial class TestMode
{
    partial void RegisterBlobs()
    {
        Command("blobs", _ => ReportBlobs());
    }

    /// <summary>The cache and the avatar views on screen: which show a picture, per user.</summary>
    private void ReportBlobs()
    {
        var blobs = _app.Blobs;
        var views = AvatarPictures.OnScreen.ToList();
        var (kind, files, size) = blobs.Cache switch
        {
            DiskBlobCache d => ("disk", CountFiles(d.Directory), d.Size),
            _ => ("memory", 0, 0L),
        };
        Say("blobs", ("cache", kind), ("files", files.ToString()), ("size", size.ToString()),
            ("loaded", blobs.Phases.Count(p => p.Value is BlobPhase.Ready).ToString()),
            ("views", views.Count.ToString()), ("pictures", views.Count(v => v.ShowsPicture).ToString()));
        foreach (var u in _model.State.Users.Values.OrderBy(u => u.Session))
        {
            var mine = views.Where(v => v.Session == u.Session).ToList();
            Say("shown", ("session", u.Session.ToString()), ("name", u.Name), ("views", mine.Count.ToString()),
                ("pictures", mine.Count(v => v.ShowsPicture).ToString()));
        }
    }

    private static int CountFiles(string dir)
    {
        try
        {
            return Directory.EnumerateFiles(dir).Count(f => BlobHash.IsName(Path.GetFileName(f)));
        }
        catch (IOException)
        {
            return 0;
        }
    }
}
