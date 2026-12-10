// Test mode for avatars and comments (lane 3.5), the AppModel part: a port
// of macos/Sources/NeoTestMode/TestModeBlobs.swift. What the avatar views on
// screen show is the shell's (Windows: TestMode.Blobs.cs, "blobs").
//
//   avatar <path>           open the picture, centre crop, fit it under the
//                           server's max_avatar_bytes, upload it
//   avatar-dialog <path>    open the avatar dialog on that picture (screenshots)
//   comment <text>          save your comment ("\n" for a newline; inline when
//                           short, a COMMENT blob when longer than the server's
//                           inline_text_threshold)
//   comment-dialog          open your comment editor
//   inspect <name>          pick that user in the member panel (their card, comment)
//   close-dialog            close the open dialog
//
// and reports:
//
//   neotest avatar session=<n> name=<name> hash=<hex> bytes=<n> decoded=0|1 cache=0|1
//                           a user's avatar was loaded (once per session and hash)
//   neotest comment session=<n> name=<name> hash=<hex> bytes=<n>
//                           a user's long comment was loaded from its blob
//   neotest avatar-uploaded hash=<hex> mime=<type> px=<n> bytes=<n>
//   neotest comment-saved via=inline|blob bytes=<n> [hash=<hex>]
//   neotest dialog kind=<kind> | neotest inspect session=<n>
//   neotest error what=<…>

using Google.Protobuf;
using Neo.Core;

namespace Neo.Shell;

public abstract partial class TestModeCore
{
    private readonly HashSet<string> _blobReported = [];
    private readonly HashSet<ByteString> _fromCache = [];
    private bool _blobWatchQueued;

    private void RegisterBlobsCore()
    {
        var blobs = _app.Blobs;
        blobs.OnLoaded = (hash, _, cache) =>
        {
            if (cache) _fromCache.Add(hash);
        };
        blobs.PhaseChanged += (_, _) => QueueWatchBlobs();
        ModelChanges += name =>
        {
            if (name is nameof(AppModel.State)) QueueWatchBlobs();
        };
        Command("avatar", AvatarFromFile);
        Command("avatar-dialog", arg =>
        {
            blobs.PendingAvatarFile = arg;
            _model.OpenDialog(new DialogRoute.Avatar());
            Say("dialog", ("kind", "avatar"));
        });
        Command("comment", arg => _ = SaveCommentAsync(arg.Replace("\\n", "\n")));
        Command("comment-dialog", _ =>
        {
            _model.OpenDialog(new DialogRoute.Comment(null));
            Say("dialog", ("kind", "comment"));
        });
        Command("inspect", arg =>
        {
            if (_model.State.Users.Values.FirstOrDefault(u => u.Name == arg) is not { } u)
            {
                Error($"no user named {arg}");
                return;
            }
            _model.ShowMembers = true;
            _model.SelectedUser = u.Session;
            Say("inspect", ("session", u.Session.ToString()));
        });
        Command("close-dialog", _ => _model.CloseDialog());
    }

    /// <summary>Once per dispatcher turn, however many phases and states changed.</summary>
    private void QueueWatchBlobs()
    {
        if (_blobWatchQueued) return;
        _blobWatchQueued = true;
        AppServices.After(0, () =>
        {
            _blobWatchQueued = false;
            if (!_quitting) WatchBlobs();
        });
    }

    /// <summary>Every user's avatar and long comment, requested, and reported once loaded.</summary>
    private void WatchBlobs()
    {
        var blobs = _app.Blobs;
        foreach (var u in _model.State.Users.Values.OrderBy(u => u.Session))
        {
            if (u.AvatarHash is { Length: 32 } a)
            {
                blobs.Request(a);
                var key = $"a{u.Session}:{BlobHash.Hex(a)}";
                if (blobs.Phase(a) is BlobPhase.Ready && !_blobReported.Contains(key) && blobs.Data(a) is { } d)
                {
                    _blobReported.Add(key);
                    Say("avatar", ("session", u.Session.ToString()), ("name", u.Name), ("hash", BlobHash.Hex(a)), ("bytes", d.Length.ToString()),
                        ("decoded", blobs.Image(a) is not null ? "1" : "0"), ("cache", _fromCache.Contains(a) ? "1" : "0"));
                }
            }
            if (ProfileActions.CommentHash(u) is { } c)
            {
                blobs.Request(c);
                var key = $"c{u.Session}:{BlobHash.Hex(c)}";
                if (blobs.Phase(c) is BlobPhase.Ready && !_blobReported.Contains(key) && blobs.Data(c) is { } d)
                {
                    _blobReported.Add(key);
                    Say("comment", ("session", u.Session.ToString()), ("name", u.Name), ("hash", BlobHash.Hex(c)), ("bytes", d.Length.ToString()));
                }
            }
        }
    }

    private void AvatarFromFile(string path)
    {
        if (_app.Blobs.Codec is not { } codec)
        {
            Error("avatar: no image codec");
            return;
        }
        var max = ProfileActions.MaxAvatarBytes(_model);
        _ = Task.Run(() =>
        {
            try
            {
                var s = AvatarPipeline.Load(codec, path);
                return (Result: AvatarPipeline.EncodeAvatar(codec, s, AvatarImage.CentreCrop(s.Width, s.Height), max), Problem: (string?)null);
            }
            catch (AvatarException e)
            {
                return (Result: (AvatarResult?)null, Problem: e.Message);
            }
        }).ContinueWith(t => _ = UploadAsync(t.Result.Result, t.Result.Problem), TaskScheduler.FromCurrentSynchronizationContext());
    }

    private async Task UploadAsync(AvatarResult? a, string? problem)
    {
        if (a is null)
        {
            Error($"avatar: {problem}");
            return;
        }
        switch (await ProfileActions.UploadAvatarAsync(a, _model, _app.Blobs))
        {
            case BlobResult.Ok(var hash):
                Say("avatar-uploaded", ("hash", BlobHash.Hex(hash)), ("mime", a.Mime), ("px", a.Px.ToString()), ("bytes", a.Data.Length.ToString()));
                break;
            case BlobResult.Fail(var e):
                Error($"avatar: {e.Code.RawValue()} {e.Message}");
                break;
        }
    }

    private async Task SaveCommentAsync(string text)
    {
        var (plan, error) = await ProfileActions.SaveCommentAsync(text, _model, _app.Blobs);
        switch (plan)
        {
            case CommentPlan.Inline(var v):
                Say("comment-saved", ("via", "inline"), ("bytes", System.Text.Encoding.UTF8.GetByteCount(v).ToString()));
                break;
            case CommentPlan.Blob(var d):
                Say("comment-saved", ("via", "blob"), ("bytes", d.Length.ToString()), ("hash", BlobHash.Hex(BlobHash.Sha256(d.Span))));
                break;
            default:
                if (error is { } e) Error($"comment: {e.Code.RawValue()} {e.Message}");
                break;
        }
    }
}
