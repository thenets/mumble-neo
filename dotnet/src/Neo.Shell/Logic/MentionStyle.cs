// The @mentions of a message, cut out of its Markdown runs (Transcript.swift
// MentionStyle); Transcript.cs styles them. Pure: tested on any OS
// (dotnet/tests/Neo.Shell.Tests).

using Neo.Core;

namespace Neo.Shell;

public static partial class MentionStyle
{
    public static List<(MdRun Run, MentionKind? Kind)> Apply(List<MdRun> runs, IEnumerable<string> names, string? selfName)
    {
        var plain = global::Neo.Core.Markdown.Text(runs);
        var found = Mentions.Highlights(plain, names, selfName);
        var output = new List<(MdRun, MentionKind?)>();
        var pos = 0;
        foreach (var r in runs)
        {
            var start = pos;
            var end = pos + r.Text.Length;
            pos = end;
            var cuts = found.Where(f => f.Range.Start < end && f.Range.End > start && !r.Style.HasFlag(MdStyle.Code)).ToList();
            if (cuts.Count == 0)
            {
                output.Add((r, null));
                continue;
            }
            var at = start;
            foreach (var (range, kind) in cuts.OrderBy(c => c.Range.Start))
            {
                var a = Math.Max(range.Start, start);
                var b = Math.Min(range.End, end);
                if (a > at) output.Add((r with { Text = plain[at..a] }, null));
                output.Add((r with { Text = plain[a..b] }, kind));
                at = b;
            }
            if (at < end) output.Add((r with { Text = plain[at..end] }, null));
        }
        return output;
    }
}
