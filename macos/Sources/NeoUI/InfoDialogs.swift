// Server information, encryption details and the Classic warning (lane 3.4).
// Ports of web/src/components/dialogs/ServerInfoDialog.tsx and
// EncryptionDialog.tsx; the Classic warning is the native sheet behind the
// chat's not-end-to-end-encrypted bar (web Classic.tsx shows it inline).

import NeoKit
import SwiftUI

/// Put text on the pasteboard and say so.
@MainActor
func copyToPasteboard(_ text: String, _ what: String, model: AppModel) {
    NeoPasteboard.copy(text)
    model.toast("\(what) copied")
}

/// A small Copy button.
struct CopyButton: View {
    let text: String
    let what: String
    @Environment(AppModel.self) private var model
    var body: some View {
        Button("Copy") { copyToPasteboard(text, what, model: model) }
            .controlSize(.small)
            .accessibilityLabel("Copy \(what.lowercased())")
    }
}

/// A long value (an address, a fingerprint) with a Copy button: beside its
/// label on the Mac; under it on the iPhone, where a form row is too narrow
/// for the label, the value and the button side by side.
struct CopyableRow: View {
    let label: String
    let value: String
    /// What Copy puts on the pasteboard (nil: no button).
    let copy: String?
    var what: String?
    var lineLimit: Int?

    var body: some View {
        #if os(iOS)
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(label)
                Spacer()
                if let copy { CopyButton(text: copy, what: what ?? label).buttonStyle(.borderless) }
            }
            Text(value).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        #else
        LabeledContent(label) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(value).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                    .multilineTextAlignment(.trailing).lineLimit(lineLimit)
                if let copy { CopyButton(text: copy, what: what ?? label) }
            }
        }
        #endif
    }
}

/// Info rows as LabeledContent (monospaced, selectable and copyable where marked).
struct InfoRowsView: View {
    let rows: [InfoRow]
    var body: some View {
        ForEach(rows) { r in
            if r.copyable {
                CopyableRow(label: r.label, value: r.value, copy: r.value, lineLimit: 3)
            } else {
                LabeledContent(r.label, value: r.value)
            }
        }
    }
}

public struct ServerInfoView: View {
    @Environment(AppModel.self) private var model

    public init() {}

    public var body: some View {
        let s = model.state
        let info = model.serverInfo
        VStack(alignment: .leading, spacing: 0) {
            DialogHeader(
                symbol: "server.rack", title: ServerInfoRows.title(config: s.config, info: info),
                subtitle: ServerInfoRows.subtitle(info) ?? model.address)
            Form {
                if !s.welcomeText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Section("Welcome") {
                        Text(Markdown.attributed(s.welcomeText)).textSelection(.enabled)
                    }
                }
                Section("Server") {
                    if let info {
                        InfoRowsView(rows: ServerInfoRows.server(info, online: s.users.count, config: s.config, now: Reducer.now()))
                    } else {
                        Text("The server's details are known once connected.").foregroundStyle(.secondary)
                    }
                }
                Section("This connection") {
                    LabeledContent("Transport", value: model.stats.map { $0.transport == .quic ? "QUIC (WebTransport)" : "WebSocket relay" } ?? "—")
                    if let r = model.stats?.rttMs { LabeledContent("Round trip", value: "\(Int(r.rounded())) ms") }
                    if let reason = model.stats?.fallbackReason { LabeledContent("Why the relay", value: reason) }
                    LabeledContent("Voice", value: Classic.audience(s).isEmpty ? "End-to-end encrypted" : "Not end-to-end encrypted in your channel")
                }
                if let c = s.config {
                    Section("Limits") { InfoRowsView(rows: ServerInfoRows.limits(c)) }
                }
            }
            .formStyle(.grouped)
            .frame(minHeight: 460)
        }
    }
}

public struct EncryptionView: View {
    @Environment(AppModel.self) private var model

    public init() {}

    public var body: some View {
        let s = model.state
        let rows = EncryptionInfo.rows(s)
        let e2e = Classic.audience(s).isEmpty
        VStack(alignment: .leading, spacing: 0) {
            DialogHeader(
                symbol: e2e ? "lock.shield.fill" : "lock.open.trianglebadge.exclamationmark.fill",
                title: "Encryption Details", subtitle: EncryptionInfo.description(s), tint: e2e ? Neo.speaking : Neo.warn)
            Form {
                Section {
                    if e2e {
                        Label(EncryptionInfo.e2eeNotice, systemImage: "lock.fill").foregroundStyle(.primary)
                    } else {
                        Label("\(Classic.warning) \(EncryptionInfo.classicNotice)", systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(Neo.warn)
                    }
                }
                Section {
                    if rows.isEmpty {
                        Text(EncryptionInfo.noClassic).foregroundStyle(.secondary)
                    } else {
                        ForEach(rows) { r in
                            HStack(spacing: 8) {
                                Avatar(user: r.user, talking: model.talking.context(r.user.session), size: 22)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(r.user.name).fontWeight(.semibold)
                                    Text(r.whereText).font(.caption).foregroundStyle(.secondary)
                                }
                                Spacer()
                                Text(r.tag)
                                    .font(.caption.weight(.medium))
                                    .padding(.horizontal, 7).padding(.vertical, 2)
                                    .background((r.via == nil ? Color.secondary : Neo.warn).opacity(0.18), in: Capsule())
                                    .foregroundStyle(r.via == nil ? Color.secondary : Neo.warn)
                                    .help(Classic.tooltip)
                            }
                        }
                    }
                } header: {
                    Text("Classic Mumble clients")
                } footer: {
                    Text(EncryptionInfo.classicHint).foregroundStyle(.secondary)
                }
                Section("This \(thisDevice)") {
                    CopyableRow(
                        label: "Fingerprint (SHA-256)", value: model.identity.map { InfoFormat.fingerprint($0.fingerprint) } ?? "…",
                        copy: model.identity?.fingerprint, what: "Fingerprint")
                    LabeledContent("Verified peer keys", value: "\(model.stats?.e2eePeersVerified ?? 0)")
                    if let f = model.stats?.e2eePeersFailed, f > 0 {
                        LabeledContent("Failed peer keys", value: "\(f)").foregroundStyle(Neo.warn)
                    }
                    LabeledContent("Text and files", value: EncryptionInfo.textAndFiles)
                }
            }
            .formStyle(.grouped)
            .frame(minHeight: 420)
        }
    }

    /// A fingerprint in groups of four, two lines (Settings uses it too).
    static func grouped(_ fp: String) -> String { InfoFormat.grouped(fp) }
}

public struct ClassicWarningView: View {
    @Environment(AppModel.self) private var model

    public init() {}

    public var body: some View {
        let rows = EncryptionInfo.rows(model.state).filter { $0.via != nil }
        VStack(alignment: .leading, spacing: 12) {
            DialogHeader(
                symbol: "lock.open.trianglebadge.exclamationmark.fill", title: "Not end-to-end encrypted",
                subtitle: "The server can hear this channel.", tint: Neo.warn)
            Text("Classic Mumble clients connect through a bridge in the server, which encrypts and decrypts their audio for them. While one of them can hear your channel, so can the server: its process, its host and its operator.")
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 20)
            VStack(alignment: .leading, spacing: 6) {
                if rows.isEmpty {
                    Text("Nobody using a classic client can hear your channel now.").foregroundStyle(.secondary)
                }
                ForEach(rows) { r in
                    HStack(spacing: 8) {
                        Avatar(user: r.user, talking: model.talking.context(r.user.session), size: 22)
                        Text(r.user.name)
                        Spacer()
                        Text(r.whereText).foregroundStyle(.secondary)
                    }
                }
            }
            .padding(.horizontal, 20)
            HStack {
                Spacer()
                Button("Encryption Details…") { model.openDialog(.encryption) }
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 16)
        }
    }
}
