// The chat, pushed over the channel list: which conversation (your
// channel's, or a direct one; a strip of chips with their unread counts and
// a button to message anyone online), NeoUI's transcript and composer, with
// the voice dock below it (it folds to one row while the keyboard is up).
// The conversation logic is the model's (chatTarget, visibleChat, the
// inbox); the screen counts as read only while it is in front (ChatFocus).

import NeoKit
import NeoUI
import SwiftUI

struct ChatScreen: View {
    @Environment(AppModel.self) private var model
    @State private var draft = ""
    @State private var composerHeight: CGFloat = 0

    var body: some View {
        let s = model.state
        let me = s.selfUser
        let channel = me.flatMap { s.channels[$0.channel] }
        let st = model.settings.settings
        let lines = model.visibleChat
        TranscriptView(
            lines: lines, selfName: me?.name, groupMessages: st.groupMessages, highlightMentions: st.highlightMentions,
            textScale: st.textScale)
            .id(model.activeConversation)
            .overlay {
                if lines.isEmpty {
                    ContentUnavailableView("No Messages", systemImage: "bubble.left.and.bubble.right", description: Text("Say hello."))
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                VStack(spacing: 0) {
                    ConnectionBanner()
                    ConversationStrip()
                    if !Classic.audience(s).isEmpty, model.activeConversation == .room {
                        ClassicStrip()
                    }
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(spacing: 0) {
                    HStack(alignment: .bottom, spacing: 2) {
                        if case .user = model.chatTarget {
                        } else {
                            TargetPicker()
                        }
                        Composer(
                            text: $draft, placeholder: placeholder(channel), sendKey: st.sendKey, names: mentionNames,
                            height: $composerHeight
                        ) { text in
                            model.sendChat(text)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    VoiceDock()
                }
                // One bar behind the composer and the dock, edge to edge (the
                // dock is narrower than the screen in landscape).
                .frame(maxWidth: .infinity)
                .background(.bar)
            }
            .navigationTitle(title(channel))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { NewMessageMenu() }
            }
    }

    /// Everyone else, for @mentions.
    var mentionNames: [String] {
        model.state.users.values.filter { $0.session != model.state.session }.map(\.name)
    }

    func title(_ channel: Channel?) -> String {
        switch model.chatTarget {
        case .user(let sess): return model.state.users[sess]?.name ?? "Direct Message"
        case .tree: return (channel?.name ?? "Channel") + " and Below"
        case .channel: return channel.map { $0.parent == nil ? (model.state.config?.serverName.nilIfEmpty ?? $0.name) : $0.name } ?? "Chat"
        }
    }

    func placeholder(_ channel: Channel?) -> String {
        switch model.chatTarget {
        case .user(let s): return "Message \(model.state.users[s]?.name ?? "them")"
        case .tree: return "Message \(channel?.name ?? "the channel") and below"
        case .channel: return "Message \(channel?.name ?? "the channel")"
        }
    }
}

/// The conversations: your channel's, then each direct one (the people you
/// have exchanged direct lines with, and the one open), with unread counts.
struct ConversationStrip: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let s = model.state
        let channel = s.selfUser.flatMap { s.channels[$0.channel] }
        let people = model.directPeople
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ConversationChip(
                    title: channel.map { $0.parent == nil ? (s.config?.serverName.nilIfEmpty ?? $0.name) : $0.name } ?? "Channel",
                    systemImage: "number", selected: model.activeConversation == .room,
                    unread: model.inbox.unread.count(.room), mentioned: model.inbox.unread.mentioned.contains(.room)
                ) {
                    model.openConversation(.room)
                }
                .accessibilityIdentifier("conversation-channel")
                ForEach(people) { u in
                    let conv = model.conversation(with: u.session)
                    ConversationChip(
                        title: u.name, systemImage: "person.fill", selected: model.chatTarget == .user(u.session),
                        unread: conv.map { model.inbox.unread.count($0) } ?? 0, mentioned: false
                    ) {
                        model.chatTarget = .user(u.session)
                    }
                    .accessibilityIdentifier("conversation-\(u.name)")
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
        }
        .background(.bar)
        .overlay(alignment: .bottom) { Divider() }
    }
}

struct ConversationChip: View {
    let title: String
    let systemImage: String
    let selected: Bool
    let unread: Int
    let mentioned: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: systemImage).font(.caption.weight(.semibold))
                Text(title).lineLimit(1).fontWeight(selected || unread > 0 ? .semibold : .regular)
                if !selected { UnreadBadge(count: unread, mentioned: mentioned) }
            }
            .font(.subheadline)
            .foregroundStyle(selected ? .white : .primary)
            .padding(.horizontal, 12)
            .frame(minHeight: 36)
            .background(Capsule().fill(selected ? AnyShapeStyle(Neo.accent) : AnyShapeStyle(Color.primary.opacity(0.07))))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityValue(unread > 0 ? "\(unread) unread" : "")
    }
}

/// Start a direct message with anyone online.
struct NewMessageMenu: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let s = model.state
        let others = s.users.values.filter { $0.session != s.session }.sorted(by: Tree.userOrder)
        Menu {
            if others.isEmpty { Text("Nobody else is here") }
            ForEach(others) { u in
                Button {
                    model.chatTarget = .user(u.session)
                } label: {
                    let n = model.unreadDirect(u.session)
                    Text(n > 0 ? "\(u.name) (\(n))" : u.name)
                }
            }
        } label: {
            Image(systemName: "square.and.pencil")
        }
        .accessibilityLabel("Direct message")
    }
}

/// Your channel is not end-to-end encrypted (the chat's slim version of the home notice).
struct ClassicStrip: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Button {
            model.openDialog(.classicWarning)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "lock.open.trianglebadge.exclamationmark.fill").foregroundStyle(Neo.warn)
                Text("Not end-to-end encrypted").font(.footnote.weight(.semibold))
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(Neo.warn.opacity(0.14))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Shows who uses a classic client")
    }
}
