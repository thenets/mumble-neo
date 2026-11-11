// The local key monitor of the main window: the in-window push-to-talk key
// (the settings' pttKey, a KeyboardEvent.code; a modifier key such as Left
// Shift works too, through flagsChanged), the voice-target keys, and M / D
// for mute and deafen. Keys pressed while a text view has focus are left to
// it; a key already held is still released. Everything the window holds is
// released when it stops being the key window or the app goes to the
// background, because the key-up would never arrive.
//
// TransmitKeys decides what a key does; global keys come through Carbon
// (Hotkeys.swift), which needs no Accessibility permission.

import AppKit
import NeoKit

@MainActor
final class KeyMonitor {
    private let keys: TransmitKeys
    private weak var window: NSWindow?
    private var monitor: Any?
    private var observers: [NSObjectProtocol] = []

    init(keys: TransmitKeys, window: NSWindow) {
        self.keys = keys
        self.window = window
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp, .flagsChanged]) { [weak self] event in
            guard let self else { return event }
            return self.handle(event) ? nil : event
        }
        let release: @Sendable (Notification) -> Void = { [weak self] _ in
            MainActor.assumeIsolated { self?.keys.releaseKeys() }
        }
        let nc = NotificationCenter.default
        observers = [
            nc.addObserver(forName: NSWindow.didResignKeyNotification, object: window, queue: .main, using: release),
            nc.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main, using: release),
        ]
    }

    isolated deinit {
        if let monitor { NSEvent.removeMonitor(monitor) }
        for o in observers { NotificationCenter.default.removeObserver(o) }
    }

    /// AppKit's modifier flags as KeyModifiers.
    static func modifiers(_ f: NSEvent.ModifierFlags) -> KeyModifiers {
        var m: KeyModifiers = []
        if f.contains(.shift) { m.insert(.shift) }
        if f.contains(.control) { m.insert(.control) }
        if f.contains(.option) { m.insert(.option) }
        if f.contains(.command) { m.insert(.command) }
        if f.contains(.capsLock) { m.insert(.capsLock) }
        if f.contains(.function) { m.insert(.function) }
        return m
    }

    /// The device-dependent bit (IOKit NX_DEVICE*KEYMASK) of a modifier key
    /// in NSEvent.modifierFlags: whether that very key (left or right) is down.
    static func deviceMask(_ code: String) -> UInt? {
        switch code {
        case "ControlLeft": 0x0001
        case "ShiftLeft": 0x0002
        case "ShiftRight": 0x0004
        case "MetaLeft": 0x0008
        case "MetaRight": 0x0010
        case "AltLeft": 0x0020
        case "AltRight": 0x0040
        case "ControlRight": 0x2000
        default: nil
        }
    }

    /// Whether a flagsChanged event is the press (not the release) of `code`.
    static func isPress(code: String, flags: NSEvent.ModifierFlags) -> Bool {
        if let mask = deviceMask(code) { return flags.rawValue & mask != 0 }
        guard let m = KeyCodes.modifier(ofCode: code) else { return false }
        return modifiers(flags).contains(m)
    }

    private func handle(_ event: NSEvent) -> Bool {
        guard let code = KeyCodes.code(forKey: event.keyCode) else { return false }
        let down: Bool
        switch event.type {
        case .keyDown: down = true
        case .keyUp: down = false
        case .flagsChanged: down = Self.isPress(code: code, flags: event.modifierFlags)
        default: return false
        }
        // A release always reaches TransmitKeys (it only lets go of what it holds).
        if !down { return keys.keyUp(code: code) && event.type != .flagsChanged }
        guard let window, event.window === window, window.isKeyWindow, window.attachedSheet == nil else { return false }
        let typing = window.firstResponder is NSText
        let used = keys.keyDown(
            code: code, characters: event.type == .keyDown ? event.charactersIgnoringModifiers : nil,
            modifiers: Self.modifiers(event.modifierFlags), isRepeat: event.type == .keyDown && event.isARepeat, typing: typing)
        // Modifier changes always pass on, so the rest of AppKit sees the flags.
        return used && event.type != .flagsChanged
    }
}
