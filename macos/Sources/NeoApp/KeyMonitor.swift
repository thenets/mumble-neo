// The local key monitor: M mutes, D deafens, while the app is in front and
// no text view has focus. In-window push-to-talk (the settings' pttKey) goes
// through the same seam in Phase 3; global push-to-talk is Carbon hotkeys
// (GlobalHotkeys), which need no Accessibility permission.

import AppKit
import NeoKit

@MainActor
final class KeyMonitor {
    private let model: AppModel
    private var monitor: Any?

    /// What a key does: the seam Phase 3 extends (push to talk, voice-target keys).
    enum Command: Equatable { case toggleMute, toggleDeaf }

    init(model: AppModel) {
        self.model = model
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
            guard let self else { return event }
            return self.handle(event) ? nil : event
        }
    }

    isolated deinit {
        if let monitor { NSEvent.removeMonitor(monitor) }
    }

    /// The command for a key press, or nil: plain letters only, never while typing.
    static func command(characters: String?, modifiers: NSEvent.ModifierFlags, typing: Bool, isRepeat: Bool) -> Command? {
        guard !typing, !isRepeat, modifiers.intersection([.command, .control, .option]).isEmpty else { return nil }
        switch characters?.lowercased() {
        case "m": return .toggleMute
        case "d": return .toggleDeaf
        default: return nil
        }
    }

    private func handle(_ event: NSEvent) -> Bool {
        guard model.state.synced, event.window?.isKeyWindow == true, event.window?.attachedSheet == nil else { return false }
        let typing = event.window?.firstResponder is NSText
        guard let cmd = Self.command(characters: event.charactersIgnoringModifiers, modifiers: event.modifierFlags, typing: typing, isRepeat: event.isARepeat)
        else { return false }
        switch cmd {
        case .toggleMute: model.toggleSelfMute()
        case .toggleDeaf: model.toggleSelfDeaf()
        }
        return true
    }
}
