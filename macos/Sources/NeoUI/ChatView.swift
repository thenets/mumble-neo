// The centre column: the conversation (your channel or one person, picked
// in the header, ChatHeader.swift), the classic-client warning, the
// transcript and the composer (whose picker sends to the channel or the
// whole tree).

import NeoKit
import SwiftUI

public struct ChatView: View {
    @Environment(AppModel.self) private var model
    @State private var draft = ""
    @State private var composerHeight: CGFloat = 22

    public init() {}

    public var body: some View {
        let s = model.state
        let me = s.selfUser
        let channel = me.flatMap { s.channels[$0.channel] }
        VStack(spacing: 0) {
            ConversationBar()
            if !Classic.audience(s).isEmpty {
                ClassicBanner()
            }
            TranscriptView(
                lines: model.visibleChat, selfName: me?.name, groupMessages: model.settings.settings.groupMessages,
                highlightMentions: model.settings.settings.highlightMentions, textScale: model.settings.settings.textScale)
                .id(model.activeConversation)
            composer(channel: channel)
        }
        .navigationTitle(title(channel))
        .neoNavigationSubtitle(subtitle)
    }

    func title(_ channel: Channel?) -> String {
        switch model.chatTarget {
        case .user(let sess): return model.state.users[sess]?.name ?? "Direct message"
        case .tree: return (channel?.name ?? "Channel") + " and below"
        case .channel: return channel.map { $0.parent == nil ? (model.state.config?.serverName ?? $0.name) : $0.name } ?? "Mumble Neo"
        }
    }

    var subtitle: String {
        let s = model.state
        guard let me = s.selfUser else { return "" }
        if case .user = model.chatTarget { return "Direct message" }
        let n = s.users.values.filter { $0.channel == me.channel }.count
        return Tree.channelPath(s.channels, me.channel) + " · \(n) \(n == 1 ? "person" : "people")"
    }

    @ViewBuilder
    func composer(channel: Channel?) -> some View {
        let names = model.state.users.values.filter { $0.session != model.state.session }.map(\.name)
        HStack(alignment: .bottom, spacing: 8) {
            TargetPicker()
            Composer(
                text: $draft, placeholder: placeholder(channel), sendKey: model.settings.settings.sendKey, names: names,
                height: $composerHeight
            ) { text in
                model.sendChat(text)
            }
            #if os(macOS)
            .frame(height: composerHeight)
            #endif
            .padding(.vertical, 5)
            .padding(.horizontal, 10)
            .background(.background.opacity(0.6), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(.separator))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    func placeholder(_ channel: Channel?) -> String {
        switch model.chatTarget {
        case .user(let s): return "Message \(model.state.users[s]?.name ?? "them")"
        case .tree: return "Message \(channel?.name ?? "the channel") and its subchannels"
        case .channel: return "Message \(channel?.name ?? "the channel")"
        }
    }
}

/// Where the composer sends: your channel, the tree, or a direct message.
public struct TargetPicker: View {
    @Environment(AppModel.self) private var model

    public init() {}

    public var body: some View {
        @Bindable var m = model
        Menu {
            Picker("Send to", selection: $m.chatTarget) {
                Label("This channel", systemImage: "speaker.wave.2").tag(ChatTarget.channel)
                Label("This channel and its subchannels", systemImage: "list.bullet.indent").tag(ChatTarget.tree)
            }
            .pickerStyle(.inline)
        } label: {
            #if os(iOS)
            // A thumb-sized target beside the phone's composer.
            Image(systemName: icon)
                .font(.body.weight(.semibold))
                .foregroundStyle(Neo.accent)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
            #else
            Image(systemName: icon)
            #endif
        }
        #if os(macOS)
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .padding(.bottom, 8)
        #endif
        .help("Where your messages go")
        .accessibilityLabel("Send to")
        #if os(iOS)
        .accessibilityValue(model.chatTarget == .tree ? "This channel and its subchannels" : "This channel")
        #endif
    }

    var icon: String {
        switch model.chatTarget {
        case .channel: "number"
        case .tree: "list.bullet.indent"
        case .user: "person.fill"
        }
    }
}

/// Your channel is not end-to-end encrypted: a classic client is in its audience.
public struct ClassicBanner: View {
    @Environment(AppModel.self) private var model
    public init() {}

    public var body: some View {
        Button {
            model.openDialog(.classicWarning)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "lock.open.trianglebadge.exclamationmark.fill").foregroundStyle(Neo.warn)
                Text(Classic.warning).font(.callout).multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(Neo.warn.opacity(0.12))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Shows who uses a classic client")
    }
}
