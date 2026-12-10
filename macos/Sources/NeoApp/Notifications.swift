// The chat on the desktop: whether the main window has focus (what the
// inbox counts as read), notifications for direct messages and mentions
// while you are away, the cues, and the dock badge with the unread count.
//
//   - focus: the app active and the main window key or main, visible and
//     not minimised. AppModel.windowFocused follows it;
//   - notifications (UNUserNotificationCenter): one per direct line or
//     mention that arrives while away; a click opens that conversation.
//     Permission is asked the first time one is needed. Test mode posts
//     none (an ad hoc signed app in the VM would be asked about
//     permission): it reports each on stdout instead;
//   - the badge: the inbox's total unread, empty at 0.

import AppKit
import NeoKit
import NeoTestMode
import UserNotifications

@MainActor
final class ChatDesktop: NSObject {
    private let model: AppModel
    private weak var window: NSWindow?
    private let sounds = ChatSoundPlayer()
    private let testMode: Bool
    private var observers: [NSObjectProtocol] = []
    private var asked = false
    private var allowed = false
    /// Test mode's "focus on|off": overrides the real focus while set.
    var focusOverride: Bool? {
        didSet { updateFocus() }
    }
    /// Every effect, for test mode's report.
    var onEffect: ((ChatEffect) -> Void)?

    /// The one there is (test mode's "focus" reaches it here: under
    /// @NSApplicationDelegateAdaptor, NSApp.delegate is SwiftUI's, not ours).
    static weak var current: ChatDesktop?

    init(model: AppModel, window: NSWindow, testMode: Bool) {
        self.model = model
        self.window = window
        self.testMode = testMode
        super.init()
        Self.current = self
        model.onChatEffect = { [weak self] e in self?.perform(e) }
        let nc = NotificationCenter.default
        let names: [Notification.Name] = [
            NSApplication.didBecomeActiveNotification, NSApplication.didResignActiveNotification,
            NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification,
            NSWindow.didBecomeMainNotification, NSWindow.didResignMainNotification,
            NSWindow.didMiniaturizeNotification, NSWindow.didDeminiaturizeNotification,
            NSWindow.willCloseNotification, NSApplication.didHideNotification, NSApplication.didUnhideNotification,
        ]
        // queue: .main delivers on the main thread, so assumeIsolated holds.
        // (The earbuds crash was in the occlusion one below, but not because of it:
        // an Objective-C exception AVAudioEngine raised inside a main-actor
        // job had unwound through the concurrency runtime, leaving its
        // executor record pointing at a dead stack frame, which any later
        // isolation check on the main thread reads. EngineHost catches those
        // now, and NSApplicationCrashOnExceptions makes any other one crash
        // where it is raised.)
        for n in names {
            observers.append(nc.addObserver(forName: n, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.updateFocus() }
            })
        }
        // After an orderFront the window is visible but not key yet: look again shortly.
        observers.append(nc.addObserver(forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.updateFocus() }
        })
        if Self.canNotify {
            UNUserNotificationCenter.current().delegate = self
        }
        track { [weak self] in self?.updateBadge() }
        updateFocus()
    }

    /// UNUserNotificationCenter needs a real app bundle (not a bare `swift run`).
    static var canNotify: Bool {
        Bundle.main.bundleIdentifier != nil && Bundle.main.bundlePath.hasSuffix(".app")
    }

    private func updateFocus() {
        let real: Bool = {
            guard let w = window else { return false }
            return NSApp.isActive && !NSApp.isHidden && w.isVisible && !w.isMiniaturized && (w.isKeyWindow || w.isMainWindow)
        }()
        let focused = focusOverride ?? real
        if model.windowFocused != focused { model.windowFocused = focused }
        // Cameras stop being received after a while hidden (minimised, the
        // app hidden, the window closed); not from occlusion, which a
        // headless VM reports for a window nobody looks at.
        let hidden: Bool = {
            guard let w = window else { return true }
            return NSApp.isHidden || !w.isVisible || w.isMiniaturized
        }()
        if model.windowHidden != hidden { model.windowHidden = hidden }
    }

    private var badgeShown = -1

    private func updateBadge() {
        let n = model.inbox.unread.total
        guard n != badgeShown else { return }
        badgeShown = n
        NSApp.dockTile.badgeLabel = n > 0 ? (n > 99 ? "99+" : "\(n)") : nil
        if testMode { TestMode.say("badge", ["count": "\(n)"]) }
    }

    private func perform(_ e: ChatEffect) {
        onEffect?(e)
        switch e {
        case .sound(let s):
            if testMode { TestMode.say("sound", ["kind": s.rawValue]) }
            sounds.play(s)
        case .notify(let n):
            if testMode {
                // No notification in test mode (see the top of the file).
                TestMode.say("notify", ["kind": n.kind.rawValue, "from": n.from, "line": "\(n.lineId)"])
                return
            }
            post(n)
        }
    }

    // MARK: - notifications

    private func post(_ n: ChatNotice) {
        guard Self.canNotify else { return }
        let center = UNUserNotificationCenter.current()
        if !asked {
            asked = true
            Task { [weak self] in
                let ok = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
                self?.allowed = ok
                if ok { self?.deliver(n) }
            }
            return
        }
        if allowed { deliver(n) }
    }

    private func deliver(_ n: ChatNotice) {
        let c = UNMutableNotificationContent()
        switch n.kind {
        case .direct:
            c.title = n.from
            c.subtitle = "Direct message"
        case .mention:
            c.title = n.from
            c.subtitle = "Mentioned you in " + (model.selfUser.flatMap { model.state.channels[$0.channel]?.name } ?? "the channel")
        }
        c.body = Markdown.plainText(n.text)
        c.threadIdentifier = Self.thread(n.conversation)
        c.userInfo = ["conversation": Self.thread(n.conversation)]
        // The app's own message cue plays (or not) by the settings.
        c.sound = nil
        let req = UNNotificationRequest(identifier: "chat-\(n.lineId)-\(UUID().uuidString)", content: c, trigger: nil)
        UNUserNotificationCenter.current().add(req) { _ in }
    }

    nonisolated static func thread(_ c: Conversation) -> String {
        switch c {
        case .room: "room"
        case .direct(let key): "direct:" + key
        }
    }

    nonisolated static func conversation(_ thread: String) -> Conversation? {
        if thread == "room" { return .room }
        if thread.hasPrefix("direct:") { return .direct(String(thread.dropFirst("direct:".count))) }
        return nil
    }

    /// A click on a notification: the window, on that conversation.
    fileprivate func open(_ thread: String) {
        if let c = Self.conversation(thread), !model.openConversation(c) {
            model.toast("They are no longer here.")
        }
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }
}

extension ChatDesktop: UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void
    ) {
        let thread = response.notification.request.content.userInfo["conversation"] as? String ?? ""
        done()
        DispatchQueue.main.async {
            MainActor.assumeIsolated { self.open(thread) }
        }
    }

    /// The app is in front but the main window is not (Settings, say): a
    /// notice is only ever posted while away, so it shows as a banner.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        done([.banner, .list])
    }
}
