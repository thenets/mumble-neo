// The voice targets editor's key capture stores KeyboardEvent.code names
// (what the web client stores), from macOS virtual key codes.

import Testing

@testable import NeoUI

@Suite("KeyCodes")
struct KeyCodesTests {
    @Test func mapsVirtualKeysToKeyboardEventCodes() {
        #expect(KeyCodes.code(0) == "KeyA")
        #expect(KeyCodes.code(6) == "KeyZ")
        #expect(KeyCodes.code(29) == "Digit0")
        #expect(KeyCodes.code(96) == "F5")
        #expect(KeyCodes.code(49) == "Space")
        #expect(KeyCodes.code(82) == "Numpad0")
        #expect(KeyCodes.code(50) == "Backquote")
        #expect(KeyNames.label(KeyCodes.code(9)!) == "V")
    }

    @Test func modifiersAreNotBindings() {
        // Shift, Control, Option, Command (both sides), Caps Lock, Fn.
        for k: UInt16 in [56, 60, 59, 62, 58, 61, 55, 54, 57, 63] { #expect(KeyCodes.code(k) == nil) }
    }

    /// The settings coerce keys to /^[A-Za-z0-9]{1,32}$/ (web keyFromEvent).
    @Test func everyCodePassesTheSettingsCheck() {
        let codes = KeyCodes.table.values
        #expect(codes.count == Set(codes).count)
        for c in codes { #expect(c.count <= 32 && c.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) }) }
    }
}
