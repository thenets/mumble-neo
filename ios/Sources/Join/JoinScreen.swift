// The join screen for iPhone: the phone's layout of macOS's JoinView (a port
// of the web's JoinScreen.tsx), with the same behaviour. It stays up
// through the connection phases, so a refusal before the first sync (wrong
// password, name taken, unreachable) returns the same form with everything
// still typed in and the error under the field it concerns, that field
// focused. Recent servers fill the form (swipe to forget); an untrusted
// certificate asks in a sheet (TOFU).

import NeoKit
import SwiftUI

struct JoinScreen: View {
    @Environment(AppModel.self) private var model
    @State private var name = ""
    @State private var address = ""
    @State private var password = ""
    @State private var showPassword = false
    @State private var code = ""
    @State private var advanced = false
    @State private var loaded = false
    @FocusState private var focus: ClientError.Field?

    var body: some View {
        let status = model.state.status
        let error = model.state.joinError
        let busy = status.isJoining
        let field = error?.joinField
        NavigationStack {
            Form {
                Section {
                    header
                }
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())

                Group {
                Section {
                    TextField("Display name", text: $name)
                        .textContentType(.username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.next)
                        .focused($focus, equals: .name)
                        .onSubmit { focus = .address }
                        .accessibilityIdentifier("join-name")
                } header: {
                    Text("Display Name")
                } footer: {
                    fieldError(field == .name ? error : nil)
                }

                Section {
                    TextField("host:port", text: $address)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.next)
                        .focused($focus, equals: .address)
                        .onSubmit { focus = .password }
                        .onChange(of: address) { _, a in
                            if model.settings.settings.rememberPassword, password.isEmpty, let p = model.passwords.password(for: a) { password = p }
                        }
                        .accessibilityIdentifier("join-address")
                } header: {
                    Text("Server Address")
                } footer: {
                    fieldError(field == .address ? error : nil)
                }

                Section {
                    HStack {
                        Group {
                            if showPassword {
                                TextField("Optional", text: $password)
                            } else {
                                SecureField("Optional", text: $password)
                            }
                        }
                        .textContentType(.password)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.join)
                        .focused($focus, equals: .password)
                        .onSubmit(submit)
                        Button {
                            showPassword.toggle()
                        } label: {
                            Image(systemName: showPassword ? "eye.slash" : "eye")
                                .foregroundStyle(.secondary)
                                .frame(width: 44, height: 36)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(showPassword ? "Hide password" : "Show password")
                    }
                    Toggle("Remember password", isOn: Binding(
                        get: { model.settings.settings.rememberPassword },
                        set: { model.settings.settings.rememberPassword = $0 }))
                    DisclosureGroup("Advanced", isExpanded: $advanced) {
                        TextField("Admin token or link code", text: $code)
                            .textInputAutocapitalization(.characters)
                            .autocorrectionDisabled()
                            .focused($focus, equals: .linkCode)
                            .submitLabel(.join)
                            .onSubmit(submit)
                    }
                } header: {
                    Text("Password")
                } footer: {
                    if field == .linkCode {
                        fieldError(error)
                    } else {
                        fieldError(field == .password ? error : nil)
                    }
                }
                }
                .disabled(busy)

                if let error, field == nil {
                    Section {
                        Label(errorText(error), systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(Neo.danger)
                            .accessibilityIdentifier("join-error")
                    }
                }

                Section {
                    joinButton(busy: busy, status: status)
                }
                .listRowBackground(Color.clear)
                .listRowInsets(EdgeInsets())

                if !model.recents.servers.isEmpty {
                    Section("Recent Servers") {
                        ForEach(model.recents.servers) { r in
                            Button {
                                pick(r)
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: "clock.arrow.circlepath").foregroundStyle(.secondary)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(r.address).foregroundStyle(.primary).lineLimit(1)
                                        Text("as \(r.name)").font(.footnote).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    if Settings.serverKey(r.address) == Settings.serverKey(address) {
                                        Image(systemName: "checkmark").foregroundStyle(Neo.accent)
                                    }
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .disabled(busy)
                            .swipeActions {
                                Button("Forget", role: .destructive) { model.recents.forget(r.address) }
                            }
                        }
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Join a Server")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(.hidden, for: .navigationBar)
        }
        .onAppear(perform: load)
        .onChange(of: model.state.joinError) { _, e in
            guard let f = e?.joinField else { return }
            if f == .linkCode { advanced = true }
            focus = f
        }
        .sheet(item: Binding(get: { model.untrusted }, set: { if $0 == nil { model.declineCertificate() } })) { u in
            // SHARED: NeoUI's TofuSheet could replace PhoneTofuSheet once it
            // drops its fixed macOS width; the decisions are the same calls.
            PhoneTofuSheet(cert: u)
        }
    }

    var header: some View {
        VStack(spacing: 10) {
            Image(systemName: "waveform")
                .font(.system(size: 34, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 72, height: 72)
                .background(Neo.accent.gradient, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .accessibilityHidden(true)
            Text("Join a Server").font(.title.weight(.bold))
            Text("Voice chat with end-to-end encryption.").font(.subheadline).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 24)
        .padding(.bottom, 4)
    }

    @ViewBuilder
    func joinButton(busy: Bool, status: ConnectionStatus) -> some View {
        let ready = !name.trimmingCharacters(in: .whitespaces).isEmpty && !address.trimmingCharacters(in: .whitespaces).isEmpty
        VStack(spacing: 10) {
            Button(action: submit) {
                HStack(spacing: 8) {
                    if busy { ProgressView().tint(.white) }
                    Text(status.joiningLabel ?? "Join").font(.headline)
                }
                .frame(maxWidth: .infinity, minHeight: 50)
            }
            .buttonStyle(.borderedProminent)
            .buttonBorderShape(.capsule)
            .tint(Neo.accent)
            .disabled(busy || !ready)
            .accessibilityIdentifier("join-submit")
            if busy {
                // The form is disabled while joining; Cancel stays usable.
                Button("Cancel", role: .cancel) { model.disconnect() }
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("join-cancel")
            }
        }
    }

    func fieldError(_ error: ClientError?) -> some View {
        Group {
            if let error {
                Text(errorText(error)).foregroundStyle(Neo.danger)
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

    func submit() {
        let n = name.trimmingCharacters(in: .whitespaces)
        let a = address.trimmingCharacters(in: .whitespaces)
        guard !n.isEmpty, !a.isEmpty, !model.state.status.isJoining else { return }
        focus = nil
        var o = ConnectOptions(address: a, name: n, password: password.isEmpty ? nil : password)
        switch PhoneJoinCode.classify(code) {
        case .adminToken(let t)?: o.adminToken = t
        case .linkCode(let c)?: o.linkCode = c
        case nil: break
        }
        model.join(o)
    }
}
