import Foundation

/// @mentions in chat text.
public enum Mentions {
    /// Whether `text` mentions `name` ("@name", any case, not inside a longer word).
    public static func mentions(_ text: String, name: String) -> Bool {
        let n = name.trimmingCharacters(in: .whitespaces)
        guard !n.isEmpty else { return false }
        var search = text.startIndex..<text.endIndex
        while let r = text.range(of: "@" + n, options: [.caseInsensitive, .diacriticInsensitive], range: search) {
            let before = r.lowerBound == text.startIndex ? nil : text[text.index(before: r.lowerBound)]
            let after = r.upperBound == text.endIndex ? nil : text[r.upperBound]
            let okBefore = before.map { !($0.isLetter || $0.isNumber || $0 == "_") } ?? true
            let okAfter = after.map { !($0.isLetter || $0.isNumber || $0 == "_") } ?? true
            if okBefore && okAfter { return true }
            search = r.upperBound..<text.endIndex
        }
        return false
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
