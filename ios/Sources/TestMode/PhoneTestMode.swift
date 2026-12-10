// Test mode on the iPhone (NEO_TEST_JOIN): NeoTestMode's TestMode, the
// same words as the macOS app's (macos/Sources/NeoTestMode/TestMode.swift),
// for the simulator suite ios/test/e2e-voice.mjs. The suite starts it with
// `xcrun simctl launch --console` (its stdout comes back through simctl)
// and NEO_TEST_STDIN=<a FIFO in the app's data container>: the simulator
// hands an app no stdin of its own, so the commands come through the FIFO.
//
// What differs from the Mac (PhoneTestModeHost):
//   - no window ids: "neotest window id=main" and dialogs' "window=main";
//     the suite takes screenshots of the whole simulator screen;
//   - "focus on|off|auto" overrides ChatFocus (RootView reads
//     PhoneTestModeHost.focusOverride);
//   - "quit" leaves the server (Engine.dispose, which also closes the
//     recording) and exits with 0: an iPhone app has no terminate;
//   - the chat's cues, notifications and the badge are reported, not
//     played or posted (the Mac's ChatDesktop does this in test mode);
//   - push to talk and the voice-target keys through a TransmitKeys bound
//     to the model, as the Mac's (the dock's button calls the same
//     AppModel.setPushToTalk).
//
// In test mode the identity, settings and pins are in memory
// (NEO_EPHEMERAL), the camera is the synthetic test pattern, and with
// NEO_TEST_TONE_HZ the microphone is never opened (no permission prompt).

import Foundation
import NeoKit
import NeoTestMode
import NeoUI

@MainActor
final class PhoneTestModeHost: TestModeHost {
    /// "focus on|off" while set (RootView's updateFocus reads it).
    static var focusOverride: Bool?

    private let model: AppModel

    init(model: AppModel) { self.model = model }

    var windowID: String? { "main" }
    func sheetWindowID() -> String? { "main" }

    func setFocusOverride(_ focused: Bool?) -> Bool {
        Self.focusOverride = focused
        if let focused, model.windowFocused != focused { model.windowFocused = focused }
        if focused == nil { NotificationCenter.default.post(name: Self.focusChanged, object: nil) }
        return true
    }

    /// Posted when the override goes away: the real focus applies again.
    static let focusChanged = Notification.Name("PhoneTestModeHost.focusChanged")

    func terminate() {
        model.engine.dispose()
        // A moment for the leave to go out, then exit as a quit would.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { exit(0) }
    }
}

/// Everything test mode runs while the app does.
@MainActor
final class PhoneTestMode {
    let host: PhoneTestModeHost
    let testMode: TestMode
    let blobs: BlobTestMode
    let camera: TestModeCamera
    let keys: TransmitKeys
    private var badgeShown = -1

    init(options: TestModeOptions, context: AppContext) {
        let model = context.model
        host = PhoneTestModeHost(model: model)
        keys = PhoneTransmitKeys.make(model)
        testMode = TestMode(options: options, model: model, host: host)
        testMode.keys = keys
        blobs = BlobTestMode(model: model, blobs: context.blobs)
        camera = TestModeCamera(model: model, frames: context.cameraFrames)
        model.onChatEffect = { e in
            switch e {
            case .sound(let s): TestMode.say("sound", ["kind": s.rawValue])
            case .notify(let n): TestMode.say("notify", ["kind": n.kind.rawValue, "from": n.from, "line": "\(n.lineId)"])
            }
        }
        track { [weak self] in self?.updateBadge(model.inbox.unread.total) }
    }

    /// The badge the app would show (the Mac's dock badge line).
    private func updateBadge(_ n: Int) {
        guard n != badgeShown else { return }
        badgeShown = n
        TestMode.say("badge", ["count": "\(n)"])
    }
}

/// The transmit path's keys bound to the model: push to talk, a held voice
/// target, mute and deafen; the iPhone copy of the Mac's
/// AppContext.makeTransmitKeys (NeoApp, macOS only). Only test mode drives
/// it ("ptt", "mode", "loopback"); the dock's buttons call the model.
@MainActor
enum PhoneTransmitKeys {
    static func make(_ model: AppModel) -> TransmitKeys {
        final class Held { var target: UInt32 = 0 }
        let held = Held()
        let keys = TransmitKeys(
            actions: TransmitKeys.Actions(
                setPushToTalk: { down in model.setPushToTalk(down) },
                transmitTo: { target in
                    let old = held.target
                    held.target = target
                    if old == TransmitKeys.loopbackTarget { model.setLoopback(false) }
                    else if old != 0 { model.stopWhisper(target: old) }
                    switch target {
                    case 0: break
                    case TransmitKeys.loopbackTarget: model.setLoopback(true)
                    default: model.startWhisper(target: target)
                    }
                },
                toggleMute: { model.toggleSelfMute() },
                toggleDeaf: { model.toggleSelfDeaf() },
                enabled: { model.state.synced && model.dialog == nil },
                globalEnabled: { model.state.synced }),
            config: .from(model.settings.settings))
        track { [weak keys] in keys?.configure(.from(model.settings.settings)) }
        track { [weak keys] in
            if !model.state.synced { keys?.releaseAll() }
        }
        return keys
    }
}
