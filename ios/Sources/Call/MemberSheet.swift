// A person's card, as a sheet: who they are, their comment and state, what
// you hear of them (NeoUI's local volume controls, here only), and Message,
// Whisper and Info. Your own card edits your comment and avatar instead.
// The phone's version of macOS's MemberCard (MemberInspector.swift), with
// NeoUI's avatar, glyphs and comment; the dialogs it opens (user info, the
// comment editor, the avatar editor) show over the card.

import NeoKit
import NeoUI
import SwiftUI

struct MemberSheet: View {
    let session: SessionID
    @Environment(AppModel.self) private var model
    @Environment(PhoneNavigation.self) private var nav
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if let user = model.state.users[session] {
                    card(user)
                } else {
                    ContentUnavailableView("They left", systemImage: "person.slash", description: Text("This person is no longer on the server."))
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
        // Over the card, not instead of it (CallView's own dialog sheet
        // waits while the card is up).
        .dialogSheet()
    }

    @ViewBuilder
    func card(_ user: User) -> some View {
        let isSelf = user.session == model.state.session
        let channel = model.state.channels[user.channel]
        let talking = isSelf ? (model.selfTalking ? VoiceContext.normal : nil) : model.talking.context(user.session)
        List {
            Section {
                // Compact, so the actions fit the medium detent.
                HStack(spacing: 14) {
                    Avatar(user: user, talking: talking, size: 56)
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(user.name).font(.title2.weight(.bold)).lineLimit(1)
                            if isSelf { Text("(you)").font(.title3).foregroundStyle(.secondary) }
                        }
                        Text(subtitle(user, channel: channel)).font(.subheadline).foregroundStyle(.secondary)
                        UserGlyphs(user: user)
                    }
                    Spacer(minLength: 0)
                }
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 0, leading: 4, bottom: 4, trailing: 4))
            }
            if isSelf { ownActions() } else { actions(user) }
            if user.bridged {
                Section {
                    Label(Classic.tooltip, systemImage: "lock.open.fill").foregroundStyle(Neo.warn)
                }
            }
            if CommentPresence.has(user) {
                Section("Comment") {
                    CommentText(user: user, lineLimit: 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                        .onTapGesture { model.openDialog(.comment(session: isSelf ? nil : user.session)) }
                        .accessibilityHint("Shows the whole comment")
                }
            }
            if !isSelf {
                Section {
                    LocalVolumeControls(session: user.session)
                } header: {
                    Text("What You Hear")
                } footer: {
                    Text("Only on this device; \(user.name) is not told.")
                }
            }
            details(user)
        }
        .listStyle(.insetGrouped)
        .navigationTitle(user.name)
        .navigationBarTitleDisplayMode(.inline)
    }

    func subtitle(_ user: User, channel: Channel?) -> String {
        let kind = user.userId != nil ? "Registered" : "Guest"
        guard let channel else { return kind }
        return "\(kind) · in \(channel.parent == nil ? (model.state.config?.serverName.nilIfEmpty ?? channel.name) : channel.name)"
    }

    @ViewBuilder
    func actions(_ user: User) -> some View {
        Section {
            HStack(spacing: 10) {
                CardAction(title: "Message", symbol: "bubble.left.fill") {
                    nav.openChat(model, target: .user(user.session))
                }
                .accessibilityIdentifier("member-message")
                if user.fingerprint != nil {
                    CardAction(title: "Whisper", symbol: "person.wave.2.fill") {
                        Task {
                            if let id = await model.whisperTo(user.session) {
                                // The latch is macOS's Whisper menu; on the phone the
                                // whisper button talks to it while held.
                                model.whisperTarget = 0
                                nav.whisperChoice = id
                            }
                        }
                    }
                }
                CardAction(title: "Info", symbol: "info.circle.fill") {
                    model.openDialog(.userInfo(session: user.session))
                }
                .accessibilityIdentifier("member-info")
            }
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
        }
    }

    /// Your own card: your comment and your avatar.
    @ViewBuilder
    func ownActions() -> some View {
        Section {
            HStack(spacing: 10) {
                CardAction(title: "Edit Comment", symbol: "text.bubble.fill") {
                    model.openDialog(.comment(session: nil))
                }
                .accessibilityIdentifier("member-edit-comment")
                CardAction(title: "Change Avatar", symbol: "person.crop.circle.fill") {
                    model.openDialog(.avatar)
                }
                .accessibilityIdentifier("member-change-avatar")
                CardAction(title: "Info", symbol: "info.circle.fill") {
                    if let s = model.state.session { model.openDialog(.userInfo(session: s)) }
                }
            }
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
        }
    }

    @ViewBuilder
    func details(_ user: User) -> some View {
        if let fp = user.fingerprint {
            Section("Identity") {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Fingerprint").font(.caption).foregroundStyle(.secondary)
                    Text(InfoFormat.grouped(fp))
                        .font(.system(.footnote, design: .monospaced))
                        .textSelection(.enabled)
                }
            }
        }
    }
}

/// Whether a user has a comment to show (inline, or only its hash so far).
@MainActor
enum CommentPresence {
    static func has(_ u: User) -> Bool {
        ProfileActions.commentHash(u) != nil || !(u.comment ?? "").isEmpty
    }
}

/// One of the card's big buttons.
struct CardAction: View {
    let title: String
    let symbol: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: symbol).font(.title3)
                Text(title).font(.footnote.weight(.semibold)).multilineTextAlignment(.center).lineLimit(2)
            }
            .foregroundStyle(Neo.accent)
            .padding(.horizontal, 4)
            .frame(maxWidth: .infinity, minHeight: 64)
            .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
