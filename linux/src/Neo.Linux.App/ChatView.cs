// The centre column (the Windows ChatView.cs, macos ChatView.swift and
// ChatHeader.swift): the conversation tabs (your channel, then each direct
// conversation, with unread counts, and a menu to message anyone online), the
// classic-client warning, the transcript and the composer (whose picker sends
// to the channel or the whole tree).

using Neo.Core;

namespace Neo.Linux.App;

public sealed class ChatView : View
{
    private readonly Gtk.Box _root = Ui.VBox(0);
    private readonly Gtk.Box _tabs = Ui.HBox(4);
    private readonly Gtk.MenuButton _dm = Gtk.MenuButton.New();
    private readonly Gtk.Label _title = Ui.Text("", "neo-chat-title");
    private readonly Gtk.Label _subtitle = Ui.Caption("");
    private readonly Gtk.Button _classic;
    private readonly TranscriptView _transcript;
    private readonly Composer _composer;
    private readonly Gtk.MenuButton _target = Gtk.MenuButton.New();

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.ChatTarget), nameof(AppModel.Inbox),
    };

    public TranscriptView Transcript => _transcript;
    public Composer Composer => _composer;

    public ChatView(AppServices app) : base(app.Model)
    {
        // Title: the conversation and where it is.
        var titleRow = Ui.VBox(0, _title, _subtitle).Margins(10, 16, 6, 16);
        _root.Append(titleRow);

        // Conversation tabs.
        _dm.IconName = Icon.Compose;
        _dm.TooltipText = "Send a direct message";
        _dm.AddCssClass("flat");
        _dm.Popover = MenuPopover.Dynamic(DirectMenu, e => MenuActions.Perform(e.Action!, Model));
        var tabsScroll = Ui.Scroll(_tabs, horizontal: true);
        tabsScroll.Hexpand = true;
        var bar = Ui.HBox(6, tabsScroll, _dm).Margins(2, 12, 6, 12);
        _root.Append(bar);
        _root.Append(Ui.Separator());

        // The classic warning bar.
        var cg = Ui.HBox(8, Ui.Icon(Icon.Unlock, 16, "neo-warn"), Ui.Text(Classic.Warning, wrap: true).Expand(), Ui.Icon(Icon.ChevronRight, 12, "dim-label"));
        _classic = Gtk.Button.New();
        _classic.Child = cg;
        _classic.AddCssClass("flat");
        _classic.AddCssClass("neo-classic");
        _classic.OnClicked += (_, _) => Model.OpenDialog(new DialogRoute.ClassicWarning());
        _root.Append(_classic);

        // Transcript.
        _transcript = new TranscriptView(Model);
        _transcript.Root.Vexpand = true;
        _root.Append(_transcript.Root);

        // Composer, with the target picker.
        _target.IconName = Icon.Hash;
        _target.TooltipText = "Where your messages go";
        _target.Valign = Gtk.Align.End;
        _target.AddCssClass("flat");
        _target.Direction = Gtk.ArrowType.Up;
        _target.Popover = MenuPopover.Dynamic(() =>
        {
            var t = Model.ChatTarget;
            return
            [
                MenuPopover.Note("Send to"),
                MenuPopover.Local("This channel", () => Model.ChatTarget = ChatTarget.Channel, t is ChatTarget.ChannelTarget),
                MenuPopover.Local("This channel and its subchannels", () => Model.ChatTarget = ChatTarget.Tree, t is ChatTarget.TreeTarget),
            ];
        });
        _composer = new Composer(Model) { OnSend = text => Model.SendChat(text) };
        _composer.Root.Hexpand = true;
        var composerRow = Ui.HBox(8, _target, _composer.Root).Margins(8, 12, 8, 12);
        _root.Append(composerRow);

        Refresh(new HashSet<string>());
    }

    public override Gtk.Widget Root => _root;

    private string RoomName(Channel? channel) =>
        channel is null ? "Channel" : channel.Parent is null ? (Model.State.Config?.ServerName is { Length: > 0 } n ? n : channel.Name) : channel.Name;

    private List<MenuEntry> DirectMenu()
    {
        var s = Model.State;
        var others = s.Users.Values.Where(u => u.Session != s.Session).ToList();
        others.Sort(Tree.UserOrder);
        if (others.Count == 0) return [MenuEntry.Note("Nobody else is here")];
        return others.Select(u =>
        {
            var n = Model.UnreadDirect(u.Session);
            return new MenuEntry(n > 0 ? $"{u.Name} ({n})" : u.Name, new MenuAction.MessageUser(u.Session));
        }).ToList();
    }

    private Gtk.Widget Tab(string title, string icon, bool selected, int unread, bool mentioned, Action open, Action? close, string id)
    {
        var content = Ui.HBox(5, Ui.Icon(icon, 14, selected ? "neo-accent" : "dim-label"), Ui.Text(title, selected || unread > 0 ? "heading" : null));
        if (unread > 0 && !selected) content.Append(Ui.Unread(unread, mentioned));
        var b = Gtk.Button.New();
        b.Child = content;
        b.AddCssClass("flat");
        b.AddCssClass("neo-tab");
        if (selected) b.AddCssClass("selected");
        b.Name = id;
        b.TooltipText = unread > 0 ? $"{title}, {unread} unread" : title;
        b.OnClicked += (_, _) => open();
        if (close is null) return b;
        var x = Ui.IconButton(Icon.Close, "Back to the channel", close, "flat circular");
        x.Valign = Gtk.Align.Center;
        return Ui.HBox(0, b, x);
    }

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        var s = Model.State;
        var me = s.SelfUser;
        var channel = me is not null ? s.Channels.Get(me.Channel) : null;

        // Title and subtitle (the Mac's navigation title).
        _title.SetText(Model.ChatTarget switch
        {
            ChatTarget.UserTarget(var sess) => s.Users.Get(sess)?.Name ?? "Direct message",
            ChatTarget.TreeTarget => (channel?.Name ?? "Channel") + " and below",
            _ => channel is null ? "Mumble Neo" : RoomName(channel),
        });
        if (me is null) _subtitle.SetText("");
        else if (Model.ChatTarget is ChatTarget.UserTarget) _subtitle.SetText("Direct message");
        else
        {
            var n = s.Users.Values.Count(u => u.Channel == me.Channel);
            _subtitle.SetText(Tree.ChannelPath(s.Channels, me.Channel) + $" · {n} {(n == 1 ? "person" : "people")}");
        }

        // Tabs.
        GirLifetime.Clear(_tabs);
        _tabs.Append(Tab(RoomName(channel), Icon.Hash, Model.ActiveConversation == Conversation.Room,
            Model.Inbox.Unread.Count(Conversation.Room), Model.Inbox.Unread.Mentioned.Contains(Conversation.Room),
            () => Model.OpenConversation(Conversation.Room), null, "conversation-channel"));
        foreach (var u in Model.DirectPeople)
        {
            var session = u.Session;
            var selected = Model.ChatTarget is ChatTarget.UserTarget(var t) && t == session;
            var conv = Model.ConversationWith(session);
            _tabs.Append(Tab(u.Name, Icon.Person, selected, conv is { } c ? Model.Inbox.Unread.Count(c) : 0, false,
                () => Model.ChatTarget = ChatTarget.User(session), selected ? () => Model.ChatTarget = ChatTarget.Channel : null,
                $"conversation-{u.Name}"));
        }

        _classic.Visible = Classic.Audience(s).Count > 0;

        _target.IconName = Model.ChatTarget switch
        {
            ChatTarget.TreeTarget => Icon.Tree,
            ChatTarget.UserTarget => Icon.Person,
            _ => Icon.Hash,
        };
        _target.Sensitive = Model.ChatTarget is not ChatTarget.UserTarget;
        _composer.Placeholder = Model.ChatTarget switch
        {
            ChatTarget.UserTarget(var u) => $"Message {s.Users.Get(u)?.Name ?? "them"}",
            ChatTarget.TreeTarget => $"Message {channel?.Name ?? "the channel"} and its subchannels",
            _ => $"Message {channel?.Name ?? "the channel"}",
        };

        _transcript.Show(Model.VisibleChat, (object?)Model.ActiveConversation ?? "none");
    }
}
