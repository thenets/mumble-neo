// The call's home screen: the channel tree with the people in each channel.
// Tap a channel to move there, a person for their card; your channel is
// highlighted and the talking rings are live. A row on top leads to the
// chat with its unread count, and another to the cameras while someone in
// your channel has one on; the toolbar has Settings, the cameras and the
// chat. A long press opens the shared channel and user menus (NeoUI's
// Menus, filtered by your permissions).

import NeoKit
import NeoUI
import SwiftUI

struct HomeView: View {
    @Environment(AppModel.self) private var model
    @Environment(PhoneNavigation.self) private var nav

    var body: some View {
        let s = model.state
        let nodes = model.tree.flattened
        List {
            Section {
                ChatEntryRow()
                if !CameraSummary.people(s).isEmpty { CamerasEntryRow() }
            }
            if !Classic.audience(s).isEmpty {
                Section { ClassicNotice() }
            }
            Section {
                ForEach(nodes) { node in
                    ChannelRow(node: node)
                    ForEach(node.users) { u in
                        MemberRow(user: u, depth: node.depth)
                    }
                    ForEach(node.listeners) { u in
                        ListenerRow(user: u, channel: node.id, depth: node.depth)
                    }
                }
            } header: {
                Text("Channels")
            }
        }
        .listStyle(.insetGrouped)
        .navigationTitle(s.config?.serverName.nilIfEmpty ?? model.address)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button {
                    nav.openSettings()
                } label: {
                    Image(systemName: "gearshape")
                }
                .accessibilityLabel("Settings")
                .accessibilityIdentifier("open-settings")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    nav.openCameras()
                } label: {
                    Image(systemName: model.ownCamera == .idle ? "video" : "video.fill")
                }
                .accessibilityLabel("Cameras")
                .accessibilityIdentifier("open-cameras")
            }
            ToolbarItem(placement: .topBarTrailing) {
                ChatToolbarButton()
            }
        }
    }
}

/// The chat button with the unread count (all conversations).
struct ChatToolbarButton: View {
    @Environment(AppModel.self) private var model
    @Environment(PhoneNavigation.self) private var nav

    var body: some View {
        let unread = model.inbox.unread.total
        Button {
            nav.openChat(model)
        } label: {
            Image(systemName: unread > 0 ? "bubble.left.and.text.bubble.right.fill" : "bubble.left.and.text.bubble.right")
                .overlay(alignment: .topTrailing) {
                    if let t = BadgeText.of(unread) {
                        Text(t)
                            .font(.system(size: 11, weight: .bold))
                            .monospacedDigit()
                            .foregroundStyle(.white)
                            .padding(.horizontal, 4)
                            .frame(minWidth: 17, minHeight: 17)
                            .background(Neo.accent, in: Capsule())
                            .offset(x: 10, y: -8)
                    }
                }
        }
        .accessibilityLabel(unread > 0 ? "Chat, \(unread) unread" : "Chat")
        .accessibilityIdentifier("open-chat")
    }
}

/// The chat as a row: the newest line and the unread count.
struct ChatEntryRow: View {
    @Environment(AppModel.self) private var model
    @Environment(PhoneNavigation.self) private var nav

    var body: some View {
        let s = model.state
        let last = s.chat.last { $0.scope != .system || $0.welcome }
        let unread = model.inbox.unread.total
        let mentioned = !model.inbox.unread.mentioned.isEmpty
        Button {
            nav.openChat(model)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "bubble.left.and.text.bubble.right.fill")
                    .font(.title3)
                    .foregroundStyle(Neo.accent)
                    .frame(width: 36, height: 36)
                    .background(Neo.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text("Chat").font(.body.weight(.semibold)).foregroundStyle(.primary)
                    Text(last.map { preview($0) } ?? "No messages yet")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                UnreadBadge(count: unread, mentioned: mentioned)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens the chat")
    }

    func preview(_ l: ChatLine) -> String {
        let text = Markdown.plainText(l.text).replacingOccurrences(of: "\n", with: " ")
        return l.scope == .system ? text : "\(l.from): \(text)"
    }
}

/// The cameras as a row: who has one on in your channel.
struct CamerasEntryRow: View {
    @Environment(AppModel.self) private var model
    @Environment(PhoneNavigation.self) private var nav

    var body: some View {
        let people = CameraSummary.people(model.state)
        Button {
            nav.openCameras()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "video.fill")
                    .font(.title3)
                    .foregroundStyle(Neo.accent)
                    .frame(width: 36, height: 36)
                    .background(Neo.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text("Cameras").font(.body.weight(.semibold)).foregroundStyle(.primary)
                    Text(CameraSummary.line(people.map(\.name)))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Text("\(people.count)")
                    .font(.footnote.weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Cameras, \(people.count) on")
        .accessibilityHint("Shows the cameras")
        .accessibilityIdentifier("open-cameras-row")
    }
}

/// A channel: tap to move there.
struct ChannelRow: View {
    let node: TreeNode
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let ch = node.channel
        let here = model.selfUser?.channel == ch.id
        let listening = model.selfUser?.listening.contains(ch.id) == true
        let unread = model.inbox.unread.channels[ch.id] ?? 0
        Button {
            model.joinChannel(ch.id)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: ch.parent == nil ? "server.rack" : here ? "speaker.wave.2.fill" : "speaker.wave.2")
                    .foregroundStyle(here ? Neo.accent : .secondary)
                    .frame(width: 24)
                Text(ch.parent == nil ? (model.state.config?.serverName.nilIfEmpty ?? ch.name) : ch.name)
                    .font(.body.weight(ch.parent == nil || here ? .semibold : .regular))
                    .foregroundStyle(here ? Neo.accent : .primary)
                    .lineLimit(1)
                if listening {
                    Image(systemName: "ear").font(.footnote).foregroundStyle(.secondary).accessibilityLabel("Listening")
                }
                if !ch.canEnter || ch.enterRestricted {
                    Image(systemName: "lock.fill").font(.caption).foregroundStyle(.tertiary)
                        .accessibilityLabel(ch.canEnter ? "Entering is restricted" : "You may not enter")
                }
                if !ch.links.isEmpty {
                    Image(systemName: "link").font(.caption).foregroundStyle(.tertiary).accessibilityLabel("Linked")
                }
                Spacer(minLength: 4)
                UnreadBadge(count: unread)
                if ch.maxUsers > 0 {
                    Text("\(node.users.count)/\(ch.maxUsers)").font(.footnote).monospacedDigit().foregroundStyle(.secondary)
                } else if !node.users.isEmpty && !here {
                    Text("\(node.users.count)").font(.footnote).monospacedDigit().foregroundStyle(.secondary)
                }
            }
            .padding(.leading, CGFloat(max(0, node.depth - 1)) * 16)
            .frame(minHeight: 36)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!ch.canEnter && !here)
        // A stronger tint in dark mode, where 12% vanishes into the row.
        .listRowBackground(here ? Neo.accent.opacity(scheme == .dark ? 0.28 : 0.12) : nil)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(here ? .isSelected : [])
        .accessibilityHint(here ? "You are here" : "Moves you to this channel")
        .swipeActions(edge: .trailing) {
            if ch.parent != nil {
                Button {
                    model.toggleListening(ch.id)
                } label: {
                    Label(listening ? "Stop Listening" : "Listen", systemImage: listening ? "ear.trianglebadge.exclamationmark" : "ear")
                }
                .tint(Neo.accent)
            }
        }
        .contextMenu {
            // The shared channel menu (permission filtered), then the
            // phone's one extra: a voice target that shouts into it.
            MenuEntriesView(entries: Menus.channel(model.state, ch.id))
            Divider()
            Button("Shout to Channel", systemImage: "megaphone") { Task { await model.shoutTo(ch.id) } }
        }
        .onAppear { if here { model.ensurePermissions(ch.id) } }
    }
}

/// A person in a channel: tap for their card.
struct MemberRow: View {
    let user: User
    let depth: Int
    @Environment(AppModel.self) private var model
    @Environment(PhoneNavigation.self) private var nav

    var body: some View {
        let isSelf = user.session == model.state.session
        let talking = isSelf ? (model.selfTalking ? VoiceContext.normal : nil) : model.talking.context(user.session)
        let local = model.localSettings(for: user.session)
        Button {
            nav.memberSheet = user.session
        } label: {
            HStack(spacing: 10) {
                Avatar(user: user, talking: talking, size: 30)
                Text(user.name)
                    .foregroundStyle(isSelf ? Neo.accent : .primary)
                    .fontWeight(isSelf ? .semibold : .regular)
                    .lineLimit(1)
                if isSelf { Text("(you)").font(.subheadline).foregroundStyle(.secondary) }
                if user.bridged {
                    Text("Classic").font(.caption2.weight(.semibold)).foregroundStyle(Neo.warn)
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(Neo.warn.opacity(0.15), in: Capsule())
                }
                Spacer(minLength: 4)
                if !isSelf { UnreadBadge(count: model.unreadDirect(user.session)) }
                if local.muted == true {
                    Image(systemName: "speaker.slash.fill").font(.footnote).foregroundStyle(Neo.danger)
                        .accessibilityLabel("Muted for you")
                } else if let v = local.volume, v != 1 {
                    Text("\(Int((v * 100).rounded()))%").font(.caption).monospacedDigit().foregroundStyle(.secondary)
                }
                UserGlyphs(user: user)
            }
            .padding(.leading, CGFloat(depth) * 16 + 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu { UserContextMenu(session: user.session) }
        .accessibilityElement(children: .combine)
        .accessibilityHint("Shows \(isSelf ? "your" : "their") card")
    }
}

/// Someone listening to a channel they are not in.
struct ListenerRow: View {
    let user: User
    let channel: ChannelID
    let depth: Int
    @Environment(AppModel.self) private var model

    var body: some View {
        let own = user.session == model.state.session
        HStack(spacing: 10) {
            Image(systemName: "ear").foregroundStyle(own ? Neo.accent : .secondary).frame(width: 36)
            Text(user.name).italic().foregroundStyle(.secondary).lineLimit(1)
        }
        .padding(.leading, CGFloat(depth) * 16 + 4)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(own ? "You are listening" : "\(user.name) is listening")
        .swipeActions {
            if own { Button("Stop Listening") { model.toggleListening(channel) } }
        }
    }
}

/// Your channel is not end-to-end encrypted: a classic client is in its audience.
struct ClassicNotice: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Button {
            model.openDialog(.classicWarning)
        } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "lock.open.trianglebadge.exclamationmark.fill").foregroundStyle(Neo.warn)
                Text(Classic.warning).font(.subheadline).foregroundStyle(.primary).multilineTextAlignment(.leading)
            }
        }
        .buttonStyle(.plain)
        .listRowBackground(Neo.warn.opacity(0.12))
        .accessibilityHint("Shows who uses a classic client")
    }
}
