// The centre column (macos/Sources/NeoUI/ChatView.swift and ChatHeader.swift):
// the conversation tabs (your channel, then each direct conversation, with
// unread counts, and a menu to message anyone online), the classic-client
// warning, the transcript and the composer (whose picker sends to the
// channel or the whole tree).

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Neo.Core;

namespace Neo.App;

public sealed class ChatView : View
{
    private readonly Grid _grid = Ui.Rows("auto", "auto", "auto", "*", "auto");
    private readonly StackPanel _tabs = new() { Orientation = Orientation.Horizontal, Spacing = 4 };
    private readonly DropDownButton _dm;
    private readonly TextBlock _title = Ui.Text("", 16, FontWeights.SemiBold);
    private readonly TextBlock _subtitle = Ui.Caption("");
    private readonly Button _classic;
    private readonly TranscriptView _transcript;
    private readonly Composer _composer;
    private readonly DropDownButton _target;
    private readonly FontIcon _targetIcon = Ui.Icon(Glyph.Hash, 14);

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.ChatTarget), nameof(AppModel.Inbox),
    };

    public ChatView(AppServices app) : base(app.Model)
    {
        // Title: the conversation and where it is.
        var titleRow = Ui.VStack(0, _title, _subtitle);
        titleRow.Margin = new Thickness(16, 10, 16, 6);
        _grid.Children.Add(titleRow.At(0, 0));

        // Conversation tabs.
        _dm = new DropDownButton { Content = Ui.Icon(Glyph.Compose, 14), Padding = new Thickness(8, 4, 8, 4) };
        _dm.Tip("Send a direct message");
        var dmFlyout = new MenuFlyout();
        dmFlyout.Opening += (_, _) => FillDirectMenu(dmFlyout);
        _dm.Flyout = dmFlyout;
        var bar = Ui.Columns("*", "auto");
        bar.ColumnSpacing = 6;
        bar.Padding = new Thickness(12, 4, 12, 6);
        bar.Children.Add(Ui.Scroll(_tabs, horizontal: true).At(0));
        bar.Children.Add(_dm.At(1));
        bar.BorderBrush = Brand.Divider;
        bar.BorderThickness = new Thickness(0, 0, 0, 1);
        _grid.Children.Add(bar.At(0, 1));

        // The classic warning bar.
        _classic = new Button
        {
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Background = Brand.Brush(Brand.Warn, 0.12),
            BorderThickness = new Thickness(0),
            CornerRadius = new CornerRadius(0),
            Padding = new Thickness(14, 8, 14, 8),
        };
        var cg = Ui.Columns("auto", "*", "auto");
        cg.ColumnSpacing = 8;
        cg.Children.Add(Ui.Icon(Glyph.Unlock, 14, Brand.WarnBrush).At(0));
        cg.Children.Add(Ui.Text(Classic.Warning, 13, wrap: true).At(1));
        cg.Children.Add(Ui.Icon(Glyph.ChevronRight, 10, Brand.Secondary).At(2));
        _classic.Content = cg;
        _classic.Click += (_, _) => Model.OpenDialog(new DialogRoute.ClassicWarning());
        _grid.Children.Add(_classic.At(0, 2));

        // Transcript.
        _transcript = new TranscriptView(Model);
        _grid.Children.Add(_transcript.Root.At(0, 3));

        // Composer, with the target picker.
        _target = new DropDownButton { Content = _targetIcon, Padding = new Thickness(8, 6, 8, 6), VerticalAlignment = VerticalAlignment.Bottom };
        _target.Tip("Where your messages go");
        var tf = new MenuFlyout();
        tf.Opening += (_, _) =>
        {
            tf.Items.Clear();
            var t = Model.ChatTarget;
            tf.Items.Add(MenuBuilder.Header("Send to"));
            tf.Items.Add(MenuBuilder.Radio("This channel", t is ChatTarget.ChannelTarget, () => Model.ChatTarget = ChatTarget.Channel, "target"));
            tf.Items.Add(MenuBuilder.Radio("This channel and its subchannels", t is ChatTarget.TreeTarget, () => Model.ChatTarget = ChatTarget.Tree, "target"));
        };
        _target.Flyout = tf;
        _composer = new Composer(Model) { OnSend = text => Model.SendChat(text) };
        var box = new Border
        {
            Child = _composer.Root,
            CornerRadius = new CornerRadius(10),
            BorderBrush = Brand.CardStroke,
            BorderThickness = new Thickness(1),
            Background = Brand.Res("ControlFillColorDefaultBrush"),
        };
        var composerRow = Ui.Columns("auto", "*");
        composerRow.ColumnSpacing = 8;
        composerRow.Padding = new Thickness(12, 8, 12, 8);
        composerRow.Children.Add(_target.At(0));
        composerRow.Children.Add(box.At(1));
        _grid.Children.Add(composerRow.At(0, 4));

        Refresh(new HashSet<string>());
    }

    public override FrameworkElement Root => _grid;

    private string RoomName(Channel? channel) =>
        channel is null ? "Channel" : channel.Parent is null ? (Model.State.Config?.ServerName is { Length: > 0 } n ? n : channel.Name) : channel.Name;

    private void FillDirectMenu(MenuFlyout f)
    {
        f.Items.Clear();
        var s = Model.State;
        var others = s.Users.Values.Where(u => u.Session != s.Session).ToList();
        others.Sort(Tree.UserOrder);
        if (others.Count == 0) f.Items.Add(MenuBuilder.Header("Nobody else is here"));
        foreach (var u in others)
        {
            var n = Model.UnreadDirect(u.Session);
            var session = u.Session;
            f.Items.Add(MenuBuilder.Item(n > 0 ? $"{u.Name} ({n})" : u.Name, () => Model.ChatTarget = ChatTarget.User(session)));
        }
    }

    private Button Tab(string title, string glyph, bool selected, int unread, bool mentioned, Action open, Action? close, string id)
    {
        var content = Ui.HStack(5, Ui.Icon(glyph, 11, selected ? Brand.AccentBrush : Brand.Secondary),
            Ui.Text(title, 13, selected || unread > 0 ? FontWeights.SemiBold : FontWeights.Normal));
        if (unread > 0 && !selected) content.Children.Add(UserGlyphs.Unread(unread, mentioned));
        if (close is not null)
        {
            var x = Ui.IconButton(Glyph.Close, "Back to the channel", close, 9);
            x.Padding = new Thickness(3);
            content.Children.Add(x);
        }
        var b = new Button
        {
            Content = content,
            CornerRadius = new CornerRadius(14),
            Padding = new Thickness(10, 3, close is null ? 10 : 4, 4),
            Background = selected ? Brand.Brush(Brand.Accent, 0.14) : Brand.Transparent,
            BorderBrush = selected ? Brand.Brush(Brand.Accent, 0.35) : Brand.Transparent,
            BorderThickness = new Thickness(1),
        };
        b.Click += (_, _) => open();
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(b, id);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(b, unread > 0 ? $"{title}, {unread} unread" : title);
        return b;
    }

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        var s = Model.State;
        var me = s.SelfUser;
        var channel = me is not null ? s.Channels.Get(me.Channel) : null;

        // Title and subtitle (the Mac's navigation title).
        _title.Text = Model.ChatTarget switch
        {
            ChatTarget.UserTarget(var sess) => s.Users.Get(sess)?.Name ?? "Direct message",
            ChatTarget.TreeTarget => (channel?.Name ?? "Channel") + " and below",
            _ => channel is null ? "Mumble Neo" : RoomName(channel),
        };
        if (me is null) _subtitle.Text = "";
        else if (Model.ChatTarget is ChatTarget.UserTarget) _subtitle.Text = "Direct message";
        else
        {
            var n = s.Users.Values.Count(u => u.Channel == me.Channel);
            _subtitle.Text = Tree.ChannelPath(s.Channels, me.Channel) + $" · {n} {(n == 1 ? "person" : "people")}";
        }

        // Tabs.
        _tabs.Children.Clear();
        _tabs.Children.Add(Tab(RoomName(channel), Glyph.Hash, Model.ActiveConversation == Conversation.Room,
            Model.Inbox.Unread.Count(Conversation.Room), Model.Inbox.Unread.Mentioned.Contains(Conversation.Room),
            () => Model.OpenConversation(Conversation.Room), null, "conversation-channel"));
        foreach (var u in Model.DirectPeople)
        {
            var session = u.Session;
            var selected = Model.ChatTarget is ChatTarget.UserTarget(var t) && t == session;
            var conv = Model.ConversationWith(session);
            _tabs.Children.Add(Tab(u.Name, Glyph.Person, selected, conv is { } c ? Model.Inbox.Unread.Count(c) : 0, false,
                () => Model.ChatTarget = ChatTarget.User(session), selected ? () => Model.ChatTarget = ChatTarget.Channel : null,
                $"conversation-{u.Name}"));
        }

        _classic.Visibility = Classic.Audience(s).Count == 0 ? Visibility.Collapsed : Visibility.Visible;

        _targetIcon.Glyph = Model.ChatTarget switch
        {
            ChatTarget.TreeTarget => Glyph.Tree,
            ChatTarget.UserTarget => Glyph.Person,
            _ => Glyph.Hash,
        };
        _composer.Placeholder = Model.ChatTarget switch
        {
            ChatTarget.UserTarget(var u) => $"Message {s.Users.Get(u)?.Name ?? "them"}",
            ChatTarget.TreeTarget => $"Message {channel?.Name ?? "the channel"} and its subchannels",
            _ => $"Message {channel?.Name ?? "the channel"}",
        };

        _transcript.Show(Model.VisibleChat, (object?)Model.ActiveConversation ?? "none");
    }
}
