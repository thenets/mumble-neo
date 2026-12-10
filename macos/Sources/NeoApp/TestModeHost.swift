// The macOS side of test mode (NeoTestMode, shared with the iPhone app): the
// main window's number for screencapture -l, the dialog sheet's, the chat
// desktop's focus override, NSApp.terminate.

import AppKit
import NeoTestMode

@MainActor
final class MacTestModeHost: TestModeHost {
    private let window: NSWindow

    init(window: NSWindow) { self.window = window }

    var windowID: String? { "\(window.windowNumber)" }

    func sheetWindowID() -> String? {
        NSApp.windows.first { $0.isSheet && $0.isVisible }.map { "\($0.windowNumber)" }
    }

    func setFocusOverride(_ focused: Bool?) -> Bool {
        guard let desktop = ChatDesktop.current else { return false }
        desktop.focusOverride = focused
        return true
    }

    func terminate() { NSApp.terminate(nil) }
}
