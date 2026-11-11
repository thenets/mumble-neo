// Your avatar and comment: what the dialogs and test mode do, with the
// outcome as a toast (the web's avatarUpload.ts and CommentEditorDialog).

import Foundation

@MainActor
public enum ProfileActions {
    /// The live avatar limit (0: the server takes none).
    public static func maxAvatarBytes(_ model: AppModel) -> Int { Int(model.state.config?.maxAvatarBytes ?? 0) }

    /// Upload an encoded avatar. Never sends what the server would refuse (its types, its live limit).
    @discardableResult
    public static func uploadAvatar(_ r: AvatarResult, model: AppModel, blobs: BlobStore) async -> Result<Data, CommandError> {
        let max = maxAvatarBytes(model)
        guard AvatarImage.types.contains(r.mime), r.data.count <= max else {
            let e = CommandError(code: .blobTooLarge, message: AvatarImage.tooSmallMessage(max))
            model.toast(e.message, .error)
            return .failure(e)
        }
        let res = await blobs.put(.avatar, mime: r.mime, r.data)
        switch res {
        case .success: model.toast("Avatar updated.")
        case .failure(let e): model.toast(AppModel.describe(e, what: "Uploading the avatar"), .error)
        }
        return res
    }

    /// Back to initials.
    @discardableResult
    public static func removeAvatar(model: AppModel) async -> CommandResult {
        let r = await model.run(.userState(UserStateChange(resetAvatar: true)), what: "Removing the avatar")
        if case .success = r { model.toast("Avatar removed.") }
        return r
    }

    /// Save your comment: inline when short, a COMMENT blob when long.
    @discardableResult
    public static func saveComment(_ text: String, model: AppModel, blobs: BlobStore) async -> Result<CommentPlan, CommandError> {
        let plan = CommentPlan.plan(text, inlineThreshold: model.state.config?.inlineTextThreshold ?? 0)
        switch plan {
        case .inline(let v):
            let r = await model.run(.userState(UserStateChange(comment: v)), what: "Saving your comment")
            switch r {
            case .success:
                model.toast(v.isEmpty ? "Comment cleared." : "Comment saved.")
                return .success(plan)
            case .failure(let e): return .failure(e)
            }
        case .blob(let d):
            switch await blobs.put(.comment, mime: "text/markdown", d) {
            case .success:
                model.toast("Comment saved.")
                return .success(plan)
            case .failure(let e):
                model.toast(AppModel.describe(e, what: "Saving your comment"), .error)
                return .failure(e)
            }
        }
    }

    /// The text of a user's comment: inline, from a loaded blob, or nil while loading.
    public static func commentText(_ u: User, blobs: BlobStore?) -> String? {
        if let c = u.comment, !c.isEmpty { return c }
        guard let h = u.commentHash, h.count == 32 else { return "" }
        return blobs?.text(h)
    }
}
