// The voice dock's details, shown when the dock is swiped up (or its grabber
// tapped): the microphone, where the sound plays and the noise handling,
// without leaving the call for Settings.
//
//   - Microphone: the session's inputs (built-in, a wired headset,
//     Bluetooth), as Settings' Voice pane; "Automatic" lets iOS pick.
//   - Output: iOS gives apps no list of outputs to choose from, only the
//     loudspeaker override (the dock's speaker button) and the system's
//     route picker (AirPods, Bluetooth, AirPlay), shown here.
//   - Noise suppression and echo cancellation: iOS's voice processing,
//     which runs while either is on. While it runs, the system's
//     microphone modes apply too (Standard, Voice Isolation, Wide
//     Spectrum); the app cannot set one, only show the picker iOS offers.
//
// Each change goes to the engine at once (AppModel.applyAudioSettings).

import AVFoundation
import AVKit
import NeoKit
import NeoUI
import SwiftUI

struct DockDetails: View {
    @Environment(AppModel.self) private var model
    @Environment(PhoneNavigation.self) private var nav
    @Environment(PhoneAudio.self) private var audio: PhoneAudio?
    @Environment(\.phoneAudioDevices) private var devices

    var body: some View {
        let st = model.settings.settings
        VStack(spacing: 0) {
            row("Microphone", symbol: "mic") {
                Menu {
                    Picker("Microphone", selection: setting(\.inputDeviceId)) {
                        Text("Automatic").tag("")
                        ForEach(inputChoices(saved: st.inputDeviceId)) { Text($0.name).tag($0.id) }
                    }
                } label: {
                    menuLabel(inputName(st.inputDeviceId))
                }
                .accessibilityIdentifier("dock-details-input")
            }
            divider
            row("Output", symbol: "speaker.wave.2") {
                HStack(spacing: 6) {
                    if let name = audio?.routeName {
                        Text(name).foregroundStyle(.secondary).lineLimit(1)
                    }
                    RoutePicker()
                        .frame(width: 36, height: 36)
                        .accessibilityLabel("Choose where the sound plays")
                }
            }
            divider
            row("Noise suppression", symbol: "waveform.badge.minus") {
                Toggle("Noise suppression", isOn: Binding(
                    get: { model.settings.settings.noiseSuppression != .off },
                    set: { on in change { $0.noiseSuppression = on ? .rnnoise : .off } }))
                    .labelsHidden()
                    .accessibilityIdentifier("dock-details-noise")
            }
            divider
            row("Echo cancellation", symbol: "speaker.badge.exclamationmark") {
                Toggle("Echo cancellation", isOn: setting(\.echoCancellation))
                    .labelsHidden()
            }
            if st.echoCancellation || st.noiseSuppression != .off {
                divider
                row("Mic mode", symbol: "person.wave.2") {
                    Button {
                        AVCaptureDevice.showSystemUserInterface(.microphoneModes)
                    } label: {
                        menuLabel(MicModeName.text(AVCaptureDevice.preferredMicrophoneMode))
                    }
                    .accessibilityHint("Opens the system's microphone modes: Standard, Voice Isolation, Wide Spectrum")
                }
            }
            divider
            Button {
                nav.openSettings(.voice)
            } label: {
                HStack {
                    Text("All voice settings")
                    Spacer()
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                }
                .font(.subheadline)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 6)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("dock-details")
    }

    var divider: some View { Divider().padding(.leading, 38) }

    func row(_ title: String, symbol: String, @ViewBuilder trailing: () -> some View) -> some View {
        HStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .frame(width: 22)
                .accessibilityHidden(true)
            Text(title).font(.subheadline).lineLimit(1)
            Spacer(minLength: 8)
            trailing()
        }
        .frame(minHeight: 44)
        .padding(.horizontal, 6)
    }

    func menuLabel(_ text: String) -> some View {
        HStack(spacing: 4) {
            Text(text).lineLimit(1)
            Image(systemName: "chevron.up.chevron.down").font(.caption2.weight(.semibold))
        }
        .font(.subheadline)
        .foregroundStyle(Neo.accent)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }

    /// A setting bound to the form, applied to the engine on change.
    func setting<V>(_ key: WritableKeyPath<NeoKit.Settings, V>) -> Binding<V> {
        Binding(get: { model.settings.settings[keyPath: key] }, set: { v in change { $0[keyPath: key] = v } })
    }

    func change(_ edit: (inout NeoKit.Settings) -> Void) {
        model.settings.update(edit)
        model.applyAudioSettings()
    }

    /// The session's inputs, plus the saved one while it is away (as the
    /// Settings pane's deviceChoices), so the menu shows what is stored.
    func inputChoices(saved: String) -> [NeoUI.AudioDevice] {
        let list = devices?.inputs ?? []
        guard !saved.isEmpty, !list.contains(where: { $0.id == saved }) else { return list }
        return list + [NeoUI.AudioDevice(id: saved, name: "Unavailable device")]
    }

    func inputName(_ id: String) -> String {
        id.isEmpty ? "Automatic" : (devices?.inputs.first { $0.id == id }?.name ?? "Unavailable device")
    }
}

/// iOS's microphone mode names.
enum MicModeName {
    static func text(_ m: AVCaptureDevice.MicrophoneMode) -> String {
        switch m {
        case .voiceIsolation: "Voice Isolation"
        case .wideSpectrum: "Wide Spectrum"
        default: "Standard"
        }
    }
}

/// The system's audio route picker (AirPods, Bluetooth, AirPlay, iPhone).
struct RoutePicker: UIViewRepresentable {
    func makeUIView(context: Context) -> AVRoutePickerView {
        let v = AVRoutePickerView()
        v.tintColor = .secondaryLabel
        v.activeTintColor = UIColor(Neo.accent)
        v.prioritizesVideoDevices = false
        return v
    }

    func updateUIView(_ uiView: AVRoutePickerView, context: Context) {}
}
