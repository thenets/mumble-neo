// Where the phone is: the pushed screens over the channel list, the member
// sheet, the disconnect confirmation, and whether the keyboard is up (the
// voice dock folds to one row then). And the one rule that ties navigation
// to the model: the chat counts as read only while its screen is in front
// and the app is active (ChatFocus), because on a phone the conversation is
// not on screen just because the window has focus, as it is on macOS.

import Foundation
import NeoKit
import Observation

/// A screen pushed over the channel list.
enum PhoneRoute: Hashable {
    case chat
    case settings
}

@MainActor
@Observable
final class PhoneNavigation {
    var path: [PhoneRoute] = []
    /// The member whose card is up (a sheet).
    var memberSheet: SessionID?
    /// "Disconnect from …?" is being asked.
    var confirmDisconnect = false
    /// The software keyboard is up.
    var keyboardVisible = false
    /// The voice target the whisper button talks to while held (0: none picked).
    var whisperChoice: UInt32 = 0

    /// Open the chat on a conversation (from the member card, the home list).
    func openChat(_ model: AppModel, target: ChatTarget? = nil) {
        if let target { model.chatTarget = target }
        memberSheet = nil
        if path.last != .chat { path = [.chat] }
    }

    func openSettings() {
        if path.last != .settings { path.append(.settings) }
    }

    /// Back to the channel list with nothing over it (a new session).
    func reset() {
        path = []
        memberSheet = nil
        confirmDisconnect = false
    }

    /// NEO_SCREEN's screen.
    func open(_ screen: LaunchScreen, model: AppModel) {
        switch screen {
        case .chat: openChat(model)
        case .directMessage: openChat(model, target: .user(2))
        case .settings: openSettings()
        case .member(let s): memberSheet = s
        }
    }
}

/// Whether the conversation on screen is being read (AppModel.windowFocused).
enum ChatFocus {
    static func focused(sceneActive: Bool, path: [PhoneRoute]) -> Bool {
        sceneActive && path.last == .chat
    }
}

/// An unread count as a badge shows it.
enum BadgeText {
    static func of(_ n: Int) -> String? {
        n <= 0 ? nil : n > 99 ? "99+" : "\(n)"
    }
}
