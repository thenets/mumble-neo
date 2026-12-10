// The chat transcript. TranscriptView is the seam: callers hand it lines and
// display options; today it is a SwiftUI LazyVStack of rows, and it can move
// to TextKit 2 later without its callers changing. TranscriptLayout (pure,
// tested) decides day headings, grouping and mention highlights.

import NeoKit
import SwiftUI

public enum TranscriptItem: Equatable, Identifiable {
    case day(String, id: String)
    /// A message; `header` shows the sender and time (off for a grouped follow-up).
    case message(ChatLine, header: Bool, mention: Bool)
    case system(ChatLine)

    public var id: String {
        switch self {
        case .day(_, let id): "d" + id
        case .message(let l, _, _), .system(let l): "m\(l.id)"
        }
    }
}

public enum TranscriptLayout {
    /// Lines from the same sender within this long of each other group under one header.
    public static let groupWindowMs: Double = 5 * 60_000

    public static func items(
        _ lines: [ChatLine], selfName: String?, groupMessages: Bool, highlightMentions: Bool, calendar: Calendar = .current
    ) -> [TranscriptItem] {
        var out: [TranscriptItem] = []
        var lastDay: DateComponents?
        var prev: ChatLine?
        let fmt = DateFormatter()
        fmt.calendar = calendar
        fmt.timeZone = calendar.timeZone
        fmt.dateStyle = .full
        fmt.timeStyle = .none
        fmt.doesRelativeDateFormatting = true
        for l in lines {
            let date = Date(timeIntervalSince1970: l.at / 1000)
            let day = calendar.dateComponents([.year, .month, .day], from: date)
            if day != lastDay {
                out.append(.day(fmt.string(from: date), id: "\(day.year ?? 0)-\(day.month ?? 0)-\(day.day ?? 0)"))
                lastDay = day
                prev = nil
            }
            if l.scope == .system && !l.welcome {
                out.append(.system(l))
                prev = nil
                continue
            }
            // The web's isGrouped: same author, scope and target, close in time.
            let grouped =
                groupMessages && prev != nil && prev!.fromSession == l.fromSession && prev!.from == l.from
                && prev!.scope == l.scope && prev!.targetId == l.targetId
                && l.at - prev!.at < groupWindowMs && !l.welcome
            let mention = highlightMentions && selfName != nil && l.from != selfName && Mentions.mentions(l.text, name: selfName!)
            out.append(.message(l, header: !grouped, mention: mention))
            prev = l
        }
        return out
    }
}

/// The seam: what the chat column renders.
public struct TranscriptView: View {
    let lines: [ChatLine]
    let selfName: String?
    let groupMessages: Bool
    let highlightMentions: Bool
    let textScale: Int
    #if os(iOS)
    @Environment(\.dynamicTypeSize) private var systemTypeSize
    #endif

    public init(lines: [ChatLine], selfName: String?, groupMessages: Bool, highlightMentions: Bool, textScale: Int = 0) {
        self.lines = lines
        self.selfName = selfName
        self.groupMessages = groupMessages
        self.highlightMentions = highlightMentions
        self.textScale = textScale
    }

    public var body: some View {
        let items = TranscriptLayout.items(lines, selfName: selfName, groupMessages: groupMessages, highlightMentions: highlightMentions)
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(items) { item in
                        TranscriptRow(item: item, selfName: selfName).id(item.id)
                    }
                    Color.clear.frame(height: 4).id("end")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .textSelection(.enabled)
            }
            .defaultScrollAnchor(.bottom)
            #if os(iOS)
            .scrollDismissesKeyboard(.interactively)
            #endif
            .onChange(of: lines.last?.id) { _, _ in
                withAnimation(.easeOut(duration: 0.15)) { proxy.scrollTo("end", anchor: .bottom) }
            }
        }
        .environment(\.dynamicTypeSize, typeSize)
    }

    /// The chat's text size: "Chat text size" steps up from the default
    /// (large) on the Mac; on the iPhone from the system's Dynamic Type size,
    /// so a larger system text size makes the chat larger too.
    var typeSize: DynamicTypeSize {
        let all = DynamicTypeSize.allCases
        #if os(iOS)
        let base = all.firstIndex(of: systemTypeSize) ?? 2
        #else
        let base = 2
        #endif
        return all[min(all.count - 1, base + textScale)]
    }
}

public struct TranscriptRow: View {
    let item: TranscriptItem
    let selfName: String?
    @Environment(AppModel.self) private var model

    public init(item: TranscriptItem, selfName: String?) {
        self.item = item
        self.selfName = selfName
    }

    public var body: some View {
        switch item {
        case .day(let label, _):
            HStack {
                VStack { Divider() }
                Text(label).font(.caption.weight(.semibold)).foregroundStyle(.secondary).fixedSize()
                VStack { Divider() }
            }
            .padding(.vertical, 10)
        case .system(let l):
            Text(l.text)
                .font(.callout)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 3)
                .padding(.leading, 44)
        case .message(let l, let header, let mention):
            if l.welcome {
                WelcomeCard(text: l.text)
            } else {
                MessageRow(line: l, header: header, mention: mention, isSelf: l.from == selfName && l.fromSession == model.state.session)
            }
        }
    }
}

public struct MessageRow: View {
    let line: ChatLine
    let header: Bool
    let mention: Bool
    let isSelf: Bool
    @Environment(AppModel.self) private var model

    public init(line: ChatLine, header: Bool, mention: Bool, isSelf: Bool) {
        self.line = line
        self.header = header
        self.mention = mention
        self.isSelf = isSelf
    }

    public var body: some View {
        HStack(alignment: .top, spacing: 10) {
            if header {
                if let u = model.state.users[line.fromSession] {
                    Avatar(user: u, talking: nil, size: 28)
                } else {
                    Image(systemName: line.fromSession == 0 ? "server.rack" : "person.crop.circle")
                        .font(.title2).foregroundStyle(.secondary).frame(width: 33, height: 33)
                }
            } else {
                Color.clear.frame(width: 33, height: 1)
            }
            VStack(alignment: .leading, spacing: 2) {
                if header {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(line.from).fontWeight(.semibold).foregroundStyle(isSelf ? Neo.accent : .primary)
                        Text(Date(timeIntervalSince1970: line.at / 1000), format: .dateTime.hour().minute())
                            .font(.caption).foregroundStyle(.secondary)
                        if let scope = scopeLabel { Text(scope).font(.caption).foregroundStyle(.secondary) }
                    }
                }
                Text(MentionStyle.apply(Markdown.attributed(line.text), names: names, selfName: model.selfUser?.name))
                    .fixedSize(horizontal: false, vertical: true)
                if !line.attachments.isEmpty {
                    Label("\(line.attachments.count) attachment\(line.attachments.count == 1 ? "" : "s")", systemImage: "paperclip")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, header ? 5 : 1)
        .padding(.horizontal, 6)
        .background {
            if mention {
                RoundedRectangle(cornerRadius: 6).fill(Neo.warn.opacity(0.12))
                    .overlay(alignment: .leading) { Rectangle().fill(Neo.warn).frame(width: 2) }
            }
        }
    }

    /// Everyone's names, for the @mentions in the text.
    var names: [String] { model.state.users.values.map(\.name) }

    /// Where the line went, when not to the channel (the web's "→ you", "→ #name tree").
    var scopeLabel: String? {
        let s = model.state
        switch line.scope {
        case .direct:
            if isSelf || line.fromSession == s.session {
                return "→ @" + (line.targetId.flatMap { s.users[$0]?.name } ?? "someone")
            }
            return "→ you"
        case .tree:
            return "→ #" + (line.targetId.flatMap { s.channels[$0]?.name } ?? "?") + " tree"
        default:
            return nil
        }
    }
}

/// The @mentions in a message, styled: yours bold on the mention colour,
/// someone else's bold in the accent colour. Code spans are left alone.
enum MentionStyle {
    static func apply(_ text: AttributedString, names: [String], selfName: String?) -> AttributedString {
        let plain = String(text.characters)
        let found = Mentions.highlights(in: plain, names: names, selfName: selfName)
        guard !found.isEmpty else { return text }
        var out = text
        for (r, kind) in found {
            let lo = plain.distance(from: plain.startIndex, to: r.lowerBound)
            let len = plain.distance(from: r.lowerBound, to: r.upperBound)
            let a = out.characters.index(out.startIndex, offsetBy: lo)
            let b = out.characters.index(a, offsetBy: len)
            if out[a..<b].runs.contains(where: { $0.inlinePresentationIntent?.contains(.code) == true }) { continue }
            out[a..<b].font = .body.weight(.semibold)
            switch kind {
            case .you:
                out[a..<b].foregroundColor = Neo.warn
                out[a..<b].backgroundColor = Neo.warn.opacity(0.15)
            case .someone:
                out[a..<b].foregroundColor = Neo.accent
            }
        }
        return out
    }
}

/// The server's welcome text, opening the chat.
public struct WelcomeCard: View {
    let text: String
    public init(text: String) { self.text = text }

    public var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "hand.wave.fill").foregroundStyle(Neo.accent).font(.title3)
            Text(Markdown.attributed(text)).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 10))
        .padding(.vertical, 6)
    }
}
