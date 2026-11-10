import Foundation
import Testing

@testable import NeoKit

@Suite("Markdown: safeHref")
struct SafeHrefTests {
    @Test(arguments: [
        ("https://example.com/a?b=c#d", "https://example.com/a?b=c#d"),
        ("http://example.com", "http://example.com/"),
        ("mailto:a@example.com", "mailto:a@example.com"),
        ("HTTPS://EXAMPLE.COM", "https://example.com/"),
    ])
    func allows(_ input: String, _ out: String) {
        #expect(Markdown.safeHref(input) == out)
    }

    @Test(arguments: [
        "javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)",
        "java\nscript:alert(1)", "\u{0}javascript:alert(1)", "vbscript:msgbox(1)",
        "data:text/html,<script>alert(1)</script>", "data:image/svg+xml;base64,PHN2Zz4=", "file:///etc/passwd",
        "//evil.example/x", "/relative/path", "#anchor", "blob:https://example.com/uuid", "https://exa mple.com", "",
        "https://", "http:example.com",
    ])
    func rejects(_ input: String) {
        #expect(Markdown.safeHref(input) == nil)
    }
}

/// A compact rendering of the tree, for readable expectations.
private func show(_ nodes: [MdInline]) -> String {
    nodes.map { n in
        switch n {
        case .text(let v): v
        case .code(let v): "`\(v)`"
        case .br: "<br>"
        case .strong(let c): "<b>\(show(c))</b>"
        case .em(let c): "<i>\(show(c))</i>"
        case .del(let c): "<s>\(show(c))</s>"
        case .link(let href, let c): "<a \(href)>\(show(c))</a>"
        }
    }.joined()
}

private func show(_ blocks: [MdBlock]) -> String {
    blocks.map { b in
        switch b {
        case .p(let c): "<p>\(show(c))</p>"
        case .pre(let v): "<pre>\(v)</pre>"
        case .quote(let c): "<q>\(show(c))</q>"
        case .list(let ordered, let items): (ordered ? "<ol>" : "<ul>") + items.map { "<li>\(show($0))</li>" }.joined() + (ordered ? "</ol>" : "</ul>")
        }
    }.joined()
}

private func md(_ s: String) -> String { show(Markdown.parse(s)) }

@Suite("Markdown subset")
struct MarkdownTests {
    @Test func boldItalicStrikeCode() {
        #expect(md("**b** *i* _j_ ~~s~~ `c`") == "<p><b>b</b> <i>i</i> <i>j</i> <s>s</s> `c`</p>")
    }

    @Test func nestsEmphasis() {
        #expect(md("**bold *and italic***").contains("<b>bold <i>and italic</i></b>"))
        #expect(md("*a **b***").contains("<i>a <b>b</b></i>"))
    }

    @Test func keepsSnakeCaseAndLoneStarsLiteral() {
        #expect(md("snake_case_name and 2 * 3 * 4") == "<p>snake_case_name and 2 * 3 * 4</p>")
    }

    @Test func backslashEscapes() {
        #expect(md("\\*not italic\\*") == "<p>*not italic*</p>")
    }

    @Test func autolinksWithoutTrailingPunctuation() {
        #expect(md("go to https://example.com/x.") == "<p>go to <a https://example.com/x>https://example.com/x</a>.</p>")
    }

    @Test func linksAndRefusedLinks() {
        #expect(md("see [docs](https://example.com/docs)") == "<p>see <a https://example.com/docs>docs</a></p>")
        for src in ["[click](javascript:alert(1))", "[click](JAVASCRIPT:alert(1))", "[click](data:text/html,hi)", "[click](vbscript:x)"] {
            // The destination ends at the first ")": the rest stays text, as on the web.
            #expect(md(src).hasPrefix("<p>click") && !md(src).contains("<a"))
        }
        // No line break inside a destination (the bare URL still autolinks).
        #expect(md("[a](https://x.example\nb)") == "<p>[a](<a https://x.example/>https://x.example</a><br>b)</p>")
        #expect(md("[a]( https://x.example )") == "<p><a https://x.example/>a</a></p>")
    }

    @Test func markupStaysText() {
        #expect(md("<script>alert(1)</script>") == "<p><script>alert(1)</script></p>")
        #expect(md("a < b && c > d") == "<p>a < b && c > d</p>")
    }

    @Test func lineBreaksAndParagraphs() {
        #expect(md("a\nb\n\nc") == "<p>a<br>b</p><p>c</p>")
        #expect(md("a\r\nb") == "<p>a<br>b</p>")
    }

    @Test func fencedCodeIsVerbatim() {
        #expect(Markdown.parse("```\n**x**\n```") == [.pre("**x**")])
    }

    @Test func doesNotNestLinks() {
        let s = show(Markdown.parseInline("[a [b](https://b.example)](https://a.example)"))
        #expect(s.components(separatedBy: "<a ").count - 1 <= 1)
    }

    @Test func quotesAndLists() {
        let out = Markdown.parse("hello\nworld\n\n```\n**raw**\n```\n> quoted\n- one\n- two\n1. first")
        #expect(out.count == 5)
        #expect(out[3] == .list(ordered: false, items: [[.text("one")], [.text("two")]]))
        if case .list(let ordered, _) = out[4] { #expect(ordered) } else { Issue.record("not a list") }
        #expect(md("> **q**\n- a\n- b") == "<q><p><b>q</b></p></q><ul><li>a</li><li>b</li></ul>")
    }

    @Test func boundsQuoteNesting() {
        _ = Markdown.parse(String(repeating: ">", count: 50) + " x")
    }

    @Test func plainText() {
        #expect(Markdown.plainText("**Hi** [there](https://x.example)\n\n`c`") == "Hi there\n\nc")
        #expect(Markdown.plainText("> **Welcome** to [the](https://x.y) _server_\n- a") == "Welcome to the server\n\na")
    }

    @Test func attributedOutput() {
        let a = Markdown.attributed("**b** [l](https://x.example/) `c`")
        #expect(String(a.characters) == "b l c")
        let runs = a.runs.map { (String(a[$0.range].characters), $0.inlinePresentationIntent, $0.link) }
        #expect(runs.contains { $0.0 == "b" && $0.1 == .stronglyEmphasized })
        #expect(runs.contains { $0.0 == "l" && $0.2 == URL(string: "https://x.example/") })
        #expect(runs.contains { $0.0 == "c" && $0.1 == .code })
        let q = Markdown.attributed("> a\n> b\n\n- x\n1. y")
        #expect(String(q.characters) == "▎ a\n▎ b\n\n• x\n\n1. y")
    }

    @Test func survivesPathologicalInputQuickly() {
        let clock = ContinuousClock()
        let t = clock.measure {
            _ = Markdown.parse(String(repeating: "*", count: 5000) + String(repeating: "_", count: 5000) + String(repeating: "[", count: 2000) + String(repeating: "`", count: 1000))
            _ = Markdown.parse(String(repeating: "**a ", count: 2000))
        }
        #expect(t < .seconds(5))
    }

    /// Linear, never quadratic: 32 KB of each hostile unit (the web checks
    /// 128 KB in under 1 s; a debug Swift build is slower, so the size and
    /// budget are scaled, still far from what quadratic would take).
    @Test(arguments: [
        "**a ", "__a ", "*a ", "*", "_", "[", "[a](", "[a]( x ", "[a](x", "```x\n", "**_~~*a ", "h ",
        "http://" + String(repeating: ")", count: 60) + " ", "`a``", "\\*\\[ ",
    ])
    func parsesHostileInputLinearly(_ unit: String) {
        let size = 32 * 1024
        let src = String(String(repeating: unit, count: size / unit.count + 1).prefix(size))
        let clock = ContinuousClock()
        let t = clock.measure {
            _ = Markdown.parse(src)
            _ = Markdown.parseInline(src)
        }
        #expect(t < .seconds(4), "\(unit.debugDescription) took \(t)")
    }
}
