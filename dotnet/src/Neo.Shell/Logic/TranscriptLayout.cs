// What the transcript shows (Transcript.swift TranscriptLayout and
// MentionStyle): day headings, grouping, mention highlights, and the @mentions
// of a message cut out of its Markdown runs. Pure: tested on any OS
// (dotnet/tests/Neo.Shell.Tests); Transcript.cs draws it.

using Neo.Core;

namespace Neo.Shell;

public abstract record TranscriptItem
{
    private TranscriptItem() { }

    public sealed record Day(string Label, string Key) : TranscriptItem;

    /// <summary>A message; Header shows the sender and time (off for a grouped follow-up).</summary>
    public sealed record Message(ChatLine Line, bool Header, bool Mention) : TranscriptItem;

    public sealed record System(ChatLine Line) : TranscriptItem;
}

public static class TranscriptLayout
{
    /// <summary>Lines from the same sender within this long of each other group under one header.</summary>
    public const double GroupWindowMs = 5 * 60_000;

    public static List<TranscriptItem> Items(IEnumerable<ChatLine> lines, string? selfName, bool groupMessages, bool highlightMentions,
        Func<double, DateTime>? toLocal = null, DateTime? today = null)
    {
        toLocal ??= ms => DateTimeOffset.FromUnixTimeMilliseconds((long)ms).ToLocalTime().DateTime;
        var now = (today ?? DateTime.Now).Date;
        var output = new List<TranscriptItem>();
        DateTime? lastDay = null;
        ChatLine? prev = null;
        foreach (var l in lines)
        {
            var day = toLocal(l.At).Date;
            if (day != lastDay)
            {
                output.Add(new TranscriptItem.Day(DayLabel(day, now), day.ToString("yyyy-M-d", System.Globalization.CultureInfo.InvariantCulture)));
                lastDay = day;
                prev = null;
            }
            if (l.Scope == ChatScope.System && !l.Welcome)
            {
                output.Add(new TranscriptItem.System(l));
                prev = null;
                continue;
            }
            // The web's isGrouped: same author, scope and target, close in time.
            var grouped = groupMessages && prev is not null && prev.FromSession == l.FromSession && prev.From == l.From
                && prev.Scope == l.Scope && prev.TargetId == l.TargetId && l.At - prev.At < GroupWindowMs && !l.Welcome;
            var mention = highlightMentions && selfName is not null && l.From != selfName && Mentions.Contains(l.Text, selfName);
            output.Add(new TranscriptItem.Message(l, !grouped, mention));
            prev = l;
        }
        return output;
    }

    /// <summary>"Today", "Yesterday", else the full date (DateFormatter's relative full style).</summary>
    public static string DayLabel(DateTime day, DateTime today)
    {
        if (day == today) return "Today";
        if (day == today.AddDays(-1)) return "Yesterday";
        return day.ToString("D", System.Globalization.CultureInfo.CurrentCulture);
    }
}
