// A port of macos/Tests/NeoKitTests/MarkdownTests.swift.

using System.Diagnostics;
using Neo.Core;

namespace Neo.Core.Tests;

public class SafeHrefTests
{
    [Theory]
    [InlineData("https://example.com/a?b=c#d", "https://example.com/a?b=c#d")]
    [InlineData("http://example.com", "http://example.com/")]
    [InlineData("mailto:a@example.com", "mailto:a@example.com")]
    [InlineData("HTTPS://EXAMPLE.COM", "https://example.com/")]
    public void Allows(string input, string output) => Assert.Equal(output, Markdown.SafeHref(input));

    [Theory]
    [InlineData("javascript:alert(1)")]
    [InlineData("JaVaScRiPt:alert(1)")]
    [InlineData(" javascript:alert(1)")]
    [InlineData("java\tscript:alert(1)")]
    [InlineData("java\nscript:alert(1)")]
    [InlineData("\0javascript:alert(1)")]
    [InlineData("vbscript:msgbox(1)")]
    [InlineData("data:text/html,<script>alert(1)</script>")]
    [InlineData("data:image/svg+xml;base64,PHN2Zz4=")]
    [InlineData("file:///etc/passwd")]
    [InlineData("//evil.example/x")]
    [InlineData("/relative/path")]
    [InlineData("#anchor")]
    [InlineData("blob:https://example.com/uuid")]
    [InlineData("https://exa mple.com")]
    [InlineData("")]
    [InlineData("https://")]
    [InlineData("http:example.com")]
    public void Rejects(string input) => Assert.Null(Markdown.SafeHref(input));
}

public class MarkdownTests
{
    /// <summary>A compact rendering of the tree, for readable expectations.</summary>
    private static string Show(IEnumerable<MdInline> nodes) => string.Concat(nodes.Select(n => n switch
    {
        MdInline.Text t => t.Value,
        MdInline.Code c => $"`{c.Value}`",
        MdInline.Br => "<br>",
        MdInline.Strong s => $"<b>{Show(s.Children)}</b>",
        MdInline.Em e => $"<i>{Show(e.Children)}</i>",
        MdInline.Del d => $"<s>{Show(d.Children)}</s>",
        MdInline.Link l => $"<a {l.Href}>{Show(l.Children)}</a>",
        _ => "?",
    }));

    private static string Show(IEnumerable<MdBlock> blocks) => string.Concat(blocks.Select(b => b switch
    {
        MdBlock.P p => $"<p>{Show(p.Children)}</p>",
        MdBlock.Pre p => $"<pre>{p.Value}</pre>",
        MdBlock.Quote q => $"<q>{Show(q.Blocks)}</q>",
        MdBlock.List l => (l.Ordered ? "<ol>" : "<ul>") + string.Concat(l.Items.Select(i => $"<li>{Show(i)}</li>")) + (l.Ordered ? "</ol>" : "</ul>"),
        _ => "?",
    }));

    private static string Md(string s) => Show(Markdown.Parse(s));

    [Fact]
    public void BoldItalicStrikeCode() =>
        Assert.Equal("<p><b>b</b> <i>i</i> <i>j</i> <s>s</s> `c`</p>", Md("**b** *i* _j_ ~~s~~ `c`"));

    [Fact]
    public void NestsEmphasis()
    {
        Assert.Contains("<b>bold <i>and italic</i></b>", Md("**bold *and italic***"));
        Assert.Contains("<i>a <b>b</b></i>", Md("*a **b***"));
    }

    [Fact]
    public void KeepsSnakeCaseAndLoneStarsLiteral() =>
        Assert.Equal("<p>snake_case_name and 2 * 3 * 4</p>", Md("snake_case_name and 2 * 3 * 4"));

    [Fact]
    public void BackslashEscapes() => Assert.Equal("<p>*not italic*</p>", Md("\\*not italic\\*"));

    [Fact]
    public void AutolinksWithoutTrailingPunctuation() =>
        Assert.Equal("<p>go to <a https://example.com/x>https://example.com/x</a>.</p>", Md("go to https://example.com/x."));

    [Fact]
    public void LinksAndRefusedLinks()
    {
        Assert.Equal("<p>see <a https://example.com/docs>docs</a></p>", Md("see [docs](https://example.com/docs)"));
        foreach (var src in new[] { "[click](javascript:alert(1))", "[click](JAVASCRIPT:alert(1))", "[click](data:text/html,hi)", "[click](vbscript:x)" })
        {
            // The destination ends at the first ")": the rest stays text, as on the web.
            Assert.StartsWith("<p>click", Md(src));
            Assert.DoesNotContain("<a", Md(src));
        }
        // No line break inside a destination (the bare URL still autolinks).
        Assert.Equal("<p>[a](<a https://x.example/>https://x.example</a><br>b)</p>", Md("[a](https://x.example\nb)"));
        Assert.Equal("<p><a https://x.example/>a</a></p>", Md("[a]( https://x.example )"));
    }

    [Fact]
    public void MarkupStaysText()
    {
        Assert.Equal("<p><script>alert(1)</script></p>", Md("<script>alert(1)</script>"));
        Assert.Equal("<p>a < b && c > d</p>", Md("a < b && c > d"));
    }

    [Fact]
    public void LineBreaksAndParagraphs()
    {
        Assert.Equal("<p>a<br>b</p><p>c</p>", Md("a\nb\n\nc"));
        Assert.Equal("<p>a<br>b</p>", Md("a\r\nb"));
    }

    [Fact]
    public void FencedCodeIsVerbatim() =>
        Assert.Equal([new MdBlock.Pre("**x**")], Markdown.Parse("```\n**x**\n```"));

    [Fact]
    public void DoesNotNestLinks()
    {
        var s = Show(Markdown.ParseInline("[a [b](https://b.example)](https://a.example)"));
        Assert.True(s.Split("<a ").Length - 1 <= 1);
    }

    [Fact]
    public void QuotesAndLists()
    {
        var output = Markdown.Parse("hello\nworld\n\n```\n**raw**\n```\n> quoted\n- one\n- two\n1. first");
        Assert.Equal(5, output.Count);
        Assert.Equal(new MdBlock.List(false, [[new MdInline.Text("one")], [new MdInline.Text("two")]]), output[3]);
        Assert.True(Assert.IsType<MdBlock.List>(output[4]).Ordered);
        Assert.Equal("<q><p><b>q</b></p></q><ul><li>a</li><li>b</li></ul>", Md("> **q**\n- a\n- b"));
    }

    [Fact]
    public void BoundsQuoteNesting() => Markdown.Parse(new string('>', 50) + " x");

    [Fact]
    public void PlainText()
    {
        Assert.Equal("Hi there\n\nc", Markdown.PlainText("**Hi** [there](https://x.example)\n\n`c`"));
        Assert.Equal("Welcome to the server\n\na", Markdown.PlainText("> **Welcome** to [the](https://x.y) _server_\n- a"));
    }

    // Swift's attributedOutput, on the run model.
    [Fact]
    public void RenderedOutput()
    {
        var a = Markdown.Rendered("**b** [l](https://x.example/) `c`");
        Assert.Equal("b l c", Markdown.Text(a));
        Assert.Contains(a, r => r.Text == "b" && r.Style == MdStyle.Strong);
        Assert.Contains(a, r => r.Text == "l" && r.Link == "https://x.example/");
        Assert.Contains(a, r => r.Text == "c" && r.Style == MdStyle.Code);
        var q = Markdown.Rendered("> a\n> b\n\n- x\n1. y");
        Assert.Equal("▎ a\n▎ b\n\n• x\n\n1. y", Markdown.Text(q));
    }

    [Fact]
    public void SurvivesPathologicalInputQuickly()
    {
        var sw = Stopwatch.StartNew();
        Markdown.Parse(new string('*', 5000) + new string('_', 5000) + new string('[', 2000) + new string('`', 1000));
        Markdown.Parse(string.Concat(Enumerable.Repeat("**a ", 2000)));
        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(5));
    }

    /// <summary>
    /// Linear, never quadratic: 32 KB of each hostile unit (the web checks
    /// 128 KB in under 1 s; the size and budget are the Mac's).
    /// </summary>
    [Theory]
    [InlineData("**a ")]
    [InlineData("__a ")]
    [InlineData("*a ")]
    [InlineData("*")]
    [InlineData("_")]
    [InlineData("[")]
    [InlineData("[a](")]
    [InlineData("[a]( x ")]
    [InlineData("[a](x")]
    [InlineData("```x\n")]
    [InlineData("**_~~*a ")]
    [InlineData("h ")]
    [InlineData("http://)))))))))))))))))))))))))))))))))))))))))))))))))))))))))))) ")]
    [InlineData("`a``")]
    [InlineData("\\*\\[ ")]
    public void ParsesHostileInputLinearly(string unit)
    {
        const int size = 32 * 1024;
        var src = string.Concat(Enumerable.Repeat(unit, size / unit.Length + 1))[..size];
        var sw = Stopwatch.StartNew();
        Markdown.Parse(src);
        Markdown.ParseInline(src);
        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(4), $"{unit} took {sw.Elapsed}");
    }
}
