// Small things the phone's screens share. The look (colours, avatars,
// glyphs, badges, glass) is NeoUI's, imported where it is used.

import NeoKit
import NeoUI
import SwiftUI

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

/// The audio devices the shared Voice and Playback settings panes list,
/// set at the root with `.environment(\.phoneAudioDevices, …)` by whatever
/// runs the live engine. Unset (FakeEngine runs), the settings screen lists
/// a fixed set (PhoneFakeDevices), as the macOS app does without audio.
extension EnvironmentValues {
    @Entry var phoneAudioDevices: AudioDeviceProviding? = nil
}

@MainActor
enum PhoneFakeDevices {
    static func make() -> AudioDeviceProviding {
        StaticAudioDevices(
            inputs: [AudioDevice(id: "builtin-mic", name: "iPhone Microphone"), AudioDevice(id: "headset-mic", name: "Headset Microphone")],
            outputs: [AudioDevice(id: "receiver", name: "Receiver"), AudioDevice(id: "speaker", name: "Speaker")])
    }
}
