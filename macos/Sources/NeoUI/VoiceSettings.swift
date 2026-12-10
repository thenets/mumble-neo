// The Settings panes of the voice controls: Voice (mic mode, microphone,
// processing), Playback (output device, volume, jitter buffer), Shortcuts
// (the key recorders) and Audio diagnostics (the loopback test). Every
// control writes the stored Settings; SettingsView pushes audio settings
// into the engine on every change.
//
// On the iPhone there is no keyboard to record from: the key rows and the
// Shortcuts pane are hidden (SettingsPane.available), KeyRecorder only
// shows the stored key, and the wording talks about the talk button.

import NeoKit
import SwiftUI
#if os(macOS)
import AppKit
#endif

/// The three mic modes, named once (web settings/micModes.ts).
public enum MicModes {
    public static func label(_ m: MicMode) -> String {
        switch m {
        case .vad: "Voice activity"
        case .ptt: "Push to talk"
        case .pttMute: "Push to talk and mute"
        }
    }

    public static func hint(_ m: MicMode) -> String {
        switch m {
        case .vad: "Sends when your voice crosses the open threshold."
        case .ptt: "Sends only while you hold the \(talkControl)."
        case .pttMute: "Like push to talk, and mutes you whenever the \(talkControl) is up."
        }
    }

    /// What you hold to talk: a key on the Mac, the button on the iPhone.
    static var talkControl: String {
        #if os(macOS)
        "key"
        #else
        "talk button"
        #endif
    }

    /// The voice dock's short hint: "sends when you speak", "hold Space".
    public static func shortHint(_ m: MicMode, pttKey: String, globalKey: String) -> String {
        if m == .vad { return "sends when you speak" }
        var keys = [KeyCodes.label(pttKey)]
        if !globalKey.isEmpty { keys.append(Accelerator.label(globalKey)) }
        return "hold " + keys.joined(separator: " or ")
    }
}

/// A device list with the saved device first when it is not connected now,
/// so the picker shows what is stored instead of nothing.
func deviceChoices(_ list: [AudioDevice], saved: String) -> [AudioDevice] {
    if saved.isEmpty || list.contains(where: { $0.id == saved }) { return list }
    return [AudioDevice(id: saved, name: "Saved device (not connected)")] + list
}

/// A labelled slider with its value: label, slider and value in one row on
/// the Mac; on the iPhone the label and the value above a full-width slider
/// (a phone's form row is too narrow for all three).
struct SliderRow: View {
    let label: String
    @Binding var value: Double
    let range: ClosedRange<Double>
    let step: Double
    let text: String
    var valueWidth: CGFloat = 52

    init(_ label: String, value: Binding<Double>, in range: ClosedRange<Double>, step: Double, text: String, valueWidth: CGFloat = 52) {
        self.label = label
        _value = value
        self.range = range
        self.step = step
        self.text = text
        self.valueWidth = valueWidth
    }

    var body: some View {
        #if os(iOS)
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(label)
                Spacer()
                Text(text).monospacedDigit().foregroundStyle(.secondary)
            }
            Slider(value: $value, in: range, step: step) { Text(label) }
                .accessibilityValue(text)
        }
        #else
        LabeledContent(label) {
            Slider(value: $value, in: range, step: step) { EmptyView() }
            Text(text).monospacedDigit().frame(width: valueWidth, alignment: .trailing)
        }
        #endif
    }
}

struct VoicePane: View {
    @Environment(AppModel.self) private var model
    let devices: AudioDeviceProviding

    var s: Binding<NeoKit.Settings> {
        Binding(get: { model.settings.settings }, set: { model.settings.settings = $0 })
    }

    var body: some View {
        let st = model.settings.settings
        Section {
            Picker("Mode", selection: s.micMode) {
                ForEach(MicMode.allCases, id: \.self) { Text(MicModes.label($0)).tag($0) }
            }
            #if os(macOS)
            if st.micMode != .vad {
                LabeledContent("Push-to-talk key") {
                    KeyRecorder(kind: .code, value: s.pttKey, allowsNone: false)
                }
            }
            #endif
            Picker("Microphone", selection: s.inputDeviceId) {
                Text("System default").tag("")
                ForEach(deviceChoices(devices.inputs, saved: st.inputDeviceId)) { Text($0.name).tag($0.id) }
            }
        } header: {
            Text("Transmit")
        } footer: {
            Text(MicModes.hint(st.micMode)).foregroundStyle(.secondary)
        }
        Section {
            Toggle("Auto-enhance input", isOn: s.audioAuto)
        } footer: {
            Text("Sets the gain and opens the gate when you speak, from your microphone's own levels.")
                .foregroundStyle(.secondary)
        }
        Section("Manual") {
            SliderRow("Input gain", value: s.inputGainDb, in: NeoKit.Settings.inputGainRange, step: 1, text: "\(Int(st.inputGainDb)) dB")
            SliderRow("Open threshold", value: s.openThresholdDb, in: -60 ... -6, step: 1, text: "\(Int(st.openThresholdDb)) dB")
            SliderRow("Release after", value: s.releaseAfterMs, in: 0...1500, step: 50, text: "\(Int(st.releaseAfterMs)) ms")
        }
        .disabled(st.audioAuto)
        Section {
            Toggle("Echo cancellation", isOn: s.echoCancellation)
            Toggle("Noise suppression", isOn: Binding(
                get: { model.settings.settings.noiseSuppression != .off },
                set: { on in model.settings.update { $0.noiseSuppression = on ? .rnnoise : .off } }))
            Toggle("Automatic gain control", isOn: s.autoGain)
                .disabled(!Self.voiceProcessing(st))
        } header: {
            Text("Processing")
        } footer: {
            Text(Self.processingNote(st)).foregroundStyle(.secondary)
        }
    }

    /// Whether the system's voice processing runs (it does all three).
    static func voiceProcessing(_ s: NeoKit.Settings) -> Bool { s.echoCancellation || s.noiseSuppression != .off }

    static func processingNote(_ s: NeoKit.Settings) -> String {
        #if os(macOS)
        let system = "macOS"
        #else
        let system = "iOS"
        #endif
        return switch (s.echoCancellation, s.noiseSuppression != .off) {
        case (true, true): "\(system) voice processing cancels echo, removes background noise and, if you like, levels your voice."
        case (true, false), (false, true):
            "\(system) voice processing cancels echo and removes noise together: while either is on, both apply."
        case (false, false): "The raw microphone, with no processing. Use headphones, or others hear themselves."
        }
    }
}

struct PlaybackPane: View {
    @Environment(AppModel.self) private var model
    let devices: AudioDeviceProviding

    var s: Binding<NeoKit.Settings> {
        Binding(get: { model.settings.settings }, set: { model.settings.settings = $0 })
    }

    var body: some View {
        let st = model.settings.settings
        Section("Output") {
            Picker("Output device", selection: s.outputDeviceId) {
                Text("System default").tag("")
                ForEach(deviceChoices(devices.outputs, saved: st.outputDeviceId)) { Text($0.name).tag($0.id) }
            }
            SliderRow("Volume", value: s.outputVolume, in: NeoKit.Settings.outputVolumeRange, step: 5, text: "\(Int(st.outputVolume))%")
            Toggle("Auto-enhance output", isOn: s.outputAuto)
        }
        Section("Jitter buffer") {
            SliderRow("Minimum", value: s.jitterMinMs, in: NeoKit.Settings.jitterMinRange, step: 10, text: "\(Int(st.jitterMinMs)) ms", valueWidth: 60)
            SliderRow("Maximum", value: s.jitterMaxMs, in: NeoKit.Settings.jitterMaxRange, step: 10, text: "\(Int(st.jitterMaxMs)) ms", valueWidth: 60)
        }
    }
}

struct ShortcutsPane: View {
    @Environment(AppModel.self) private var model
    @Environment(TransmitKeys.self) private var keys: TransmitKeys?

    var s: Binding<NeoKit.Settings> {
        Binding(get: { model.settings.settings }, set: { model.settings.settings = $0 })
    }

    var body: some View {
        let st = model.settings.settings
        let errors = keys?.registrationErrors ?? [:]
        Section {
            LabeledContent("In the window") {
                KeyRecorder(kind: .code, value: s.pttKey, allowsNone: false)
            }
            LabeledContent("Everywhere") {
                KeyRecorder(kind: .accelerator, value: s.globalPttKey, allowsNone: true)
            }
            if let e = errors["ptt"] {
                Label(e, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Neo.danger)
            } else if !st.globalPttKey.isEmpty && Accelerator.typesText(st.globalPttKey) {
                Label("“\(Accelerator.label(st.globalPttKey))” types text: while Mumble Neo runs, it stops working in every other app.",
                      systemImage: "exclamationmark.triangle").foregroundStyle(Neo.warn)
            }
        } header: {
            Text("Push to talk")
        } footer: {
            Text(st.micMode == .vad
                 ? "Push to talk is off: the mic mode is Voice activity (Voice settings)."
                 : "Hold either key to talk. The global key works while another app is in front, and needs no permission.")
                .foregroundStyle(.secondary)
        }
        Section {
            LabeledContent("Mute / deafen", value: "M / D")
        } footer: {
            Text("In the main window, while no text field has focus. ⇧⌘M and ⇧⌘D work from the menu bar too.").foregroundStyle(.secondary)
        }
        Section {
            if st.voiceTargets.isEmpty {
                Text("No whisper or shout targets yet.").foregroundStyle(.secondary)
            }
            ForEach(st.voiceTargets) { b in
                LabeledContent {
                    KeyRecorder(kind: .code, value: bindingKey(b.id), allowsNone: true)
                } label: {
                    Text(b.label.isEmpty ? "Target \(b.id)" : b.label)
                    if let e = errors["target-\(b.id)"] {
                        Text(e).foregroundStyle(Neo.danger)
                    } else if !b.key.isEmpty {
                        Text(Accelerator.codeTypesText(b.key) ? "In the window only (the key types text)" : "Everywhere")
                    }
                }
            }
        } header: {
            Text("Voice targets")
        } footer: {
            Text("Hold a target's key to whisper or shout to it, in any mic mode.").foregroundStyle(.secondary)
        }
    }

    func bindingKey(_ id: Int) -> Binding<String> {
        Binding(
            get: { model.settings.settings.voiceTargets.first { $0.id == id }?.key ?? "" },
            set: { key in
                model.settings.update { s in
                    guard let i = s.voiceTargets.firstIndex(where: { $0.id == id }) else { return }
                    s.voiceTargets[i].key = key
                }
            })
    }
}

/// Live engine numbers, and the loopback test (your voice back to you, target 31).
struct DiagnosticsPane: View {
    @Environment(AppModel.self) private var model
    @Environment(TransmitKeys.self) private var keys: TransmitKeys?

    var body: some View {
        Section {
            LabeledContent("Level") {
                LevelMeter(level: model.level, muted: false, mic: model.mic).frame(width: 200)
            }
            LabeledContent("Microphone", value: model.mic.state.rawValue + (model.mic.problem.map { " (\($0.rawValue))" } ?? ""))
            Toggle("Loopback test", isOn: Binding(get: { keys?.loopback ?? false }, set: { keys?.setLoopback($0) }))
                .disabled(!model.state.synced || keys == nil)
        } header: {
            Text("Input")
        } footer: {
            Text("The loopback test sends your voice to the server, which sends it straight back: you hear yourself as others would, one round trip later. The mic stays open while it is on, whatever the mic mode.")
                .foregroundStyle(.secondary)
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
        // Leaving the pane ends the test: an open mic nobody watches is a surprise.
        Color.clear.frame(height: 0).onDisappear { keys?.setLoopback(false) }
    }
}

// MARK: - key recorder

/// Records one key: a KeyboardEvent.code (`.code`: the in-window keys,
/// modifier keys included) or an Electron accelerator (`.accelerator`: the
/// global key, modifiers plus a key). Esc cancels. While it listens, every
/// hot key is off (TransmitKeys.recording), so it can record one of them.
struct KeyRecorder: View {
    enum Kind { case code, accelerator }

    let kind: Kind
    @Binding var value: String
    let allowsNone: Bool
    #if os(macOS)
    @Environment(TransmitKeys.self) private var keys: TransmitKeys?
    @State private var recorder = Recorder()
    #endif

    var label: String {
        if value.isEmpty { return "None" }
        return kind == .code ? KeyCodes.label(value) : Accelerator.label(value)
    }

    #if os(iOS)
    // No keyboard to record from: the stored key, read only.
    var body: some View {
        Text(label).foregroundStyle(.secondary).monospacedDigit()
    }
    #else
    var body: some View {
        HStack(spacing: 6) {
            Button {
                if recorder.listening { recorder.stop() } else { start() }
            } label: {
                Text(recorder.listening ? (kind == .accelerator ? "Press keys… (Esc cancels)" : "Press a key… (Esc cancels)") : label)
                    .frame(minWidth: 120)
                    .monospacedDigit()
            }
            .buttonStyle(.bordered)
            .tint(recorder.listening ? Neo.accent : nil)
            .accessibilityLabel(recorder.listening ? "Recording a key" : "Key: \(label). Click to record another")
            if allowsNone && !value.isEmpty && !recorder.listening {
                Button {
                    value = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                }
                .buttonStyle(.borderless)
                .foregroundStyle(.secondary)
                .help("No key")
                .accessibilityLabel("Clear the key")
            }
        }
        .onDisappear { recorder.stop() }
        .onChange(of: recorder.listening) { _, on in keys?.recording = on }
    }

    func start() {
        let kind = kind
        let binding = $value
        recorder.start { event in
            Self.record(event, kind: kind)
        } done: { v in
            if let v { binding.wrappedValue = v }
        }
    }

    #endif

    enum Outcome: Equatable {
        /// Recorded this value.
        case value(String)
        case cancel
        /// Keep listening (a modifier on its own for an accelerator).
        case wait
        /// Not a key that can be used.
        case refuse
    }

    #if os(macOS)
    /// What a key event means to the recorder.
    static func record(_ e: NSEvent, kind: Kind) -> Outcome {
        guard let code = KeyCodes.code(forKey: e.keyCode) else { return e.type == .keyDown ? .refuse : .wait }
        let mods = KeyModifiers(e.modifierFlags)
        return record(code: code, isKeyDown: e.type == .keyDown, modifiers: mods, kind: kind)
    }
    #endif

    static func record(code: String, isKeyDown: Bool, modifiers: KeyModifiers, kind: Kind) -> Outcome {
        if isKeyDown && code == "Escape" && modifiers.isDisjoint(with: [.shift, .control, .option, .command]) { return .cancel }
        switch kind {
        case .code:
            // A modifier key on its own is a fine push-to-talk key (Left Shift).
            if !isKeyDown {
                guard let m = KeyCodes.modifier(ofCode: code), modifiers.contains(m), m != .capsLock, m != .function else { return .wait }
                return .value(code)
            }
            return .value(code)
        case .accelerator:
            guard isKeyDown else { return .wait }
            return Accelerator.fromKey(code: code, modifiers: modifiers).map(Outcome.value) ?? .refuse
        }
    }

    #if os(macOS)
    @MainActor
    @Observable
    final class Recorder {
        private(set) var listening = false
        @ObservationIgnored private var monitor: Any?
        @ObservationIgnored private var done: ((String?) -> Void)?

        func start(_ classify: @escaping (NSEvent) -> Outcome, done: @escaping (String?) -> Void) {
            stop()
            self.done = done
            listening = true
            monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .flagsChanged]) { [weak self] e in
                guard let self else { return e }
                switch classify(e) {
                case .value(let v): self.finish(v)
                case .cancel: self.finish(nil)
                case .refuse: NSSound.beep()
                case .wait: break
                }
                return nil
            }
        }

        private func finish(_ v: String?) {
            let d = done
            stop()
            d?(v)
        }

        func stop() {
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = nil
            done = nil
            if listening { listening = false }
        }
    }
    #endif
}

#if os(macOS)
extension KeyModifiers {
    /// AppKit's modifier flags.
    init(_ f: NSEvent.ModifierFlags) {
        self = []
        if f.contains(.shift) { insert(.shift) }
        if f.contains(.control) { insert(.control) }
        if f.contains(.option) { insert(.option) }
        if f.contains(.command) { insert(.command) }
        if f.contains(.capsLock) { insert(.capsLock) }
        if f.contains(.function) { insert(.function) }
    }
}
#endif
