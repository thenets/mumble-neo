// The Settings window: the sections of web/src/settings/schema.ts v12 that
// apply natively, in a System Settings-style sidebar. Every control writes
// the stored Settings (SettingsStore) and, for audio, pushes them into the
// engine. Fields that do not apply yet stay in storage untouched.
//
// The iPhone app has no Settings window: it lists SettingsPane.available
// and pushes a SettingsPaneView for the one picked.

import NeoKit
import SwiftUI

public enum SettingsPane: String, CaseIterable, Identifiable, Hashable {
    case profile = "Profile"
    case voice = "Voice"
    case playback = "Playback"
    case video = "Video"
    case shortcuts = "Shortcuts"
    case chat = "Text & Chat"
    case appearance = "Appearance"
    case identity = "Identity"
    case tokens = "Tokens"
    case connection = "Connection"
    case diagnostics = "Diagnostics"

    public var id: Self { self }

    /// The panes this platform shows, in order. The iPhone has no keyboard
    /// shortcuts to set.
    public static var available: [SettingsPane] {
        #if os(macOS)
        allCases
        #else
        allCases.filter { $0 != .shortcuts }
        #endif
    }

    /// The pane's name, for a list row or a title.
    public var title: String { rawValue }

    /// The pane's SF Symbol.
    public var symbol: String {
        switch self {
        case .profile: "person.crop.circle"
        case .voice: "mic"
        case .playback: "speaker.wave.2"
        case .video: "video"
        case .shortcuts: "keyboard"
        case .chat: "text.bubble"
        case .appearance: "paintpalette"
        case .identity: "key"
        case .tokens: "ticket"
        case .connection: "network"
        case .diagnostics: "waveform.path.ecg"
        }
    }
}

public struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var pane: SettingsPane
    let devices: AudioDeviceProviding
    /// Component versions for the Connection pane ("libneo …").
    let versions: [(String, String)]

    public init(devices: AudioDeviceProviding, versions: [(String, String)], pane: SettingsPane = .profile) {
        self.devices = devices
        self.versions = versions
        _pane = State(initialValue: pane)
    }

    #if os(iOS)
    // The Mac's window: on the iPhone a list of panes, each pushed.
    public var body: some View {
        NavigationStack {
            List(SettingsPane.available) { p in
                NavigationLink {
                    SettingsPaneView(p, devices: devices, versions: versions)
                } label: {
                    Label(p.title, systemImage: p.symbol)
                }
            }
            .navigationTitle("Settings")
        }
        .tint(Neo.accent)
    }
    #else
    public var body: some View {
        NavigationSplitView {
            List(SettingsPane.allCases, selection: $pane) { p in
                Label(p.rawValue, systemImage: p.symbol).tag(p)
            }
            .navigationSplitViewColumnWidth(215)
            .toolbar(removing: .sidebarToggle)
        } detail: {
            Form { detail }
                .formStyle(.grouped)
                .navigationTitle(pane.rawValue)
        }
        .frame(minWidth: 720, minHeight: 520)
        .tint(Neo.accent)
        .onChange(of: model.settings.settings) { _, _ in model.applyAudioSettings() }
    }
    #endif

    var detail: some View {
        SettingsPaneContent(pane: pane, devices: devices, versions: versions)
    }
}

/// One settings pane as a grouped Form, titled: what the iPhone app pushes
/// from its settings list. Audio changes reach the engine as they are made.
public struct SettingsPaneView: View {
    @Environment(AppModel.self) private var model
    let pane: SettingsPane
    let devices: AudioDeviceProviding
    let versions: [(String, String)]

    public init(_ pane: SettingsPane, devices: AudioDeviceProviding, versions: [(String, String)]) {
        self.pane = pane
        self.devices = devices
        self.versions = versions
    }

    public var body: some View {
        Form { SettingsPaneContent(pane: pane, devices: devices, versions: versions) }
            .formStyle(.grouped)
            .navigationTitle(pane.title)
            .tint(Neo.accent)
            .onChange(of: model.settings.settings) { _, _ in model.applyAudioSettings() }
    }
}

/// A pane's sections (inside a Form).
struct SettingsPaneContent: View {
    @Environment(AppModel.self) private var model
    /// The self-updater's state (NeoApp's Updater.swift); nil in previews and on iOS.
    @Environment(UpdaterModel.self) private var updater: UpdaterModel?
    let pane: SettingsPane
    let devices: AudioDeviceProviding
    let versions: [(String, String)]

    var s: Binding<NeoKit.Settings> {
        Binding(get: { model.settings.settings }, set: { model.settings.settings = $0 })
    }

    var body: some View {
        switch pane {
        case .profile: profile
        case .voice: VoicePane(devices: devices)  // lane 3.2: VoiceSettings.swift
        case .playback: PlaybackPane(devices: devices)
        case .video: VideoPane()
        case .shortcuts: ShortcutsPane()
        case .chat: chat
        case .appearance: appearance
        case .identity: identity
        case .tokens: TokensPane()
        case .connection: connection
        case .diagnostics: DiagnosticsPane()
        }
    }

    @ViewBuilder
    var profile: some View {
        Section {
            #if os(iOS)
            // An iOS form shows no label beside a field: say what each one is.
            LabeledContent("Display name") {
                TextField("Display name", text: s.displayName)
                    .multilineTextAlignment(.trailing)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            }
            LabeledContent("Default server") {
                TextField("Default server", text: s.defaultAddress, prompt: Text("host:port"))
                    .multilineTextAlignment(.trailing)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            }
            #else
            TextField("Display name", text: s.displayName)
            TextField("Default server", text: s.defaultAddress, prompt: Text("host:port"))
            #endif
            Toggle("Remember server passwords", isOn: s.rememberPassword)
        } footer: {
            Text(Self.passwordsNote).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    var chat: some View {
        Section("Sending") {
            Picker("Send with", selection: s.sendKey) {
                #if os(macOS)
                Text("Return (Shift-Return for a new line)").tag(SendKey.enter)
                Text("Control-Return (Return for a new line)").tag(SendKey.ctrlEnter)
                #else
                Text("Return").tag(SendKey.enter)
                Text("The Send button (Return for a new line)").tag(SendKey.ctrlEnter)
                #endif
            }
        }
        Section("Messages") {
            Toggle("Highlight messages that mention me", isOn: s.highlightMentions)
            Toggle("Group messages from the same person", isOn: s.groupMessages)
        }
        Section("Sounds") {
            Toggle("Sound for new messages", isOn: s.notifySound)
            Toggle("Sound when someone joins or leaves your channel", isOn: s.presenceSound)
        }
    }

    @ViewBuilder
    var appearance: some View {
        Section {
            Picker("Appearance", selection: s.theme) {
                Text("System").tag(ThemeChoice.system)
                Text("Light").tag(ThemeChoice.light)
                Text("Dark").tag(ThemeChoice.dark)
            }
            .pickerStyle(.segmented)
            Picker("Chat text size", selection: s.textScale) {
                ForEach(0..<5) { Text("\(100 + $0 * 10)%").tag($0) }
            }
            Toggle("Reduce motion", isOn: s.reduceMotion)
            #if os(macOS)
            // The iPhone has no member list beside the chat.
            Toggle("Always show the member list", isOn: s.alwaysShowMembers)
            #endif
        }
    }

    @ViewBuilder
    var identity: some View {
        Section {
            LabeledContent("Fingerprint") {
                Text(model.identity.map { EncryptionView.grouped($0.fingerprint) } ?? "—")
                    .font(.system(.caption, design: .monospaced)).textSelection(.enabled).multilineTextAlignment(.trailing)
            }
            if let id = model.identity {
                LabeledContent("Created", value: Date(timeIntervalSince1970: id.created / 1000).formatted(date: .abbreviated, time: .shortened))
            }
        } footer: {
            Text("Your identity is a key kept in your keychain. Servers know you by it. To use your account from another device, create a link code there and enter it here when you join.")
                .foregroundStyle(.secondary)
        }
        Section {
            Button("Linked devices and keys…") { model.openDialog(.identity) }
                .disabled(!model.state.synced)
        }
    }

    @ViewBuilder
    var connection: some View {
        Section("Session") {
            LabeledContent("Server", value: model.state.synced ? model.address : "Not connected")
            if let st = model.stats {
                LabeledContent("Transport", value: st.transport == .quic ? "QUIC (UDP)" : "WebSocket relay")
                if let r = st.rttMs { LabeledContent("Round trip", value: "\(Int(r.rounded())) ms") }
            }
        }
        Section("About") {
            ForEach(versions, id: \.0) { v in
                LabeledContent(v.0, value: v.1).textSelection(.enabled)
            }
        }
        if let updater { UpdatesSection(model: updater) }
    }

    static var passwordsNote: String {
        #if os(macOS)
        "Passwords are kept in your login keychain."
        #else
        "Passwords are kept in the keychain."
        #endif
    }
}

/// Access tokens (#token ACL groups) per server.
struct TokensPane: View {
    @Environment(AppModel.self) private var model
    @State private var newToken = ""

    var body: some View {
        let address = model.state.synced ? model.address : model.settings.settings.defaultAddress
        let tokens = model.settings.settings.tokens(for: address)
        Section {
            if address.isEmpty {
                Text("Join a server to manage its tokens.").foregroundStyle(.secondary)
            } else {
                ForEach(tokens, id: \.self) { t in
                    HStack {
                        Text(t).font(.system(.body, design: .monospaced))
                        Spacer()
                        Button(role: .destructive) {
                            set(address, tokens.filter { $0 != t })
                        } label: {
                            Image(systemName: "minus.circle")
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("Remove \(t)")
                    }
                }
                HStack {
                    TextField("New token", text: $newToken).onSubmit(add)
                    Button("Add", action: add).disabled(newToken.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        } header: {
            Text(address.isEmpty ? "Tokens" : "Tokens for \(address)")
        } footer: {
            Text("A token puts you in the server's matching #token group, which may let you into channels.").foregroundStyle(.secondary)
        }
    }

    func add() {
        let address = model.state.synced ? model.address : model.settings.settings.defaultAddress
        set(address, model.settings.settings.tokens(for: address) + [newToken])
        newToken = ""
    }

    func set(_ address: String, _ list: [String]) {
        model.settings.update { $0.accessTokens = NeoKit.Settings.withTokens($0.accessTokens, address, list) }
        if model.state.synced {
            Task { await model.run(.tokens(model.settings.settings.tokens(for: address)), what: "Updating tokens") }
        }
    }
}
