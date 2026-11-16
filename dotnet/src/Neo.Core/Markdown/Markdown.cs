// The app's one sanitised Markdown subset: chat, comments, channel
// descriptions and the welcome text all render through it. A port of
// macos/Sources/NeoKit/Markdown/Markdown.swift (web
// src/components/dialogs/markdown.tsx). Instead of AttributedString it
// produces a platform-neutral run model (MdRun: text, style flags, link),
// which the WinUI layer maps to RichTextBlock runs and hyperlinks.
//
// Supported: **bold** / __bold__, *italic* / _italic_, ~~strike~~, `code`,
// ``` fenced code ```, [text](url), bare http(s) URLs, \-escapes, line
// breaks, blank-line paragraphs, > quotes and - / 1. lists. Everything else
// is literal text.
//
// Safety: the source is parsed into a small tree and rendered as runs, so
// nothing in it is ever interpreted as markup. Link targets must parse as
// absolute http:, https: or mailto: URLs; anything else renders as plain text.
//
// The parser works on Unicode scalars (Runes) and stays linear in the input,
// as the web's does: a hostile message of the maximum length must not stall
// the app.

using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace Neo.Core;

public abstract record MdInline
{
    private MdInline() { }

    public sealed record Text(string Value) : MdInline;
    public sealed record Code(string Value) : MdInline;
    public sealed record Br : MdInline;
    public sealed record Strong(ValueList<MdInline> Children) : MdInline;
    public sealed record Em(ValueList<MdInline> Children) : MdInline;
    public sealed record Del(ValueList<MdInline> Children) : MdInline;
    public sealed record Link(string Href, ValueList<MdInline> Children) : MdInline;
}

public abstract record MdBlock
{
    private MdBlock() { }

    public sealed record P(ValueList<MdInline> Children) : MdBlock;
    public sealed record Pre(string Value) : MdBlock;
    public sealed record Quote(ValueList<MdBlock> Blocks) : MdBlock;
    public sealed record List(bool Ordered, ValueList<ValueList<MdInline>> Items) : MdBlock;
}

/// <summary>Inline presentation of a run (Swift's InlinePresentationIntent subset).</summary>
[Flags]
public enum MdStyle
{
    None = 0,
    Strong = 1,
    Emphasis = 2,
    Strikethrough = 4,
    Code = 8,
}

/// <summary>One run of rendered text: what a RichTextBlock Run (in a Hyperlink when Link is set) shows.</summary>
public sealed record MdRun(string Text, MdStyle Style = MdStyle.None, string? Link = null);

public static partial class Markdown
{
    internal const int MaxDepth = 8;
    private static readonly HashSet<int> Escapable = [.. "\\`*_~[]()#+-.!>".Select(c => (int)c)];
    private static readonly HashSet<int> Trailing = [.. ".,;:!?)]}*_~".Select(c => (int)c)];

    /// <summary>The URL to link to, or null when it is not an absolute http(s)/mailto URL.</summary>
    public static string? SafeHref(string raw)
    {
        var s = raw.Trim();
        // Control characters and whitespace inside a URL are never legitimate
        // here, and some parsers silently strip them ("java\tscript:").
        if (s.Length == 0 || s.EnumerateRunes().Any(r => r.Value <= 0x20 || (r.Value >= 0x7f && r.Value <= 0x9f))) return null;
        var colon = s.IndexOf(':');
        if (colon < 0) return null;
        var scheme = s[..colon].ToLowerInvariant();
        var rest = s[(colon + 1)..];
        switch (scheme)
        {
            case "mailto":
                if (rest.Length == 0 || !Uri.TryCreate("mailto:" + rest, UriKind.Absolute, out _)) return null;
                return "mailto:" + rest;
            case "http":
            case "https":
            {
                if (!rest.StartsWith("//", StringComparison.Ordinal)) return null;
                var afterSlashes = rest[2..];
                var end = afterSlashes.IndexOfAny(['/', '?', '#']);
                var authority = end < 0 ? afterSlashes : afterSlashes[..end];
                var tail = end < 0 ? "" : afterSlashes[end..];
                var at = authority.LastIndexOf('@');
                var userInfo = at < 0 ? "" : authority[..(at + 1)];
                var hostPort = at < 0 ? authority : authority[(at + 1)..];
                string host, port;
                if (hostPort.StartsWith('['))
                {
                    var close = hostPort.IndexOf(']');
                    if (close < 0) return null;
                    host = hostPort[..(close + 1)];
                    port = hostPort[(close + 1)..];
                }
                else
                {
                    var pc = hostPort.IndexOf(':');
                    host = pc < 0 ? hostPort : hostPort[..pc];
                    port = pc < 0 ? "" : hostPort[pc..];
                }
                if (host.Length == 0 || (port.Length > 0 && !port.StartsWith(':'))) return null;
                if (port.Length > 1 && !port[1..].All(char.IsAsciiDigit)) return null;
                if (!Uri.TryCreate(s, UriKind.Absolute, out var uri) || string.IsNullOrEmpty(uri.Host)) return null;
                var path = tail.Length == 0 || tail[0] != '/' ? "/" + tail : tail;
                return scheme + "://" + userInfo + host.ToLowerInvariant() + port + path;
            }
            default:
                return null;
        }
    }

    internal static bool IsWordChar(int? ch)
    {
        if (ch is not { } c || !Rune.IsValid(c)) return false;
        return Rune.GetUnicodeCategory(new Rune(c)) switch
        {
            UnicodeCategory.UppercaseLetter or UnicodeCategory.LowercaseLetter or UnicodeCategory.TitlecaseLetter
                or UnicodeCategory.ModifierLetter or UnicodeCategory.OtherLetter or UnicodeCategory.LetterNumber
                or UnicodeCategory.DecimalDigitNumber or UnicodeCategory.OtherNumber or UnicodeCategory.SpacingCombiningMark => true,
            _ => false,
        };
    }

    internal static bool IsSpace(int? ch) => ch is { } c && Rune.IsValid(c) && Rune.IsWhiteSpace(new Rune(c));

    private static void PushText(List<MdInline> output, string v)
    {
        if (v.Length == 0) return;
        if (output.Count > 0 && output[^1] is MdInline.Text prev) output[^1] = new MdInline.Text(prev.Value + v);
        else output.Add(new MdInline.Text(v));
    }

    internal static int[] Scalars(string s)
    {
        var list = new List<int>(s.Length);
        foreach (var r in s.EnumerateRunes()) list.Add(r.Value);
        return [.. list];
    }

    internal static string Str(ReadOnlySpan<int> s)
    {
        var sb = new StringBuilder(s.Length);
        foreach (var c in s) sb.Append(char.ConvertFromUtf32(c));
        return sb.ToString();
    }

    /// <summary>Parse inline Markdown (no blocks).</summary>
    public static ValueList<MdInline> ParseInline(string text) => ParseInline(Scalars(text), 0, false);

    internal static ValueList<MdInline> ParseInline(int[] src, int depth, bool inLink)
    {
        var output = new List<MdInline>();
        if (depth > MaxDepth)
        {
            PushText(output, Str(src));
            return output.ToValueList();
        }
        var scan = new Scan(src);
        var i = 0;
        var text = new StringBuilder();
        void Flush()
        {
            PushText(output, text.ToString());
            text.Clear();
        }
        int? At(int k) => k >= 0 && k < src.Length ? src[k] : null;
        const int star = '*', under = '_', tilde = '~';
        while (i < src.Length)
        {
            var ch = src[i];
            var next = At(i + 1);
            if (ch == '\\' && next is { } esc && Escapable.Contains(esc))
            {
                text.Append(char.ConvertFromUtf32(esc));
                i += 2;
                continue;
            }
            if (ch == '\n')
            {
                Flush();
                output.Add(new MdInline.Br());
                i += 1;
                continue;
            }
            if (ch == '`')
            {
                var j = scan.IndexOf('`', i + 1);
                if (j > i + 1)
                {
                    Flush();
                    output.Add(new MdInline.Code(Str(src.AsSpan((i + 1)..j))));
                    i = j + 1;
                    continue;
                }
            }
            if ((ch == star || ch == under || ch == tilde) && next == ch)
            {
                var leftOk = ch != under || !IsWordChar(At(i - 1));
                if (leftOk && At(i + 2) is { } inner0 && !IsSpace(inner0))
                {
                    var j = scan.FindClose([ch, ch], i + 2);
                    if (j > i + 2)
                    {
                        Flush();
                        var inner = ParseInline(src[(i + 2)..j], depth + 1, inLink);
                        output.Add(ch == tilde ? new MdInline.Del(inner) : new MdInline.Strong(inner));
                        i = j + 2;
                        continue;
                    }
                }
            }
            if ((ch == star || ch == under) && next != ch)
            {
                var leftOk = ch != under || !IsWordChar(At(i - 1));
                if (leftOk && next is { } n && !IsSpace(n))
                {
                    var j = scan.FindClose([ch], i + 1);
                    if (j > i + 1 && At(j + 1) != ch)
                    {
                        Flush();
                        output.Add(new MdInline.Em(ParseInline(src[(i + 1)..j], depth + 1, inLink)));
                        i = j + 1;
                        continue;
                    }
                }
            }
            if (ch == '[' && !inLink && scan.LinkTail(i) is { } link)
            {
                Flush();
                var children = ParseInline(src[link.TextStart..link.TextEnd], depth + 1, true);
                if (SafeHref(Str(src.AsSpan(link.UrlStart..link.UrlEnd))) is { } href)
                {
                    output.Add(new MdInline.Link(href, children));
                }
                else
                {
                    foreach (var c in children)
                    {
                        if (c is MdInline.Text t) PushText(output, t.Value);
                        else output.Add(c);
                    }
                }
                i = link.End;
                continue;
            }
            if ((ch == 'h' || ch == 'H') && !inLink && !IsWordChar(At(i - 1)) && AutolinkEnd(src, i) is { } e0)
            {
                // Trailing punctuation belongs to the sentence, not the URL.
                var e = e0;
                while (e > i && Trailing.Contains(src[e - 1])) e -= 1;
                var url = Str(src.AsSpan(i..e));
                if (SafeHref(url) is { } href)
                {
                    Flush();
                    output.Add(new MdInline.Link(href, [new MdInline.Text(url)]));
                    i = e;
                    continue;
                }
            }
            text.Append(char.ConvertFromUtf32(ch));
            i += 1;
        }
        Flush();
        return output.ToValueList();
    }

    /// <summary>The end of a bare URL at i (/https?:\/\/[^\s&lt;&gt;"'`]{1,2040}/i), or null.</summary>
    internal static int? AutolinkEnd(int[] src, int i)
    {
        int? Lower(int k)
        {
            if (k >= src.Length) return null;
            var c = src[k];
            return c >= 65 && c <= 90 ? c + 32 : c;
        }
        if (Lower(i) != 'h' || Lower(i + 1) != 't' || Lower(i + 2) != 't' || Lower(i + 3) != 'p') return null;
        var k = i + 4;
        if (Lower(k) == 's') k += 1;
        if (!(k + 2 < src.Length && src[k] == ':' && src[k + 1] == '/' && src[k + 2] == '/')) return null;
        k += 3;
        var start = k;
        while (k < src.Length && k - start < 2040 && !IsSpace(src[k]) && src[k] is not ('<' or '>' or '"' or '\'' or '`')) k += 1;
        return k > start ? k : null;
    }

    // blocks

    [GeneratedRegex(@"^\s*```")]
    private static partial Regex FenceOpenRe();

    [GeneratedRegex(@"^\s*```\s*$")]
    private static partial Regex FenceCloseRe();

    [GeneratedRegex(@"^\s{0,3}>")]
    private static partial Regex QuoteRe();

    [GeneratedRegex(@"^\s{0,3}> ?")]
    private static partial Regex QuotePrefixRe();

    [GeneratedRegex(@"^\s{0,3}(?:([-*+])|([0-9]{1,9})[.)])\s+(.*)$")]
    private static partial Regex ListItemRe();

    /// <summary>Parse the subset into blocks (paragraphs, fenced code, quotes, lists).</summary>
    public static ValueList<MdBlock> Parse(string src) => Parse(src, 0);

    private static ValueList<MdBlock> Parse(string src, int depth)
    {
        var normalized = src.Replace("\r\n", "\n").Replace("\r", "\n");
        var lines = normalized.Split('\n');
        var blocks = new List<MdBlock>();
        var para = new List<string>();
        void EndPara()
        {
            var text = string.Join("\n", para).Trim('\n');
            if (text.Trim().Length > 0) blocks.Add(new MdBlock.P(ParseInline(Scalars(text), depth, false)));
            para.Clear();
        }
        // nextFence[k]: the first closing-fence line at or after k (or -1),
        // indexed once so a run of unclosed openers does not rescan the rest.
        var nextFence = new int[lines.Length + 1];
        nextFence[lines.Length] = -1;
        for (var k = lines.Length - 1; k >= 0; k--) nextFence[k] = FenceCloseRe().IsMatch(lines[k]) ? k : nextFence[k + 1];
        var i = 0;
        while (i < lines.Length)
        {
            var line = lines[i];
            if (FenceOpenRe().IsMatch(line))
            {
                var end = nextFence[i + 1];
                if (end > i)
                {
                    EndPara();
                    blocks.Add(new MdBlock.Pre(string.Join("\n", lines[(i + 1)..end])));
                    i = end + 1;
                    continue;
                }
            }
            if (QuoteRe().IsMatch(line) && depth < MaxDepth)
            {
                EndPara();
                var body = new List<string>();
                while (i < lines.Length && QuoteRe().IsMatch(lines[i]))
                {
                    body.Add(QuotePrefixRe().Replace(lines[i], "", 1));
                    i += 1;
                }
                blocks.Add(new MdBlock.Quote(Parse(string.Join("\n", body), depth + 1)));
                continue;
            }
            if (ListMatch(line) is { } m)
            {
                EndPara();
                var ordered = m.Ordered;
                var items = new List<ValueList<MdInline>>();
                while (i < lines.Length && ListMatch(lines[i]) is { } mi && mi.Ordered == ordered)
                {
                    items.Add(ParseInline(Scalars(mi.Body), depth, false));
                    i += 1;
                }
                blocks.Add(new MdBlock.List(ordered, items.ToValueList()));
                continue;
            }
            if (line.Trim().Length == 0)
            {
                EndPara();
                i += 1;
                continue;
            }
            para.Add(line);
            i += 1;
        }
        EndPara();
        return blocks.ToValueList();
    }

    private static (bool Ordered, string Body)? ListMatch(string line)
    {
        var m = ListItemRe().Match(line);
        if (!m.Success) return null;
        return (m.Groups[2].Success, m.Groups[3].Value);
    }

    // output

    /// <summary>Plain text of the subset (previews, titles, notifications).</summary>
    public static string PlainText(string src)
    {
        static string Walk(IEnumerable<MdInline> ns) => string.Concat(ns.Select(n => n switch
        {
            MdInline.Text t => t.Value,
            MdInline.Code c => c.Value,
            MdInline.Br => "\n",
            MdInline.Strong s => Walk(s.Children),
            MdInline.Em e => Walk(e.Children),
            MdInline.Del d => Walk(d.Children),
            MdInline.Link l => Walk(l.Children),
            _ => "",
        }));
        static string Block(MdBlock b) => b switch
        {
            MdBlock.Pre p => p.Value,
            MdBlock.P p => Walk(p.Children),
            MdBlock.Quote q => string.Join("\n\n", q.Blocks.Select(Block)),
            MdBlock.List l => string.Join("\n", l.Items.Select(i => Walk(i))),
            _ => "",
        };
        return string.Join("\n\n", Parse(src).Select(Block));
    }

    /// <summary>
    /// Inline nodes as runs: strong/em/strike/code as style flags, links as
    /// Link. Adjacent runs with the same style and link are merged.
    /// </summary>
    public static List<MdRun> Runs(IEnumerable<MdInline> nodes, MdStyle style = MdStyle.None)
    {
        var output = new List<MdRun>();
        AppendRuns(output, nodes, style, null);
        return output;
    }

    private static void Append(List<MdRun> output, string text, MdStyle style, string? link)
    {
        if (text.Length == 0) return;
        if (output.Count > 0 && output[^1].Style == style && output[^1].Link == link)
            output[^1] = output[^1] with { Text = output[^1].Text + text };
        else output.Add(new MdRun(text, style, link));
    }

    private static void AppendRuns(List<MdRun> output, IEnumerable<MdInline> nodes, MdStyle style, string? link)
    {
        foreach (var n in nodes)
        {
            switch (n)
            {
                case MdInline.Text t: Append(output, t.Value, style, link); break;
                case MdInline.Code c: Append(output, c.Value, style | MdStyle.Code, link); break;
                case MdInline.Br: Append(output, "\n", style, link); break;
                case MdInline.Strong s: AppendRuns(output, s.Children, style | MdStyle.Strong, link); break;
                case MdInline.Em e: AppendRuns(output, e.Children, style | MdStyle.Emphasis, link); break;
                case MdInline.Del d: AppendRuns(output, d.Children, style | MdStyle.Strikethrough, link); break;
                case MdInline.Link l: AppendRuns(output, l.Children, style, l.Href); break;
            }
        }
    }

    /// <summary>
    /// The whole subset as runs (Swift's attributed(_:)): paragraphs separated
    /// by a blank line, code blocks in code style, quotes behind a bar, list
    /// items behind a bullet or their number.
    /// </summary>
    public static List<MdRun> Rendered(string src) => Rendered(Parse(src));

    public static List<MdRun> Rendered(IEnumerable<MdBlock> blocks)
    {
        var output = new List<MdRun>();
        AppendBlocks(output, blocks);
        return output;
    }

    private static void AppendBlocks(List<MdRun> output, IEnumerable<MdBlock> blocks)
    {
        var k = 0;
        foreach (var b in blocks)
        {
            if (k++ > 0) Append(output, "\n\n", MdStyle.None, null);
            switch (b)
            {
                case MdBlock.P p:
                    AppendRuns(output, p.Children, MdStyle.None, null);
                    break;
                case MdBlock.Pre pre:
                    Append(output, pre.Value, MdStyle.Code, null);
                    break;
                case MdBlock.Quote q:
                    // A bar before every line of the quote.
                    var inner = new List<MdRun>();
                    AppendBlocks(inner, q.Blocks);
                    foreach (var r in Barred(inner)) Append(output, r.Text, r.Style, r.Link);
                    break;
                case MdBlock.List l:
                    var j = 0;
                    foreach (var item in l.Items)
                    {
                        if (j > 0) Append(output, "\n", MdStyle.None, null);
                        Append(output, l.Ordered ? $"{j + 1}. " : "• ", MdStyle.None, null);
                        AppendRuns(output, item, MdStyle.None, null);
                        j++;
                    }
                    break;
            }
        }
    }

    /// <summary>body with "▎ " at the start of each of its lines.</summary>
    private static List<MdRun> Barred(List<MdRun> body)
    {
        var output = new List<MdRun>();
        Append(output, "▎ ", MdStyle.None, null);
        foreach (var r in body)
        {
            var parts = r.Text.Split('\n');
            for (var i = 0; i < parts.Length; i++)
            {
                if (i > 0) Append(output, "\n▎ ", MdStyle.None, null);
                Append(output, parts[i], r.Style, r.Link);
            }
        }
        return output;
    }

    /// <summary>The text of runs, joined.</summary>
    public static string Text(IEnumerable<MdRun> runs) => string.Concat(runs.Select(r => r.Text));
}

/// <summary>Per-source indexes for the delimiter searches (web markdown.tsx Scan).</summary>
internal sealed class Scan(int[] src)
{
    private readonly int[] _src = src;

    /// <summary>Smallest from at which FindClose(delim) already failed, per delimiter.</summary>
    private readonly Dictionary<string, int> _failed = [];

    /// <summary>The last run of one character seen by RunEnd: [runStart, runStop).</summary>
    private int _runStart = -1;
    private int _runStop = -1;
    private int[]? _brackets;
    private (int[] Special, int[] NonWs, int[] Nl)? _dest;

    public int IndexOf(int c, int from)
    {
        for (var k = from; k < _src.Length; k++)
        {
            if (_src[k] == c) return k;
        }
        return -1;
    }

    public int IndexOf(int[] needle, int from)
    {
        if (needle.Length == 0) return from;
        var first = needle[0];
        for (var k = from; k + needle.Length <= _src.Length; k++)
        {
            if (_src[k] == first && (needle.Length == 1 || _src[k + 1] == needle[1])) return k;
        }
        return -1;
    }

    /// <summary>First index at or after j whose character differs from src[j].</summary>
    private int RunEnd(int j)
    {
        if (j >= _runStart && j < _runStop && _src[j] == _src[_runStart]) return _runStop;
        var e = j;
        while (e < _src.Length && _src[e] == _src[j]) e += 1;
        _runStart = j;
        _runStop = e;
        return e;
    }

    /// <summary>Find a closing delimiter for an emphasis run starting at from.</summary>
    public int FindClose(int[] delim, int from)
    {
        var key = string.Join(",", delim);
        // A search that failed from f fails from any later start too.
        var hasF = _failed.TryGetValue(key, out var f);
        if (hasF && from >= f) return -1;
        var i = from;
        while (i < _src.Length)
        {
            var j = IndexOf(delim, i);
            if (j < 0) break;
            if (j > 0 && _src[j - 1] == '\\')
            {
                i = j + 1;
                continue;
            }
            int? before = j > 0 ? _src[j - 1] : null;
            // In a longer run ("***" closing "**"), the closer is the run's tail.
            var k = RunEnd(j) - delim.Length;
            int? after = k + delim.Length < _src.Length ? _src[k + delim.Length] : null;
            // A closer is not preceded by whitespace, and a single-character or
            // underscore closer must not sit inside a word (snake_case stays literal).
            if (j > from && before is { } b && !Markdown.IsSpace(b)
                && !((delim.Length == 1 || delim[0] == '_') && Markdown.IsWordChar(after)))
            {
                return k;
            }
            i = j + 1;
        }
        _failed[key] = hasF ? Math.Min(f, from) : from;
        return -1;
    }

    /// <summary>The index of the "]" matching the "[" at i, or -1.</summary>
    private int MatchBracket(int i)
    {
        if (_brackets is null)
        {
            var m = new int[_src.Length];
            Array.Fill(m, -1);
            var open = new Stack<int>();
            var j = 0;
            while (j < _src.Length)
            {
                var ch = _src[j];
                if (ch == '\\') j += 1;
                else if (ch == '[') open.Push(j);
                else if (ch == ']')
                {
                    if (open.TryPop(out var o)) m[o] = j;
                }
                else if (ch == '\n' && j + 1 < _src.Length && _src[j + 1] == '\n') open.Clear();
                j += 1;
            }
            _brackets = m;
        }
        return i < _brackets.Length ? _brackets[i] : -1;
    }

    private (int[] Special, int[] NonWs, int[] Nl) DestTables()
    {
        if (_dest is { } d) return d;
        var n = _src.Length;
        var special = new int[n + 1];
        Array.Fill(special, n);
        var nonWs = (int[])special.Clone();
        var nl = (int[])special.Clone();
        for (var j = n - 1; j >= 0; j--)
        {
            var ch = _src[j];
            var ws = Markdown.IsSpace(ch);
            special[j] = ws || ch == ')' ? j : special[j + 1];
            nonWs[j] = ws ? nonWs[j + 1] : j;
            nl[j] = ch == '\n' ? j : nl[j + 1];
        }
        _dest = (special, nonWs, nl);
        return _dest.Value;
    }

    public readonly record struct LinkRange(int TextStart, int TextEnd, int UrlStart, int UrlEnd, int End);

    /// <summary>[text](url) starting at i: the text and url ranges and where it ends.</summary>
    public LinkRange? LinkTail(int i)
    {
        var j = MatchBracket(i);
        if (!(j >= 0 && j + 1 < _src.Length && _src[j + 1] == '(')) return null;
        // The destination runs to the first ")"; it may have whitespace
        // around it but not inside it, and no line break anywhere.
        var t = DestTables();
        var s = j + 2;
        var a = t.NonWs[Math.Min(s, _src.Length)];
        if (a >= _src.Length) return null;
        int close;
        if (_src[a] == ')')
        {
            close = a;
        }
        else
        {
            var b = t.Special[a];
            if (b >= _src.Length) return null;
            if (_src[b] == ')')
            {
                close = b;
            }
            else
            {
                var c = t.NonWs[b];
                if (c >= _src.Length || _src[c] != ')') return null;
                close = c;
            }
        }
        if (t.Nl[Math.Min(s, _src.Length)] < close) return null;
        return new LinkRange(i + 1, j, s, close, close + 1);
    }
}
