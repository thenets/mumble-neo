// Screenshot setups for whisper, shout, listening and local volume on
// FakeEngine (NEO_FAKE=quiet and friends), so the voice targets editor,
// the latched Whisper button, the listener icons and the local volume
// popover can be shown without a live server.
//
//   NEO_DEMO_VOICE=1           voice targets (a whisper to Alice on F5, a
//                              shout into Gaming with links, a mixed one),
//                              listening to Music, Bob at 40%, Frank muted
//   NEO_DEMO_WHISPER=<id>      latch that target in the Whisper menu
//   NEO_VOLUME_POPOVER=sidebar|inspector   open Alice's local volume popover

import Foundation
import NeoKit

@MainActor
enum VoiceDemo {
    static func start(model: AppModel, fake: FakeEngine) {
        guard LaunchOptions.value("NEO_DEMO_VOICE") != nil || LaunchOptions.value("NEO_VOLUME_POPOVER") != nil else { return }
        Task { @MainActor in
            while !model.state.synced { try? await Task.sleep(for: .milliseconds(100)) }
            if LaunchOptions.value("NEO_DEMO_VOICE") != nil { seed(model) }
            if let id = LaunchOptions.value("NEO_DEMO_WHISPER").flatMap(UInt32.init) {
                try? await Task.sleep(for: .milliseconds(200))
                model.whisperTarget = id
            }
            if let p = LaunchOptions.value("NEO_VOLUME_POPOVER").flatMap(LocalVolumeAnchor.Place.init(rawValue:)) {
                try? await Task.sleep(for: .milliseconds(600))
                model.selectedUser = 2
                model.localVolumePopover = LocalVolumeAnchor(session: 2, place: p)
            }
        }
    }

    private static func seed(_ model: AppModel) {
        let fp = { (s: SessionID) in model.state.users[s]?.fingerprint ?? "" }
        model.settings.update { s in
            s.voiceTargets = [
                VoiceTargetBinding(id: 1, label: "Alice", key: "F5", targets: [StoredVoiceTarget(fingerprints: [fp(2)])]),
                VoiceTargetBinding(id: 2, label: "Shout Gaming", key: "F6", targets: [StoredVoiceTarget(channel: 2, links: true, children: true)]),
                VoiceTargetBinding(
                    id: 3, label: "Raid leads", key: "KeyG",
                    targets: [StoredVoiceTarget(fingerprints: [fp(2), fp(4), String(repeating: "9", count: 64)]), StoredVoiceTarget(currentChannel: true, group: "admin")]),
            ]
        }
        model.toggleListening(4)
        model.setLocal(3, volume: 0.4)
        model.setLocal(6, muted: true)
    }
}
