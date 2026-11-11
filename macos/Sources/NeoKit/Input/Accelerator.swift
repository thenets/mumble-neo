// The global push-to-talk key as an Electron accelerator ("Control+Shift+Space",
// "F13"), the shape `globalPttKey` has in the shared settings: recorded
// from a key press in Settings, shown back as "Control+Shift+Space", and
// parsed into a key and modifiers for Carbon's RegisterEventHotKey.
// A port of web/src/desktop/accelerator.ts (recording, labels, typesText)
// and desktop-tauri/src/ptt.rs (parse).

import Foundation

public enum Accelerator {
    /// KeyboardEvent.code -> Electron key, for what is not a letter, digit or F-key.
    static let named: [String: String] = [
        "Space": "Space", "Tab": "Tab", "CapsLock": "Capslock", "NumLock": "Numlock", "ScrollLock": "Scrolllock",
        "Backspace": "Backspace", "Delete": "Delete", "Insert": "Insert", "Enter": "Enter", "NumpadEnter": "Enter",
        "ArrowUp": "Up", "ArrowDown": "Down", "ArrowLeft": "Left", "ArrowRight": "Right", "Home": "Home", "End": "End",
        "PageUp": "PageUp", "PageDown": "PageDown", "Escape": "Escape", "PrintScreen": "PrintScreen",
        "NumpadDecimal": "numdec", "NumpadAdd": "numadd", "NumpadSubtract": "numsub", "NumpadMultiply": "nummult",
        "NumpadDivide": "numdiv", "Minus": "-", "Equal": "=", "BracketLeft": "[", "BracketRight": "]", "Backslash": "\\",
        "Semicolon": ";", "Quote": "'", "Comma": ",", "Period": ".", "Slash": "/", "Backquote": "`",
        "AudioVolumeUp": "VolumeUp", "AudioVolumeDown": "VolumeDown", "AudioVolumeMute": "VolumeMute",
        "MediaTrackNext": "MediaNextTrack", "MediaTrackPrevious": "MediaPreviousTrack", "MediaStop": "MediaStop",
        "MediaPlayPause": "MediaPlayPause",
    ]

    /// The Electron key for a KeyboardEvent.code, or nil (a modifier, or a key Electron has no name for).
    public static func electronKey(_ code: String) -> String? {
        let u = Array(code)
        if code.hasPrefix("Key"), u.count == 4, u[3].isASCII, u[3].isUppercase { return String(u[3]) }
        if code.hasPrefix("Digit"), u.count == 6, u[5].isASCII, u[5].isNumber { return String(u[5]) }
        if code.hasPrefix("Numpad"), u.count == 7, u[6].isASCII, u[6].isNumber { return "num\(u[6])" }
        if fKey(code.lowercased()) != nil, code.first == "F" { return code }
        return named[code]
    }

    /// F1...F24 (no leading zero) -> n.
    static func fKey(_ lower: String) -> Int? {
        guard lower.hasPrefix("f"), lower.count >= 2, lower.count <= 3 else { return nil }
        let rest = lower.dropFirst()
        guard !rest.hasPrefix("0"), let n = Int(rest), (1...24).contains(n) else { return nil }
        return n
    }

    /// Whether a key is only a modifier (the recorder waits for the key that goes with it).
    public static func isModifierCode(_ code: String) -> Bool {
        if code == "AltGraph" { return true }
        for base in ["Shift", "Control", "Alt", "Meta", "OS"] {
            if code == base || code == base + "Left" || code == base + "Right" { return true }
        }
        return code == "Fn"
    }

    /// The accelerator for a key press: its modifiers, then the key; nil for
    /// a modifier on its own or an unnamed key. The OS key is "Command".
    public static func fromKey(code: String, modifiers: KeyModifiers) -> String? {
        if isModifierCode(code) { return nil }
        guard let key = electronKey(code) else { return nil }
        var parts: [String] = []
        if modifiers.contains(.control) { parts.append("Control") }
        if modifiers.contains(.option) { parts.append("Alt") }
        if modifiers.contains(.shift) { parts.append("Shift") }
        if modifiers.contains(.command) { parts.append("Command") }
        parts.append(key)
        return parts.joined(separator: "+")
    }

    /// Whether `s` is an accelerator Electron accepts (the settings' check).
    public static func isValid(_ s: String) -> Bool { SettingsCoercion.isAccelerator(.string(s)) }

    /// "Control+Shift+Space", "Command+Option+P", "Num 5": how Settings names an accelerator on the Mac.
    public static func label(_ acc: String) -> String {
        if acc.isEmpty { return "None" }
        let mod: [String: String] = [
            "command": "Command", "cmd": "Command", "control": "Control", "ctrl": "Control", "commandorcontrol": "Command",
            "cmdorctrl": "Command", "alt": "Option", "option": "Option", "altgr": "Option", "shift": "Shift",
            "super": "Command", "meta": "Command",
        ]
        var parts = acc.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
        let key = parts.removeLast()
        let lower = key.lowercased()
        let keyName: String
        if lower.hasPrefix("num"), lower.count == 4, let d = lower.last, d.isNumber {
            keyName = "Num \(d)"
        } else {
            let names = ["numdec": "Num .", "numadd": "Num +", "numsub": "Num −", "nummult": "Num *", "numdiv": "Num /", "plus": "+", "capslock": "Caps Lock"]
            keyName = names[lower] ?? (key.count == 1 ? key.uppercased() : key)
        }
        return (parts.map { mod[$0.lowercased()] ?? $0 } + [keyName]).joined(separator: "+")
    }

    /// Whether the accelerator is a key that types text with no Control,
    /// Option or Command: registered globally, it would stop that character
    /// working in every other app (Shift alone does not help).
    public static func typesText(_ acc: String) -> Bool {
        var parts = acc.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
        let key = parts.removeLast().lowercased()
        if parts.contains(where: { $0.lowercased() != "shift" }) { return false }
        if key.count == 1, let c = key.first, c.isASCII, c.isLetter || c.isNumber || "-=[]\\;',./`".contains(c) { return true }
        return key == "space" || key == "plus"
    }

    /// Whether a KeyboardEvent.code types text on its own (a voice-target
    /// key that must not become a global hot key).
    public static func codeTypesText(_ code: String) -> Bool {
        guard let k = electronKey(code), code != "Enter", code != "NumpadEnter", code != "Tab" else { return false }
        if code.hasPrefix("Numpad") { return true }
        return typesText(k)
    }

    // MARK: - parse (ptt.rs)

    public struct Chord: Equatable, Sendable {
        /// KeyboardEvent.code of the key.
        public var code: String
        public var modifiers: KeyModifiers
        public init(code: String, modifiers: KeyModifiers = []) {
            self.code = code
            self.modifiers = modifiers
        }
        /// The Mac's virtual key code, or nil for a key a Mac keyboard does not have.
        public var keyCode: UInt16? { KeyCodes.key(forCode: code) }
    }

    public enum ParseError: Error, Equatable, CustomStringConvertible {
        case notAKey(String)
        case notOnMac(String)
        public var description: String {
            switch self {
            case .notAKey(let a): "“\(a)” is not a key the app understands"
            case .notOnMac(let a): "“\(a)” is not a key a Mac keyboard has"
            }
        }
    }

    static func modifier(_ part: String) -> KeyModifiers? {
        switch part {
        case "commandorcontrol", "cmdorctrl", "commandorctrl", "cmdorcontrol", "command", "cmd", "super", "meta": .command
        case "control", "ctrl": .control
        case "alt", "option", "altgr": .option
        case "shift": .shift
        default: nil
        }
    }

    static let punctuation: [Character: String] = [
        "-": "Minus", "=": "Equal", "[": "BracketLeft", "]": "BracketRight", "\\": "Backslash", ";": "Semicolon",
        "'": "Quote", ",": "Comma", ".": "Period", "/": "Slash", "`": "Backquote",
    ]

    static let namedCodes: [String: String] = [
        "space": "Space", "tab": "Tab", "capslock": "CapsLock", "numlock": "NumLock", "scrolllock": "ScrollLock",
        "backspace": "Backspace", "delete": "Delete", "insert": "Insert", "return": "Enter", "enter": "Enter",
        "up": "ArrowUp", "down": "ArrowDown", "left": "ArrowLeft", "right": "ArrowRight", "home": "Home", "end": "End",
        "pageup": "PageUp", "pagedown": "PageDown", "escape": "Escape", "esc": "Escape", "printscreen": "PrintScreen",
        "numdec": "NumpadDecimal", "numadd": "NumpadAdd", "numsub": "NumpadSubtract", "nummult": "NumpadMultiply",
        "numdiv": "NumpadDivide", "volumeup": "AudioVolumeUp", "volumedown": "AudioVolumeDown",
        "volumemute": "AudioVolumeMute", "medianexttrack": "MediaTrackNext", "mediaprevioustrack": "MediaTrackPrevious",
        "mediastop": "MediaStop", "mediaplaypause": "MediaPlayPause",
    ]

    /// An Electron key name (any case) as a KeyboardEvent.code, plus any
    /// modifier it implies ("Plus" is Shift and "=").
    static func key(_ name: String) -> (String, KeyModifiers)? {
        let lower = name.lowercased()
        if lower.count == 1, let c = lower.first {
            if c.isASCII && c.isLetter { return ("Key" + c.uppercased(), []) }
            if c.isASCII && c.isNumber { return ("Digit\(c)", []) }
            if let p = punctuation[c] { return (p, []) }
            return nil
        }
        if let n = fKey(lower) { return ("F\(n)", []) }
        if lower.hasPrefix("num"), lower.count == 4, let d = lower.last, d.isASCII, d.isNumber { return ("Numpad\(d)", []) }
        if lower == "plus" { return ("Equal", .shift) }
        return namedCodes[lower].map { ($0, []) }
    }

    /// An accelerator as a chord: modifiers, then exactly one key.
    public static func parse(_ accelerator: String) -> Result<Chord, ParseError> {
        let parts = accelerator.split(separator: "+", omittingEmptySubsequences: false).map {
            $0.trimmingCharacters(in: .whitespaces)
        }
        guard let last = parts.last else { return .failure(.notAKey(accelerator)) }
        var mods: KeyModifiers = []
        for p in parts.dropLast() {
            guard let m = modifier(p.lowercased()) else { return .failure(.notAKey(accelerator)) }
            mods.insert(m)
        }
        guard let (code, implied) = key(last) else { return .failure(.notAKey(accelerator)) }
        let chord = Chord(code: code, modifiers: mods.union(implied))
        guard chord.keyCode != nil else { return .failure(.notOnMac(accelerator)) }
        return .success(chord)
    }
}
