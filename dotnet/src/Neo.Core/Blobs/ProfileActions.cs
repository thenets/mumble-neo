// Your avatar and comment: what the dialogs and test mode do, with the
// outcome as a toast. A port of macos/Sources/NeoKit/Blobs/ProfileActions.swift
// (the web's avatarUpload.ts and CommentEditorDialog).

using Google.Protobuf;

namespace Neo.Core;

public static class ProfileActions
{
    /// <summary>The live avatar limit (0: the server takes none).</summary>
    public static int MaxAvatarBytes(AppModel model) => (int)(model.State.Config?.MaxAvatarBytes ?? 0);

    /// <summary>Upload an encoded avatar. Never sends what the server would refuse (its types, its live limit).</summary>
    public static async Task<BlobResult> UploadAvatarAsync(AvatarResult r, AppModel model, BlobStore blobs)
    {
        var max = MaxAvatarBytes(model);
        if (!AvatarImage.Types.Contains(r.Mime) || r.Data.Length > max)
        {
            var e = new CommandError(ResultCode.BlobTooLarge, AvatarImage.TooSmallMessage(max));
            model.ShowToast(e.Message, ToastKind.Error);
            return new BlobResult.Fail(e);
        }
        var res = await blobs.PutAsync(BlobPurpose.Avatar, r.Mime, r.Data);
        switch (res)
        {
            case BlobResult.Ok:
                model.ShowToast("Avatar updated.");
                break;
            case BlobResult.Fail(var e):
                model.ShowToast(AppModel.Describe(e, "Uploading the avatar"), ToastKind.Error);
                break;
        }
        return res;
    }

    /// <summary>Back to initials.</summary>
    public static async Task<CommandResult> RemoveAvatarAsync(AppModel model)
    {
        var r = await model.RunAsync(new ClientCommand.UserState(new UserStateChange(ResetAvatar: true)), "Removing the avatar");
        if (r is CommandResult.Success) model.ShowToast("Avatar removed.");
        return r;
    }

    /// <summary>Save your comment: inline when short, a COMMENT blob when long. The plan on success, else the error.</summary>
    public static async Task<(CommentPlan? Plan, CommandError? Error)> SaveCommentAsync(string text, AppModel model, BlobStore blobs)
    {
        var plan = CommentPlan.Plan(text, model.State.Config?.InlineTextThreshold ?? 0);
        switch (plan)
        {
            case CommentPlan.Inline(var v):
                var r = await model.RunAsync(new ClientCommand.UserState(new UserStateChange(Comment: v)), "Saving your comment");
                if (r is CommandResult.Failure f) return (null, f.Error);
                model.ShowToast(v.Length == 0 ? "Comment cleared." : "Comment saved.");
                return (plan, null);
            case CommentPlan.Blob(var d):
                switch (await blobs.PutAsync(BlobPurpose.Comment, "text/markdown", d.ToByteArray()))
                {
                    case BlobResult.Fail(var e):
                        model.ShowToast(AppModel.Describe(e, "Saving your comment"), ToastKind.Error);
                        return (null, e);
                    default:
                        model.ShowToast("Comment saved.");
                        return (plan, null);
                }
            default:
                return (null, null);
        }
    }

    /// <summary>
    /// The text of a user's comment: from a loaded blob, inline, or null while loading.
    ///
    /// The hash wins: a server announcing a long comment sends only
    /// comment_hash, so the inline text the roster still holds is the old
    /// one; going back to a short comment sends the text and an empty hash.
    /// </summary>
    public static string? CommentText(User u, BlobStore? blobs)
    {
        if (CommentHash(u) is { } h) return blobs?.Text(h);
        return u.Comment ?? "";
    }

    /// <summary>The comment's blob hash, when the comment is one.</summary>
    public static ByteString? CommentHash(User u) => u.CommentHash is { Length: 32 } h ? h : null;
}
