// The channel tree: channels with their users and listeners, the talking
// rings, double-click to join, and the permission-filtered context menus.

import NeoKit
import SwiftUI

/// One row of the sidebar's selection.
public enum SidebarRow: Hashable, Sendable {
    case channel(ChannelID)
    case user(SessionID)
}

public struct ChannelSidebar: View {
    @Environment(AppModel.self) private var model
    @State private var collapsed: Set<ChannelID> = []
    @State private var selection: SidebarRow?

    public init() {}

    public var body: some View {
        let tree = model.tree
        List(selection: $selection) {
            if let root = tree.root {
                ChannelNodeRows(node: root, collapsed: $collapsed)
            }
            ForEach(tree.orphans) { ChannelNodeRows(node: $0, collapsed: $collapsed) }
        }
        .listStyle(.sidebar)
        .contextMenu(forSelectionType: SidebarRow.self) { rows in
            if let row = rows.first { MenuEntriesView(entries: entries(for: row)) }
        } primaryAction: { rows in
            // Double-click: join a channel, message a user.
            switch rows.first {
            case .channel(let c)?: model.joinChannel(c)
            case .user(let s)? where s != model.state.session:
                model.chatTarget = .user(s)
            default: break
            }
        }
        .environment(\.localVolumeAnchor, .sidebar)  // lane 3.3
        .onChange(of: selection) { _, row in
            if case .user(let s)? = row { model.selectedUser = s }
            if case .channel(let c)? = row { model.ensurePermissions(c) }
        }
        .navigationSplitViewColumnWidth(min: 200, ideal: 240, max: 360)
    }

    func entries(for row: SidebarRow) -> [MenuEntry] {
        switch row {
        case .channel(let c):
            model.ensurePermissions(rootChannel)
            model.ensurePermissions(c)
            return Menus.channel(model.state, c)
        case .user(let s):
            if let u = model.state.users[s] { model.ensurePermissions(u.channel) }
            model.ensurePermissions(rootChannel)
            return Menus.user(model.state, s)
        }
    }
}

/// A channel, then (when expanded) its users, listeners and children.
struct ChannelNodeRows: View {
    let node: TreeNode
    @Binding var collapsed: Set<ChannelID>
    @Environment(AppModel.self) private var model

    var body: some View {
        let expanded = Binding(
            get: { !collapsed.contains(node.id) },
            set: { if $0 { collapsed.remove(node.id) } else { collapsed.insert(node.id) } })
        let hasContent = !node.users.isEmpty || !node.listeners.isEmpty || !node.children.isEmpty
        if hasContent {
            DisclosureGroup(isExpanded: expanded) {
                ForEach(node.users) { UserRow(user: $0).tag(SidebarRow.user($0.session)) }
                ForEach(node.listeners) { ListenerRow(user: $0, channel: node.id) }
                ForEach(node.children) { ChannelNodeRows(node: $0, collapsed: $collapsed) }
            } label: {
                ChannelRow(node: node).tag(SidebarRow.channel(node.id))
            }
        } else {
            ChannelRow(node: node).tag(SidebarRow.channel(node.id))
        }
    }
}

public struct ChannelRow: View {
    let node: TreeNode
    @Environment(AppModel.self) private var model

    public init(node: TreeNode) { self.node = node }

    public var body: some View {
        let ch = node.channel
        let here = model.selfUser?.channel == ch.id
        let listening = model.selfUser?.listening.contains(ch.id) == true
        HStack(spacing: 6) {
            Image(systemName: ch.parent == nil ? "server.rack" : here ? "speaker.wave.2.fill" : "speaker.wave.2")
                .foregroundStyle(here ? Neo.accent : .secondary)
                .frame(width: 18)
            Text(ch.parent == nil ? (model.state.config?.serverName.nilIfEmpty ?? ch.name) : ch.name)
                .fontWeight(ch.parent == nil || here ? .semibold : .regular)
                .lineLimit(1)
            if listening {
                Image(systemName: "ear").font(.caption).foregroundStyle(.secondary).help("You are listening to this channel")
            }
            if !ch.canEnter || ch.enterRestricted {
                Image(systemName: "lock.fill").font(.caption2).foregroundStyle(.tertiary)
                    .help(ch.canEnter ? "Entering is restricted" : "You may not enter this channel")
            }
            if !ch.links.isEmpty {
                Image(systemName: "link").font(.caption2).foregroundStyle(.tertiary).help("Linked to other channels")
            }
            Spacer(minLength: 0)
            if let n = model.inbox.unread.channels[ch.id], n > 0 { UnreadBadge(count: n) }
            if ch.maxUsers > 0 {
                Text("\(node.users.count)/\(ch.maxUsers)").font(.caption).monospacedDigit().foregroundStyle(.secondary)
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(here ? .isSelected : [])
    }
}

public struct UserRow: View {
    let user: User
    @Environment(AppModel.self) private var model

    public init(user: User) { self.user = user }

    public var body: some View {
        let isSelf = user.session == model.state.session
        HStack(spacing: 6) {
            Avatar(user: user, talking: isSelf ? (model.selfTalking ? .normal : nil) : model.talking.context(user.session), size: 18)
            Text(user.name)
                .foregroundStyle(isSelf ? Neo.accent : .primary)
                .fontWeight(isSelf ? .medium : .regular)
                .lineLimit(1)
            if user.bridged {
                Text("Classic").font(.caption2.weight(.semibold)).foregroundStyle(Neo.warn)
                    .padding(.horizontal, 4).padding(.vertical, 1)
                    .background(Neo.warn.opacity(0.15), in: Capsule())
                    .help(Classic.tooltip)
            }
            Spacer(minLength: 0)
            if !isSelf, case let n = model.unreadDirect(user.session), n > 0 { UnreadBadge(count: n) }
            LocalVolumeGlyph(session: user.session)  // lane 3.3
            UserGlyphs(user: user)
        }
        .contentShape(Rectangle())
        .localVolumePopover(session: user.session, place: .sidebar, model: model)  // lane 3.3
    }
}

/// Someone listening to a channel they are not in (yourself: right-click to stop).
public struct ListenerRow: View {
    let user: User
    let channel: ChannelID
    @Environment(AppModel.self) private var model
    public init(user: User, channel: ChannelID) {
        self.user = user
        self.channel = channel
    }

    public var body: some View {
        let own = user.session == model.state.session
        HStack(spacing: 6) {
            Image(systemName: "ear").foregroundStyle(own ? Neo.accent : .secondary).frame(width: 23)
            Text(user.name).foregroundStyle(.secondary).italic().lineLimit(1)
        }
        .help(own ? "You are listening to this channel" : "\(user.name) is listening")
        .contextMenu {
            if own { Button("Stop listening") { model.toggleListening(channel) } }
        }
    }
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
