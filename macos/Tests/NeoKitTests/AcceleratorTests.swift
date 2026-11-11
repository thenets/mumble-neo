// Accelerator: the port of web/src/desktop/accelerator.test.ts (as on
// darwin) and desktop-tauri/src/ptt.rs's parse tests.

import Foundation
import Testing

@testable import NeoKit

@Suite("Accelerator (accelerator.ts, ptt.rs)")
struct AcceleratorTests {
    @Test func recordsModifiersThenTheKey() {
        #expect(Accelerator.fromKey(code: "Space", modifiers: [.control, .shift]) == "Control+Shift+Space")
        #expect(Accelerator.fromKey(code: "F13", modifiers: []) == "F13")
        #expect(Accelerator.fromKey(code: "KeyT", modifiers: .option) == "Alt+T")
        #expect(Accelerator.fromKey(code: "Digit5", modifiers: [.control, .option, .shift, .command]) == "Control+Alt+Shift+Command+5")
        #expect(Accelerator.fromKey(code: "KeyP", modifiers: .command) == "Command+P")
        // Caps Lock and Fn as modifiers are not part of an accelerator.
        #expect(Accelerator.fromKey(code: "KeyP", modifiers: [.capsLock, .function]) == "P")
    }

    @Test func waitsForAKey() {
        for code in ["ShiftLeft", "ControlRight", "AltLeft", "MetaLeft", "OSRight", "AltGraph", "Fn"] {
            #expect(Accelerator.fromKey(code: code, modifiers: .shift) == nil, "\(code)")
        }
        #expect(Accelerator.fromKey(code: "IntlBackslash", modifiers: []) == nil)
        #expect(Accelerator.fromKey(code: "", modifiers: []) == nil)
    }

    @Test func mapsNamedKeysToElectronNames() {
        #expect(Accelerator.electronKey("ArrowUp") == "Up")
        #expect(Accelerator.electronKey("Numpad7") == "num7")
        #expect(Accelerator.electronKey("NumpadAdd") == "numadd")
        #expect(Accelerator.electronKey("CapsLock") == "Capslock")
        #expect(Accelerator.electronKey("Backquote") == "`")
        #expect(Accelerator.electronKey("MediaPlayPause") == "MediaPlayPause")
        #expect(Accelerator.electronKey("F24") == "F24")
        #expect(Accelerator.electronKey("F25") == nil)
        #expect(Accelerator.electronKey("F05") == nil)
    }

    @Test func everythingItRecordsIsValidAndParsesBack() {
        let codes = ["KeyA", "Digit0", "F1", "F20", "Space", "Numpad3", "NumpadDivide", "Minus", "Backslash", "Quote", "PageDown", "AudioVolumeMute", "Enter"]
        for code in codes {
            let acc = Accelerator.fromKey(code: code, modifiers: [.control, .shift])!
            #expect(Accelerator.isValid(acc), "\(code) -> \(acc)")
            let chord = try? Accelerator.parse(acc).get()
            #expect(chord?.modifiers == [.control, .shift], "\(acc)")
            #expect(chord?.keyCode != nil, "\(acc)")
        }
    }

    @Test func labelsTheMacWay() {
        #expect(Accelerator.label("Control+Shift+Space") == "Control+Shift+Space")
        #expect(Accelerator.label("Command+Alt+P") == "Command+Option+P")
        #expect(Accelerator.label("CommandOrControl+num5") == "Command+Num 5")
        #expect(Accelerator.label("Super+F5") == "Command+F5")
        #expect(Accelerator.label("control+t") == "Control+T")
        #expect(Accelerator.label("") == "None")
    }

    @Test func typesText() {
        #expect(Accelerator.typesText("Space"))
        #expect(Accelerator.typesText("Shift+A"))
        #expect(Accelerator.typesText("`"))
        #expect(!Accelerator.typesText("F13"))
        #expect(!Accelerator.typesText("Control+Space"))
        #expect(!Accelerator.typesText("Alt+A"))
        #expect(Accelerator.codeTypesText("KeyF"))
        #expect(Accelerator.codeTypesText("Space"))
        #expect(Accelerator.codeTypesText("Numpad5"))
        #expect(!Accelerator.codeTypesText("F13"))
        #expect(!Accelerator.codeTypesText("ArrowUp"))
        #expect(!Accelerator.codeTypesText("ShiftLeft"))
    }

    // ptt.rs translates_the_keys_the_web_client_records, with KeyboardEvent codes.
    @Test func parsesWhatTheWebClientRecords() {
        func p(_ s: String) -> Accelerator.Chord? { try? Accelerator.parse(s).get() }
        typealias C = Accelerator.Chord
        #expect(p("F8") == C(code: "F8"))
        #expect(p("Control+Shift+Space") == C(code: "Space", modifiers: [.control, .shift]))
        #expect(p("Command+F5") == C(code: "F5", modifiers: .command))
        #expect(p("Super+A") == C(code: "KeyA", modifiers: .command))
        #expect(p("Alt+num5") == C(code: "Numpad5", modifiers: .option))
        #expect(p("numadd") == C(code: "NumpadAdd"))
        #expect(p("Control+`") == C(code: "Backquote", modifiers: .control))
        #expect(p("Control+\\") == C(code: "Backslash", modifiers: .control))
        #expect(p("Shift+Up") == C(code: "ArrowUp", modifiers: .shift))
        #expect(p("Capslock") == C(code: "CapsLock"))
        #expect(p("VolumeMute") == C(code: "AudioVolumeMute"))
        #expect(p("Return") == C(code: "Enter"))
        #expect(p("Control+Plus") == C(code: "Equal", modifiers: [.control, .shift]))
        #expect(p("option+meta+7") == C(code: "Digit7", modifiers: [.option, .command]))
        #expect(p("CommandOrControl+Shift+T") == C(code: "KeyT", modifiers: [.command, .shift]))
    }

    @Test func refusesWhatIsNotOneKeyOrNotOnAMac() {
        for bad in ["", "Shift", "Control+", "A+B", "F0", "F25", "F08", "Hyper+A", "num10", "Control+Shift"] {
            #expect((try? Accelerator.parse(bad).get()) == nil, "\(bad)")
        }
        #expect(Accelerator.parse("Foo") == .failure(.notAKey("Foo")))
        // Electron names keys a Mac keyboard does not have.
        #expect(Accelerator.parse("F24") == .failure(.notOnMac("F24")))
        #expect(Accelerator.parse("MediaPlayPause") == .failure(.notOnMac("MediaPlayPause")))
    }
}
