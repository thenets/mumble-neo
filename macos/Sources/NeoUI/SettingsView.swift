// The Settings window: the sections of web/src/settings/schema.ts v12 that
// apply natively, in a System Settings-style sidebar. Every control writes
// the stored Settings (SettingsStore) and, for audio, pushes them into the
// engine. Fields that do not apply yet stay in storage untouched.

import NeoKit
import SwiftUI

public enum SettingsPane: String, CaseIterable, Identifiable, Hashable {
    case profile = "Profile"
    case voice = "Voice"
    case playback = "Playback"
    case shortcuts = "Shortcuts"
    case chat = "Text & Chat"
    case appearance = "Appearance"
    case identity = "Identity"
    case tokens = "Tokens"
    case connection = "Connection"
    case diagnostics = "Diagnostics"

    public var id: Self { self }

    var symbol: String {
        switch self {
        case .profile: "person.crop.circle"
        case .voice: "mic"
        case .playback: "speaker.wave.2"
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

    var s: Binding<NeoKit.Settings> {
        Binding(get: { model.settings.settings }, set: { model.settings.settings = $0 })
    }

    @ViewBuilder
    var detail: some View {
        switch pane {
        case .profile: profile
        case .voice: voice
        case .playback: playback
        case .shortcuts: shortcuts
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
            TextField("Display name", text: s.displayName)
            TextField("Default server", text: s.defaultAddress, prompt: Text("host:port"))
            Toggle("Remember server passwords", isOn: s.rememberPassword)
        } footer: {
            Text("Passwords are kept in your login keychain.").foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    var voice: some View {
        Section("Transmit") {
            Picker("Mode", selection: s.micMode) {
                Text("Voice activity").tag(MicMode.vad)
                Text("Push to talk").tag(MicMode.ptt)
                Text("Push to talk, muted otherwise").tag(MicMode.pttMute)
            }
            Picker("Microphone", selection: s.inputDeviceId) {
                Text("System default").tag("")
                ForEach(devices.inputs) { Text($0.name).tag($0.id) }
            }
        }
        Section {
            Toggle("Auto-enhance input", isOn: s.audioAuto)
        } footer: {
            Text("Sets the gain, removes noise and opens the gate when you speak, from your microphone's own levels.")
                .foregroundStyle(.secondary)
        }
        Section("Manual") {
            LabeledContent("Input gain") {
                Slider(value: s.inputGainDb, in: NeoKit.Settings.inputGainRange, step: 1) { EmptyView() }
                Text("\(Int(model.settings.settings.inputGainDb)) dB").monospacedDigit().frame(width: 52, alignment: .trailing)
            }
            LabeledContent("Open threshold") {
                Slider(value: s.openThresholdDb, in: -60 ... -6, step: 1) { EmptyView() }
                Text("\(Int(model.settings.settings.openThresholdDb)) dB").monospacedDigit().frame(width: 52, alignment: .trailing)
            }
            LabeledContent("Release after") {
                Slider(value: s.releaseAfterMs, in: 0...1500, step: 50) { EmptyView() }
                Text("\(Int(model.settings.settings.releaseAfterMs)) ms").monospacedDigit().frame(width: 52, alignment: .trailing)
            }
            Toggle("Automatic gain control", isOn: s.autoGain)
        }
        .disabled(model.settings.settings.audioAuto)
        Section {
            Toggle("Echo cancellation", isOn: s.echoCancellation)
        } footer: {
            Text("Uses the system's voice processing, which also removes background noise.").foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    var playback: some View {
        Section("Output") {
            Picker("Output device", selection: s.outputDeviceId) {
                Text("System default").tag("")
                ForEach(devices.outputs) { Text($0.name).tag($0.id) }
            }
            LabeledContent("Volume") {
                Slider(value: s.outputVolume, in: NeoKit.Settings.outputVolumeRange, step: 5) { EmptyView() }
                Text("\(Int(model.settings.settings.outputVolume))%").monospacedDigit().frame(width: 52, alignment: .trailing)
            }
            Toggle("Auto-enhance output", isOn: s.outputAuto)
        }
        Section("Jitter buffer") {
            LabeledContent("Minimum") {
                Slider(value: s.jitterMinMs, in: NeoKit.Settings.jitterMinRange, step: 10) { EmptyView() }
                Text("\(Int(model.settings.settings.jitterMinMs)) ms").monospacedDigit().frame(width: 60, alignment: .trailing)
            }
            LabeledContent("Maximum") {
                Slider(value: s.jitterMaxMs, in: NeoKit.Settings.jitterMaxRange, step: 10) { EmptyView() }
                Text("\(Int(model.settings.settings.jitterMaxMs)) ms").monospacedDigit().frame(width: 60, alignment: .trailing)
            }
        }
    }

    @ViewBuilder
    var shortcuts: some View {
        Section {
            LabeledContent("Push to talk (in the window)", value: KeyNames.label(model.settings.settings.pttKey))
            LabeledContent("Global push to talk", value: model.settings.settings.globalPttKey.isEmpty ? "None" : model.settings.settings.globalPttKey)
            LabeledContent("Mute / deafen", value: "M / D (while no text field has focus)")
        } footer: {
            Text("Recording new keys and global shortcuts arrive with the voice controls update.").foregroundStyle(.secondary)
        }
        Section("Voice targets") {
            if model.settings.settings.voiceTargets.isEmpty {
                Text("No whisper or shout targets yet.").foregroundStyle(.secondary)
            }
            ForEach(model.settings.settings.voiceTargets) { b in
                LabeledContent(b.label.isEmpty ? "Target \(b.id)" : b.label, value: b.key.isEmpty ? "no key" : KeyNames.label(b.key))
            }
        }
    }

    @ViewBuilder
    var chat: some View {
        Section("Sending") {
            Picker("Send with", selection: s.sendKey) {
                Text("Return (Shift-Return for a new line)").tag(SendKey.enter)
                Text("Control-Return (Return for a new line)").tag(SendKey.ctrlEnter)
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
            Toggle("Always show the member list", isOn: s.alwaysShowMembers)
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

/// Live engine numbers, and the loopback test (your voice back to you, target 31).
struct DiagnosticsPane: View {
    @Environment(AppModel.self) private var model
    @State private var loopback = false

    var body: some View {
        Section("Input") {
            LabeledContent("Level") {
                LevelMeter(level: model.level, muted: false, mic: model.mic).frame(width: 200)
            }
            LabeledContent("Microphone", value: model.mic.state.rawValue + (model.mic.problem.map { " (\($0.rawValue))" } ?? ""))
            Toggle("Loopback test (hear yourself through the server)", isOn: $loopback)
                .disabled(!model.state.synced)
                .onChange(of: loopback) { _, on in model.engine.setTransmit(TransmitState(target: on ? 31 : model.whisperTarget)) }
        }
        Section("Network") {
            if let st = model.stats {
                LabeledContent("Transport", value: st.transport.rawValue + (st.fallbackStream ? " (voice on the stream)" : ""))
                LabeledContent("Round trip", value: st.rttMs.map { "\(Int($0)) ms" } ?? "—")
                LabeledContent("Voice round trip", value: st.voiceRttMs.map { "\(Int($0)) ms" } ?? "—")
                LabeledContent("Datagrams sent / received", value: "\(st.datagramsSent) / \(st.datagramsRecv)")
                LabeledContent("Frames encoded", value: "\(st.framesEncoded)")
            } else {
                Text("Not connected.").foregroundStyle(.secondary)
            }
        }
        if let speakers = model.stats?.speakers, !speakers.isEmpty {
            Section("Speakers") {
                ForEach(speakers.keys.sorted(), id: \.self) { s in
                    let st = speakers[s]!
                    LabeledContent(model.state.users[s]?.name ?? "#\(s)", value: "buffer \(Int(st.bufferedMs)) ms · lost \(st.lost) · late \(st.late)")
                }
            }
        }
    }
}
