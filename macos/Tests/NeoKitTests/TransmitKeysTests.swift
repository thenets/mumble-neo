// TransmitKeys: the port of web/src/input/hotkeys.test.ts, plus the global
// voice-target keys and the loopback test.

import Foundation
import Testing

@testable import NeoKit

/// What the controller sent, as the web test records it: one entry per
/// change of (pttDown, target), the held target spelled as the web's.
@MainActor
private final class Rig {
    var sent: [String] = []
    var mutes = 0
    var deafs = 0
    var enabled = true
    var globalEnabled = true
    var keys: TransmitKeys!

    init(_ config: TransmitKeys.Config = TransmitKeys.Config(micMode: .ptt, pttKey: "Space")) {
        let actions = TransmitKeys.Actions(
            setPushToTalk: { [unowned self] d in self.sent.append("ptt \(d ? 1 : 0)") },
            transmitTo: { [unowned self] t in self.sent.append("target \(t)") },
            toggleMute: { [unowned self] in self.mutes += 1 },
            toggleDeaf: { [unowned self] in self.deafs += 1 },
            enabled: { [unowned self] in self.enabled },
            globalEnabled: { [unowned self] in self.globalEnabled })
        keys = TransmitKeys(actions: actions, config: config)
    }

    var state: String { "ptt \(keys.pttDown ? 1 : 0) target \(keys.target)" }
}

private func cfg(_ mode: MicMode = .ptt, _ bindings: [(UInt32, String)] = []) -> TransmitKeys.Config {
    TransmitKeys.Config(micMode: mode, pttKey: "Space", bindings: bindings.map { TransmitKeys.Binding(id: $0.0, key: $0.1) })
}

@MainActor
@Suite("TransmitKeys (hotkeys.ts)")
struct TransmitKeysTests {
    @Test func pushToTalkHoldsWhileDownIgnoringRepeat() {
        let r = Rig()
        #expect(r.keys.keyDown(code: "Space"))
        #expect(r.keys.keyDown(code: "Space", isRepeat: true))
        #expect(r.keys.keyUp(code: "Space"))
        #expect(r.sent == ["ptt 1", "ptt 0"])
    }

    @Test func pttKeyDoesNothingInVoiceActivity() {
        let r = Rig(cfg(.vad))
        #expect(!r.keys.keyDown(code: "Space"))
        #expect(r.sent.isEmpty)
    }

    @Test func mAndDToggleButNotWithModifiersOrWhileTyping() {
        let r = Rig()
        r.keys.keyDown(code: "KeyM", characters: "m")
        r.keys.keyDown(code: "KeyD", characters: "d")
        r.keys.keyDown(code: "KeyM", characters: "m", modifiers: .control)
        r.keys.keyDown(code: "KeyM", characters: "m", modifiers: .command)
        r.keys.keyDown(code: "KeyM", characters: "m", typing: true)
        r.keys.keyDown(code: "KeyD", characters: "d", isRepeat: true)
        // Shift-M is still M; the layout's letter decides (AZERTY's M key reports ",").
        r.keys.keyDown(code: "Semicolon", characters: "M", modifiers: .shift)
        r.keys.keyDown(code: "KeyM", characters: ",")
        #expect(r.mutes == 2)
        #expect(r.deafs == 1)
    }

    @Test func ignoresKeysWhileTypingSoSpaceStillTypes() {
        let r = Rig()
        #expect(!r.keys.keyDown(code: "Space", typing: true))
        #expect(r.sent.isEmpty)
    }

    @Test func releasesAKeyHeldBeforeFocusMovedIntoAField() {
        let r = Rig()
        r.keys.keyDown(code: "Space")
        r.keys.keyUp(code: "Space")
        #expect(r.sent.last == "ptt 0")
    }

    @Test func bindingsTransmitToTheirTargetInAnyModeLatestWins() {
        let r = Rig(cfg(.vad, [(3, "KeyF"), (7, "KeyG")]))
        r.keys.keyDown(code: "KeyF")
        r.keys.keyDown(code: "KeyG")
        r.keys.keyUp(code: "KeyG")
        r.keys.keyUp(code: "KeyF")
        #expect(r.sent == ["target 3", "ptt 1", "target 7", "target 3", "target 0", "ptt 0"])
    }

    @Test func releasingABindingWhilePttHeldFallsBackToNormalTalk() {
        let r = Rig(cfg(.ptt, [(2, "KeyF")]))
        r.keys.keyDown(code: "Space")
        r.keys.keyDown(code: "KeyF")
        r.keys.keyUp(code: "KeyF")
        #expect(r.sent == ["ptt 1", "target 2", "target 0"])
        #expect(r.state == "ptt 1 target 0")
    }

    @Test func aBindingOnMTakesPrecedenceOverMute() {
        let r = Rig(cfg(.ptt, [(1, "KeyM")]))
        r.keys.keyDown(code: "KeyM", characters: "m")
        #expect(r.mutes == 0)
        #expect(r.sent == ["target 1", "ptt 1"])
    }

    @Test func releaseAllLetsGoOfEverythingOnce() {
        let r = Rig(cfg(.ptt, [(4, "KeyF")]))
        r.keys.keyDown(code: "Space")
        r.keys.keyDown(code: "KeyF")
        r.keys.releaseAll()
        r.keys.releaseAll()
        #expect(r.sent == ["ptt 1", "target 4", "target 0", "ptt 0"])
        #expect(r.state == "ptt 0 target 0")
    }

    @Test func reconfiguringDropsKeysThatStoppedBeingTransmitKeys() {
        let r = Rig()
        r.keys.keyDown(code: "Space")
        r.keys.configure(cfg(.vad))
        #expect(r.sent.last == "ptt 0")
    }

    @Test func nothingWhileDisabled() {
        let r = Rig()
        r.enabled = false
        r.keys.keyDown(code: "Space")
        r.keys.keyDown(code: "KeyM", characters: "m")
        #expect(r.sent.isEmpty)
        #expect(r.mutes == 0)
    }

    @Test func theGlobalKeyAndTheWindowKeyTogetherOpenTheMicOnce() {
        let r = Rig()
        r.keys.pushToTalk(true)
        r.keys.keyDown(code: "Space")
        r.keys.pushToTalk(true)
        r.keys.keyUp(code: "Space")
        #expect(r.sent == ["ptt 1"])
        r.keys.pushToTalk(false)
        r.keys.pushToTalk(false)
        #expect(r.sent == ["ptt 1", "ptt 0"])
    }

    @Test func losingFocusReleasesTheWindowKeysNotTheGlobalOnes() {
        let r = Rig(cfg(.ptt, [(5, "F13")]))
        r.keys.pushToTalk(true)
        r.keys.keyDown(code: "Space")
        r.keys.releaseKeys()
        #expect(r.state == "ptt 1 target 0")
        r.keys.globalBinding(code: "F13", down: true)
        r.keys.releaseKeys()
        #expect(r.state == "ptt 1 target 5")
        r.keys.releaseAll()
        #expect(r.state == "ptt 0 target 0")
    }

    @Test func theGlobalKeyIgnoredInVadNotStuckAcrossModeChangeGatedByGlobalEnabled() {
        let vad = Rig(cfg(.vad))
        vad.keys.pushToTalk(true)
        #expect(vad.sent.isEmpty)

        let r = Rig()
        r.keys.pushToTalk(true)
        r.keys.configure(cfg(.vad))
        r.keys.configure(cfg(.ptt))
        #expect(r.sent == ["ptt 1", "ptt 0"])

        // A sheet in the window (enabled false) does not stop it; a disconnect does.
        let g = Rig(cfg(.pttMute))
        g.enabled = false
        g.keys.pushToTalk(true)
        g.keys.pushToTalk(false)
        g.globalEnabled = false
        g.keys.pushToTalk(true)
        #expect(g.sent == ["ptt 1", "ptt 0"])
    }

    @Test func globalVoiceTargetKeysHoldTheirTarget() {
        let r = Rig(cfg(.vad, [(2, "F14"), (3, "F15")]))
        r.keys.globalBinding(code: "F14", down: true)
        r.keys.globalBinding(code: "F14", down: true)  // a repeat
        r.keys.globalBinding(code: "F15", down: true)
        r.keys.globalBinding(code: "F15", down: false)
        r.keys.keyUp(code: "F14")  // a window key-up does not release a global hold
        #expect(r.state == "ptt 1 target 2")
        r.keys.globalBinding(code: "F14", down: false)
        r.keys.globalBinding(code: "F16", down: true)  // not a binding
        #expect(r.sent == ["target 2", "ptt 1", "target 3", "target 2", "target 0", "ptt 0"])
        r.globalEnabled = false
        r.keys.globalBinding(code: "F14", down: true)
        #expect(r.state == "ptt 0 target 0")
    }

    @Test func loopbackTestHoldsTarget31AndABindingStillWins() {
        let r = Rig(cfg(.vad, [(2, "KeyF")]))
        r.keys.setLoopback(true)
        #expect(r.state == "ptt 1 target 31")
        r.keys.keyDown(code: "KeyF")
        #expect(r.state == "ptt 1 target 2")
        r.keys.keyUp(code: "KeyF")
        #expect(r.state == "ptt 1 target 31")
        r.keys.setLoopback(false)
        #expect(r.state == "ptt 0 target 0")
        r.keys.setLoopback(true)
        r.keys.releaseAll()
        #expect(!r.keys.loopback)
    }

    @Test func recordingAKeySilencesEverything() {
        let r = Rig()
        r.keys.keyDown(code: "Space")
        r.keys.recording = true
        #expect(r.state == "ptt 0 target 0")
        #expect(!r.keys.keyDown(code: "Space"))
        r.keys.pushToTalk(true)
        #expect(r.state == "ptt 0 target 0")
        r.keys.recording = false
        r.keys.pushToTalk(true)
        #expect(r.state == "ptt 1 target 0")
    }

    @Test func configFromSettingsKeepsOnlyBoundTargets() {
        var s = Settings()
        s.micMode = .pttMute
        s.pttKey = "ShiftLeft"
        s.voiceTargets = [VoiceTargetBinding(id: 1, label: "a", key: "F13"), VoiceTargetBinding(id: 2, label: "b")]
        #expect(TransmitKeys.Config.from(s) == TransmitKeys.Config(micMode: .pttMute, pttKey: "ShiftLeft", bindings: [.init(id: 1, key: "F13")]))
    }
}

@Suite("Global key plan (Carbon registrations)")
struct GlobalKeyPlanTests {
    @Test func registersTheGlobalPttAndTheVoiceTargetKeysThatDoNotTypeText() {
        var s = Settings()
        s.globalPttKey = "Control+Shift+Space"
        s.voiceTargets = [
            VoiceTargetBinding(id: 1, label: "a", key: "F13"),
            VoiceTargetBinding(id: 2, label: "b", key: "KeyW"),  // types text: window only
            VoiceTargetBinding(id: 3, label: "c", key: "ShiftRight"),  // a modifier: window only
            VoiceTargetBinding(id: 4, label: "d", key: ""),
            VoiceTargetBinding(id: 5, label: "e", key: "ArrowUp"),
        ]
        let (regs, errors) = GlobalKeyPlan.wanted(s, recording: false)
        #expect(errors.isEmpty)
        #expect(regs.map(\.id) == [1, 101, 105])
        #expect(regs[0] == .init(id: 1, keyCode: 0x31, modifiers: 0x1200, action: .pushToTalk, label: "Control+Shift+Space", slot: "ptt"))
        #expect(regs[1] == .init(id: 101, keyCode: 0x69, modifiers: 0, action: .binding(code: "F13"), label: "F13", slot: "target-1"))
        #expect(regs[2].action == .binding(code: "ArrowUp"))
        #expect(GlobalKeyPlan.wanted(s, recording: true).regs.isEmpty)
    }

    @Test func aGlobalKeyAMacDoesNotHaveIsAnError() {
        var s = Settings()
        s.globalPttKey = "F24"
        let (regs, errors) = GlobalKeyPlan.wanted(s, recording: false)
        #expect(regs.isEmpty)
        #expect(errors["ptt"]?.contains("Mac keyboard") == true)
    }
}

@Suite("Key codes")
struct KeyCodesTests {
    @Test func mapsMacKeysToKeyboardEventCodesBothWays() {
        #expect(KeyCodes.code(forKey: 0x31) == "Space")
        #expect(KeyCodes.code(forKey: 0x03) == "KeyF")
        #expect(KeyCodes.code(forKey: 0x38) == "ShiftLeft")
        #expect(KeyCodes.code(forKey: 0x3E) == "ControlRight")
        #expect(KeyCodes.code(forKey: 0x69) == "F13")
        #expect(KeyCodes.code(forKey: 0x5A) == "F20")
        #expect(KeyCodes.code(forKey: 0x57) == "Numpad5")
        #expect(KeyCodes.key(forCode: "Backquote") == 0x32)
        #expect(KeyCodes.key(forCode: "F24") == nil)
        for (k, c) in KeyCodes.codeByKey { #expect(KeyCodes.key(forCode: c) == k) }
        // Every code the table makes is one the settings accept as a key.
        for c in KeyCodes.codeByKey.values { #expect(SettingsCoercion.matches(SettingsCoercion.keyCode, c), "\(c)") }
    }

    @Test func labels() {
        #expect(KeyCodes.label("KeyF") == "F")
        #expect(KeyCodes.label("Digit7") == "7")
        #expect(KeyCodes.label("ShiftLeft") == "Left Shift")
        #expect(KeyCodes.label("AltRight") == "Right Option")
        #expect(KeyCodes.label("MetaLeft") == "Left Command")
        #expect(KeyCodes.label("ArrowLeft") == "←")
        #expect(KeyCodes.label("Numpad5") == "Num 5")
        #expect(KeyCodes.label("NumpadAdd") == "Num +")
        #expect(KeyCodes.label("F13") == "F13")
        #expect(KeyCodes.label("Space") == "Space")
        #expect(KeyCodes.label("") == "none")
    }

    @Test func carbonModifierMask() {
        #expect(KeyModifiers([.command, .shift]).carbon == 0x0300)
        #expect(KeyModifiers([.control, .option]).carbon == 0x1800)
        #expect(KeyModifiers.capsLock.carbon == 0)
    }
}
