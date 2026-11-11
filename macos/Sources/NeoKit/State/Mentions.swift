import Foundation

/// Mentions in chat text.
public enum Mentions {
    /// Whether `text` mentions `name`: the name, with or without a leading
    /// "@", in any case, not inside a longer word (letters and numbers). The
    /// web's rule (ChatPanel.tsx mentions()).
    public static func mentions(_ text: String, name: String) -> Bool {
        !ranges(of: name, in: text).isEmpty
    }

    /// Where `text` mentions `name`, each range including the "@" when there is one.
    public static func ranges(of name: String, in text: String) -> [Range<String.Index>] {
        let n = name.trimmingCharacters(in: .whitespaces)
        guard !n.isEmpty else { return [] }
        var out: [Range<String.Index>] = []
        var search = text.startIndex..<text.endIndex
        while let r = text.range(of: n, options: [.caseInsensitive], range: search) {
            let before = r.lowerBound == text.startIndex ? nil : text[text.index(before: r.lowerBound)]
            let after = r.upperBound == text.endIndex ? nil : text[r.upperBound]
            if !isWordChar(before) && !isWordChar(after) {
                let start = before == "@" ? text.index(before: r.lowerBound) : r.lowerBound
                out.append(start..<r.upperBound)
            }
            search = r.upperBound..<text.endIndex
        }
        return out
    }

    private static func isWordChar(_ c: Character?) -> Bool {
        guard let c else { return false }
        return c.isLetter || c.isNumber
    }

    /// The mentions of `names` in `text`, for highlighting: your own name
    /// (`selfName`, with or without the "@", as mentions() counts it) and
    /// the others' names written with the "@". Longest names win where two
    /// overlap ("Ann Lee" over "Ann").
    public static func highlights(in text: String, names: [String], selfName: String?) -> [(range: Range<String.Index>, kind: MentionKind)] {
        var all = Set(names.filter { !$0.isEmpty })
        if let selfName, !selfName.isEmpty { all.insert(selfName) }
        var out: [(range: Range<String.Index>, kind: MentionKind)] = []
        for name in all.sorted(by: { $0.count != $1.count ? $0.count > $1.count : $0 < $1 }) {
            let own = selfName.map { $0.caseInsensitiveCompare(name) == .orderedSame } ?? false
            for r in ranges(of: name, in: text) where !out.contains(where: { $0.range.overlaps(r) }) {
                if !own && text[r.lowerBound] != "@" { continue }
                out.append((r, own ? .you : .someone))
            }
        }
        return out.sorted { $0.range.lowerBound < $1.range.lowerBound }
    }

    /// The @-word being typed just before `cursor` (offset in UTF-16 units),
    /// for completion: its range in UTF-16 units and the prefix after "@".
    public static func partial(in text: String, cursor: Int) -> (range: NSRange, prefix: String)? {
        let ns = text as NSString
        guard cursor <= ns.length else { return nil }
        var start = cursor
        while start > 0 {
            let c = ns.character(at: start - 1)
            if c == 0x40 /* @ */ {
                let atIndex = start - 1
                if atIndex > 0, let prev = Unicode.Scalar(ns.character(at: atIndex - 1)),
                    prev.properties.isAlphabetic || prev.properties.numericType != nil
                {
                    return nil
                }
                return (NSRange(location: atIndex, length: cursor - atIndex), ns.substring(with: NSRange(location: start, length: cursor - start)))
            }
            guard let s = Unicode.Scalar(c), s.properties.isAlphabetic || s.properties.numericType != nil || c == 0x5f || c == 0x2d || c == 0x2e
            else { return nil }
            start -= 1
        }
        return nil
    }

    /// Names that complete `prefix` (case-insensitive prefix match), sorted.
    public static func candidates(_ prefix: String, among names: [String]) -> [String] {
        let p = prefix.lowercased()
        return names.filter { $0.lowercased().hasPrefix(p) && !$0.isEmpty }
            .sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
    }
}

/// Who a highlighted mention names (Mentions.highlights).
public enum MentionKind: Hashable, Sendable {
    case you, someone
}
