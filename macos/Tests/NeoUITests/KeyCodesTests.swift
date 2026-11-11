// The voice targets editor's key capture (through NeoKit's shared KeyCodes) stores KeyboardEvent.code names
// (what the web client stores), from macOS virtual key codes.

import NeoKit
import Testing

@testable import NeoUI

@Suite("KeyCodes")
struct KeyCodesTests {
    @Test func mapsVirtualKeysToKeyboardEventCodes() {
        #expect(KeyCodes.code(forKey: 0) == "KeyA")
        #expect(KeyCodes.code(forKey: 6) == "KeyZ")
        #expect(KeyCodes.code(forKey: 29) == "Digit0")
        #expect(KeyCodes.code(forKey: 96) == "F5")
        #expect(KeyCodes.code(forKey: 49) == "Space")
        #expect(KeyCodes.code(forKey: 82) == "Numpad0")
        #expect(KeyCodes.code(forKey: 50) == "Backquote")
        #expect(KeyNames.label(KeyCodes.code(forKey: 9)!) == "V")
    }

    @Test func modifiersAreNotBindings() {
        // Shift, Control, Option, Command (both sides), Caps Lock, Fn.
        // The shared table names them; the editor's capture skips any code that is a modifier.
        for k: UInt16 in [56, 60, 59, 62, 58, 61, 55, 54, 57, 63] {
            let c = KeyCodes.code(forKey: k)
            #expect(c == nil || KeyCodes.modifier(ofCode: c!) != nil)
        }
    }

    /// The settings coerce keys to /^[A-Za-z0-9]{1,32}$/ (web keyFromEvent).
    @Test func everyCodePassesTheSettingsCheck() {
        let codes = KeyCodes.codeByKey.values
        #expect(codes.count == Set(codes).count)
        for c in codes { #expect(c.count <= 32 && c.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) }) }
    }
}
