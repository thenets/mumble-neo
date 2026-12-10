// The phone's audio in the UI, over the live engine's AudioController
// (NeoAudio's iOS side: the AVAudioSession route, the microphone
// permission, interruptions):
//
//   - the microphone permission is asked when the audio first starts, at
//     the first join (AudioController.start asks and runs listen-only until
//     answered); refused, the call goes on listen-only and the dock says so,
//     with a button to the app's page in the Settings app; coming back with
//     it granted opens the microphone (AudioBridge.retryMic);
//   - the loudspeaker / earpiece toggle, only on the built-in route (a
//     headset or Bluetooth keeps the audio), and the route's name;
//   - an interruption the system did not end by itself (a call, Siri):
//     "Audio was interrupted, tap to resume" (AudioController.resume);
//   - the input choice (the session's inputs: built-in, headset, Bluetooth).
//
// Background: Info.plist's UIBackgroundModes audio keeps the voice going
// with the screen locked or another app in front; nothing here stops the
// audio on scenePhase changes (RootView only lets go of push to talk and
// stops receiving cameras).

import NeoAudio
import NeoKit
import NeoLive
import Observation
import SwiftUI
import UIKit

@MainActor
@Observable
final class PhoneAudio {
    @ObservationIgnored let bridge: AudioBridge
    var controller: AudioController { bridge.controller }

    init(_ bridge: AudioBridge) { self.bridge = bridge }

    /// The audio runs listen-only: the microphone permission is refused.
    var micDenied: Bool { controller.running && controller.micDenied }
    var interrupted: Bool { controller.interrupted }
    var onBuiltInRoute: Bool { controller.onBuiltInRoute }
    var onSpeaker: Bool { controller.onSpeaker }
    /// Where the audio plays now ("Speaker", "Receiver", "AirPods Pro", …).
    var routeName: String? { controller.outputDevices.first?.name }
    var inputs: [NeoAudio.AudioDevice] { controller.inputDevices }

    func setSpeaker(_ on: Bool) { controller.setSpeaker(on) }
    func resume() { controller.resume() }

    /// Back in the app: a permission granted in Settings meanwhile opens
    /// the microphone.
    func appBecameActive() {
        if controller.micDenied, AudioController.microphonePermission == .granted { bridge.retryMic() }
    }

    static func openAppSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
    }
}

/// The dock's notices above its controls: listen-only (permission refused)
/// and an interruption to resume from. Nothing without the live engine.
struct AudioNotices: View {
    @Environment(PhoneAudio.self) private var audio: PhoneAudio?

    var body: some View {
        if let audio {
            if audio.interrupted {
                Button {
                    audio.resume()
                } label: {
                    Label("Audio was interrupted. Tap to resume.", systemImage: "play.circle.fill")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity, minHeight: 44)
                }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
                .accessibilityIdentifier("audio-resume")
            }
            if audio.micDenied {
                HStack(spacing: 8) {
                    Image(systemName: "mic.slash.fill").foregroundStyle(Neo.danger)
                    Text("Listen only: Mumble Neo may not use the microphone.")
                        .font(.caption)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    Button("Settings") { PhoneAudio.openAppSettings() }
                        .buttonStyle(.bordered)
                        .buttonBorderShape(.capsule)
                        .frame(minHeight: 44)
                        .accessibilityHint("Opens Mumble Neo's page in the Settings app, to allow the microphone")
                }
                .padding(.horizontal, 6)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("audio-mic-denied")
            }
        }
    }
}

/// Loudspeaker or earpiece, shown only on the built-in route.
struct SpeakerToggle: View {
    @Environment(PhoneAudio.self) private var audio: PhoneAudio?

    var body: some View {
        if let audio, audio.onBuiltInRoute {
            let on = audio.onSpeaker
            Button {
                audio.setSpeaker(!on)
            } label: {
                Image(systemName: on ? "speaker.wave.2.fill" : "iphone")
                    .font(.subheadline.weight(.semibold))
                    .frame(width: 36, height: 36)
                    .background(Circle().fill(on ? Neo.accent.opacity(0.2) : Color.primary.opacity(0.08)))
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .frame(minWidth: 44, minHeight: 44)
            .accessibilityLabel(on ? "Speaker" : "Earpiece")
            .accessibilityHint(on ? "Plays through the earpiece instead" : "Plays through the loudspeaker instead")
            .accessibilityIdentifier("dock-speaker")
        }
    }
}

/// The route's name, beside the transport in the dock's details.
struct AudioRouteLabel: View {
    @Environment(PhoneAudio.self) private var audio: PhoneAudio?

    var body: some View {
        if let audio, let name = audio.routeName {
            Text(name)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .accessibilityLabel("Audio plays through \(name)")
        }
    }
}

/// Settings' input choice: the session's inputs, "Automatic" first (the
/// route's own). Saved as the settings' inputDeviceId, as on macOS.
struct AudioInputSection: View {
    @Environment(AppModel.self) private var model
    @Environment(PhoneAudio.self) private var audio: PhoneAudio?

    var body: some View {
        if let audio {
            Section {
                Picker("Input", selection: Binding(
                    get: { model.settings.settings.inputDeviceId },
                    set: { id in
                        model.settings.update { $0.inputDeviceId = id }
                        model.applyAudioSettings()
                    })) {
                    Text("Automatic").tag("")
                    ForEach(audio.inputs) { d in Text(d.name).tag(d.uid) }
                }
                .accessibilityIdentifier("settings-input")
            } header: {
                Text("Input")
            } footer: {
                Text("Automatic follows the route: a headset's microphone when one is connected, the iPhone's otherwise.")
            }
        }
    }
}
