// The channel tree (the Windows ChannelSidebar.cs, macos ChannelSidebar.swift):
// channels with their users and listeners, the talking rings, double-click to
// join (or to message a user), and the permission-filtered context menus. A
// GtkListBox of indented rows, rebuilt on each refresh (the tree is small);
// a channel's arrow collapses it, and that is kept across refreshes. Context
// menus and the local volume popover hang off the list itself, pointed at
// the row, so a refresh does not take them down.

using Neo.Core;

namespace Neo.Linux.App;

public sealed class ChannelSidebar : View
{
    private readonly AppServices _app;
    private readonly Gtk.ListBox _list = Gtk.ListBox.New();
    private readonly Gtk.ScrolledWindow _scroll;
    private readonly Gtk.Box _root = Ui.VBox(0);
    private readonly HashSet<uint> _collapsed = [];
    private readonly List<RowKey> _keys = [];
    private readonly Dictionary<uint, Gtk.ListBoxRow> _userRows = [];
    private readonly LocalVolumePopovers _popovers;
    private bool? _selfTalking;
    private bool _syncing;

    /// <summary>What a row stands for.</summary>
    private abstract record RowKey
    {
        public sealed record ChannelRow(uint Id) : RowKey;
        public sealed record UserRow(uint Session, uint Channel) : RowKey;
        public sealed record ListenerRow(uint Session, uint Channel) : RowKey;
    }

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.Talking), nameof(AppModel.Level), nameof(AppModel.Inbox),
        nameof(AppModel.LocalVolumes), nameof(AppModel.SessionVolumes), nameof(AppModel.LocalVolumePopover), nameof(AppModel.SelectedUser), nameof(AppModel.CameraShown), nameof(AppModel.CameraFocus),
    };

    public ChannelSidebar(AppServices app) : base(app.Model)
    {
        _app = app;
        _list.AddCssClass("navigation-sidebar");
        _list.AddCssClass("neo-tree");
        _list.SelectionMode = Gtk.SelectionMode.Single;
        _list.ActivateOnSingleClick = false;
        _list.OnRowActivated += (_, e) => Activated(e.Row.GetIndex());
        _list.OnRowSelected += (_, e) =>
        {
            if (_syncing || e.Row is null) return;
            var i = e.Row.GetIndex();
            if (i < 0 || i >= _keys.Count) return;
            switch (_keys[i])
            {
                case RowKey.UserRow u: Model.SelectedUser = u.Session; break;
                case RowKey.ChannelRow c: Model.EnsurePermissions(c.Id); break;
            }
        };
        _scroll = Ui.Scroll(_list);
        _root.Append(_scroll);
        _root.AddCssClass("neo-sidebar");
        _root.WidthRequest = 220;
        _popovers = new LocalVolumePopovers(app.Model, LocalVolumeAnchor.PlaceKind.Sidebar, _list, Gtk.PositionType.Right);
        Refresh(new HashSet<string>());
    }

    public override Gtk.Widget Root => _root;

    /// <summary>Test mode: where the local volume popover points, and its row (list coordinates).</summary>
    public (Gdk.Rectangle Pointing, Gdk.Rectangle? Row)? VolumePopoverWhere() => _popovers.Where(s => _userRows.GetValueOrDefault(s));

    private void Activated(int index)
    {
        if (index < 0 || index >= _keys.Count) return;
        switch (_keys[index])
        {
            case RowKey.ChannelRow c: Model.JoinChannel(c.Id); break;
            case RowKey.UserRow u when u.Session != Model.State.Session: Model.ChatTarget = ChatTarget.User(u.Session); break;
        }
    }

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        // The level ticks 20 times a second: only your own ring edge matters here.
        if (changed.Count == 1 && changed.Contains(nameof(AppModel.Level)) && _selfTalking == Model.SelfTalking) return;
        var onlyPopover = changed.Count == 1 && changed.Contains(nameof(AppModel.LocalVolumePopover));
        _selfTalking = Model.SelfTalking;
        if (!onlyPopover)
        {
            var scroll = _scroll.Vadjustment?.Value ?? 0;
            Ui.RemoveRows(_list);
            _keys.Clear();
            _userRows.Clear();
            var tree = Model.Tree;
            var top = new List<TreeNode>();
            if (tree.Root is { } root) top.Add(root);
            top.AddRange(tree.Orphans);
            foreach (var n in top) Channel(n, 0);
            // Keep the selection on the picked person.
            _syncing = true;
            if (Model.SelectedUser is { } sel && _userRows.TryGetValue(sel, out var row)) _list.SelectRow(row);
            else _list.UnselectAll();
            _syncing = false;
            if (_scroll.Vadjustment is { } adj) GLib.Functions.IdleAdd(GLib.Constants.PRIORITY_DEFAULT_IDLE, () =>
            {
                adj.Value = Math.Min(scroll, Math.Max(0, adj.Upper - adj.PageSize));
                return false;
            });
        }
        _popovers.Sync(s => _userRows.GetValueOrDefault(s));
    }

    private void AddRow(Gtk.Widget content, RowKey key, int depth)
    {
        content.MarginStart = 4 + depth * 16;
        var row = Gtk.ListBoxRow.New();
        row.Child = content;
        _list.Append(row);
        _keys.Add(key);
        if (key is RowKey.UserRow u) _userRows[u.Session] = row;
    }

    private void Channel(TreeNode node, int depth)
    {
        var hasKids = node.Users.Count + node.Listeners.Count + node.Children.Count > 0;
        var open = !_collapsed.Contains(node.Id);
        AddRow(ChannelRow(node, hasKids, open), new RowKey.ChannelRow(node.Id), depth);
        if (!open) return;
        foreach (var u in node.Users) AddRow(UserRow(u), new RowKey.UserRow(u.Session, node.Id), depth + 1);
        foreach (var u in node.Listeners) AddRow(ListenerRow(u, node.Id), new RowKey.ListenerRow(u.Session, node.Id), depth + 1);
        foreach (var c in node.Children) Channel(c, depth + 1);
    }

    private Gtk.Widget ChannelRow(TreeNode node, bool hasKids, bool open)
    {
        var ch = node.Channel;
        var me = Model.SelfUser;
        var here = me?.Channel == ch.Id;
        var listening = me?.Listening.Contains(ch.Id) == true;
        var g = Ui.HBox(6);
        // The disclosure arrow (a fixed slot, so names line up).
        var arrow = Gtk.Button.NewFromIconName(open ? Icon.ChevronDown : Icon.ChevronEnd);
        arrow.AddCssClass("flat");
        arrow.AddCssClass("circular");
        arrow.Opacity = hasKids ? 0.7 : 0;
        arrow.Sensitive = hasKids;
        arrow.Valign = Gtk.Align.Center;
        arrow.WidthRequest = 20;
        arrow.HeightRequest = 20;
        arrow.TooltipText = open ? "Collapse" : "Expand";
        var id = ch.Id;
        arrow.OnClicked += (_, _) =>
        {
            if (!_collapsed.Remove(id)) _collapsed.Add(id);
            Mark("collapse");
        };
        g.Append(arrow);
        g.Append(Ui.Icon(ch.Parent is null ? Icon.Server : Icon.Speaker, 16, here ? "neo-accent" : "dim-label"));
        var name = ch.Parent is null ? (Model.State.Config?.ServerName is { Length: > 0 } sn ? sn : ch.Name) : ch.Name;
        var label = Ui.Text(name, ch.Parent is null || here ? "heading" : null);
        g.Append(label);
        if (listening) g.Append(Ui.Icon(Icon.Listen, 12, "dim-label").Tip("You are listening to this channel"));
        if (!ch.CanEnter || ch.EnterRestricted)
            g.Append(Ui.Icon(Icon.Lock, 12, "dim-label").Tip(ch.CanEnter ? "Entering is restricted" : "You may not enter this channel"));
        if (!ch.Links.IsEmpty) g.Append(Ui.Icon(Icon.Link, 12, "dim-label").Tip("Linked to other channels"));
        var spacer = Gtk.Box.New(Gtk.Orientation.Horizontal, 0);
        spacer.Hexpand = true;
        g.Append(spacer);
        if (Model.Inbox.Unread.Channels.Get(ch.Id) is int n && n > 0) g.Append(Ui.Unread(n));
        if (ch.MaxUsers > 0) g.Append(Ui.Caption($"{node.Users.Count}/{ch.MaxUsers}"));
        g.TooltipText = here ? $"{name}, you are here" : name;
        Ui.OnContext(g, (x, y) =>
        {
            Model.EnsurePermissions(Neo.Core.Channel.RootId);
            Model.EnsurePermissions(id);
            ContextMenu(g, x, y, Menus.Channel(Model.State, id), e => MenuActions.Perform(e.Action!, Model, () => NeoApp.Current?.OpenSettings(null)));
        });
        return g;
    }

    private Gtk.Widget UserRow(User user)
    {
        var isSelf = user.Session == Model.State.Session;
        var g = Ui.HBox(6);
        g.Append(AvatarView.For(user, Talking.Of(Model, user), 20));
        var name = Ui.Text(user.Name, isSelf ? "neo-accent heading" : null);
        g.Append(name);
        if (user.Bridged) g.Append(Ui.Pill("Classic").Tip(Classic.Tooltip));
        var spacer = Gtk.Box.New(Gtk.Orientation.Horizontal, 0);
        spacer.Hexpand = true;
        g.Append(spacer);
        if (!isSelf && Model.UnreadDirect(user.Session) is var n && n > 0) g.Append(Ui.Unread(n));
        if (UserGlyphs.LocalVolume(Model, user.Session) is { } lv) g.Append(lv);
        if (CameraBadges.For(Model, user) is { } cam) g.Append(cam);
        g.Append(UserGlyphs.For(user));
        var session = user.Session;
        Ui.OnContext(g, (x, y) =>
        {
            if (Model.State.Users.Get(session) is { } u) Model.EnsurePermissions(u.Channel);
            Model.EnsurePermissions(Neo.Core.Channel.RootId);
            ContextMenu(g, x, y, Menus.User(Model.State, session), Pick);
        });
        return g;
    }

    /// <summary>A menu pick; "Local volume…" opens as a popover on the row it came from.</summary>
    private void Pick(MenuEntry e)
    {
        if (e.Action is MenuAction.OpenDialog(DialogRoute.LocalVolume(var s)))
        {
            Model.LocalVolumePopover = new LocalVolumeAnchor(s, LocalVolumeAnchor.PlaceKind.Sidebar);
            return;
        }
        MenuActions.Perform(e.Action!, Model, () => NeoApp.Current?.OpenSettings(null));
    }

    /// <summary>
    /// Open a user's or a channel's context menu as a right click on its row
    /// would (test mode's "menu"): the menu, or null when there is no such row.
    /// </summary>
    public Gtk.Popover? OpenMenu(bool user, uint id)
    {
        for (var i = 0; i < _keys.Count; i++)
        {
            var match = _keys[i] switch
            {
                RowKey.UserRow u => user && u.Session == id,
                RowKey.ChannelRow c => !user && c.Id == id,
                _ => false,
            };
            if (!match || _list.GetRowAtIndex(i) is not { } row) continue;
            return user
                ? ContextMenu(row, 24, 12, Menus.User(Model.State, id), Pick)
                : ContextMenu(row, 24, 12, Menus.Channel(Model.State, id), e => MenuActions.Perform(e.Action!, Model, () => NeoApp.Current?.OpenSettings(null)));
        }
        return null;
    }

    /// <summary>A context menu, hung off the list (which outlives the row) and pointed at the click.</summary>
    private Gtk.Popover? ContextMenu(Gtk.Widget row, double x, double y, List<MenuEntry> entries, Action<MenuEntry> pick)
    {
        if (entries.Count == 0) return null;
        double px = x, py = y;
        if (row.ComputePoint(_list, new Graphene.Point { X = (float)x, Y = (float)y }, out var p))
        {
            px = p.X;
            py = p.Y;
        }
        return MenuPopover.ShowAt(_list, px, py, entries, pick);
    }

    /// <summary>Someone listening to a channel they are not in (yourself: right-click to stop).</summary>
    private Gtk.Widget ListenerRow(User user, uint channel)
    {
        var own = user.Session == Model.State.Session;
        var icon = Ui.Icon(Icon.Listen, 14, own ? "neo-accent" : "dim-label");
        icon.WidthRequest = 26;
        var name = Ui.Text(user.Name, "dim-label");
        name.SetMarkup($"<i>{Ui.Escape(user.Name)}</i>");
        var g = Ui.HBox(6, icon, name);
        g.TooltipText = own ? "You are listening to this channel" : $"{user.Name} is listening";
        if (own)
        {
            Ui.OnContext(g, (x, y) => ContextMenu(g, x, y,
                [new MenuEntry("Stop listening", new MenuAction.ToggleListening(channel))],
                e => MenuActions.Perform(e.Action!, Model)));
        }
        return g;
    }
}
