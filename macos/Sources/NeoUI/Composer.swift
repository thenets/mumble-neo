// The chat composer. On the Mac: an AppKit NSTextView, for what SwiftUI's
// TextField cannot do on macOS: Enter vs Ctrl+Enter as the settings say, the
// native completion list for @mentions, and Up/Down through what you sent
// before. On the iPhone: a growing TextField with a Send button; Return
// sends when the send key is Return and starts a new line otherwise, and
// names to complete an @word show in a strip above the field.

import NeoKit
import SwiftUI
#if os(macOS)
import AppKit
#endif

/// Sent-message history for the composer (Up/Down).
public struct ComposerHistory: Equatable, Sendable {
    public private(set) var entries: [String] = []
    /// The position while browsing: entries.count = the draft.
    public private(set) var cursor = 0
    var draft = ""
    public static let limit = 50

    public init() {}

    public mutating func record(_ text: String) {
        if entries.last != text { entries.append(text) }
        if entries.count > Self.limit { entries.removeFirst(entries.count - Self.limit) }
        cursor = entries.count
        draft = ""
    }

    /// The previous entry (Up), keeping the current text as the draft; nil at the top.
    public mutating func previous(current: String) -> String? {
        guard cursor > 0 else { return nil }
        if cursor == entries.count { draft = current }
        cursor -= 1
        return entries[cursor]
    }

    /// The next entry (Down), or the draft back at the end; nil when not browsing.
    public mutating func next() -> String? {
        guard cursor < entries.count else { return nil }
        cursor += 1
        return cursor == entries.count ? draft : entries[cursor]
    }
}

/// Which keys send: the settings' sendKey (web settings: 'enter' | 'ctrl-enter').
public enum ComposerKeys {
    public enum Action: Equatable { case send, newline, none }

    /// What Return does with these modifiers.
    public static func returnAction(sendKey: SendKey, shift: Bool, control: Bool, command: Bool) -> Action {
        switch sendKey {
        case .enter: return shift ? .newline : .send
        case .ctrlEnter: return control || command ? .send : .newline
        }
    }

    /// Whether `new` is `old` with one newline typed into it (the iPhone's
    /// Return key, which a vertical TextField turns into a line break).
    /// Returns `old` (the text without that newline) when so.
    public static func typedNewline(old: String, new: String) -> String? {
        guard new.count == old.count + 1 else { return nil }
        let o = Array(old), n = Array(new)
        var i = 0
        while i < o.count && o[i] == n[i] { i += 1 }
        guard n[i] == "\n" || n[i] == "\r\n" else { return nil }
        return Array(n[(i + 1)...]) == Array(o[i...]) ? old : nil
    }
}

#if os(macOS)
public struct Composer: NSViewRepresentable {
    @Binding var text: String
    let placeholder: String
    let sendKey: SendKey
    let names: [String]
    let onSend: (String) -> Void
    @Binding var height: CGFloat

    public init(text: Binding<String>, placeholder: String, sendKey: SendKey, names: [String], height: Binding<CGFloat>, onSend: @escaping (String) -> Void) {
        _text = text
        self.placeholder = placeholder
        self.sendKey = sendKey
        self.names = names
        _height = height
        self.onSend = onSend
    }

    public func makeCoordinator() -> Coordinator { Coordinator(self) }

    public func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.borderType = .noBorder
        let tv = ComposerTextView()
        tv.delegate = context.coordinator
        tv.coordinator = context.coordinator
        tv.isRichText = false
        tv.allowsUndo = true
        tv.drawsBackground = false
        tv.font = .preferredFont(forTextStyle: .body)
        tv.textContainerInset = NSSize(width: 2, height: 4)
        tv.isAutomaticQuoteSubstitutionEnabled = false
        tv.isAutomaticDashSubstitutionEnabled = false
        tv.isVerticallyResizable = true
        tv.isHorizontallyResizable = false
        tv.autoresizingMask = [.width]
        tv.textContainer?.widthTracksTextView = true
        tv.placeholderString = placeholder
        tv.setAccessibilityLabel(placeholder)
        tv.setAccessibilityIdentifier("composer")
        scroll.documentView = tv
        return scroll
    }

    public func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let tv = scroll.documentView as? ComposerTextView else { return }
        if tv.string != text { tv.string = text }
        tv.placeholderString = placeholder
        tv.setAccessibilityLabel(placeholder)
        context.coordinator.measure(tv)
    }

    @MainActor
    public final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: Composer
        var history = ComposerHistory()
        var completing = false

        init(_ parent: Composer) { self.parent = parent }

        public func textDidChange(_ note: Notification) {
            guard let tv = note.object as? ComposerTextView else { return }
            parent.text = tv.string
            measure(tv)
            // Offer completions while an @word is being typed.
            if !completing, let p = tv.mentionPartial(), !Mentions.candidates(p.prefix, among: parent.names).isEmpty,
                !p.prefix.isEmpty
            {
                completing = true
                tv.complete(nil)
                completing = false
            }
        }

        func measure(_ tv: NSTextView) {
            guard let lm = tv.layoutManager, let tc = tv.textContainer else { return }
            lm.ensureLayout(for: tc)
            let h = min(120, max(22, lm.usedRect(for: tc).height + tv.textContainerInset.height * 2))
            if abs(h - parent.height) > 0.5 {
                DispatchQueue.main.async { self.parent.height = h }
            }
        }

        public func textView(_ tv: NSTextView, doCommandBy selector: Selector) -> Bool {
            let flags = NSApp.currentEvent?.modifierFlags ?? []
            switch selector {
            case #selector(NSResponder.insertNewline(_:)), #selector(NSResponder.insertLineBreak(_:)),
                #selector(NSResponder.insertNewlineIgnoringFieldEditor(_:)):
                let a = ComposerKeys.returnAction(
                    sendKey: parent.sendKey, shift: flags.contains(.shift), control: flags.contains(.control),
                    command: flags.contains(.command))
                if a == .send {
                    send(tv)
                } else {
                    tv.insertText("\n", replacementRange: tv.selectedRange())
                }
                return true
            case #selector(NSResponder.moveUp(_:)):
                guard tv.selectedRange().location == 0 || !tv.string.contains("\n"),
                    let prev = history.previous(current: tv.string)
                else { return false }
                set(tv, prev)
                return true
            case #selector(NSResponder.moveDown(_:)):
                guard !tv.string.contains("\n") || tv.selectedRange().location == (tv.string as NSString).length,
                    let next = history.next()
                else { return false }
                set(tv, next)
                return true
            case #selector(NSResponder.insertTab(_:)):
                if (tv as? ComposerTextView)?.mentionPartial() != nil {
                    tv.complete(nil)
                    return true
                }
                return false
            default:
                return false
            }
        }

        func send(_ tv: NSTextView) {
            let t = tv.string.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !t.isEmpty else { return }
            history.record(t)
            parent.onSend(t)
            set(tv, "")
        }

        func set(_ tv: NSTextView, _ s: String) {
            tv.string = s
            tv.setSelectedRange(NSRange(location: (s as NSString).length, length: 0))
            parent.text = s
            measure(tv)
        }

        public func textView(
            _ tv: NSTextView, completions words: [String], forPartialWordRange charRange: NSRange,
            indexOfSelectedItem index: UnsafeMutablePointer<Int>?
        ) -> [String] {
            guard let p = (tv as? ComposerTextView)?.mentionPartial() else { return [] }
            index?.pointee = 0
            return Mentions.candidates(p.prefix, among: parent.names).map { "@" + $0 }
        }
    }
}

/// The composer's text view: completion over the whole @word, and a placeholder.
final class ComposerTextView: NSTextView {
    weak var coordinator: Composer.Coordinator?
    var placeholderString = "" {
        didSet { needsDisplay = true }
    }

    func mentionPartial() -> (range: NSRange, prefix: String)? {
        let sel = selectedRange()
        guard sel.length == 0 else { return nil }
        return Mentions.partial(in: string, cursor: sel.location)
    }

    override var rangeForUserCompletion: NSRange {
        mentionPartial()?.range ?? super.rangeForUserCompletion
    }

    override func insertCompletion(_ word: String, forPartialWordRange charRange: NSRange, movement: Int, isFinal flag: Bool) {
        // A final pick ends the word with a space, ready for the message.
        super.insertCompletion(flag && movement != NSTextMovement.cancel.rawValue ? word + " " : word, forPartialWordRange: charRange, movement: movement, isFinal: flag)
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard string.isEmpty, !placeholderString.isEmpty else { return }
        let attrs: [NSAttributedString.Key: Any] = [
            .foregroundColor: NSColor.placeholderTextColor, .font: font ?? .preferredFont(forTextStyle: .body),
        ]
        let origin = NSPoint(x: textContainerInset.width + (textContainer?.lineFragmentPadding ?? 5), y: textContainerInset.height)
        (placeholderString as NSString).draw(at: origin, withAttributes: attrs)
    }

    override func becomeFirstResponder() -> Bool {
        needsDisplay = true
        return super.becomeFirstResponder()
    }
}
#else

public struct Composer: View {
    @Binding var text: String
    let placeholder: String
    let sendKey: SendKey
    let names: [String]
    let onSend: (String) -> Void
    @State private var history = ComposerHistory()
    @FocusState private var focused: Bool

    /// The same initializer as the Mac's; `height` is not used (the field
    /// grows by itself, up to five lines).
    public init(text: Binding<String>, placeholder: String, sendKey: SendKey, names: [String], height: Binding<CGFloat>, onSend: @escaping (String) -> Void) {
        _text = text
        self.placeholder = placeholder
        self.sendKey = sendKey
        self.names = names
        self.onSend = onSend
    }

    /// The @word at the end of the text, if names complete it.
    private var completion: (range: NSRange, names: [String])? {
        guard let p = Mentions.partial(in: text, cursor: (text as NSString).length) else { return nil }
        let c = Mentions.candidates(p.prefix, among: names)
        return c.isEmpty ? nil : (p.range, c)
    }

    public var body: some View {
        let empty = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        VStack(alignment: .leading, spacing: 6) {
            if let completion {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(completion.names.prefix(12), id: \.self) { name in
                            Button("@" + name) { complete(name, completion.range) }
                                .buttonStyle(.bordered)
                                .buttonBorderShape(.capsule)
                                .frame(minHeight: 44)
                        }
                    }
                }
                .accessibilityLabel("Mention suggestions")
            }
            HStack(alignment: .bottom, spacing: 6) {
                // A rounded field that grows to five lines, and a Send button
                // a thumb can hit (44 points).
                TextField(placeholder, text: $text, axis: .vertical)
                    .lineLimit(1...5)
                    .focused($focused)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .frame(minHeight: 44)
                    .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                    .accessibilityIdentifier("composer")
                    .submitLabel(sendKey == .enter ? .send : .return)
                    .onSubmit { if sendKey == .enter { send() } }
                    .onChange(of: text) { old, new in
                        // Return typed a line break: with Return to send, take it back and send.
                        if sendKey == .enter, let without = ComposerKeys.typedNewline(old: old, new: new) {
                            text = without
                            send()
                        }
                    }
                Button(action: send) {
                    Image(systemName: "arrow.up.circle.fill")
                        .font(.system(size: 32))
                        .symbolRenderingMode(.palette)
                        .foregroundStyle(.white, empty ? Color.secondary.opacity(0.5) : Neo.accent)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(empty)
                .accessibilityLabel("Send")
            }
        }
    }

    private func complete(_ name: String, _ range: NSRange) {
        text = (text as NSString).replacingCharacters(in: range, with: "@" + name + " ")
    }

    private func send() {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        history.record(t)
        onSend(t)
        text = ""
        // The keyboard stays up for the next line.
        focused = true
    }
}
#endif
