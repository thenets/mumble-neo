// The chat transcript (macos/Sources/NeoUI/Transcript.swift). TranscriptLayout
// (pure) decides day headings, grouping and mention highlights; the view is
// an ItemsRepeater whose element factory draws each item, with the Markdown
// of a message as RichTextBlock runs and @mentions styled.

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;
using Neo.Core;

namespace Neo.App;

/// <summary>The @mentions in a message, styled (Transcript.swift MentionStyle): yours on the mention colour, others' in the accent.</summary>
public static partial class MentionStyle
{

    /// <summary>A RichTextBlock for a message: Markdown runs with the mentions styled.</summary>
    public static RichTextBlock Block(string text, IEnumerable<string> names, string? selfName, double size)
    {
        var rtb = new RichTextBlock { IsTextSelectionEnabled = true, TextWrapping = TextWrapping.Wrap, FontSize = size };
        var p = new Paragraph();
        foreach (var (run, kind) in global::Neo.Shell.MentionStyle.Apply(global::Neo.Core.Markdown.Rendered(text), names, selfName))
        {
            Brush? color = kind switch
            {
                MentionKind.You => Brand.WarnBrush,
                MentionKind.Someone => Brand.AccentBrush,
                _ => null,
            };
            p.Inlines.Add(Ui.Inline(run, size, color, bold: kind is not null));
        }
        rtb.Blocks.Add(p);
        return rtb;
    }
}

/// <summary>The seam: what the chat column renders.</summary>
public sealed partial class TranscriptView
{
    private readonly AppModel _model;
    private readonly ItemsRepeater _repeater = new();
    private readonly ScrollViewer _scroll;
    private readonly Factory _factory;
    private int? _lastId;
    private object? _lastKey;
    private List<ChatLine>? _shown;
    private object? _signature;

    public FrameworkElement Root => _scroll;

    public TranscriptView(AppModel model)
    {
        _model = model;
        _factory = new Factory(this);
        _repeater.ItemTemplate = _factory;
        _repeater.Layout = new StackLayout { Orientation = Orientation.Vertical, Spacing = 0 };
        _repeater.Margin = new Thickness(16, 8, 16, 8);
        _scroll = Ui.Scroll(_repeater);
    }

    private double TextSize => 14 * (1 + 0.1 * _model.Settings.Settings.TextScale);

    /// <summary>Show lines; scrolls to the end when a new line arrives or the conversation changes.</summary>
    public void Show(List<ChatLine> lines, object conversationKey)
    {
        var s = _model.Settings.Settings;
        var signature = (s.GroupMessages, s.HighlightMentions, s.TextScale, _model.SelfUser?.Name, _model.State.Users.Count, Brand.CurrentTheme);
        if (_shown is not null && signature.Equals(_signature) && lines.SequenceEqual(_shown)) return;
        _shown = lines;
        _signature = signature;
        var items = TranscriptLayout.Items(lines, _model.SelfUser?.Name, s.GroupMessages, s.HighlightMentions);
        _repeater.ItemsSource = items;
        var last = lines.Count > 0 ? lines[^1].Id : (int?)null;
        if (last != _lastId || !Equals(conversationKey, _lastKey))
        {
            _lastId = last;
            _lastKey = conversationKey;
            _scroll.UpdateLayout();
            _scroll.DispatcherQueue.TryEnqueue(() => _scroll.ChangeView(null, _scroll.ScrollableHeight, null, true));
        }
    }

    private FrameworkElement Build(TranscriptItem item)
    {
        var size = TextSize;
        switch (item)
        {
            case TranscriptItem.Day d:
            {
                var g = Ui.Columns("*", "auto", "*");
                g.ColumnSpacing = 10;
                g.Margin = new Thickness(0, 10, 0, 10);
                g.Children.Add(Ui.Separator().At(0));
                ((FrameworkElement)g.Children[0]).VerticalAlignment = VerticalAlignment.Center;
                g.Children.Add(Ui.Text(d.Label, 12, FontWeights.SemiBold, Brand.Secondary).At(1));
                var right = Ui.Separator().At(2);
                right.VerticalAlignment = VerticalAlignment.Center;
                g.Children.Add(right);
                return g;
            }
            case TranscriptItem.System sys:
            {
                var t = Ui.Text(sys.Line.Text, size - 1, color: Brand.Secondary, wrap: true, select: true);
                t.Margin = new Thickness(44, 3, 0, 3);
                return t;
            }
            case TranscriptItem.Message { Line.Welcome: true } w:
                return Welcome(w.Line.Text, size);
            case TranscriptItem.Message m:
                return MessageRow(m, size);
        }
        return new Grid();
    }

    private FrameworkElement Welcome(string text, double size)
    {
        var g = Ui.Columns("auto", "*");
        g.ColumnSpacing = 10;
        g.Children.Add(Ui.Icon(Glyph.WaveHand, 18, Brand.AccentBrush).At(0));
        ((FrameworkElement)g.Children[0]).VerticalAlignment = VerticalAlignment.Top;
        var md = Ui.Markdown(text, size);
        g.Children.Add(md.At(1));
        return new Border
        {
            Child = g,
            Padding = new Thickness(12),
            Margin = new Thickness(0, 6, 0, 6),
            CornerRadius = new CornerRadius(10),
            Background = Brand.Subtle,
        };
    }

    private FrameworkElement MessageRow(TranscriptItem.Message m, double size)
    {
        var s = _model.State;
        var line = m.Line;
        var isSelf = line.From == _model.SelfUser?.Name && line.FromSession == s.Session;
        var g = Ui.Columns("38", "*");
        g.ColumnSpacing = 8;
        if (m.Header)
        {
            FrameworkElement avatar = s.Users.Get(line.FromSession) is { } u
                ? AvatarView.For(u, null, 28)
                : Ui.Icon(line.FromSession == 0 ? Glyph.Server : Glyph.Person, 22, Brand.Secondary);
            avatar.VerticalAlignment = VerticalAlignment.Top;
            avatar.HorizontalAlignment = HorizontalAlignment.Left;
            g.Children.Add(avatar.At(0));
        }
        var body = Ui.VStack(2);
        if (m.Header)
        {
            var head = Ui.HStack(6,
                Ui.Text(line.From, size, FontWeights.SemiBold, isSelf ? Brand.AccentBrush : null),
                Ui.Caption(Ui.Clock(line.At)));
            if (ScopeLabel(line, isSelf) is { } scope) head.Children.Add(Ui.Caption(scope));
            body.Children.Add(head);
        }
        var names = s.Users.Values.Select(u => u.Name).ToList();
        body.Children.Add(MentionStyle.Block(line.Text, names, _model.SelfUser?.Name, size));
        if (!line.Attachments.IsEmpty)
        {
            var n = line.Attachments.Count;
            body.Children.Add(Ui.HStack(4, Ui.Icon(Glyph.Paperclip, 11, Brand.Secondary), Ui.Caption($"{n} attachment{(n == 1 ? "" : "s")}")));
        }
        g.Children.Add(body.At(1));
        var row = new Border
        {
            Child = g,
            Padding = new Thickness(6, m.Header ? 5 : 1, 6, m.Header ? 5 : 1),
            CornerRadius = new CornerRadius(6),
        };
        if (m.Mention)
        {
            row.Background = Brand.Brush(Brand.Warn, 0.12);
            row.BorderBrush = Brand.WarnBrush;
            row.BorderThickness = new Thickness(2, 0, 0, 0);
        }
        return row;
    }

    /// <summary>Where the line went, when not to the channel (the web's "→ you", "→ #name tree").</summary>
    private string? ScopeLabel(ChatLine line, bool isSelf)
    {
        var s = _model.State;
        return line.Scope switch
        {
            ChatScope.Direct when isSelf || line.FromSession == s.Session =>
                "→ @" + (line.TargetId is { } t && s.Users.Get(t) is { } u ? u.Name : "someone"),
            ChatScope.Direct => "→ you",
            ChatScope.Tree => "→ #" + (line.TargetId is { } c && s.Channels.Get(c) is { } ch ? ch.Name : "?") + " tree",
            _ => null,
        };
    }

    /// <summary>The ItemsRepeater's element factory: an element per item, no recycling (the transcript is at most 400 lines).</summary>
    private sealed partial class Factory(TranscriptView view) : IElementFactory
    {
        public UIElement GetElement(ElementFactoryGetArgs args) =>
            args.Data is TranscriptItem item ? view.Build(item) : new Grid();

        public void RecycleElement(ElementFactoryRecycleArgs args) { }
    }
}
