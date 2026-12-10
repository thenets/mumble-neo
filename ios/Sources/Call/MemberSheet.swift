// A person's card, as a sheet: who they are, their comment and state, what
// you hear of them (local volume and mute, here only), and Message,
// Whisper and Info. The phone's version of macOS's MemberCard
// (MemberInspector.swift).

import NeoKit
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
                    PlaceholderAvatar(user: user, talking: talking, size: 56)
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(user.name).font(.title2.weight(.bold)).lineLimit(1)
                            if isSelf { Text("(you)").font(.title3).foregroundStyle(.secondary) }
                        }
                        Text(subtitle(user, channel: channel)).font(.subheadline).foregroundStyle(.secondary)
                        PlaceholderUserGlyphs(user: user)
                    }
                    Spacer(minLength: 0)
                }
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets(top: 0, leading: 4, bottom: 4, trailing: 4))
            }
            if !isSelf { actions(user) }
            if user.bridged {
                Section {
                    Label(Classic.tooltip, systemImage: "lock.open.fill").foregroundStyle(Neo.warn)
                }
            }
            if let c = user.comment?.nilIfEmpty {
                Section("Comment") {
                    // SHARED: NeoUI's CommentText (a long comment fetched by
                    // hash, the whole of it in the comment dialog) replaces this.
                    Text(Markdown.attributed(c))
                }
            }
            if !isSelf {
                localVolume(user)
            } else {
                Section {
                    // SHARED: "Edit Comment…" and "Change Avatar…" open NeoUI's
                    // CommentEditor and AvatarEditor (model.openDialog(.comment(session: nil)),
                    // .avatar) here.
                    Label("Your comment and avatar can be changed on the desktop and web apps for now.", systemImage: "info.circle")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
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
                    // SHARED: NeoUI's UserInfoDialog shows through the dialog
                    // host for this route; until then the placeholder host does.
                    model.openDialog(.userInfo(session: user.session))
                }
            }
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
        }
    }

    @ViewBuilder
    func localVolume(_ user: User) -> some View {
        let local = model.localSettings(for: user.session)
        let muted = local.muted == true
        Section {
            Toggle(isOn: Binding(get: { muted }, set: { model.setLocal(user.session, muted: $0) })) {
                Label("Mute for Me", systemImage: muted ? "speaker.slash.fill" : "speaker.wave.2.fill")
            }
            .tint(Neo.danger)
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text("Volume")
                    Spacer()
                    Text("\(Int(((local.volume ?? 1) * 100).rounded()))%").monospacedDigit().foregroundStyle(.secondary)
                }
                Slider(value: Binding(get: { local.volume ?? 1 }, set: { model.setLocal(user.session, volume: $0) }), in: 0...2) {
                    Text("Volume")
                } minimumValueLabel: {
                    Image(systemName: "speaker.fill").foregroundStyle(.secondary)
                } maximumValueLabel: {
                    Image(systemName: "speaker.wave.3.fill").foregroundStyle(.secondary)
                }
                .accessibilityLabel("Volume for \(user.name)")
                .accessibilityValue("\(Int(((local.volume ?? 1) * 100).rounded())) percent")
            }
            .disabled(muted)
            if (local.volume ?? 1) != 1 {
                Button("Reset Volume") { model.setLocal(user.session, volume: 1) }
            }
        } header: {
            Text("What You Hear")
        } footer: {
            Text("Only on this device; \(user.name) is not told.")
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

/// One of the card's big buttons.
struct CardAction: View {
    let title: String
    let symbol: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: symbol).font(.title3)
                Text(title).font(.footnote.weight(.semibold))
            }
            .foregroundStyle(Neo.accent)
            .frame(maxWidth: .infinity, minHeight: 64)
            .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
