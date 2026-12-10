// What the voice dock shows, worked out from the model's state (pure, so it
// is tested apart from the view). The controls and their meaning are the
// macOS VoiceDock's: mute and deafen toggle your own state
// (AppModel.toggleSelfMute / toggleSelfDeaf, unmuting while deafened
// undeafens too), push to talk holds AppModel.setPushToTalk while the
// button is down in the two push-to-talk modes, a voice target is held with
// startWhisper / stopWhisper, and disconnect leaves the server (after a
// confirmation here: one stray tap on a phone must not end the call).

import NeoKit

struct DockPlan: Equatable {
    enum Center: Equatable {
        /// The big press-and-hold talk button (the two push-to-talk modes).
        case pushToTalk
        /// The level, and whether you are heard (voice activity).
        case voiceActivity
    }

    var center: Center
    var muted: Bool
    var deafened: Bool
    /// Muted or deafened by an admin, or no Speak permission here.
    var silencedByServer: Bool
    /// One row only (the keyboard is up).
    var compact: Bool
    /// The voice targets the whisper control offers (empty: no control).
    var targets: [VoiceTargetBinding]
    /// The one the whisper button talks to.
    var whisper: VoiceTargetBinding?
    /// The line under the talk button.
    var hint: String

    var muteLabel: String { muted ? "Unmute" : "Mute" }
    var muteSymbol: String { muted ? "mic.slash.fill" : "mic.fill" }
    var deafenLabel: String { deafened ? "Undeafen" : "Deafen" }
    var deafenSymbol: String { deafened ? "speaker.slash.fill" : "headphones" }

    static func make(
        micMode: MicMode, me: User?, targets: [VoiceTargetBinding], whisperChoice: UInt32, keyboardVisible: Bool
    ) -> DockPlan {
        let muted = me?.selfMute == true
        let deaf = me?.selfDeaf == true
        let server = me.map { $0.mute || $0.deaf || $0.suppress } ?? false
        let center: Center = micMode == .vad ? .voiceActivity : .pushToTalk
        let hint: String =
            if deaf { "Deafened" }
            else if muted { "Muted" }
            else if me?.suppress == true { "You may not speak here" }
            else if server { "Muted by an admin" }
            else if center == .pushToTalk { "Hold to talk" }
            else { "Voice activity" }
        return DockPlan(
            center: center, muted: muted, deafened: deaf, silencedByServer: server, compact: keyboardVisible,
            targets: targets, whisper: whisperTarget(choice: whisperChoice, targets: targets), hint: hint)
    }

    /// The picked target while it still exists, else the first one.
    static func whisperTarget(choice: UInt32, targets: [VoiceTargetBinding]) -> VoiceTargetBinding? {
        targets.first { UInt32($0.id) == choice } ?? targets.first
    }
}

/// The press-and-hold rule shared by the talk and whisper buttons: a press
/// starts, the release or a cancelled touch (a call coming in, the app
/// leaving the foreground) stops, and nothing is sent twice.
struct HoldState: Equatable {
    enum Action: Equatable {
        case start(UInt32)
        case stop(UInt32)
    }

    /// What is held now (nil: nothing). 0 is push to talk, 1-30 a voice target.
    private(set) var held: UInt32?

    mutating func press(_ target: UInt32) -> [Action] {
        if held == target { return [] }
        var out: [Action] = []
        if let h = held { out.append(.stop(h)) }
        held = target
        out.append(.start(target))
        return out
    }

    mutating func release() -> [Action] {
        guard let h = held else { return [] }
        held = nil
        return [.stop(h)]
    }
}
