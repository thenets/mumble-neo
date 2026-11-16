// Ports of macos/Tests/NeoUITests/ChatTests.swift (transcript layout, mention
// style, composer) and of the key recorder's cases in VoiceSettingsTests.swift.

using Neo.Core;

namespace Neo.Shell.Tests;

public class ChatTests
{
    private static ChatLine Line(int id, string from, uint session, string text, double at, ChatScope scope = ChatScope.Channel) =>
        new(from, session, text, scope, at, Id: id);

    private static DateTime Utc(double ms) => DateTimeOffset.FromUnixTimeMilliseconds((long)ms).UtcDateTime;

    private static string Shape(TranscriptItem i) => i switch
    {
        TranscriptItem.Day => "day",
        TranscriptItem.System => "sys",
        TranscriptItem.Message m => $"{m.Line.Id}{(m.Header ? "h" : "")}{(m.Mention ? "@" : "")}",
        _ => "?",
    };

    [Fact]
    public void DayHeadingsGroupingAndMentions()
    {
        const double day1 = 1_790_000_000_000;
        var lines = new[]
        {
            Line(1, "Alice", 2, "hi", day1),
            Line(2, "Alice", 2, "again", day1 + 60_000),
            Line(3, "Alice", 2, "later", day1 + 10 * 60_000),
            Line(4, "", 0, "Bob connected.", day1 + 11 * 60_000, ChatScope.System),
            Line(5, "Alice", 2, "after a system line", day1 + 11 * 60_000),
            Line(6, "Bob", 3, "hey @Zed", day1 + 86_400_000),
        };
        var items = TranscriptLayout.Items(lines, "Zed", groupMessages: true, highlightMentions: true, toLocal: Utc);
        Assert.Equal(["day", "1h", "2", "3h", "sys", "5h", "day", "6h@"], items.Select(Shape));
        var flat = TranscriptLayout.Items(lines, "Zed", groupMessages: false, highlightMentions: false, toLocal: Utc);
        Assert.All(flat.OfType<TranscriptItem.Message>(), m => Assert.True(m.Header && !m.Mention));
    }

    [Fact]
    public void YourOwnLinesNeverHighlight()
    {
        var items = TranscriptLayout.Items([Line(1, "Zed", 1, "I am @Zed", 0)], "Zed", true, true, Utc);
        Assert.False(Assert.IsType<TranscriptItem.Message>(items[1]).Mention);
    }

    [Fact]
    public void DayLabelsAreRelative()
    {
        var today = new DateTime(2026, 11, 16);
        Assert.Equal("Today", TranscriptLayout.DayLabel(today, today));
        Assert.Equal("Yesterday", TranscriptLayout.DayLabel(today.AddDays(-1), today));
        Assert.NotEqual("Yesterday", TranscriptLayout.DayLabel(today.AddDays(-2), today));
    }

    [Fact]
    public void MentionsAreCutOutButNotInCode()
    {
        var runs = Markdown.Rendered("hi @Zed, ask @Ann (not `@Zed`)");
        var styled = MentionStyle.Apply(runs, ["Ann"], "Zed");
        Assert.Equal(["@Zed", "@Ann"], styled.Where(r => r.Kind is not null).Select(r => r.Run.Text));
        Assert.Equal(MentionKind.You, styled.First(r => r.Run.Text == "@Zed").Kind);
        Assert.Equal(Markdown.Text(runs), string.Concat(styled.Select(r => r.Run.Text)));
        var plain = Markdown.Rendered("nobody here");
        Assert.All(MentionStyle.Apply(plain, ["Ann"], "Zed"), r => Assert.Null(r.Kind));
    }

    [Fact]
    public void EnterSendsOrBreaksAsTheSettingsSay()
    {
        Assert.Equal(ComposerKeys.Action.Send, ComposerKeys.ReturnAction(SendKey.Enter, shift: false, control: false));
        Assert.Equal(ComposerKeys.Action.Newline, ComposerKeys.ReturnAction(SendKey.Enter, shift: true, control: false));
        Assert.Equal(ComposerKeys.Action.Newline, ComposerKeys.ReturnAction(SendKey.Enter, shift: false, control: true));
        Assert.Equal(ComposerKeys.Action.Newline, ComposerKeys.ReturnAction(SendKey.CtrlEnter, shift: false, control: false));
        Assert.Equal(ComposerKeys.Action.Send, ComposerKeys.ReturnAction(SendKey.CtrlEnter, shift: false, control: true));
    }

    [Fact]
    public void HistoryWalksBackAndRestoresTheDraft()
    {
        var h = new ComposerHistory();
        Assert.Null(h.Previous("x"));
        h.Record("one");
        h.Record("two");
        h.Record("two");
        Assert.Equal(["one", "two"], h.Entries);
        Assert.Equal("two", h.Previous("draft"));
        Assert.Equal("one", h.Previous("two"));
        Assert.Null(h.Previous("one"));
        Assert.Equal("two", h.Next());
        Assert.Equal("draft", h.Next());
        Assert.Null(h.Next());
    }

    [Fact]
    public void MicModeHints()
    {
        Assert.Equal("sends when you speak", MicModes.ShortHint(MicMode.Vad, "Space", ""));
        Assert.Equal("hold Space", MicModes.ShortHint(MicMode.Ptt, "Space", ""));
        Assert.StartsWith("hold Space or ", MicModes.ShortHint(MicMode.PttMute, "Space", "Control+Alt+T"));
    }

    [Fact]
    public void KeyRecorderOutcomes()
    {
        static KeyRecording.Outcome R(string? code, bool down, KeyModifiers m, KeyRecording.Kind k) => KeyRecording.Record(code, down, m, k);
        var none = KeyModifiers.None;
        // Code: a key, or a modifier taken when it comes up alone; Esc cancels.
        Assert.Equal(new KeyRecording.Outcome.Value("KeyF"), R("KeyF", true, none, KeyRecording.Kind.Code));
        Assert.Equal(new KeyRecording.Outcome.Wait(), R("ShiftLeft", true, KeyModifiers.Shift, KeyRecording.Kind.Code));
        Assert.Equal(new KeyRecording.Outcome.Value("ShiftLeft"), R("ShiftLeft", false, KeyModifiers.Shift, KeyRecording.Kind.Code));
        Assert.Equal(new KeyRecording.Outcome.Cancel(), R("Escape", true, none, KeyRecording.Kind.Code));
        Assert.Equal(new KeyRecording.Outcome.Refuse(), R(null, true, none, KeyRecording.Kind.Code));
        // Accelerator: modifiers plus a key.
        Assert.Equal(new KeyRecording.Outcome.Value("Control+Alt+T"), R("KeyT", true, KeyModifiers.Control | KeyModifiers.Alt, KeyRecording.Kind.Accelerator));
        Assert.Equal(new KeyRecording.Outcome.Wait(), R("ControlLeft", true, KeyModifiers.Control, KeyRecording.Kind.Accelerator));
        // Binding: Delete clears, Tab cancels, modifiers alone are not a binding.
        Assert.Equal(new KeyRecording.Outcome.Clear(), R("Delete", true, none, KeyRecording.Kind.Binding));
        Assert.Equal(new KeyRecording.Outcome.Cancel(), R("Tab", true, none, KeyRecording.Kind.Binding));
        Assert.Equal(new KeyRecording.Outcome.Wait(), R("ShiftLeft", true, KeyModifiers.Shift, KeyRecording.Kind.Binding));
        Assert.Equal(new KeyRecording.Outcome.Value("F5"), R("F5", true, none, KeyRecording.Kind.Binding));
    }
}
