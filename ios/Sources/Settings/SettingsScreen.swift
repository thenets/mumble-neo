// Settings, pushed over the channel list: the ones that matter on a phone,
// each bound to SettingsStore exactly as the macOS panes do (a Binding over
// model.settings.settings, the audio ones pushed into the engine on every
// change with applyAudioSettings, as SettingsView does). No keyboard
// shortcuts: the phone has the talk button.

import NeoKit
import SwiftUI

struct SettingsScreen: View {
    @Environment(AppModel.self) private var model

    var s: Binding<NeoKit.Settings> {
        Binding(get: { model.settings.settings }, set: { model.settings.settings = $0 })
    }

    var body: some View {
        let st = model.settings.settings
        Form {
            Section {
                Picker("Transmit", selection: s.micMode) {
                    ForEach(MicMode.allCases, id: \.self) { Text(PhoneMicModes.label($0)).tag($0) }
                }
                .accessibilityIdentifier("settings-mic-mode")
            } header: {
                Text("Voice")
            } footer: {
                Text(PhoneMicModes.hint(st.micMode))
            }
            Section {
                Toggle("Auto-enhance input", isOn: s.audioAuto)
                Toggle("Noise suppression", isOn: Binding(
                    get: { model.settings.settings.noiseSuppression != .off },
                    set: { on in model.settings.update { $0.noiseSuppression = on ? .rnnoise : .off } }))
                Toggle("Echo cancellation", isOn: s.echoCancellation)
                Toggle("Automatic gain control", isOn: s.autoGain)
            } header: {
                Text("Microphone")
            } footer: {
                Text("Auto-enhance sets the gain and opens the gate when you speak, from your microphone's own levels.")
            }
            AudioInputSection()  // Audio/PhoneAudio.swift: the session's inputs (live engine only)
            Section("Playback") {
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text("Volume")
                        Spacer()
                        Text("\(Int(st.outputVolume.rounded()))%").monospacedDigit().foregroundStyle(.secondary)
                    }
                    Slider(value: Binding(get: { st.outputVolume }, set: { v in model.settings.update { $0.outputVolume = (v / 5).rounded() * 5 } }), in: NeoKit.Settings.outputVolumeRange) {
                        Text("Volume")
                    } minimumValueLabel: {
                        Image(systemName: "speaker.fill").foregroundStyle(.secondary)
                    } maximumValueLabel: {
                        Image(systemName: "speaker.wave.3.fill").foregroundStyle(.secondary)
                    }
                }
            }
            Section("Chat") {
                Toggle("Highlight messages that mention me", isOn: s.highlightMentions)
                Toggle("Group messages from the same person", isOn: s.groupMessages)
            }
            Section("Sounds") {
                Toggle("Sound for new messages", isOn: s.notifySound)
                Toggle("Sound when someone joins or leaves", isOn: s.presenceSound)
            }
            Section("Appearance") {
                Picker("Appearance", selection: s.theme) {
                    Text("System").tag(ThemeChoice.system)
                    Text("Light").tag(ThemeChoice.light)
                    Text("Dark").tag(ThemeChoice.dark)
                }
                .pickerStyle(.segmented)
                .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 16))
                Picker("Chat text size", selection: s.textScale) {
                    ForEach(0..<5) { Text("\(100 + $0 * 10)%").tag($0) }
                }
                Toggle("Reduce motion", isOn: s.reduceMotion)
            }
            // SHARED: NeoUI's settings panes (Profile, Voice with the devices
            // and the manual gate, Playback with the jitter buffer, Video,
            // Identity, Tokens, Connection, Diagnostics) are listed here as
            // NavigationLinks once they build for iOS; the sections above
            // then shrink to the phone's quick toggles.
            Section("Identity") {
                LabeledContent("Fingerprint") {
                    Text(model.identity.map { InfoFormat.grouped($0.fingerprint) } ?? "—")
                        .font(.system(.caption, design: .monospaced))
                        .multilineTextAlignment(.trailing)
                        .textSelection(.enabled)
                }
            }
            Section("About") {
                ForEach(AppContext.versions, id: \.0) { v in
                    LabeledContent(v.0, value: v.1)
                }
            }
        }
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: model.settings.settings) { _, _ in model.applyAudioSettings() }
    }
}
