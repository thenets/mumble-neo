// Mentions in chat text: a port of macos/Sources/NeoKit/State/Mentions.swift
// (the web's ChatPanel.tsx mentions()). Ranges are in UTF-16 code units,
// what a .NET string and a WinUI text pointer count in.

using System.Text;

namespace Neo.Core;

/// <summary>Who a highlighted mention names (Mentions.Highlights).</summary>
public enum MentionKind { You, Someone }

/// <summary>A range of a string, in UTF-16 code units.</summary>
public readonly record struct TextRange(int Start, int Length)
{
    public int End => Start + Length;

    public bool Overlaps(TextRange o) => Start < o.End && o.Start < End;

    public string Of(string s) => s.Substring(Start, Length);
}

public static class Mentions
{
    /// <summary>
    /// Whether text mentions name: the name, with or without a leading "@", in
    /// any case, not inside a longer word (letters and numbers). The web's rule.
    /// </summary>
    public static bool Contains(string text, string name) => Ranges(name, text).Count > 0;

    /// <summary>Where text mentions name, each range including the "@" when there is one.</summary>
    public static List<TextRange> Ranges(string name, string text)
    {
        var n = name.Trim(' ', '\t');
        var output = new List<TextRange>();
        if (n.Length == 0) return output;
        var from = 0;
        while (from <= text.Length)
        {
            var at = text.IndexOf(n, from, StringComparison.OrdinalIgnoreCase);
            if (at < 0) break;
            var end = at + n.Length;
            var before = at > 0 ? RuneBefore(text, at) : (Rune?)null;
            var after = end < text.Length ? RuneAt(text, end) : (Rune?)null;
            if (!IsWordChar(before) && !IsWordChar(after))
            {
                var start = before is { Value: '@' } ? at - 1 : at;
                output.Add(new TextRange(start, end - start));
            }
            from = end;
        }
        return output;
    }

    private static Rune? RuneBefore(string s, int index) =>
        Rune.DecodeLastFromUtf16(s.AsSpan(0, index), out var r, out _) == System.Buffers.OperationStatus.Done ? r : null;

    private static Rune? RuneAt(string s, int index) =>
        Rune.DecodeFromUtf16(s.AsSpan(index), out var r, out _) == System.Buffers.OperationStatus.Done ? r : null;

    private static bool IsWordChar(Rune? c) => c is { } r && (Rune.IsLetter(r) || Rune.IsNumber(r));

    /// <summary>
    /// The mentions of names in text, for highlighting: your own name
    /// (selfName, with or without the "@", as Contains() counts it) and the
    /// others' names written with the "@". Longest names win where two
    /// overlap ("Ann Lee" over "Ann").
    /// </summary>
    public static List<(TextRange Range, MentionKind Kind)> Highlights(string text, IEnumerable<string> names, string? selfName)
    {
        var all = new HashSet<string>(names.Where(n => n.Length > 0));
        if (selfName is { Length: > 0 }) all.Add(selfName);
        var output = new List<(TextRange Range, MentionKind Kind)>();
        foreach (var name in all.OrderByDescending(n => n.Length).ThenBy(n => n, StringComparer.Ordinal))
        {
            var own = selfName is not null && string.Equals(selfName, name, StringComparison.OrdinalIgnoreCase);
            foreach (var r in Ranges(name, text))
            {
                if (output.Any(o => o.Range.Overlaps(r))) continue;
                if (!own && text[r.Start] != '@') continue;
                output.Add((r, own ? MentionKind.You : MentionKind.Someone));
            }
        }
        return output.OrderBy(o => o.Range.Start).ToList();
    }

    /// <summary>
    /// The @-word being typed just before cursor (offset in UTF-16 units), for
    /// completion: its range in UTF-16 units and the prefix after "@".
    /// </summary>
    public static (TextRange Range, string Prefix)? Partial(string text, int cursor)
    {
        if (cursor > text.Length || cursor < 0) return null;
        var start = cursor;
        while (start > 0)
        {
            var c = text[start - 1];
            if (c == '@')
            {
                var atIndex = start - 1;
                if (atIndex > 0)
                {
                    var prev = text[atIndex - 1];
                    if (!char.IsSurrogate(prev) && Markdown.IsWordChar(prev)) return null;
                }
                return (new TextRange(atIndex, cursor - atIndex), text[start..cursor]);
            }
            if (char.IsSurrogate(c) || !(Markdown.IsWordChar(c) || c is '_' or '-' or '.')) return null;
            start -= 1;
        }
        return null;
    }

    /// <summary>Names that complete prefix (case-insensitive prefix match), sorted.</summary>
    public static List<string> Candidates(string prefix, IEnumerable<string> names)
    {
        var p = prefix.ToLowerInvariant();
        return names.Where(n => n.Length > 0 && n.ToLowerInvariant().StartsWith(p, StringComparison.Ordinal))
            .OrderBy(n => n, StringComparer.InvariantCultureIgnoreCase).ToList();
    }
}
