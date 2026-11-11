// The dialogs, shown as sheets for the open DialogRoute. M1 lane C draws the
// simpler ones (server info, encryption details, the Classic warning, local
// volume); the rest are stubs that Phase 3 (and later milestones) fill.

import NeoKit
import SwiftUI

public struct DialogHost: View {
    let route: DialogRoute
    @Environment(AppModel.self) private var model

    public init(route: DialogRoute) { self.route = route }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            content
            // lane 3.5: the avatar and comment dialogs draw their own buttons
            if !route.drawsOwnFooter {
                Divider()
                HStack {
                    Spacer()
                    Button("Done") { model.closeDialog() }
                        .keyboardShortcut(.defaultAction)
                }
                .padding(14)
            }
        }
        .frame(minWidth: 420, idealWidth: 480)
    }

    @ViewBuilder
    var content: some View {
        switch route {
        case .serverInfo: ServerInfoView()
        case .encryption: EncryptionView()
        case .classicWarning: ClassicWarningView()
        case .localVolume(let s): LocalVolumeView(session: s)
        // lane 3.5: avatars and comments
        case .comment(let s): CommentDialog(session: s)
        case .avatar: AvatarEditor()
        default: StubDialogView(route: route)
        }
    }
}

// lane 3.5: avatars and comments
extension DialogRoute {
    /// Dialogs with their own Cancel / Save row instead of Done.
    var drawsOwnFooter: Bool {
        switch self {
        case .comment, .avatar: true
        default: false
        }
    }
}

/// A dialog header: symbol, title, one line.
struct DialogHeader: View {
    let symbol: String
    let title: String
    let subtitle: String
    var tint: Color = Neo.accent
    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: symbol).font(.system(size: 28)).foregroundStyle(tint).frame(width: 40)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.title3.weight(.semibold))
                Text(subtitle).font(.callout).foregroundStyle(.secondary)
            }
        }
        .padding([.horizontal, .top], 20)
        .padding(.bottom, 12)
    }
}

struct ServerInfoView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let s = model.state
        let c = s.config ?? ServerConfig()
        VStack(alignment: .leading, spacing: 0) {
            DialogHeader(symbol: "server.rack", title: c.serverName.isEmpty ? "Server" : c.serverName, subtitle: model.address)
            Form {
                Section("Connection") {
                    LabeledContent("Transport", value: model.stats.map { $0.transport == .quic ? "QUIC (UDP)" : "WebSocket relay" } ?? "—")
                    if let r = model.stats?.rttMs { LabeledContent("Round trip", value: "\(Int(r.rounded())) ms") }
                    if let reason = model.stats?.fallbackReason { LabeledContent("Why the relay", value: reason) }
                    LabeledContent("Encryption", value: Classic.audience(s).isEmpty ? "End-to-end (voice)" : "Not end-to-end in your channel")
                }
                Section("Server") {
                    LabeledContent("People online", value: "\(s.users.count)" + (c.maxUsers > 0 ? " of \(c.maxUsers)" : ""))
                    LabeledContent("Channels", value: "\(s.channels.count)")
                    LabeledContent("Voice bandwidth", value: "\(c.maxBandwidth / 1000) kbit/s per person")
                    LabeledContent("Message length", value: "\(c.textMessageLength) characters")
                    LabeledContent("Recording", value: c.allowRecording ? "Allowed" : "Not allowed")
                    LabeledContent("Registered users only", value: c.registeredOnly ? "Yes" : "No")
                }
                if !s.welcomeText.isEmpty {
                    Section("Welcome") {
                        Text(Markdown.attributed(s.welcomeText)).textSelection(.enabled)
                    }
                }
            }
            .formStyle(.grouped)
            .frame(minHeight: 380)
        }
    }
}

struct EncryptionView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let s = model.state
        let classic = Classic.audience(s)
        let e2e = classic.isEmpty
        VStack(alignment: .leading, spacing: 0) {
            DialogHeader(
                symbol: e2e ? "lock.shield.fill" : "lock.open.trianglebadge.exclamationmark.fill",
                title: e2e ? "End-to-end encrypted" : "Not end-to-end encrypted",
                subtitle: e2e
                    ? "Voice in your channel is encrypted on your Mac and decrypted only by the people who hear it."
                    : "Someone in your channel's audience uses a classic Mumble client.",
                tint: e2e ? Neo.speaking : Neo.warn)
            Form {
                Section("This device") {
                    LabeledContent("Identity") {
                        Text(model.identity.map { Self.grouped($0.fingerprint) } ?? "—")
                            .font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                            .multilineTextAlignment(.trailing)
                    }
                    if let id = model.identity {
                        LabeledContent("Key created", value: Date(timeIntervalSince1970: id.created / 1000).formatted(date: .abbreviated, time: .shortened))
                    }
                }
                Section("Your channel") {
                    LabeledContent("Verified keys", value: "\(model.stats?.e2eePeersVerified ?? 0)")
                    if let f = model.stats?.e2eePeersFailed, f > 0 { LabeledContent("Failed", value: "\(f)") }
                    if classic.isEmpty {
                        Text("Everyone who can hear you uses an end-to-end encrypted client.").foregroundStyle(.secondary)
                    } else {
                        ForEach(classic) { u in
                            LabeledContent(u.name, value: Self.via(u, s))
                        }
                    }
                }
            }
            .formStyle(.grouped)
            .frame(minHeight: 320)
        }
    }

    /// A fingerprint in groups of four, two lines.
    static func grouped(_ fp: String) -> String {
        var out = ""
        for (i, ch) in fp.enumerated() {
            if i > 0 && i % 4 == 0 { out += i % 32 == 0 ? "\n" : " " }
            out.append(ch)
        }
        return out
    }

    static func via(_ u: User, _ s: AppState) -> String {
        guard let me = s.selfUser else { return "" }
        switch Classic.via(u, here: me.channel, closure: Classic.linkClosure(s.channels, me.channel)) {
        case .here: return "In your channel"
        case .linked: return "In a linked channel"
        case .listening: return "Listening"
        case nil: return ""
        }
    }
}

struct ClassicWarningView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let classic = Classic.audience(model.state)
        VStack(alignment: .leading, spacing: 12) {
            DialogHeader(
                symbol: "lock.open.trianglebadge.exclamationmark.fill", title: "Not end-to-end encrypted",
                subtitle: "The server can hear this channel.", tint: Neo.warn)
            Text("Classic Mumble clients connect through a bridge in the server, which encrypts and decrypts their audio for them. While one of them can hear your channel, so can the server.")
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 20)
            VStack(alignment: .leading, spacing: 6) {
                ForEach(classic) { u in
                    HStack(spacing: 8) {
                        Avatar(user: u, talking: model.talking.context(u.session), size: 22)
                        Text(u.name)
                        Spacer()
                        Text(EncryptionView.via(u, model.state)).foregroundStyle(.secondary)
                    }
                }
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 16)
        }
    }
}

struct LocalVolumeView: View {
    let session: SessionID
    @Environment(AppModel.self) private var model

    var body: some View {
        let u = model.state.users[session]
        let local = model.localSettings(for: session)
        VStack(alignment: .leading, spacing: 14) {
            DialogHeader(symbol: "speaker.wave.2.fill", title: u?.name ?? "Local volume", subtitle: "Only on this Mac: nobody else hears the change.")
            HStack {
                Image(systemName: "speaker.fill").foregroundStyle(.secondary)
                Slider(value: Binding(get: { local.volume ?? 1 }, set: { model.setLocal(session, volume: $0) }), in: 0...2) {
                    Text("Volume")
                }
                .labelsHidden()
                Image(systemName: "speaker.wave.3.fill").foregroundStyle(.secondary)
                Text("\(Int(((local.volume ?? 1) * 100).rounded()))%").monospacedDigit().frame(width: 44, alignment: .trailing)
            }
            .padding(.horizontal, 20)
            HStack {
                Toggle("Mute locally", isOn: Binding(get: { local.muted == true }, set: { model.setLocal(session, muted: $0) }))
                Spacer()
                Button("Reset") { model.setLocal(session, volume: 1, muted: false) }
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 16)
        }
    }
}

/// A dialog this build does not draw yet.
struct StubDialogView: View {
    let route: DialogRoute
    var body: some View {
        DialogHeader(symbol: "hammer", title: route.title, subtitle: "Coming in a later update of the Mac app. The web client has it today.")
            .padding(.bottom, 12)
    }
}
