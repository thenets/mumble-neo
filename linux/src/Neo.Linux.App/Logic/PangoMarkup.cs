// Markdown runs (Neo.Core.Markdown.Rendered) and their @mentions
// (Neo.Shell.MentionStyle) as Pango markup for a GtkLabel: the GTK side of
// the Windows RichTextBlock inlines (Ui.Inline). Pure: tested on any OS.

using System.Text;
using Neo.Core;

namespace Neo.Linux.App;

public static class PangoMarkup
{
    /// <summary>The mention colours: yours amber, others' the accent (Brand.Warn, Brand.Accent).</summary>
    public const string YouColor = "#faa61a";
    public const string SomeoneColor = "#5865f2";

    /// <summary>Escape text for Pango markup (&amp; &lt; &gt; &quot; &apos;).</summary>
    public static string Escape(string s)
    {
        var b = new StringBuilder(s.Length + 8);
        foreach (var c in s)
        {
            switch (c)
            {
                case '&': b.Append("&amp;"); break;
                case '<': b.Append("&lt;"); break;
                case '>': b.Append("&gt;"); break;
                case '"': b.Append("&quot;"); break;
                case '\'': b.Append("&apos;"); break;
                // Pango refuses most C0 controls in markup.
                case < ' ' when c != '\n' && c != '\t': break;
                default: b.Append(c); break;
            }
        }
        return b.ToString();
    }

    /// <summary>One run as markup: bold, italic, strikethrough, monospace, a link, a mention colour.</summary>
    public static string Run(MdRun r, MentionKind? mention = null)
    {
        var text = Escape(r.Text);
        if (text.Length == 0) return "";
        var open = new StringBuilder();
        var close = new StringBuilder();
        void Wrap(string tag, string attrs = "")
        {
            open.Append('<').Append(tag).Append(attrs).Append('>');
            close.Insert(0, $"</{tag}>");
        }
        if (r.Style.HasFlag(MdStyle.Strong) || mention is not null) Wrap("b");
        if (r.Style.HasFlag(MdStyle.Emphasis)) Wrap("i");
        if (r.Style.HasFlag(MdStyle.Strikethrough)) Wrap("s");
        if (r.Style.HasFlag(MdStyle.Code)) Wrap("tt");
        if (mention is { } k) Wrap("span", $" foreground=\"{(k == MentionKind.You ? YouColor : SomeoneColor)}\"");
        if (r.Link is { } href && Markdown.SafeHref(href) is { } safe) Wrap("a", $" href=\"{Escape(safe)}\"");
        return open + text + close;
    }

    /// <summary>Runs as markup.</summary>
    public static string Runs(IEnumerable<MdRun> runs) => string.Concat(runs.Select(r => Run(r)));

    /// <summary>Markdown source as markup (an info dialog's comment, the welcome text).</summary>
    public static string FromMarkdown(string src) => Runs(Markdown.Rendered(src));

    /// <summary>A message: its Markdown with the @mentions styled (Transcript.cs MentionStyle.Block).</summary>
    public static string Message(string text, IEnumerable<string> names, string? selfName) =>
        string.Concat(Neo.Shell.MentionStyle.Apply(Markdown.Rendered(text), names, selfName).Select(p => Run(p.Run, p.Kind)));
}
