// The channel tree (macos/Sources/NeoUI/ChannelSidebar.swift): channels with
// their users and listeners, the talking rings, double-click to join (or to
// message a user), and the permission-filtered context menus. A TreeView in
// node mode; nodes are kept per row (channel, user, listener) across
// refreshes, so expansion and selection survive roster changes.

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Neo.Core;

namespace Neo.App;

public sealed class ChannelSidebar : View
{
    private readonly TreeView _tree = new()
    {
        SelectionMode = TreeViewSelectionMode.Single,
        CanDragItems = false,
        CanReorderItems = false,
        AllowDrop = false,
        Padding = new Thickness(4, 6, 4, 6),
    };
    private readonly Dictionary<string, TreeViewNode> _nodes = [];
    private readonly Dictionary<TreeViewNode, string> _keys = [];
    private readonly Dictionary<uint, FrameworkElement> _userRows = [];
    private readonly LocalVolumePopovers _popovers;
    private readonly Action _openSettings;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.Talking), nameof(AppModel.Level), nameof(AppModel.Inbox),
        nameof(AppModel.LocalVolumes), nameof(AppModel.SessionVolumes), nameof(AppModel.LocalVolumePopover),
        nameof(AppModel.CameraShown), nameof(AppModel.CameraFocus),
    };

    public ChannelSidebar(AppServices app) : base(app.Model)
    {
        _openSettings = App.Current.OpenSettings;
        _popovers = new LocalVolumePopovers(app.Model, LocalVolumeAnchor.PlaceKind.Sidebar);
        _tree.ItemTemplate = (DataTemplate)Application.Current.Resources["NeoTreeNodeTemplate"];
        _tree.Collapsed += (_, e) =>
        {
            if (!_reconciling && _keys.TryGetValue(e.Node, out var k) && k.StartsWith('c') && uint.TryParse(k[1..], out var c)) _collapsed.Add(c);
        };
        _tree.Expanding += (_, e) =>
        {
            if (_keys.TryGetValue(e.Node, out var k) && k.StartsWith('c') && uint.TryParse(k[1..], out var c)) _collapsed.Remove(c);
        };
        _tree.ItemInvoked += (_, e) =>
        {
            if (e.InvokedItem is not TreeViewNode n || !_keys.TryGetValue(n, out var key)) return;
            if (key.StartsWith('u') && uint.TryParse(key[1..key.IndexOf('@')], out var s)) Model.SelectedUser = s;
            if (key.StartsWith('c') && uint.TryParse(key[1..], out var c)) Model.EnsurePermissions(c);
        };
        Refresh(new HashSet<string>());
    }

    public override FrameworkElement Root => _tree;

    private bool? _selfTalking;
    private bool _reconciling;
    private readonly HashSet<uint> _collapsed = [];

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        // The level ticks 20 times a second: only your own ring edge matters here.
        if (changed.Count == 1 && changed.Contains(nameof(AppModel.Level)) && _selfTalking == Model.SelfTalking) return;
        _selfTalking = Model.SelfTalking;
        var tree = Model.Tree;
        var top = new List<TreeNode>();
        if (tree.Root is { } root) top.Add(root);
        top.AddRange(tree.Orphans);
        var seen = new HashSet<string>();
        _userRows.Clear();
        _reconciling = true;
        try
        {
            Reconcile(_tree.RootNodes, top.Select(n => Channel(n, seen)).ToList());
        }
        finally
        {
            _reconciling = false;
        }
        foreach (var gone in _nodes.Keys.Where(k => !seen.Contains(k)).ToList())
        {
            _keys.Remove(_nodes[gone]);
            _nodes.Remove(gone);
        }
        if (changed.Contains(nameof(AppModel.LocalVolumePopover)) || changed.Count == 0)
            _popovers.Sync(s => _userRows.GetValueOrDefault(s));
    }

    /// <summary>Make children hold exactly want, in order, touching it only when it differs.</summary>
    /// <remarks>
    /// Edits in place, never emptying the list on the way: a TreeView collapses
    /// a node whose children drop to none.
    /// </remarks>
    private static void Reconcile(IList<TreeViewNode> children, List<TreeViewNode> want)
    {
        // A node is never removed and inserted again (the TreeView fails fast on
        // some such moves): a user moving channel gets a new node (its key holds
        // the channel). Drop what went, then insert what is new in place.
        var wanted = want.ToHashSet();
        for (var i = children.Count - 1; i >= 0; i--)
        {
            if (!wanted.Contains(children[i])) children.RemoveAt(i);
        }
        for (var i = 0; i < want.Count; i++)
        {
            if (i < children.Count && ReferenceEquals(children[i], want[i])) continue;
            if (children.Contains(want[i]))
            {
                // Reordered (a rename, rare): rebuild this list.
                children.Clear();
                foreach (var n in want) children.Add(n);
                return;
            }
            children.Insert(i, want[i]);
        }
    }

    private TreeViewNode Node(string key, FrameworkElement content, HashSet<string> seen)
    {
        seen.Add(key);
        if (!_nodes.TryGetValue(key, out var n))
        {
            // The node's content is a holder kept with it: a row's flyouts stay anchored across refreshes.
            n = new TreeViewNode { IsExpanded = true, Content = new Border { HorizontalAlignment = HorizontalAlignment.Stretch } };
            _nodes[key] = n;
            _keys[n] = key;
        }
        var holder = (Border)n.Content;
        holder.Child = content;
        if (key.StartsWith('u') && uint.TryParse(key[1..key.IndexOf('@')], out var s)) _userRows[s] = holder;
        return n;
    }

    private TreeViewNode Channel(TreeNode node, HashSet<string> seen)
    {
        var n = Node($"c{node.Id}", ChannelRow(node), seen);
        var kids = new List<TreeViewNode>();
        foreach (var u in node.Users) kids.Add(Node($"u{u.Session}@{node.Id}", UserRow(u), seen));
        foreach (var u in node.Listeners) kids.Add(Node($"l{node.Id}:{u.Session}", ListenerRow(u, node.Id), seen));
        foreach (var c in node.Children) kids.Add(Channel(c, seen));
        Reconcile(n.Children, kids);
        n.HasUnrealizedChildren = false;
        // Expanded unless you collapsed it (the TreeView may collapse an emptied node itself).
        var expand = !_collapsed.Contains(node.Id);
        if (n.IsExpanded != expand && kids.Count > 0) n.IsExpanded = expand;
        return n;
    }

    private FrameworkElement ChannelRow(TreeNode node)
    {
        var ch = node.Channel;
        var me = Model.SelfUser;
        var here = me?.Channel == ch.Id;
        var listening = me?.Listening.Contains(ch.Id) == true;
        var g = Ui.Columns("auto", "*", "auto");
        g.ColumnSpacing = 6;
        g.Background = Brand.Transparent;
        g.Children.Add(Ui.Icon(ch.Parent is null ? Glyph.Server : Glyph.Speaker, 14, here ? Brand.AccentBrush : Brand.Secondary).At(0));
        var name = ch.Parent is null ? (Model.State.Config?.ServerName is { Length: > 0 } sn ? sn : ch.Name) : ch.Name;
        var label = Ui.Text(name, 14, ch.Parent is null || here ? FontWeights.SemiBold : FontWeights.Normal);
        var mid = Ui.HStack(6, label);
        if (listening) mid.Children.Add(Ui.Icon(Glyph.Listen, 11, Brand.Secondary).Tip("You are listening to this channel"));
        if (!ch.CanEnter || ch.EnterRestricted)
            mid.Children.Add(Ui.Icon(Glyph.Lock, 10, Brand.Tertiary).Tip(ch.CanEnter ? "Entering is restricted" : "You may not enter this channel"));
        if (!ch.Links.IsEmpty) mid.Children.Add(Ui.Icon(Glyph.Link, 10, Brand.Tertiary).Tip("Linked to other channels"));
        g.Children.Add(mid.At(1));
        var right = Ui.HStack(6);
        if (Model.Inbox.Unread.Channels.Get(ch.Id) is int n && n > 0) right.Children.Add(UserGlyphs.Unread(n));
        if (ch.MaxUsers > 0) right.Children.Add(Ui.Caption($"{node.Users.Count}/{ch.MaxUsers}"));
        g.Children.Add(right.At(2));
        g.ContextFlyout = MenuBuilder.Dynamic(() =>
        {
            Model.EnsurePermissions(Neo.Core.Channel.RootId);
            Model.EnsurePermissions(ch.Id);
            return Menus.Channel(Model.State, ch.Id);
        }, e => MenuActions.Perform(e.Action!, Model, _openSettings));
        g.DoubleTapped += (_, _) => Model.JoinChannel(ch.Id);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(g, here ? $"{name}, you are here" : name);
        return g;
    }

    private FrameworkElement UserRow(User user)
    {
        var isSelf = user.Session == Model.State.Session;
        var g = Ui.Columns("auto", "*", "auto");
        g.ColumnSpacing = 6;
        g.Background = Brand.Transparent;
        g.Children.Add(AvatarView.For(user, Talking.Of(Model, user), 18).At(0));
        var name = Ui.Text(user.Name, 14, isSelf ? FontWeights.Medium : FontWeights.Normal, isSelf ? Brand.AccentBrush : null);
        var mid = Ui.HStack(6, name);
        if (user.Bridged) mid.Children.Add(Ui.Pill("Classic", Brand.Warn).Tip(Classic.Tooltip));
        g.Children.Add(mid.At(1));
        var right = Ui.HStack(5);
        if (!isSelf && Model.UnreadDirect(user.Session) is var n && n > 0) right.Children.Add(UserGlyphs.Unread(n));
        if (UserGlyphs.LocalVolume(Model, user.Session) is { } lv) right.Children.Add(lv);
        if (CameraBadges.For(Model, user) is { } cam) right.Children.Add(cam);
        right.Children.Add(UserGlyphs.For(user));
        g.Children.Add(right.At(2));
        var session = user.Session;
        g.ContextFlyout = MenuBuilder.Dynamic(() =>
        {
            if (Model.State.Users.Get(session) is { } u) Model.EnsurePermissions(u.Channel);
            Model.EnsurePermissions(Neo.Core.Channel.RootId);
            return Menus.User(Model.State, session);
        }, Pick);
        g.DoubleTapped += (_, _) =>
        {
            if (session != Model.State.Session) Model.ChatTarget = ChatTarget.User(session);
        };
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
        MenuActions.Perform(e.Action!, Model, _openSettings);
    }

    /// <summary>Someone listening to a channel they are not in (yourself: right-click to stop).</summary>
    private FrameworkElement ListenerRow(User user, uint channel)
    {
        var own = user.Session == Model.State.Session;
        var g = Ui.HStack(6,
            new Border { Width = 23, Child = Ui.Icon(Glyph.Listen, 12, own ? Brand.AccentBrush : Brand.Secondary) },
            new TextBlock { Text = user.Name, FontStyle = Windows.UI.Text.FontStyle.Italic, Foreground = Brand.Secondary, VerticalAlignment = VerticalAlignment.Center });
        g.Background = Brand.Transparent;
        g.Tip(own ? "You are listening to this channel" : $"{user.Name} is listening");
        if (own) g.ContextFlyout = new MenuFlyout { Items = { MenuBuilder.Item("Stop listening", () => Model.ToggleListening(channel)) } };
        return g;
    }
}

public static class Talking
{
    /// <summary>The ring a user shows: yours from your own gate, others' from the engine's talking edges.</summary>
    public static VoiceContext? Of(AppModel model, User user) =>
        user.Session == model.State.Session ? (model.SelfTalking ? VoiceContext.Normal : null) : model.Talking.Context(user.Session);
}
