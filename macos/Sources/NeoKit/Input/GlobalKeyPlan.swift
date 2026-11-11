// Which global hot keys the settings ask for (NeoApp/Hotkeys.swift
// registers them with Carbon): the global push-to-talk accelerator, and the
// voice-target keys that do not type text on their own. Pure, for the tests.

import Foundation

public enum GlobalKeyPlan {
    /// What a registered hot key does.
    public enum Action: Equatable, Sendable {
        case pushToTalk
        case binding(code: String)
    }

    public struct Registration: Equatable, Sendable {
        /// The EventHotKeyID's id: 1 for push to talk, 100 + id for a voice target.
        public var id: UInt32
        /// kVK_* virtual key code.
        public var keyCode: UInt32
        /// Carbon modifier mask.
        public var modifiers: UInt32
        public var action: Action
        /// For the error message ("F13", "Control+Shift+Space").
        public var label: String
        /// The TransmitKeys.registrationErrors key ("ptt", "target-<id>").
        public var slot: String
    }

    /// The hot keys the settings ask for, and why some cannot be (by slot).
    /// Nothing while the key recorder listens.
    public static func wanted(_ s: Settings, recording: Bool) -> (regs: [Registration], errors: [String: String]) {
        var regs: [Registration] = []
        var errors: [String: String] = [:]
        if recording { return ([], [:]) }
        if !s.globalPttKey.isEmpty {
            switch Accelerator.parse(s.globalPttKey) {
            case .success(let chord):
                if let k = chord.keyCode {
                    regs.append(Registration(id: 1, keyCode: UInt32(k), modifiers: chord.modifiers.carbon, action: .pushToTalk,
                                             label: Accelerator.label(s.globalPttKey), slot: "ptt"))
                }
            case .failure(let e):
                errors["ptt"] = e.description
            }
        }
        for b in s.voiceTargets where !b.key.isEmpty && !Accelerator.codeTypesText(b.key) {
            // A modifier key alone cannot be a Carbon hot key: window only.
            guard let k = KeyCodes.key(forCode: b.key), KeyCodes.modifier(ofCode: b.key) == nil else { continue }
            regs.append(Registration(id: 100 + UInt32(b.id), keyCode: UInt32(k), modifiers: 0, action: .binding(code: b.key),
                                     label: KeyCodes.label(b.key), slot: "target-\(b.id)"))
        }
        return (regs, errors)
    }
}
