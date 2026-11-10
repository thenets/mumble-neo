// The app's one sanitised Markdown subset: chat, comments, channel
// descriptions and the welcome text all render through it. A port of
// web/src/components/dialogs/markdown.tsx, rendering to AttributedString
// instead of React elements.
//
// Supported: **bold** / __bold__, *italic* / _italic_, ~~strike~~, `code`,
// ``` fenced code ```, [text](url), bare http(s) URLs, \-escapes, line
// breaks, blank-line paragraphs, > quotes and - / 1. lists. Everything else
// is literal text.
//
// Safety: the source is parsed into a small tree and rendered as attributed
// text, so nothing in it is ever interpreted as markup. Link targets must
// parse as absolute http:, https: or mailto: URLs; anything else renders as
// plain text.
//
// The parser works on Unicode scalars and stays linear in the input, as the
// web's does: a hostile message of the maximum length must not stall the app.

import Foundation

public indirect enum MdInline: Equatable, Sendable {
    case text(String)
    case code(String)
    case br
    case strong([MdInline])
    case em([MdInline])
    case del([MdInline])
    case link(href: String, [MdInline])
}

public indirect enum MdBlock: Equatable, Sendable {
    case p([MdInline])
    case pre(String)
    case quote([MdBlock])
    case list(ordered: Bool, items: [[MdInline]])
}

public enum Markdown {
    static let maxDepth = 8
    static let escapable: Set<Unicode.Scalar> = Set("\\`*_~[]()#+-.!>".unicodeScalars)
    static let trailing: Set<Unicode.Scalar> = Set(".,;:!?)]}*_~".unicodeScalars)

    /// The URL to link to, or nil when it is not an absolute http(s)/mailto URL.
    public static func safeHref(_ raw: String) -> String? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        // Control characters and whitespace inside a URL are never legitimate
        // here, and some parsers silently strip them ("java\tscript:").
        if s.isEmpty || s.unicodeScalars.contains(where: { $0.value <= 0x20 || (0x7f...0x9f).contains($0.value) }) {
            return nil
        }
        guard let colon = s.firstIndex(of: ":") else { return nil }
        let scheme = s[..<colon].lowercased()
        switch scheme {
        case "mailto":
            let rest = s[s.index(after: colon)...]
            guard !rest.isEmpty, URL(string: "mailto:" + rest) != nil else { return nil }
            return "mailto:" + rest
        case "http", "https":
            guard let url = URL(string: s), var c = URLComponents(url: url, resolvingAgainstBaseURL: false),
                let host = c.host, !host.isEmpty, s[s.index(after: colon)...].hasPrefix("//")
            else { return nil }
            c.scheme = scheme
            c.host = host.lowercased()
            if c.percentEncodedPath.isEmpty { c.percentEncodedPath = "/" }
            return c.string
        default:
            return nil
        }
    }

    static func isWordChar(_ ch: Unicode.Scalar?) -> Bool {
        guard let ch else { return false }
        return ch.properties.isAlphabetic || ch.properties.numericType != nil
    }

    static func isSpace(_ ch: Unicode.Scalar?) -> Bool { ch?.properties.isWhitespace ?? false }

    static func pushText(_ out: inout [MdInline], _ v: String) {
        if v.isEmpty { return }
        if case .text(let prev)? = out.last {
            out[out.count - 1] = .text(prev + v)
        } else {
            out.append(.text(v))
        }
    }

    /// Parse inline Markdown (no blocks).
    public static func parseInline(_ text: String) -> [MdInline] {
        parseInline(Array(text.unicodeScalars), depth: 0, inLink: false)
    }

    static func string(_ s: ArraySlice<Unicode.Scalar>) -> String {
        var v = String.UnicodeScalarView()
        v.append(contentsOf: s)
        return String(v)
    }

    static func parseInline(_ src: [Unicode.Scalar], depth: Int, inLink: Bool) -> [MdInline] {
        var out: [MdInline] = []
        if depth > maxDepth {
            pushText(&out, string(src[...]))
            return out
        }
        let scan = Scan(src)
        var i = 0
        var text = String.UnicodeScalarView()
        func flush() {
            pushText(&out, String(text))
            text = String.UnicodeScalarView()
        }
        func at(_ k: Int) -> Unicode.Scalar? { k >= 0 && k < src.count ? src[k] : nil }
        let star: Unicode.Scalar = "*"
        let under: Unicode.Scalar = "_"
        let tilde: Unicode.Scalar = "~"
        while i < src.count {
            let ch = src[i]
            let next = at(i + 1)
            if ch == "\\", let n = next, escapable.contains(n) {
                text.append(n)
                i += 2
                continue
            }
            if ch == "\n" {
                flush()
                out.append(.br)
                i += 1
                continue
            }
            if ch == "`" {
                let j = scan.indexOf("`", from: i + 1)
                if j > i + 1 {
                    flush()
                    out.append(.code(string(src[(i + 1)..<j])))
                    i = j + 1
                    continue
                }
            }
            if ch == star || ch == under || ch == tilde, next == ch {
                let leftOk = ch != under || !isWordChar(at(i - 1))
                if leftOk, let inner0 = at(i + 2), !isSpace(inner0) {
                    let j = scan.findClose([ch, ch], from: i + 2)
                    if j > i + 2 {
                        flush()
                        let inner = parseInline(Array(src[(i + 2)..<j]), depth: depth + 1, inLink: inLink)
                        out.append(ch == tilde ? .del(inner) : .strong(inner))
                        i = j + 2
                        continue
                    }
                }
            }
            if ch == star || ch == under, next != ch {
                let leftOk = ch != under || !isWordChar(at(i - 1))
                if leftOk, let n = next, !isSpace(n) {
                    let j = scan.findClose([ch], from: i + 1)
                    if j > i + 1 && at(j + 1) != ch {
                        flush()
                        out.append(.em(parseInline(Array(src[(i + 1)..<j]), depth: depth + 1, inLink: inLink)))
                        i = j + 1
                        continue
                    }
                }
            }
            if ch == "[" && !inLink, let link = scan.linkTail(i) {
                flush()
                let children = parseInline(Array(src[link.text]), depth: depth + 1, inLink: true)
                if let href = safeHref(string(src[link.url])) {
                    out.append(.link(href: href, children))
                } else {
                    for c in children {
                        if case .text(let v) = c { pushText(&out, v) } else { out.append(c) }
                    }
                }
                i = link.end
                continue
            }
            if (ch == "h" || ch == "H") && !inLink && !isWordChar(at(i - 1)), var e = autolinkEnd(src, i) {
                // Trailing punctuation belongs to the sentence, not the URL.
                while e > i && trailing.contains(src[e - 1]) { e -= 1 }
                let url = string(src[i..<e])
                if let href = safeHref(url) {
                    flush()
                    out.append(.link(href: href, [.text(url)]))
                    i = e
                    continue
                }
            }
            text.append(ch)
            i += 1
        }
        flush()
        return out
    }

    /// The end of a bare URL at i (/https?:\/\/[^\s<>"'`]{1,2040}/i), or nil.
    static func autolinkEnd(_ src: [Unicode.Scalar], _ i: Int) -> Int? {
        func lower(_ k: Int) -> Unicode.Scalar? {
            guard k < src.count else { return nil }
            let c = src[k]
            return c.value >= 65 && c.value <= 90 ? Unicode.Scalar(c.value + 32) : c
        }
        guard lower(i) == "h", lower(i + 1) == "t", lower(i + 2) == "t", lower(i + 3) == "p" else { return nil }
        var k = i + 4
        if lower(k) == "s" { k += 1 }
        guard k + 2 < src.count, src[k] == ":", src[k + 1] == "/", src[k + 2] == "/" else { return nil }
        k += 3
        let start = k
        let stop: Set<Unicode.Scalar> = ["<", ">", "\"", "'", "`"]
        while k < src.count && k - start < 2040 && !isSpace(src[k]) && !stop.contains(src[k]) { k += 1 }
        return k > start ? k : nil
    }

    // MARK: - blocks

    static let fenceOpen = try! NSRegularExpression(pattern: "^\\s*```")
    static let fenceClose = try! NSRegularExpression(pattern: "^\\s*```\\s*$")
    static let quote = try! NSRegularExpression(pattern: "^\\s{0,3}>")
    static let quotePrefix = try! NSRegularExpression(pattern: "^\\s{0,3}> ?")
    static let listItem = try! NSRegularExpression(pattern: "^\\s{0,3}(?:([-*+])|([0-9]{1,9})[.)])\\s+(.*)$")

    static func test(_ re: NSRegularExpression, _ s: String) -> Bool {
        re.firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length)) != nil
    }

    /// Parse the subset into blocks (paragraphs, fenced code, quotes, lists).
    public static func parse(_ src: String) -> [MdBlock] { parse(src, depth: 0) }

    static func parse(_ src: String, depth: Int) -> [MdBlock] {
        let normalized = src.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var blocks: [MdBlock] = []
        var para: [String] = []
        func endPara() {
            var text = para.joined(separator: "\n")
            while text.hasPrefix("\n") { text.removeFirst() }
            while text.hasSuffix("\n") { text.removeLast() }
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                blocks.append(.p(parseInline(Array(text.unicodeScalars), depth: depth, inLink: false)))
            }
            para = []
        }
        // nextFence[k]: the first closing-fence line at or after k (or -1),
        // indexed once so a run of unclosed openers does not rescan the rest.
        var nextFence = [Int](repeating: -1, count: lines.count + 1)
        for k in stride(from: lines.count - 1, through: 0, by: -1) {
            nextFence[k] = test(fenceClose, lines[k]) ? k : nextFence[k + 1]
        }
        var i = 0
        while i < lines.count {
            let line = lines[i]
            if test(fenceOpen, line) {
                let end = nextFence[i + 1]
                if end > i {
                    endPara()
                    blocks.append(.pre(lines[(i + 1)..<end].joined(separator: "\n")))
                    i = end + 1
                    continue
                }
            }
            if test(quote, line) && depth < maxDepth {
                endPara()
                var body: [String] = []
                while i < lines.count && test(quote, lines[i]) {
                    let l = lines[i] as NSString
                    body.append(quotePrefix.stringByReplacingMatches(in: lines[i], range: NSRange(location: 0, length: l.length), withTemplate: ""))
                    i += 1
                }
                blocks.append(.quote(parse(body.joined(separator: "\n"), depth: depth + 1)))
                continue
            }
            if let m = listMatch(line) {
                endPara()
                let ordered = m.ordered
                var items: [[MdInline]] = []
                while i < lines.count, let mi = listMatch(lines[i]), mi.ordered == ordered {
                    items.append(parseInline(Array(mi.body.unicodeScalars), depth: depth, inLink: false))
                    i += 1
                }
                blocks.append(.list(ordered: ordered, items: items))
                continue
            }
            if line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                endPara()
                i += 1
                continue
            }
            para.append(line)
            i += 1
        }
        endPara()
        return blocks
    }

    static func listMatch(_ line: String) -> (ordered: Bool, body: String)? {
        let ns = line as NSString
        guard let m = listItem.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) else { return nil }
        let ordered = m.range(at: 2).location != NSNotFound
        return (ordered, ns.substring(with: m.range(at: 3)))
    }

    // MARK: - output

    /// Plain text of the subset (previews, titles, notifications).
    public static func plainText(_ src: String) -> String {
        func walk(_ ns: [MdInline]) -> String {
            ns.map { n in
                switch n {
                case .text(let v), .code(let v): v
                case .br: "\n"
                case .strong(let c), .em(let c), .del(let c), .link(_, let c): walk(c)
                }
            }.joined()
        }
        func block(_ b: MdBlock) -> String {
            switch b {
            case .pre(let v): v
            case .p(let c): walk(c)
            case .quote(let bs): bs.map(block).joined(separator: "\n\n")
            case .list(_, let items): items.map(walk).joined(separator: "\n")
            }
        }
        return parse(src).map(block).joined(separator: "\n\n")
    }

    /// Inline nodes as attributed text: strong/em/strike/code as inline
    /// presentation intents, links as `.link`.
    public static func attributed(_ nodes: [MdInline], intent: InlinePresentationIntent = []) -> AttributedString {
        var out = AttributedString()
        for n in nodes {
            switch n {
            case .text(let v):
                var a = AttributedString(v)
                if !intent.isEmpty { a.inlinePresentationIntent = intent }
                out += a
            case .code(let v):
                var a = AttributedString(v)
                a.inlinePresentationIntent = intent.union(.code)
                out += a
            case .br:
                out += AttributedString("\n")
            case .strong(let c): out += attributed(c, intent: intent.union(.stronglyEmphasized))
            case .em(let c): out += attributed(c, intent: intent.union(.emphasized))
            case .del(let c): out += attributed(c, intent: intent.union(.strikethrough))
            case .link(let href, let c):
                var a = attributed(c, intent: intent)
                a.link = URL(string: href)
                out += a
            }
        }
        return out
    }

    /// The whole subset as attributed text: paragraphs separated by a blank
    /// line, code blocks in code style, quotes behind a bar, list items
    /// behind a bullet or their number.
    public static func attributed(_ src: String) -> AttributedString {
        attributed(blocks: parse(src))
    }

    public static func attributed(blocks: [MdBlock], quoteDepth: Int = 0) -> AttributedString {
        var out = AttributedString()
        for (k, b) in blocks.enumerated() {
            if k > 0 { out += AttributedString("\n\n") }
            switch b {
            case .p(let c):
                out += attributed(c)
            case .pre(let v):
                var a = AttributedString(v)
                a.inlinePresentationIntent = .code
                out += a
            case .quote(let inner):
                // A bar before every line of the quote.
                out += barred(attributed(blocks: inner, quoteDepth: quoteDepth + 1))
            case .list(let ordered, let items):
                for (j, item) in items.enumerated() {
                    if j > 0 { out += AttributedString("\n") }
                    out += AttributedString(ordered ? "\(j + 1). " : "• ")
                    out += attributed(item)
                }
            }
        }
        return out
    }

    /// `body` with "▎ " at the start of each of its lines.
    static func barred(_ body: AttributedString) -> AttributedString {
        var out = AttributedString("▎ ")
        var start = body.startIndex
        while let nl = body[start..<body.endIndex].characters.firstIndex(of: "\n") {
            out += AttributedString(body[start..<nl])
            out += AttributedString("\n▎ ")
            start = body.index(afterCharacter: nl)
        }
        out += AttributedString(body[start..<body.endIndex])
        return out
    }
}

/// Per-source indexes for the delimiter searches (web markdown.tsx Scan).
final class Scan {
    let src: [Unicode.Scalar]
    /// Smallest `from` at which findClose(delim) already failed, per delimiter.
    private var failed: [String: Int] = [:]
    /// The last run of one character seen by runEnd: [runStart, runStop).
    private var runStart = -1
    private var runStop = -1
    private var brackets: [Int32]?
    private var dest: (special: [Int32], nonWs: [Int32], nl: [Int32])?

    init(_ src: [Unicode.Scalar]) { self.src = src }

    func indexOf(_ c: Unicode.Scalar, from: Int) -> Int {
        var k = from
        while k < src.count {
            if src[k] == c { return k }
            k += 1
        }
        return -1
    }

    func indexOf(_ needle: [Unicode.Scalar], from: Int) -> Int {
        guard let first = needle.first else { return from }
        var k = from
        while k + needle.count <= src.count {
            if src[k] == first && (needle.count == 1 || src[k + 1] == needle[1]) { return k }
            k += 1
        }
        return -1
    }

    /// First index at or after j whose character differs from src[j].
    private func runEnd(_ j: Int) -> Int {
        if j >= runStart && j < runStop && src[j] == src[runStart] { return runStop }
        var e = j
        while e < src.count && src[e] == src[j] { e += 1 }
        runStart = j
        runStop = e
        return e
    }

    /// Find a closing delimiter for an emphasis run starting at `from`.
    func findClose(_ delim: [Unicode.Scalar], from: Int) -> Int {
        let key = String(String.UnicodeScalarView(delim))
        // A search that failed from f fails from any later start too.
        let f = failed[key]
        if let f, from >= f { return -1 }
        var i = from
        while i < src.count {
            let j = indexOf(delim, from: i)
            if j < 0 { break }
            if j > 0 && src[j - 1] == "\\" {
                i = j + 1
                continue
            }
            let before: Unicode.Scalar? = j > 0 ? src[j - 1] : nil
            // In a longer run ("***" closing "**"), the closer is the run's tail.
            let k = runEnd(j) - delim.count
            let after: Unicode.Scalar? = k + delim.count < src.count ? src[k + delim.count] : nil
            // A closer is not preceded by whitespace, and a single-character or
            // underscore closer must not sit inside a word (snake_case stays literal).
            if j > from, let before, !Markdown.isSpace(before),
                !((delim.count == 1 || delim[0] == "_") && Markdown.isWordChar(after))
            {
                return k
            }
            i = j + 1
        }
        failed[key] = f.map { min($0, from) } ?? from
        return -1
    }

    /// The index of the "]" matching the "[" at i, or -1.
    private func matchBracket(_ i: Int) -> Int {
        if brackets == nil {
            var m = [Int32](repeating: -1, count: src.count)
            var open: [Int] = []
            var j = 0
            while j < src.count {
                let ch = src[j]
                if ch == "\\" {
                    j += 1
                } else if ch == "[" {
                    open.append(j)
                } else if ch == "]" {
                    if let o = open.popLast() { m[o] = Int32(j) }
                } else if ch == "\n" && j + 1 < src.count && src[j + 1] == "\n" {
                    open.removeAll()
                }
                j += 1
            }
            brackets = m
        }
        return i < brackets!.count ? Int(brackets![i]) : -1
    }

    private func destTables() -> (special: [Int32], nonWs: [Int32], nl: [Int32]) {
        if let dest { return dest }
        let n = src.count
        var special = [Int32](repeating: Int32(n), count: n + 1)
        var nonWs = special
        var nl = special
        var j = n - 1
        while j >= 0 {
            let ch = src[j]
            let ws = Markdown.isSpace(ch)
            special[j] = ws || ch == ")" ? Int32(j) : special[j + 1]
            nonWs[j] = ws ? nonWs[j + 1] : Int32(j)
            nl[j] = ch == "\n" ? Int32(j) : nl[j + 1]
            j -= 1
        }
        dest = (special, nonWs, nl)
        return dest!
    }

    /// `[text](url)` starting at i: the text and url ranges and where it ends.
    func linkTail(_ i: Int) -> (text: Range<Int>, url: Range<Int>, end: Int)? {
        let j = matchBracket(i)
        guard j >= 0, j + 1 < src.count, src[j + 1] == "(" else { return nil }
        // The destination runs to the first ")"; it may have whitespace
        // around it but not inside it, and no line break anywhere.
        let t = destTables()
        let s = j + 2
        let a = Int(t.nonWs[min(s, src.count)])
        if a >= src.count { return nil }
        var close: Int
        if src[a] == ")" {
            close = a
        } else {
            let b = Int(t.special[a])
            if b >= src.count { return nil }
            if src[b] == ")" {
                close = b
            } else {
                let c = Int(t.nonWs[b])
                if c >= src.count || src[c] != ")" { return nil }
                close = c
            }
        }
        if Int(t.nl[min(s, src.count)]) < close { return nil }
        return ((i + 1)..<j, s..<close, close + 1)
    }
}
