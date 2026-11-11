import Foundation
import NeoKit
import Testing

@testable import NeoUI

@Suite("Transcript layout")
struct TranscriptLayoutTests {
    let utc: Calendar = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "UTC")!
        return c
    }()

    func line(_ id: Int, _ from: String, _ session: SessionID, _ text: String, at: Double, scope: ChatLine.Scope = .channel) -> ChatLine {
        ChatLine(id: id, from: from, fromSession: session, text: text, scope: scope, at: at)
    }

    @Test func dayHeadingsGroupingAndMentions() {
        let day1: Double = 1_790_000_000_000
        let lines = [
            line(1, "Alice", 2, "hi", at: day1),
            line(2, "Alice", 2, "again", at: day1 + 60_000),
            line(3, "Alice", 2, "later", at: day1 + 10 * 60_000),
            line(4, "", 0, "Bob connected.", at: day1 + 11 * 60_000, scope: .system),
            line(5, "Alice", 2, "after a system line", at: day1 + 11 * 60_000),
            line(6, "Bob", 3, "hey @Zed", at: day1 + 86_400_000),
        ]
        let items = TranscriptLayout.items(lines, selfName: "Zed", groupMessages: true, highlightMentions: true, calendar: utc)
        let shape: [String] = items.map {
            switch $0 {
            case .day: "day"
            case .system: "sys"
            case .message(let l, let header, let mention): "\(l.id)\(header ? "h" : "")\(mention ? "@" : "")"
            }
        }
        #expect(shape == ["day", "1h", "2", "3h", "sys", "5h", "day", "6h@"])
        let flat = TranscriptLayout.items(lines, selfName: "Zed", groupMessages: false, highlightMentions: false, calendar: utc)
        #expect(flat.allSatisfy {
            if case .message(_, let header, let mention) = $0 { return header && !mention }
            return true
        })
        #expect(Set(items.map(\.id)).count == items.count)
    }

    @Test func yourOwnLinesNeverHighlight() {
        let items = TranscriptLayout.items(
            [line(1, "Zed", 1, "I am @Zed", at: 0)], selfName: "Zed", groupMessages: true, highlightMentions: true, calendar: utc)
        guard case .message(_, _, let mention) = items[1] else {
            Issue.record("expected a message")
            return
        }
        #expect(!mention)
    }
}

@Suite("Mention style")
struct MentionStyleTests {
    @Test func stylesMentionsButNotCode() {
        let a = MentionStyle.apply(Markdown.attributed("hi @Zed, ask @Ann (not `@Zed`)"), names: ["Ann"], selfName: "Zed")
        let styled = a.runs.filter { $0.foregroundColor != nil }.map { String(a[$0.range].characters) }
        #expect(styled == ["@Zed", "@Ann"])
        let plain = Markdown.attributed("nobody here")
        #expect(MentionStyle.apply(plain, names: ["Ann"], selfName: "Zed") == plain)
    }
}

@Suite("Composer")
struct ComposerTests {
    @Test func returnSendsOrBreaksAsTheSettingsSay() {
        #expect(ComposerKeys.returnAction(sendKey: .enter, shift: false, control: false, command: false) == .send)
        #expect(ComposerKeys.returnAction(sendKey: .enter, shift: true, control: false, command: false) == .newline)
        #expect(ComposerKeys.returnAction(sendKey: .ctrlEnter, shift: false, control: false, command: false) == .newline)
        #expect(ComposerKeys.returnAction(sendKey: .ctrlEnter, shift: false, control: true, command: false) == .send)
        #expect(ComposerKeys.returnAction(sendKey: .ctrlEnter, shift: false, control: false, command: true) == .send)
    }

    @Test func historyWalksBackAndRestoresTheDraft() {
        var h = ComposerHistory()
        #expect(h.previous(current: "x") == nil)
        h.record("one")
        h.record("two")
        h.record("two")
        #expect(h.entries == ["one", "two"])
        #expect(h.previous(current: "draft") == "two")
        #expect(h.previous(current: "two") == "one")
        #expect(h.previous(current: "one") == nil)
        #expect(h.next() == "two")
        #expect(h.next() == "draft")
        #expect(h.next() == nil)
    }
}
