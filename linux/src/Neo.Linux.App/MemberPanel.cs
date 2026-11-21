// The member panel (the Windows MemberPanel.cs, macos MemberInspector.swift):
// the people in your channel (you last) and those listening to it, then the
// one picked here or in the tree, with their state and quick actions. The
// Members button in the header collapses it.

using Neo.Core;

namespace Neo.Linux.App;

public sealed class MemberPanel : View
{
    private readonly Gtk.Box _root = Ui.VBox(0);
    private readonly Gtk.ListBox _list = Gtk.ListBox.New();
    private readonly Gtk.Separator _separator = Ui.Separator();
    private readonly Gtk.Box _cardHost = Ui.VBox(0);
    private readonly Dictionary<uint, Gtk.ListBoxRow> _rows = [];
    private readonly List<uint?> _keys = [];
    private readonly LocalVolumePopovers _popovers;
    private readonly BlobStore _blobs;
    private LocalVolumeControls? _cardVolume;
    private bool? _selfTalking;
    private User? _cardFor;
    private bool _syncing;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.Talking), nameof(AppModel.Level), nameof(AppModel.SelectedUser),
        nameof(AppModel.LocalVolumes), nameof(AppModel.SessionVolumes), nameof(AppModel.LocalVolumePopover), nameof(AppModel.CameraShown), nameof(AppModel.CameraFocus),
    };

    public MemberPanel(AppServices app) : base(app.Model)
    {
        _blobs = app.Blobs;
        // A long comment arrives by its hash after the row and card are drawn.
        _blobs.PhaseChanged += OnBlobPhase;
        _list.AddCssClass("navigation-sidebar");
        _list.SelectionMode = Gtk.SelectionMode.Single;
        _list.ActivateOnSingleClick = false;
        _list.OnRowSelected += (_, e) =>
        {
            if (_syncing || e.Row is null) return;
            var i = e.Row.GetIndex();
            if (i >= 0 && i < _keys.Count && _keys[i] is { } s) Model.SelectedUser = s;
        };
        _list.OnRowActivated += (_, e) =>
        {
            var i = e.Row.GetIndex();
            if (i >= 0 && i < _keys.Count && _keys[i] is { } s && s != Model.State.Session) Model.ChatTarget = ChatTarget.User(s);
        };
        _root.Append(Ui.Scroll(_list));
        _root.Append(_separator);
        _root.Append(_cardHost);
        _root.AddCssClass("neo-members");
        _root.WidthRequest = 230;
        _popovers = new LocalVolumePopovers(app.Model, LocalVolumeAnchor.PlaceKind.Inspector, _list, Gtk.PositionType.Left);
        Refresh(new HashSet<string>());
    }

    public override Gtk.Widget Root => _root;

    /// <summary>Test mode: where the local volume popover points, and its row (list coordinates).</summary>
    public (Gdk.Rectangle Pointing, Gdk.Rectangle? Row)? VolumePopoverWhere() => _popovers.Where(s => _rows.GetValueOrDefault(s));

    private void OnBlobPhase(object? sender, BlobPhaseChangedEventArgs e)
    {
        if (Model.State.Users.Values.Any(u => ProfileActions.CommentHash(u) == e.Hash)) Mark("Blobs");
    }

    public override void Dispose()
    {
        _blobs.PhaseChanged -= OnBlobPhase;
        _cardVolume?.Dispose();
        base.Dispose();
    }

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        if (changed.Count == 1 && changed.Contains(nameof(AppModel.Level)) && _selfTalking == Model.SelfTalking) return;
        _selfTalking = Model.SelfTalking;
        var s = Model.State;
        var me = s.SelfUser;
        var members = me is not null ? Model.Members(me.Channel) : [];
        if (!(changed.Count == 1 && changed.Contains(nameof(AppModel.LocalVolumePopover))))
        {
            Ui.RemoveRows(_list);
            _rows.Clear();
            _keys.Clear();
            Section($"In this channel — {members.Count}");
            foreach (var u in members) Row(u);
            if (me is not null)
            {
                var listeners = s.Users.Values.Where(u => u.Listening.Contains(me.Channel) && u.Channel != me.Channel).ToList();
                listeners.Sort(Tree.UserOrder);
                if (listeners.Count > 0)
                {
                    Section("Listening");
                    foreach (var u in listeners) Row(u);
                }
            }
            _syncing = true;
            if (Model.SelectedUser is { } sel && _rows.TryGetValue(sel, out var row)) _list.SelectRow(row);
            else _list.UnselectAll();
            _syncing = false;
        }

        if (Model.SelectedUser is { } picked && s.Users.Get(picked) is { } user)
        {
            // Rebuilt only when the person or their record changed (not on a volume change).
            if (user != _cardFor || _cardHost.GetFirstChild() is null || changed.Contains("Blobs"))
            {
                _cardVolume?.Dispose();
                _cardVolume = null;
                GirLifetime.Clear(_cardHost);
                _cardHost.Append(Card(user));
            }
            _cardFor = user;
            _cardHost.Visible = true;
            _separator.Visible = true;
        }
        else
        {
            _cardFor = null;
            _cardVolume?.Dispose();
            _cardVolume = null;
            GirLifetime.Clear(_cardHost);
            _cardHost.Visible = false;
            _separator.Visible = false;
        }
        _popovers.Sync(x => _rows.GetValueOrDefault(x));
    }

    private void Section(string text)
    {
        var row = Gtk.ListBoxRow.New();
        row.Child = Ui.Text(text, "neo-section");
        row.Selectable = false;
        row.Activatable = false;
        _list.Append(row);
        _keys.Add(null);
    }

    private void Row(User user)
    {
        var isSelf = user.Session == Model.State.Session;
        var g = Ui.HBox(8);
        g.Append(AvatarView.For(user, Talking.Of(Model, user), 26));
        var name = Ui.HBox(4, Ui.Text(user.Name, isSelf ? "neo-accent" : null));
        if (isSelf) name.Append(Ui.Text("(you)", "dim-label"));
        var mid = Ui.VBox(0, name);
        mid.Hexpand = true;
        mid.Valign = Gtk.Align.Center;
        if (Comments.Has(user) && CommentSource.Text(user, _blobs) is { Length: > 0 } c)
            mid.Append(Ui.Caption(Markdown.PlainText(c)));
        g.Append(mid);
        if (UserGlyphs.LocalVolume(Model, user.Session) is { } lv) g.Append(lv);
        if (CameraBadges.For(Model, user) is { } cam) g.Append(cam);
        g.Append(UserGlyphs.For(user));
        var session = user.Session;
        Ui.OnContext(g, (x, y) =>
        {
            if (Model.State.Users.Get(session) is { } u) Model.EnsurePermissions(u.Channel);
            Model.EnsurePermissions(Neo.Core.Channel.RootId);
            var entries = Menus.User(Model.State, session);
            if (entries.Count == 0) return;
            double px = x, py = y;
            if (g.ComputePoint(_list, new Graphene.Point { X = (float)x, Y = (float)y }, out var p))
            {
                px = p.X;
                py = p.Y;
            }
            MenuPopover.ShowAt(_list, px, py, entries, e =>
            {
                if (e.Action is MenuAction.OpenDialog(DialogRoute.LocalVolume(var lvs)))
                    Model.LocalVolumePopover = new LocalVolumeAnchor(lvs, LocalVolumeAnchor.PlaceKind.Inspector);
                else MenuActions.Perform(e.Action!, Model, () => NeoApp.Current?.OpenSettings(null));
            });
        });
        var row = Gtk.ListBoxRow.New();
        row.Child = g;
        _list.Append(row);
        _keys.Add(session);
        _rows[session] = row;
    }

    /// <summary>The picked person: state, comment and quick actions (MemberCard).</summary>
    private Gtk.Widget Card(User user)
    {
        var isSelf = user.Session == Model.State.Session;
        var p = Ui.VBox(10).Margins(12, 14, 14, 14);
        var head = Ui.HBox(10, AvatarView.For(user, Model.Talking.Context(user.Session), 40),
            Ui.VBox(2, Ui.Text(user.Name, "title-4"), Ui.Caption(user.UserId is not null ? "Registered" : "Guest")));
        p.Append(head);
        if (user.Bridged) p.Append(Ui.Notice(Icon.Unlock, Classic.Tooltip, "neo-warn"));
        if (Comments.Has(user))
        {
            var text = CommentSource.Text(user, _blobs);
            Gtk.Widget comment = text is null
                ? Ui.Text(CommentSource.Failed(user, _blobs) ? "The comment could not be loaded." : "Loading the comment…", "dim-label", wrap: true)
                : Ui.Markdown(text, maxLines: 4);
            comment.TooltipText = "Double-click to read it all";
            var session = user.Session;
            Ui.OnClick(comment, (n, _, _) =>
            {
                if (n == 2) Model.OpenDialog(new DialogRoute.Comment(isSelf ? null : session));
            });
            p.Append(comment);
        }
        if (isSelf)
        {
            p.Append(Ui.HBox(8,
                Ui.Button("Edit Comment…", () => Model.OpenDialog(new DialogRoute.Comment(null)), "pill small"),
                Ui.Button("Change Avatar…", () => Model.OpenDialog(new DialogRoute.Avatar()), "pill small")));
        }
        else
        {
            var session = user.Session;
            // Keeps itself in step with the stored volume, so a drag is not cut by a refresh.
            _cardVolume = new LocalVolumeControls(Model, session, compact: false, sliderWidth: 110);
            p.Append(_cardVolume.Root);
            p.Append(Ui.HBox(8,
                Ui.Button("Message", () => Model.ChatTarget = ChatTarget.User(session), "pill small"),
                Ui.Button("Info", () => Model.OpenDialog(new DialogRoute.UserInfo(session)), "pill small")));
        }
        return p;
    }
}
