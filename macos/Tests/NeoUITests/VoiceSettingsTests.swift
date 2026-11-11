// The voice controls' pure pieces: the key recorder's decisions, the
// device lists, the mic mode names.

import Foundation
import NeoKit
import Testing

@testable import NeoUI

@MainActor
@Suite("Voice settings")
struct VoiceSettingsTests {
    typealias R = KeyRecorder

    @Test func recorderForInWindowKeysTakesAnyKeyOrAModifierAlone() {
        #expect(R.record(code: "KeyF", isKeyDown: true, modifiers: [], kind: .code) == .value("KeyF"))
        #expect(R.record(code: "Space", isKeyDown: true, modifiers: .shift, kind: .code) == .value("Space"))
        // Left Shift pressed (flagsChanged with the flag set) is the key; its release is not.
        #expect(R.record(code: "ShiftLeft", isKeyDown: false, modifiers: .shift, kind: .code) == .value("ShiftLeft"))
        #expect(R.record(code: "ShiftLeft", isKeyDown: false, modifiers: [], kind: .code) == .wait)
        #expect(R.record(code: "CapsLock", isKeyDown: false, modifiers: .capsLock, kind: .code) == .wait)
        #expect(R.record(code: "Escape", isKeyDown: true, modifiers: [], kind: .code) == .cancel)
    }

    @Test func recorderForTheGlobalKeyWaitsForAKeyAfterTheModifiers() {
        #expect(R.record(code: "ControlLeft", isKeyDown: false, modifiers: .control, kind: .accelerator) == .wait)
        #expect(R.record(code: "Space", isKeyDown: true, modifiers: [.control, .shift], kind: .accelerator) == .value("Control+Shift+Space"))
        #expect(R.record(code: "F13", isKeyDown: true, modifiers: .function, kind: .accelerator) == .value("F13"))
        #expect(R.record(code: "IntlBackslash", isKeyDown: true, modifiers: [], kind: .accelerator) == .refuse)
        #expect(R.record(code: "Escape", isKeyDown: true, modifiers: [], kind: .accelerator) == .cancel)
        // With a modifier, Esc is a key like any other.
        #expect(R.record(code: "Escape", isKeyDown: true, modifiers: .control, kind: .accelerator) == .value("Control+Escape"))
    }

    @Test func deviceListsKeepASavedDeviceThatIsNotConnected() {
        let list = [AudioDevice(id: "a", name: "A")]
        #expect(deviceChoices(list, saved: "") == list)
        #expect(deviceChoices(list, saved: "a") == list)
        #expect(deviceChoices(list, saved: "gone").map(\.id) == ["gone", "a"])
    }

    @Test func micModeNames() {
        #expect(MicModes.label(.pttMute) == "Push to talk and mute")
        #expect(MicModes.shortHint(.vad, pttKey: "Space", globalKey: "") == "sends when you speak")
        #expect(MicModes.shortHint(.ptt, pttKey: "Space", globalKey: "") == "hold Space")
        #expect(MicModes.shortHint(.ptt, pttKey: "ShiftLeft", globalKey: "Control+F13") == "hold Left Shift or Control+F13")
    }

    @Test func processingNotes() {
        var s = NeoKit.Settings()
        #expect(VoicePane.voiceProcessing(s))
        s.echoCancellation = false
        s.noiseSuppression = .off
        #expect(!VoicePane.voiceProcessing(s))
        #expect(VoicePane.processingNote(s).contains("raw microphone"))
    }
}
