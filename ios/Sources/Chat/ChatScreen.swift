// The chat, pushed over the channel list: which conversation (your
// channel's, or a direct one; a strip of chips with their unread counts and
// a button to message anyone online), the transcript and the composer, with
// the voice dock below it (it folds to one row while the keyboard is up).
// The conversation logic is the model's (chatTarget, visibleChat, the
// inbox); the screen counts as read only while it is in front (ChatFocus).

import NeoKit
import SwiftUI

struct ChatScreen: View {
    @Environment(AppModel.self) private var model
    @State private var draft = ""

    var body: some View {
        let s = model.state
        let me = s.selfUser
        let channel = me.flatMap { s.channels[$0.channel] }
        // SHARED: NeoUI's TranscriptView (with its message rows, avatars,
        // mention styling and the welcome card) replaces PlaceholderTranscript.
        PlaceholderTranscript(lines: model.visibleChat, selfName: me?.name, highlightMentions: model.settings.settings.highlightMentions)
            .id(model.activeConversation)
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
                // SHARED: NeoUI's iOS text composer inside ChatView (mentions,
                // send key, attachments) replaces PlaceholderComposer.
                VStack(spacing: 0) {
                    PlaceholderComposer(text: $draft, placeholder: placeholder(channel)) { text in
                        model.sendChat(text)
                    } accessory: {
                        if case .user = model.chatTarget {
                            EmptyView()
                        } else {
                            ChatTargetPicker()
                        }
                    }
                    VoiceDock()
                        .background(.bar)
                }
            }
            .navigationTitle(title(channel))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { NewMessageMenu() }
            }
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
                if !selected { PlaceholderUnreadBadge(count: unread, mentioned: mentioned) }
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

/// Where the composer sends in the channel chat: your channel, or it and its subchannels.
struct ChatTargetPicker: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var m = model
        Menu {
            Picker("Send to", selection: $m.chatTarget) {
                Label("This channel", systemImage: "number").tag(ChatTarget.channel)
                Label("This channel and its subchannels", systemImage: "list.bullet.indent").tag(ChatTarget.tree)
            }
        } label: {
            Image(systemName: model.chatTarget == .tree ? "list.bullet.indent" : "number")
                .font(.body.weight(.semibold))
                .foregroundStyle(Neo.accent)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .accessibilityLabel("Send to")
        .accessibilityValue(model.chatTarget == .tree ? "This channel and its subchannels" : "This channel")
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
