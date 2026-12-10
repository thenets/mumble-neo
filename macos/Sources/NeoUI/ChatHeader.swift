// The chat header: which conversation the transcript shows and the
// composer sends to. Your channel's chat, then a tab per direct
// conversation (the people you have exchanged direct lines with, and the
// one open), each with its unread count; and a menu to start a direct
// message with anyone online. The web's "To: @name" strip, as tabs.

import NeoKit
import SwiftUI

public struct ConversationBar: View {
    @Environment(AppModel.self) private var model

    public init() {}

    public var body: some View {
        let s = model.state
        let channel = s.selfUser.flatMap { s.channels[$0.channel] }
        let people = model.directPeople
        let others = s.users.values.filter { $0.session != s.session }.sorted(by: Tree.userOrder)
        HStack(spacing: 6) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ConversationTab(
                        title: channel.map { $0.parent == nil ? (s.config?.serverName.nilIfEmpty ?? $0.name) : $0.name } ?? "Channel",
                        systemImage: "number", selected: model.activeConversation == .room,
                        unread: model.inbox.unread.count(.room), mentioned: model.inbox.unread.mentioned.contains(.room)
                    ) {
                        model.openConversation(.room)
                    }
                    .accessibilityIdentifier("conversation-channel")
                    ForEach(people) { u in
                        let conv = model.conversation(with: u.session)
                        let selected = model.chatTarget == .user(u.session)
                        ConversationTab(
                            title: u.name, systemImage: "person.fill", selected: selected,
                            unread: conv.map { model.inbox.unread.count($0) } ?? 0,
                            mentioned: false, onClose: selected ? { model.chatTarget = .channel } : nil
                        ) {
                            model.chatTarget = .user(u.session)
                        }
                        .accessibilityIdentifier("conversation-\(u.name)")
                    }
                }
                .padding(.vertical, 1)
            }
            Menu {
                if others.isEmpty {
                    Text("Nobody else is here")
                }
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
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .help("Send a direct message")
            .accessibilityLabel("Direct message")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(.bar)
        .overlay(alignment: .bottom) { Divider() }
    }
}

struct ConversationTab: View {
    let title: String
    let systemImage: String
    let selected: Bool
    let unread: Int
    let mentioned: Bool
    var onClose: (() -> Void)?
    let action: () -> Void

    var body: some View {
        HStack(spacing: 5) {
            Button(action: action) {
                HStack(spacing: 5) {
                    Image(systemName: systemImage).font(.caption).foregroundStyle(selected ? Neo.accent : .secondary)
                    Text(title).lineLimit(1).fontWeight(selected || unread > 0 ? .semibold : .regular)
                    if unread > 0 && !selected { UnreadBadge(count: unread, mentioned: mentioned) }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if let onClose {
                Button(action: onClose) {
                    Image(systemName: "xmark").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .help("Back to the channel")
                .accessibilityLabel("Back to the channel")
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .background(selected ? AnyShapeStyle(Neo.accent.opacity(0.14)) : AnyShapeStyle(.clear), in: Capsule())
        .overlay(Capsule().strokeBorder(selected ? Neo.accent.opacity(0.35) : Color.clear))
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityValue(unread > 0 ? "\(unread) unread" : "")
    }
}

/// An unread count: a pill, orange when a line mentions you; nothing for none.
public struct UnreadBadge: View {
    let count: Int
    var mentioned = false

    public init(count: Int, mentioned: Bool = false) {
        self.count = count
        self.mentioned = mentioned
    }

    public var body: some View {
        // The Mac's callers only draw it for a count; the phone's rows draw it always.
        if count > 0 {
            Text(count > 99 ? "99+" : "\(count)")
                .font(.caption2.weight(.bold))
                .monospacedDigit()
                .foregroundStyle(.white)
                .padding(.horizontal, 5)
                .frame(minWidth: 16, minHeight: 16)
                .background(mentioned ? Neo.warn : Neo.accent, in: Capsule())
                .accessibilityLabel("\(count) unread")
        }
    }
}
