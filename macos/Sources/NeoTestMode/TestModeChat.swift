// Test mode's chat half (lane 3.1), for macos/test/e2e-voice.mjs. TestMode
// owns one and hands it the chat commands.
//
// On stdout:
//
//   neotest chat scope=channel|tree|direct from=<name> text=<text> id=<n>
//                                         a line from someone else arrived
//   neotest sent scope=channel|tree|direct to=<name> text=<text>
//                                         the server took a line you sent
//   neotest unread total=<n> room=<n> direct=<n>    the counts changed
//   neotest badge count=<n>               the dock badge (ChatDesktop)
//   neotest notify kind=direct|mention from=<name> line=<id>
//                                         a notification (not posted in test mode)
//   neotest sound kind=message|join|leave a cue played
//
// Text in a line has its spaces as "_" (TestMode.say), and its newlines too.
//
// On stdin:
//
//   say <text>                 to your channel
//   dm <name> <text>           a direct message, and that conversation on screen
//   focus on|off               pretend the window has (or lost) focus; "focus
//                              auto" goes back to the real one

import Foundation
import NeoKit

@MainActor
final class TestModeChat {
    private let model: AppModel
    private let host: TestModeHost
    private var lastLine = 0
    private var lastUnread: UnreadCounts?

    init(model: AppModel, host: TestModeHost) {
        self.model = model
        self.host = host
        lastLine = model.state.chatSeq
        track { [weak self] in self?.watch() }
    }

    static func clean(_ s: String) -> String {
        s.replacingOccurrences(of: "\n", with: "_").replacingOccurrences(of: "\r", with: "_")
    }

    private func watch() {
        let s = model.state
        for l in s.chat where l.id > lastLine {
            guard ChatInbox.counts(l, selfSession: s.session) else { continue }
            TestMode.say("chat", ["scope": l.scope.rawValue, "from": l.from, "text": Self.clean(l.text), "id": "\(l.id)"])
        }
        lastLine = max(lastLine, s.chatSeq)
        let u = model.inbox.unread
        if u != lastUnread {
            lastUnread = u
            let direct = u.conversations.filter { if case .direct = $0.key { true } else { false } }.values.reduce(0, +)
            TestMode.say("unread", ["total": "\(u.total)", "room": "\(u.count(.room))", "direct": "\(direct)"])
        }
    }

    /// True when it handled the command.
    func command(_ word: String, _ arg: String) -> Bool {
        switch word {
        case "say":
            send(arg, to: .channel, label: model.selfUser.flatMap { model.state.channels[$0.channel]?.name } ?? "?")
        case "dm":
            let parts = arg.split(separator: " ", maxSplits: 1).map(String.init)
            guard parts.count == 2, let u = model.state.users.values.first(where: { $0.name == parts[0] && $0.session != model.state.session }) else {
                TestMode.say("error", ["what": "dm needs a present user and a text: \(arg)"])
                return true
            }
            model.chatTarget = .user(u.session)
            send(parts[1], to: .user(u.session), label: u.name)
        case "focus":
            guard host.setFocusOverride(arg == "on" ? true : arg == "off" ? false : nil) else {
                TestMode.say("error", ["what": "no chat desktop"])
                return true
            }
            TestMode.say("focus", ["focused": model.windowFocused ? "1" : "0"])
        default:
            return false
        }
        return true
    }

    private func send(_ text: String, to target: ChatTarget, label: String) {
        let scope = if case .user = target { "direct" } else { "channel" }
        let task = model.sendChat(text, to: target)
        Task {
            if await task.value {
                TestMode.say("sent", ["scope": scope, "to": label, "text": Self.clean(text)])
            } else {
                TestMode.say("error", ["what": "sending to \(label) failed"])
            }
        }
    }
}
