// The identity dialog (lane 3.4), a port of
// web/src/components/dialogs/IdentityDialog.tsx over NeoKit's IdentityModel:
// this Mac's key, registering, a link code for another device, the key list.

import NeoKit
import SwiftUI

public struct IdentityDialogView: View {
    @Environment(AppModel.self) private var model
    @State private var m: IdentityModel?

    public init() {}

    public var body: some View {
        Group {
            if let m { IdentityForm(m: m) } else { Color.clear.frame(height: 300) }
        }
        .onAppear { if m == nil { m = IdentityModel(model: model) } }
    }
}

private struct IdentityForm: View {
    @Bindable var m: IdentityModel
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            DialogHeader(
                symbol: "person.badge.key.fill", title: "Identity",
                subtitle: "Your identity is a key pair kept in this \(thisDevice)’s keychain; there is no password.")
            Form {
                Section("This \(thisDevice)") {
                    LabeledContent("Fingerprint") {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(m.identity.map { InfoFormat.grouped($0.fingerprint) } ?? "…")
                                .font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                                .multilineTextAlignment(.trailing)
                            if let fp = m.identity?.fingerprint { CopyButton(text: fp, what: "Fingerprint") }
                        }
                    }
                    if let id = m.identity, id.created > 0 {
                        LabeledContent("Created", value: Date(timeIntervalSince1970: id.created / 1000).formatted(date: .abbreviated, time: .shortened))
                    }
                    LabeledContent("Account", value: m.accountLine)
                }
                if let me = m.me, !m.registered {
                    Section {
                        if m.canSelfRegister == false {
                            Label("This server does not let you register yourself; ask an admin.", systemImage: "exclamationmark.triangle.fill")
                                .foregroundStyle(Neo.warn)
                        }
                        Button("Register as \(me.name)") { Task { await m.register() } }
                            .buttonStyle(.borderedProminent)
                            .disabled(m.busy || m.canSelfRegister == false)
                    } header: {
                        Text("Register")
                    } footer: {
                        Text("Registering reserves your name and lets you link other devices. Admins can then add you to groups. Already registered in a browser? Create a link code there (Identity and linked browsers), then enter it on this \(thisDevice)’s join form under Advanced.")
                            .foregroundStyle(.secondary)
                    }
                }
                if m.registered {
                    Section {
                        LinkCodeRow(m: m)
                    } header: {
                        Text("Add another device")
                    } footer: {
                        Text("Create a one-time code, then enter it on the other device’s join screen. It links that device’s key to your account.")
                            .foregroundStyle(.secondary)
                    }
                    Section("Your keys") {
                        if let err = m.keysError {
                            Label(err, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Neo.warn)
                        } else if let keys = m.keys {
                            ForEach(keys, id: \.self) { k in KeyRow(m: m, fingerprint: k) }
                        } else {
                            Text("Loading…").foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .formStyle(.grouped)
            .frame(minHeight: 420)
        }
        .task(id: m.me?.userId) { await m.loadKeys() }
    }
}

private struct LinkCodeRow: View {
    @Bindable var m: IdentityModel

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { ctx in
            let left = m.codeLeft(now: ctx.date.timeIntervalSince1970 * 1000)
            if let code = m.code, left > 0 {
                HStack(spacing: 10) {
                    Text(code.code)
                        .font(.system(.title2, design: .monospaced).weight(.semibold))
                        .textSelection(.enabled)
                        .accessibilityLabel("Link code \(code.code)")
                    CopyButton(text: code.code, what: "Code")
                    Spacer()
                    Text("expires in \(InfoFormat.span(ms: left))").font(.caption).foregroundStyle(.secondary).monospacedDigit()
                }
            } else {
                Button(m.code == nil ? "Create Link Code" : "The code expired; create a new one") { Task { await m.createCode() } }
                    .disabled(m.busy)
            }
        }
    }
}

private struct KeyRow: View {
    @Bindable var m: IdentityModel
    let fingerprint: String

    var body: some View {
        let mine = fingerprint == m.identity?.fingerprint
        let confirming = m.confirmKey == fingerprint
        HStack(spacing: 8) {
            Text(fingerprint)
                .font(.system(.caption, design: .monospaced)).lineLimit(1).truncationMode(.middle)
                .help(fingerprint)
                .textSelection(.enabled)
            if mine {
                Text("this \(thisDevice)")
                    .font(.caption.weight(.medium)).padding(.horizontal, 7).padding(.vertical, 2)
                    .background(Neo.accent.opacity(0.18), in: Capsule()).foregroundStyle(Neo.accent)
            }
            Spacer(minLength: 8)
            Button(m.removeLabel(fingerprint), role: confirming ? .destructive : nil) {
                Task { await m.pressRemove(fingerprint) }
            }
            .controlSize(.small)
            .tint(confirming ? Neo.danger : nil)
            .disabled(!m.canRemove)
            .help(m.keys?.count ?? 0 <= 1 ? "The last key cannot be removed" : "")
            .accessibilityLabel(confirming ? "Really remove key \(fingerprint.prefix(12))?" : "Remove key \(fingerprint.prefix(12))")
        }
    }
}
