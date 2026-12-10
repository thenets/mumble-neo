// Comments: your own in an editor with a Markdown preview (long text goes up
// as a comment blob), someone else's read only, with Reset comment / Reset
// avatar for holders of Reset user content (the web's CommentEditorDialog).
// CommentText shows a comment anywhere, fetching the blob when only its hash
// is known.

import NeoKit
import SwiftUI

/// A user's comment as Markdown: inline, or fetched by hash (a placeholder meanwhile).
public struct CommentText: View {
    let user: User
    var lineLimit: Int?
    var plain = false
    @Environment(BlobStore.self) private var blobs: BlobStore?

    public init(user: User, lineLimit: Int? = nil, plain: Bool = false) {
        self.user = user
        self.lineLimit = lineLimit
        self.plain = plain
    }

    public var body: some View {
        let hash = ProfileActions.commentHash(user)
        Group {
            if let text = ProfileActions.commentText(user, blobs: blobs) {
                if !text.isEmpty {
                    if plain {
                        Text(Markdown.plainText(text))
                    } else {
                        Text(Markdown.attributed(text)).textSelection(.enabled)
                    }
                }
            } else if let hash, case .failed? = blobs?.phase(hash) {
                Text("The comment could not be loaded.").foregroundStyle(.secondary)
            } else {
                Text("Loading the comment…").foregroundStyle(.secondary).redacted(reason: .placeholder)
            }
        }
        .lineLimit(lineLimit)
        .task(id: hash) {
            if let hash { blobs?.request(hash) }
        }
    }

    static func has(_ u: User) -> Bool { ProfileActions.commentHash(u) != nil || !(u.comment ?? "").isEmpty }
}

/// The comment dialog: yours (session nil or your own) or someone else's.
public struct CommentDialog: View {
    let session: SessionID?
    @Environment(AppModel.self) private var model

    public init(session: SessionID?) { self.session = session }

    public var body: some View {
        let target = session ?? model.state.session
        if target == nil || target == model.state.session {
            OwnCommentEditor()
        } else if let target {
            OtherComment(session: target)
        }
    }
}

struct OwnCommentEditor: View {
    @Environment(AppModel.self) private var model
    @Environment(BlobStore.self) private var blobs: BlobStore?
    @State private var text: String?
    @State private var preview = false
    @State private var busy = false

    var body: some View {
        let me = model.selfUser
        let current = me.flatMap { ProfileActions.commentText($0, blobs: blobs) }
        let loaded = me == nil || current != nil
        let value = text ?? current ?? ""
        let max = Int(model.state.config?.maxCommentLength ?? 0)
        let bytes = value.utf8.count
        let over = max > 0 && bytes > max
        let dirty = text != nil && text != (current ?? "")
        VStack(alignment: .leading, spacing: 0) {
            DialogHeader(symbol: "text.bubble", title: "Your comment", subtitle: "Everyone on the server can read it.")
            VStack(alignment: .leading, spacing: 8) {
                if me == nil {
                    Label("Not connected.", systemImage: "exclamationmark.triangle.fill").foregroundStyle(Neo.warn)
                }
                Picker("", selection: $preview) {
                    Text("Write").tag(false)
                    Text("Preview").tag(true)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 200)
                Group {
                    if preview {
                        ScrollView {
                            Group {
                                if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                    Text("Nothing to preview.").foregroundStyle(.secondary)
                                } else {
                                    Text(Markdown.attributed(value)).textSelection(.enabled)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(8)
                        }
                    } else {
                        TextEditor(text: Binding(get: { value }, set: { text = $0 }))
                            .font(.body)
                            .scrollContentBackground(.hidden)
                            .padding(4)
                            .disabled(!loaded || busy)
                            .overlay(alignment: .topLeading) {
                                if value.isEmpty {
                                    Text(loaded ? "A few words about you…" : "Loading…")
                                        .foregroundStyle(.tertiary).padding(.horizontal, 9).padding(.vertical, 4)
                                        .allowsHitTesting(false)
                                }
                            }
                            .accessibilityLabel("Comment")
                    }
                }
                .frame(minHeight: 160)
                .background(.background.secondary, in: RoundedRectangle(cornerRadius: 6))
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(over ? Neo.danger : Color.secondary.opacity(0.25)))
                HStack {
                    Text(verbatim: "**bold**  *italic*  `code`  [link](https://…)  - list")
                        .font(.caption).foregroundStyle(.secondary)
                    Spacer()
                    if max > 0 {
                        Text("\(bytes) / \(max) bytes").font(.caption).monospacedDigit()
                            .foregroundStyle(over ? Neo.danger : .secondary)
                    }
                }
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 12)
            Divider()
            HStack {
                Button("Clear", role: .destructive) { save("") }
                    .disabled(busy || me == nil || ((current ?? "").isEmpty && value.isEmpty))
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button("Cancel") { model.closeDialog() }
                    .keyboardShortcut(.cancelAction)
                Button("Save") { save(value) }
                    .keyboardShortcut(.defaultAction)
                    .disabled(busy || !dirty || over || me == nil)
                    #if os(iOS)
                    .buttonStyle(.borderedProminent)
                    #endif
            }
            .padding(14)
            #if os(iOS)
            // Thumb-sized buttons on the phone.
            .controlSize(.large)
            .buttonBorderShape(.capsule)
            #endif
        }
    }

    private func save(_ v: String) {
        guard let blobs else { return }
        busy = true
        Task {
            let r = await ProfileActions.saveComment(v, model: model, blobs: blobs)
            busy = false
            if case .success = r { model.closeDialog() }
        }
    }
}

struct OtherComment: View {
    let session: SessionID
    @Environment(AppModel.self) private var model
    @State private var name: String?
    @State private var busy = false

    var body: some View {
        let u = model.state.users[session]
        let shown = name ?? u?.name ?? "session \(session)"
        let can = model.can(rootChannel, Perm.resetUserContent)
        VStack(alignment: .leading, spacing: 0) {
            DialogHeader(symbol: "text.bubble", title: "\(shown)’s comment", subtitle: u == nil ? "\(shown) has left the server." : "Their own words, as they set them.")
            ScrollView {
                Group {
                    if let u, CommentText.has(u) {
                        CommentText(user: u)
                    } else {
                        Text("No comment.").foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 20)
            }
            .frame(minHeight: 120, maxHeight: 360)
            if !can {
                Text("Only users with Reset user content can clear someone else’s comment or avatar.")
                    .font(.caption).foregroundStyle(.secondary).padding(.horizontal, 20).padding(.top, 8)
            }
            Divider().padding(.top, 12)
            HStack {
                if can {
                    Button("Reset comment", role: .destructive) { reset(comment: true) }
                        .disabled(busy || u == nil || !(u.map(CommentText.has) ?? false))
                    Button("Reset avatar", role: .destructive) { reset(comment: false) }
                        .disabled(busy || u?.avatarHash?.count != 32)
                }
                Spacer()
                Button("Close") { model.closeDialog() }
                    .keyboardShortcut(.defaultAction)
            }
            .padding(14)
        }
        .onAppear { if name == nil { name = u?.name } }
    }

    private func reset(comment: Bool) {
        busy = true
        let shown = name ?? "their"
        Task {
            let cmd: ClientCommand = comment
                ? .userState(UserStateChange(session: session, comment: ""))
                : .userState(UserStateChange(session: session, resetAvatar: true))
            let what = comment ? "comment" : "avatar"
            let r = await model.run(cmd, what: "Resetting the \(what)")
            if case .success = r { model.toast("Reset \(shown)’s \(what).") }
            busy = false
        }
    }
}
