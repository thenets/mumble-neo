// What differs between the Mac and the iPhone in the shared components:
// the panes offered, the composer's Return on a phone keyboard, wording.

import Foundation
import NeoKit
import SwiftUI
import Testing

@testable import NeoUI

@MainActor
@Suite("Platform")
struct PlatformTests {
    @Test func settingsPanesPerPlatform() {
        #if os(macOS)
        #expect(SettingsPane.available == SettingsPane.allCases)
        #else
        // No keyboard shortcuts to set on the iPhone.
        #expect(SettingsPane.available == SettingsPane.allCases.filter { $0 != .shortcuts })
        #endif
        #expect(SettingsPane.voice.title == "Voice")
        #expect(SettingsPane.chat.symbol == "text.bubble")
    }

    @Test func aTypedNewlineIsFoundWherever() {
        #expect(ComposerKeys.typedNewline(old: "hello", new: "hello\n") == "hello")
        #expect(ComposerKeys.typedNewline(old: "hello", new: "he\nllo") == "hello")
        #expect(ComposerKeys.typedNewline(old: "", new: "\n") == "")
        // Not a single typed newline: pasted text, another character, a deletion.
        #expect(ComposerKeys.typedNewline(old: "hello", new: "hello\n\n") == nil)
        #expect(ComposerKeys.typedNewline(old: "hello", new: "hello!") == nil)
        #expect(ComposerKeys.typedNewline(old: "hello\n", new: "hello") == nil)
        #expect(ComposerKeys.typedNewline(old: "a\nb", new: "a\nb\n") == "a\nb")
    }

    @Test func wordingNamesTheDevice() {
        #if os(macOS)
        #expect(thisDevice == "Mac")
        #expect(MicModes.hint(.ptt) == "Sends only while you hold the key.")
        #expect(CameraDefaults.defaultLabel == "System default")
        #expect(MemberCard.openTaps == 2)
        #else
        #expect(thisDevice == "iPhone")
        #expect(MicModes.hint(.ptt) == "Sends only while you hold the talk button.")
        #expect(CameraDefaults.defaultLabel == "Front camera (default)")
        #expect(MemberCard.openTaps == 1)
        #endif
        #expect(Menus.laterMilestone(.kickBan(session: 2, ban: false))?.contains("later version of the \(thisDevice) app") == true)
    }

    @Test func theSettingsActionDefaultsToTheSystemOne() {
        #expect(EnvironmentValues().openNeoSettings.handler == nil)
        var env = EnvironmentValues()
        env.openNeoSettings = OpenNeoSettingsAction {}
        #expect(env.openNeoSettings.handler != nil)
    }
}
