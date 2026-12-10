// The inspector: the people in your channel (you last), and the one picked
// in the sidebar or here, with their state and quick actions.

import NeoKit
import SwiftUI

public struct MemberInspector: View {
    @Environment(AppModel.self) private var model

    public init() {}

    public var body: some View {
        @Bindable var m = model
        let s = model.state
        let members = s.selfUser.map { model.members(of: $0.channel) } ?? []
        VStack(spacing: 0) {
            List(selection: $m.selectedUser) {
                Section("In this channel — \(members.count)") {
                    ForEach(members) { u in
                        MemberRow(user: u).tag(u.session)
                            .contextMenu { UserContextMenu(session: u.session) }
                    }
                }
                let listeners = s.selfUser.map { me in s.users.values.filter { $0.listening.contains(me.channel) && $0.channel != me.channel } } ?? []
                if !listeners.isEmpty {
                    Section("Listening") {
                        ForEach(listeners.sorted(by: Tree.userOrder)) { u in MemberRow(user: u).tag(u.session) }
                    }
                }
            }
            .listStyle(.sidebar)
            .environment(\.localVolumeAnchor, .inspector)  // lane 3.3
            if let sel = model.selectedUser, let u = s.users[sel] {
                Divider()
                MemberCard(user: u)
            }
        }
        .inspectorColumnWidth(min: 220, ideal: 260, max: 380)
    }
}

public struct MemberRow: View {
    let user: User
    @Environment(AppModel.self) private var model
    public init(user: User) { self.user = user }

    public var body: some View {
        let isSelf = user.session == model.state.session
        HStack(spacing: 8) {
            Avatar(user: user, talking: isSelf ? (model.selfTalking ? .normal : nil) : model.talking.context(user.session), size: 24)
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 4) {
                    Text(user.name).lineLimit(1).foregroundStyle(isSelf ? Neo.accent : .primary)
                    if isSelf { Text("(you)").foregroundStyle(.secondary) }
                }
                if CommentText.has(user) {
                    CommentText(user: user, lineLimit: 1, plain: true).font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
            LocalVolumeGlyph(session: user.session)  // lane 3.3
            UserGlyphs(user: user)
        }
        .padding(.vertical, 2)
        .localVolumePopover(session: user.session, place: .inspector, model: model)  // lane 3.3
    }
}

/// The picked person: state, comment and quick actions.
public struct MemberCard: View {
    let user: User
    @Environment(AppModel.self) private var model

    public init(user: User) { self.user = user }

    public var body: some View {
        let isSelf = user.session == model.state.session
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                Avatar(user: user, talking: model.talking.context(user.session), size: 36)
                VStack(alignment: .leading, spacing: 2) {
                    Text(user.name).font(.headline)
                    Text(user.userId != nil ? "Registered" : "Guest").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
            }
            if user.bridged {
                Label(Classic.tooltip, systemImage: "lock.open.fill").font(.caption).foregroundStyle(Neo.warn)
            }
            if CommentText.has(user) {
                // lane 3.5: the comment, fetched by hash when long; the whole of it in the comment dialog
                CommentText(user: user, lineLimit: 4).font(.callout)
                    .onTapGesture(count: Self.openTaps) { model.openDialog(.comment(session: isSelf ? nil : user.session)) }
                    .help(Self.openTaps == 2 ? "Double-click to read it all" : "Tap to read it all")
            }
            if isSelf {
                HStack {
                    Button("Edit Comment…") { model.openDialog(.comment(session: nil)) }
                    Button("Change Avatar…") { model.openDialog(.avatar) }
                }
                .controlSize(.small)
                .neoGlassButton()
            }
            if !isSelf {
                let local = model.localSettings(for: user.session)
                HStack {
                    Button { model.setLocal(user.session, muted: local.muted != true) } label: {
                        Image(systemName: local.muted == true ? "speaker.slash.fill" : "speaker.wave.2.fill")
                            .foregroundStyle(local.muted == true ? Neo.danger : .secondary).frame(width: 18)
                    }
                    .buttonStyle(.plain)
                    .help(local.muted == true ? "Unmute for me" : "Mute for me")
                    .accessibilityLabel(local.muted == true ? "Unmute \(user.name) for me" : "Mute \(user.name) for me")
                    Slider(value: Binding(get: { local.volume ?? 1 }, set: { model.setLocal(user.session, volume: $0) }), in: 0...2)
                        .controlSize(.small)
                        .accessibilityLabel("Local volume for \(user.name)")
                    Text("\(Int(((local.volume ?? 1) * 100).rounded()))%").font(.caption).monospacedDigit().frame(width: 38, alignment: .trailing)
                }
                HStack {
                    Button("Message") { model.chatTarget = .user(user.session) }
                    Button("Info") { model.openDialog(.userInfo(session: user.session)) }
                }
                .controlSize(.small)
                .neoGlassButton()
            }
        }
        .padding(12)
    }
}
