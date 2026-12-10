// The two temporary chat views: a plain transcript and a plain composer, so
// the chat screen works on NeoKit alone. Both are replaced wholesale by the
// shared NeoUI components (see the SHARED markers in ChatScreen.swift); keep
// them simple rather than growing them.

import NeoKit
import SwiftUI

/// The lines of the conversation: author, time, Markdown text; system
/// lines and the welcome text set apart; mentions of you highlighted.
// SHARED: NeoUI.TranscriptView replaces PlaceholderTranscript.
struct PlaceholderTranscript: View {
    let lines: [ChatLine]
    let selfName: String?
    let highlightMentions: Bool
    @Environment(AppModel.self) private var model

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    if lines.isEmpty {
                        ContentUnavailableView("No Messages", systemImage: "bubble.left.and.bubble.right", description: Text("Say hello."))
                            .padding(.top, 60)
                    }
                    ForEach(Array(lines.enumerated()), id: \.element.id) { i, l in
                        row(l, header: header(i))
                    }
                    Color.clear.frame(height: 4).id("end")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .textSelection(.enabled)
            }
            .scrollDismissesKeyboard(.interactively)
            .defaultScrollAnchor(.bottom)
            .onChange(of: lines.last?.id) { _, _ in
                withAnimation(.easeOut(duration: 0.15)) { proxy.scrollTo("end", anchor: .bottom) }
            }
        }
    }

    /// Same sender, close in time: no second header (the web's grouping, simplified).
    func header(_ i: Int) -> Bool {
        guard i > 0 else { return true }
        let a = lines[i - 1], b = lines[i]
        return a.fromSession != b.fromSession || a.from != b.from || a.scope != b.scope || b.at - a.at > 5 * 60_000 || a.scope == .system
    }

    @ViewBuilder
    func row(_ l: ChatLine, header: Bool) -> some View {
        if l.welcome {
            Text(Markdown.attributed(l.text))
                .font(.subheadline)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Neo.accent.opacity(0.14), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Neo.accent.opacity(0.3)))
                .padding(.vertical, 6)
        } else if l.scope == .system {
            Text(l.text)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .center)
                .multilineTextAlignment(.center)
                .padding(.vertical, 4)
        } else {
            let isSelf = l.outgoing || (l.from == selfName && l.fromSession == model.state.session)
            let mention = highlightMentions && !isSelf && selfName.map { Mentions.mentions(l.text, name: $0) } == true
            VStack(alignment: .leading, spacing: 2) {
                if header {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(l.from).font(.subheadline.weight(.semibold)).foregroundStyle(isSelf ? Neo.accent : .primary)
                        Text(Date(timeIntervalSince1970: l.at / 1000), format: .dateTime.hour().minute())
                            .font(.caption).foregroundStyle(.secondary)
                        if l.scope == .direct { Text(isSelf ? "direct" : "→ you").font(.caption).foregroundStyle(.secondary) }
                        if l.scope == .tree { Text("→ tree").font(.caption).foregroundStyle(.secondary) }
                    }
                    .padding(.top, 8)
                }
                Text(Markdown.attributed(l.text))
                    .fixedSize(horizontal: false, vertical: true)
                if !l.attachments.isEmpty {
                    Label("\(l.attachments.count) attachment\(l.attachments.count == 1 ? "" : "s")", systemImage: "paperclip")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, mention ? 8 : 0)
            .padding(.vertical, mention ? 4 : 0)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background {
                if mention {
                    RoundedRectangle(cornerRadius: 8).fill(Neo.warn.opacity(0.12))
                        .overlay(alignment: .leading) { Rectangle().fill(Neo.warn).frame(width: 3) }
                }
            }
            .accessibilityElement(children: .combine)
        }
    }
}

/// A text field that grows to a few lines, and Send.
// SHARED: NeoUI's iOS composer in ChatView replaces PlaceholderComposer.
struct PlaceholderComposer<Accessory: View>: View {
    @Binding var text: String
    let placeholder: String
    let send: (String) -> Void
    @ViewBuilder let accessory: () -> Accessory
    @FocusState private var focused: Bool

    var body: some View {
        let empty = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        HStack(alignment: .bottom, spacing: 6) {
            accessory()
            TextField(placeholder, text: $text, axis: .vertical)
                .lineLimit(1...5)
                .focused($focused)
                .submitLabel(.send)
                .onSubmit(submit)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .accessibilityIdentifier("composer")
            Button(action: submit) {
                Image(systemName: "arrow.up.circle.fill")
                    .font(.system(size: 32))
                    .symbolRenderingMode(.palette)
                    .foregroundStyle(.white, empty ? Color.secondary.opacity(0.5) : Neo.accent)
                    .frame(width: 44, height: 44)
            }
            .disabled(empty)
            .accessibilityLabel("Send")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(.bar)
    }

    func submit() {
        let t = text
        guard !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        text = ""
        send(t)
        focused = true
    }
}
