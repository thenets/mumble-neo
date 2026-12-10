// The join window: a port of web/src/components/JoinScreen.tsx. It stays up
// through the connection phases, so a refusal before the first sync (wrong
// password, name taken, unreachable) returns the same form with everything
// still typed in and the error under the field it concerns. Recent servers
// fill the form; an untrusted certificate asks in a sheet (TOFU).

import NeoKit
import SwiftUI

public struct JoinView: View {
    @Environment(AppModel.self) private var model
    @State private var name = ""
    @State private var address = ""
    @State private var password = ""
    @State private var showPassword = false
    @State private var code = ""
    @State private var advanced = false
    @State private var loaded = false
    @FocusState private var focus: ClientError.Field?

    public init() {}

    public var body: some View {
        let status = model.state.status
        let error = model.state.joinError
        let busy = status.isJoining
        HStack(spacing: 0) {
            #if os(macOS)
            if !model.recents.servers.isEmpty {
                RecentList(pick: pick)
                    .frame(width: 230)
                Divider()
            }
            #endif
            ScrollView {
                VStack(spacing: 18) {
                    header
                    #if os(iOS)
                    // No room for a column on a phone: the recent servers above the form.
                    if !model.recents.servers.isEmpty { RecentChips(pick: pick) }
                    #endif
                    form(error: error, busy: busy)
                    footer(status: status, busy: busy)
                }
                .frame(maxWidth: 440)
                .padding(28)
                .frame(maxWidth: .infinity)
            }
        }
        .desktopFrame(minWidth: 560, minHeight: 520)
        .onAppear(perform: load)
        .onChange(of: model.state.joinError) { _, e in
            guard let f = e?.joinField else { return }
            if f == .linkCode { advanced = true }
            focus = f
        }
        .sheet(item: Binding(get: { model.untrusted }, set: { if $0 == nil { model.declineCertificate() } })) { u in
            TofuSheet(cert: u)
        }
    }

    var header: some View {
        VStack(spacing: 8) {
            AppIconImage()
                .frame(width: 72, height: 72)
                .accessibilityHidden(true)
            Text("Join a Server").font(.title.weight(.bold))
            Text("Voice chat with end-to-end encryption.").foregroundStyle(.secondary)
        }
        .padding(.bottom, 4)
    }

    @ViewBuilder
    func form(error: ClientError?, busy: Bool) -> some View {
        let field = error?.joinField
        VStack(alignment: .leading, spacing: 14) {
            labelled("Display name", error: field == .name ? error : nil) {
                TextField("Your name", text: $name)
                    .focused($focus, equals: .name)
                    .textContentType(.username)
            }
            labelled("Server address", error: field == .address ? error : nil) {
                TextField("host:port", text: $address)
                    .focused($focus, equals: .address)
                    .textContentType(.URL)
                    .onChange(of: address) { _, a in
                        if model.settings.settings.rememberPassword, password.isEmpty, let p = model.passwords.password(for: a) { password = p }
                    }
            }
            labelled("Password", error: field == .password ? error : nil) {
                HStack {
                    Group {
                        if showPassword {
                            TextField("Optional", text: $password)
                        } else {
                            SecureField("Optional", text: $password)
                        }
                    }
                    .focused($focus, equals: .password)
                    Button {
                        showPassword.toggle()
                    } label: {
                        Image(systemName: showPassword ? "eye.slash" : "eye")
                    }
                    .buttonStyle(.borderless)
                    .help(showPassword ? "Hide password" : "Show password")
                    .accessibilityLabel(showPassword ? "Hide password" : "Show password")
                }
            }
            Toggle("Remember password", isOn: Binding(
                get: { model.settings.settings.rememberPassword },
                set: { model.settings.settings.rememberPassword = $0 }))
            DisclosureGroup("Advanced", isExpanded: $advanced) {
                labelled("Admin token or account link code", error: field == .linkCode ? error : nil) {
                    TextField("XXXXX-XXXXX", text: $code)
                        .focused($focus, equals: .linkCode)
                }
                .padding(.top, 6)
            }
            if let error, field == nil {
                Label(errorText(error), systemImage: "exclamationmark.triangle.fill")
                    .foregroundStyle(Neo.danger)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isStaticText)
            }
        }
        .textFieldStyle(.roundedBorder)
        .disabled(busy)
        .padding(20)
        .background(.background.secondary, in: RoundedRectangle(cornerRadius: 14))
    }

    @ViewBuilder
    func footer(status: ConnectionStatus, busy: Bool) -> some View {
        HStack(spacing: 12) {
            if let label = status.joiningLabel {
                ProgressView().controlSize(.small)
                Text(label).foregroundStyle(.secondary)
            }
            Spacer()
            Button("Cancel") {
                if busy { model.disconnect() } else { clear() }
            }
            .keyboardShortcut(.cancelAction)
            Button("Join") { submit() }
                .keyboardShortcut(.defaultAction)
                .buttonStyle(.borderedProminent)
                .disabled(busy || name.trimmingCharacters(in: .whitespaces).isEmpty || address.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .controlSize(.large)
    }

    func labelled<C: View>(_ label: String, error: ClientError?, @ViewBuilder content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.callout.weight(.medium))
            content()
            if let error {
                Text(errorText(error))
                    .font(.callout)
                    .foregroundStyle(Neo.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    func errorText(_ e: ClientError) -> String {
        if e.code == .banned, let at = e.banExpires, at > 0 {
            return "\(e.message) The ban ends \(Date(timeIntervalSince1970: at / 1000).formatted(date: .abbreviated, time: .shortened))."
        }
        return e.message
    }

    func load() {
        guard !loaded else { return }
        loaded = true
        let s = model.settings.settings
        name = s.displayName
        address = s.defaultAddress.isEmpty ? (model.recents.servers.first?.address ?? "") : s.defaultAddress
        if s.rememberPassword { password = model.passwords.password(for: address) ?? "" }
    }

    func pick(_ r: RecentServer) {
        address = r.address
        name = r.name
        password = model.settings.settings.rememberPassword ? (model.passwords.password(for: r.address) ?? "") : ""
    }

    func clear() {
        loaded = false
        code = ""
        advanced = false
        load()
    }

    func submit() {
        let n = name.trimmingCharacters(in: .whitespaces)
        let a = address.trimmingCharacters(in: .whitespaces)
        guard !n.isEmpty, !a.isEmpty, !model.state.status.isJoining else { return }
        var o = ConnectOptions(address: a, name: n, password: password.isEmpty ? nil : password)
        switch JoinCode.classify(code) {
        case .adminToken(let t)?: o.adminToken = t
        case .linkCode(let c)?: o.linkCode = c
        case nil: break
        }
        model.join(o)
    }
}

/// The servers joined before.
public struct RecentList: View {
    @Environment(AppModel.self) private var model
    let pick: (RecentServer) -> Void

    public init(pick: @escaping (RecentServer) -> Void) { self.pick = pick }

    public var body: some View {
        List {
            Section("Recent Servers") {
                ForEach(model.recents.servers) { r in
                    Button {
                        pick(r)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(r.address).lineLimit(1)
                            Text("as \(r.name)").font(.caption).foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .contextMenu {
                        Button("Forget", role: .destructive) { model.recents.forget(r.address) }
                    }
                }
            }
        }
        .listStyle(.sidebar)
    }
}

#if os(iOS)
/// The recent servers as a row of buttons (the iPhone's join form);
/// long press to forget one.
struct RecentChips: View {
    @Environment(AppModel.self) private var model
    let pick: (RecentServer) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(model.recents.servers) { r in
                    Button {
                        pick(r)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(r.address).lineLimit(1)
                            Text("as \(r.name)").font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .buttonStyle(.bordered)
                    .contextMenu {
                        Button("Forget", role: .destructive) { model.recents.forget(r.address) }
                    }
                }
            }
        }
        .accessibilityLabel("Recent servers")
    }
}
#endif

/// Trust on first use: the server's certificate is self-signed; show its
/// fingerprint and ask (the policy of desktop-tauri/src/trust.rs).
public struct TofuSheet: View {
    let cert: UntrustedCert
    @Environment(AppModel.self) private var model

    public init(cert: UntrustedCert) { self.cert = cert }

    #if os(iOS)
    // The phone's sheet: the explanation scrolls, the decision is a pair of
    // full-width buttons at the bottom where the thumb is.
    public var body: some View {
        let changed = cert.changedFrom != nil
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    HStack(spacing: 12) {
                        Image(systemName: changed ? "exclamationmark.octagon.fill" : "lock.trianglebadge.exclamationmark.fill")
                            .font(.system(size: 34))
                            .foregroundStyle(changed ? Neo.danger : Neo.warn)
                            .accessibilityHidden(true)
                        Text(changed ? "The Certificate Changed" : "Unverified Certificate")
                            .font(.title2.weight(.bold))
                    }
                    if let old = cert.changedFrom {
                        Text("\(cert.address) presented a different certificate from the one you trusted. Someone may be intercepting the connection, or the server's certificate was replaced. If the administrator confirms the new one, forget the old one, then join again to check the new one.")
                        fingerprint("Trusted", old)
                    } else {
                        Text("\(cert.address) uses a certificate that no certificate authority vouches for. That is normal for a mumble-neo server with its own self-signed certificate.")
                    }
                    fingerprint(changed ? "Presented now" : "SHA-256 fingerprint", cert.fingerprint)
                    if !changed {
                        Text("If it matches the one the server's administrator gave you, trust it. The app remembers it for this server and refuses to connect if it ever changes.")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .padding(20)
            }
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 8) {
                    if changed {
                        // No one-click trust for a changed certificate.
                        Button(role: .destructive) {
                            model.forgetCertificate()
                        } label: {
                            Text("Forget the Old Certificate").font(.headline).frame(maxWidth: .infinity, minHeight: 50)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Neo.danger)
                    } else {
                        Button {
                            model.trustCertificate()
                        } label: {
                            Text("Trust and Connect").font(.headline).frame(maxWidth: .infinity, minHeight: 50)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Neo.accent)
                        .accessibilityIdentifier("tofu-trust")
                    }
                    Button("Cancel") { model.declineCertificate() }
                        .frame(maxWidth: .infinity, minHeight: 44)
                }
                .buttonBorderShape(.capsule)
                .padding(.horizontal, 20)
                .padding(.bottom, 8)
                .background(.bar)
            }
            .navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.large])
    }
    #else
    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                Image(systemName: cert.changedFrom == nil ? "lock.trianglebadge.exclamationmark.fill" : "exclamationmark.octagon.fill")
                    .font(.system(size: 30))
                    .foregroundStyle(cert.changedFrom == nil ? Neo.warn : Neo.danger)
                Text(cert.changedFrom == nil ? "Unverified Certificate" : "The Certificate Changed")
                    .font(.title3.weight(.semibold))
            }
            if let old = cert.changedFrom {
                Text("\(cert.address) presented a different certificate from the one you trusted. Someone may be intercepting the connection, or the server's certificate was replaced. If the administrator confirms the new one, forget the old one, then join again to check the new one.")
                    .fixedSize(horizontal: false, vertical: true)
                fingerprint("Trusted", old)
            } else {
                Text("\(cert.address) uses a certificate that no certificate authority vouches for. That is normal for a mumble-neo server with its own self-signed certificate.")
                    .fixedSize(horizontal: false, vertical: true)
            }
            fingerprint(cert.changedFrom == nil ? "SHA-256 fingerprint" : "Presented now", cert.fingerprint)
            if cert.changedFrom == nil {
                Text("If it matches the one the server's administrator gave you, trust it. The app remembers it for this server and refuses to connect if it ever changes.")
                    .font(.callout).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Spacer()
                Button("Cancel") { model.declineCertificate() }
                    .keyboardShortcut(.cancelAction)
                if cert.changedFrom == nil {
                    Button("Trust and Connect") { model.trustCertificate() }
                        .keyboardShortcut(.defaultAction)
                } else {
                    // No one-click trust for a changed certificate (trust.rs).
                    Button("Forget the Old Certificate", role: .destructive) { model.forgetCertificate() }
                }
            }
        }
        .padding(22)
        .frame(width: 480)
    }
    #endif

    func fingerprint(_ label: String, _ fp: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            Text(fp)
                .font(.system(.callout, design: .monospaced))
                .textSelection(.enabled)
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
        }
    }
}
