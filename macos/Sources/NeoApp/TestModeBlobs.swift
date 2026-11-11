// Test mode for avatars and comments (lane 3.5), beside TestMode.swift,
// which hands it these stdin commands:
//
//   avatar <path>           open the picture, centre crop, fit it under the
//                           server's max_avatar_bytes, upload it
//   avatar-dialog <path>    open the avatar dialog on that picture (screenshots)
//   comment <text>          save your comment ("\n" for a newline; inline when
//                           short, a COMMENT blob when longer than the server's
//                           inline_text_threshold)
//   comment-dialog          open your comment editor
//   inspect <name>          pick that user in the inspector (their card, comment)
//   close-dialog            close the open dialog
//
// and reports on stdout:
//
//   neotest avatar session=<n> name=<name> hash=<hex> bytes=<n> decoded=0|1 cache=0|1
//                           a user's avatar was loaded (once per session and hash)
//   neotest comment session=<n> name=<name> hash=<hex> bytes=<n>
//                           a user's long comment was loaded from its blob
//   neotest avatar-uploaded hash=<hex> mime=<type> px=<n> bytes=<n>
//   neotest comment-saved via=inline|blob bytes=<n> [hash=<hex>]
//   neotest dialog kind=<kind> | neotest inspect session=<n>
//   neotest error what=<…>

import AppKit
import Foundation
import NeoKit

@MainActor
final class BlobTestMode {
    static var shared: BlobTestMode?

    private let model: AppModel
    private let blobs: BlobStore
    private var reported = Set<String>()
    private var fromCache = Set<Data>()

    init(model: AppModel, blobs: BlobStore) {
        self.model = model
        self.blobs = blobs
        blobs.onLoaded = { [weak self] hash, _, cache in
            if cache { self?.fromCache.insert(hash) }
        }
        BlobTestMode.shared = self
        track { [weak self] in self?.watch() }
    }

    private static func say(_ word: String, _ fields: KeyValuePairs<String, String>) { TestMode.say(word, fields) }

    /// Every user's avatar and long comment, requested, and reported once loaded.
    private func watch() {
        for u in model.state.users.values.sorted(by: { $0.session < $1.session }) {
            if let h = u.avatarHash, h.count == 32 {
                blobs.request(h)
                let key = "a\(u.session):\(BlobHash.hex(h))"
                if blobs.phase(h) == .ready, !reported.contains(key), let d = blobs.data(h) {
                    reported.insert(key)
                    Self.say("avatar", [
                        "session": "\(u.session)", "name": u.name, "hash": BlobHash.hex(h), "bytes": "\(d.count)",
                        "decoded": blobs.image(h) != nil ? "1" : "0", "cache": fromCache.contains(h) ? "1" : "0",
                    ])
                }
            }
            if let h = u.commentHash, h.count == 32, (u.comment ?? "").isEmpty {
                blobs.request(h)
                let key = "c\(u.session):\(BlobHash.hex(h))"
                if blobs.phase(h) == .ready, !reported.contains(key), let d = blobs.data(h) {
                    reported.insert(key)
                    Self.say("comment", ["session": "\(u.session)", "name": u.name, "hash": BlobHash.hex(h), "bytes": "\(d.count)"])
                }
            }
        }
    }

    func command(_ word: String, _ arg: String) {
        switch word {
        case "avatar":
            let url = URL(fileURLWithPath: arg)
            let max = ProfileActions.maxAvatarBytes(model)
            Task.detached(priority: .userInitiated) {
                let r: Result<AvatarResult, AvatarError>
                do throws(AvatarError) {
                    let s = try AvatarPipeline.load(url: url)
                    r = .success(try AvatarPipeline.encodeAvatar(s, AvatarImage.centreCrop(Double(s.width), Double(s.height)), maxBytes: max))
                } catch {
                    r = .failure(error)
                }
                await MainActor.run { self.upload(r) }
            }
        case "avatar-dialog":
            blobs.pendingAvatarFile = URL(fileURLWithPath: arg)
            model.openDialog(.avatar)
            Self.say("dialog", ["kind": "avatar"])
        case "comment":
            let text = arg.replacingOccurrences(of: "\\n", with: "\n")
            Task {
                switch await ProfileActions.saveComment(text, model: model, blobs: blobs) {
                case .success(.inline(let v)):
                    Self.say("comment-saved", ["via": "inline", "bytes": "\(v.utf8.count)"])
                case .success(.blob(let d)):
                    Self.say("comment-saved", ["via": "blob", "bytes": "\(d.count)", "hash": BlobHash.hex(BlobHash.sha256(d))])
                case .failure(let e):
                    Self.say("error", ["what": "comment: \(e.code.rawValue) \(e.message)"])
                }
            }
        case "comment-dialog":
            model.openDialog(.comment(session: nil))
            Self.say("dialog", ["kind": "comment"])
        case "inspect":
            guard let u = model.state.users.values.first(where: { $0.name == arg }) else {
                Self.say("error", ["what": "no user named \(arg)"])
                return
            }
            model.showMembers = true
            model.selectedUser = u.session
            Self.say("inspect", ["session": "\(u.session)"])
        case "close-dialog":
            model.closeDialog()
        default:
            Self.say("error", ["what": "unknown command \(word)"])
        }
    }

    private func upload(_ r: Result<AvatarResult, AvatarError>) {
        switch r {
        case .failure(let e):
            Self.say("error", ["what": "avatar: \(e.message)"])
        case .success(let a):
            Task {
                switch await ProfileActions.uploadAvatar(a, model: model, blobs: blobs) {
                case .success(let hash):
                    Self.say("avatar-uploaded", ["hash": BlobHash.hex(hash), "mime": a.mime, "px": "\(a.px)", "bytes": "\(a.data.count)"])
                case .failure(let e):
                    Self.say("error", ["what": "avatar: \(e.code.rawValue) \(e.message)"])
                }
            }
        }
    }
}
