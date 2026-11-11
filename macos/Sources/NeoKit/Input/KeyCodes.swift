// Keys as the settings store them: KeyboardEvent.code strings ("Space",
// "KeyF", "ShiftLeft", "F13"), the web client's names, so a settings blob
// means the same key on both. macOS reports a virtual key code (kVK_*, the
// position on an ANSI keyboard, like KeyboardEvent.code); this table maps
// one to the other, for the in-window key monitor, the key recorder and the
// Carbon hot keys. Pure: no AppKit or Carbon (the kVK_* values are fixed).

import Foundation

public enum KeyCodes {
    /// kVK_* -> KeyboardEvent.code.
    public static let codeByKey: [UInt16: String] = {
        var m: [UInt16: String] = [
            0x00: "KeyA", 0x01: "KeyS", 0x02: "KeyD", 0x03: "KeyF", 0x04: "KeyH", 0x05: "KeyG", 0x06: "KeyZ", 0x07: "KeyX",
            0x08: "KeyC", 0x09: "KeyV", 0x0A: "IntlBackslash", 0x0B: "KeyB", 0x0C: "KeyQ", 0x0D: "KeyW", 0x0E: "KeyE",
            0x0F: "KeyR", 0x10: "KeyY", 0x11: "KeyT", 0x12: "Digit1", 0x13: "Digit2", 0x14: "Digit3", 0x15: "Digit4",
            0x16: "Digit6", 0x17: "Digit5", 0x18: "Equal", 0x19: "Digit9", 0x1A: "Digit7", 0x1B: "Minus", 0x1C: "Digit8",
            0x1D: "Digit0", 0x1E: "BracketRight", 0x1F: "KeyO", 0x20: "KeyU", 0x21: "BracketLeft", 0x22: "KeyI",
            0x23: "KeyP", 0x24: "Enter", 0x25: "KeyL", 0x26: "KeyJ", 0x27: "Quote", 0x28: "KeyK", 0x29: "Semicolon",
            0x2A: "Backslash", 0x2B: "Comma", 0x2C: "Slash", 0x2D: "KeyN", 0x2E: "KeyM", 0x2F: "Period", 0x30: "Tab",
            0x31: "Space", 0x32: "Backquote", 0x33: "Backspace", 0x35: "Escape", 0x36: "MetaRight", 0x37: "MetaLeft",
            0x38: "ShiftLeft", 0x39: "CapsLock", 0x3A: "AltLeft", 0x3B: "ControlLeft", 0x3C: "ShiftRight",
            0x3D: "AltRight", 0x3E: "ControlRight", 0x3F: "Fn",
            0x41: "NumpadDecimal", 0x43: "NumpadMultiply", 0x45: "NumpadAdd", 0x47: "NumLock",
            0x48: "AudioVolumeUp", 0x49: "AudioVolumeDown", 0x4A: "AudioVolumeMute", 0x4B: "NumpadDivide",
            0x4C: "NumpadEnter", 0x4E: "NumpadSubtract", 0x51: "NumpadEqual",
            0x52: "Numpad0", 0x53: "Numpad1", 0x54: "Numpad2", 0x55: "Numpad3", 0x56: "Numpad4", 0x57: "Numpad5",
            0x58: "Numpad6", 0x59: "Numpad7", 0x5B: "Numpad8", 0x5C: "Numpad9",
            0x72: "Insert", 0x73: "Home", 0x74: "PageUp", 0x75: "Delete", 0x77: "End", 0x79: "PageDown",
            0x7B: "ArrowLeft", 0x7C: "ArrowRight", 0x7D: "ArrowDown", 0x7E: "ArrowUp",
        ]
        let f: [(Int, UInt16)] = [
            (1, 0x7A), (2, 0x78), (3, 0x63), (4, 0x76), (5, 0x60), (6, 0x61), (7, 0x62), (8, 0x64), (9, 0x65), (10, 0x6D),
            (11, 0x67), (12, 0x6F), (13, 0x69), (14, 0x6B), (15, 0x71), (16, 0x6A), (17, 0x40), (18, 0x4F), (19, 0x50),
            (20, 0x5A),
        ]
        for (n, k) in f { m[k] = "F\(n)" }
        return m
    }()

    /// KeyboardEvent.code -> kVK_* (NumpadEnter and Enter stay distinct).
    public static let keyByCode: [String: UInt16] = Dictionary(uniqueKeysWithValues: codeByKey.map { ($1, $0) })

    public static func code(forKey key: UInt16) -> String? { codeByKey[key] }
    public static func key(forCode code: String) -> UInt16? { keyByCode[code] }

    /// The modifier a modifier key's code stands for (flagsChanged tells
    /// press from release by whether that flag is now set).
    public static func modifier(ofCode code: String) -> KeyModifiers? {
        switch code {
        case "ShiftLeft", "ShiftRight": .shift
        case "ControlLeft", "ControlRight": .control
        case "AltLeft", "AltRight": .option
        case "MetaLeft", "MetaRight": .command
        case "CapsLock": .capsLock
        case "Fn": .function
        default: nil
        }
    }

    /// "Space", "F", "Left Shift", "Num 5" (web hotkeys.ts keyLabel), with
    /// the Mac's names for the modifiers.
    public static func label(_ code: String) -> String {
        if code.isEmpty { return "none" }
        if code.hasPrefix("Key"), code.count == 4 { return String(code.dropFirst(3)) }
        if code.hasPrefix("Digit"), code.count == 6 { return String(code.dropFirst(5)) }
        if code.hasPrefix("Numpad") {
            let rest = String(code.dropFirst(6))
            let names = ["Add": "+", "Subtract": "−", "Multiply": "*", "Divide": "/", "Decimal": ".", "Enter": "Enter", "Equal": "="]
            return "Num " + (names[rest] ?? rest)
        }
        var side = ""
        var base = code
        if code.hasSuffix("Left") && code != "ArrowLeft" {
            side = "Left "
            base = String(code.dropLast(4))
        } else if code.hasSuffix("Right") && code != "ArrowRight" {
            side = "Right "
            base = String(code.dropLast(5))
        }
        let named = [
            "Control": "Control", "Alt": "Option", "Meta": "Command", "Shift": "Shift", "Backquote": "`", "Minus": "-",
            "Equal": "=", "BracketLeft": "[", "BracketRight": "]", "Backslash": "\\", "Semicolon": ";", "Quote": "'",
            "Comma": ",", "Period": ".", "Slash": "/", "ArrowUp": "↑", "ArrowDown": "↓", "ArrowLeft": "←",
            "ArrowRight": "→", "Enter": "Return", "Backspace": "Delete", "Delete": "Forward Delete", "Escape": "Esc",
            "CapsLock": "Caps Lock",
        ]
        return side + (named[base] ?? base)
    }
}

/// Modifier keys, as one option set for the recorder, the monitor and Carbon.
public struct KeyModifiers: OptionSet, Hashable, Sendable {
    public let rawValue: UInt8
    public init(rawValue: UInt8) { self.rawValue = rawValue }
    public static let shift = KeyModifiers(rawValue: 1 << 0)
    public static let control = KeyModifiers(rawValue: 1 << 1)
    public static let option = KeyModifiers(rawValue: 1 << 2)
    public static let command = KeyModifiers(rawValue: 1 << 3)
    public static let capsLock = KeyModifiers(rawValue: 1 << 4)
    public static let function = KeyModifiers(rawValue: 1 << 5)

    /// Carbon's modifier mask for RegisterEventHotKey (cmdKey, shiftKey, optionKey, controlKey).
    public var carbon: UInt32 {
        var m: UInt32 = 0
        if contains(.command) { m |= 0x0100 }
        if contains(.shift) { m |= 0x0200 }
        if contains(.option) { m |= 0x0800 }
        if contains(.control) { m |= 0x1000 }
        return m
    }
}
