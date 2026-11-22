// The member panel (macos/Sources/NeoUI/MemberInspector.swift): the people in
// your channel (you last) and those listening to it, then the one picked here
// or in the tree, with their state and quick actions. The Members button in
// the title bar collapses it.

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Neo.Core;

namespace Neo.App;

public sealed class MemberPanel : View
{
    private readonly Grid _grid = Ui.Rows("*", "auto", "auto");
    private readonly StackPanel _list = new() { Spacing = 0, Padding = new Thickness(8, 8, 8, 8) };
    private readonly Border _cardHost = new();
    private readonly Dictionary<uint, Border> _rows = [];
    private readonly LocalVolumePopovers _popovers;
    private readonly Action _openSettings;
    private readonly BlobStore _blobs;
    private bool? _selfTalking;
    private User? _cardFor;
    private readonly TextBlock _inChannel = Section("");
    private readonly TextBlock _listening = Section("Listening");

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.Talking), nameof(AppModel.Level), nameof(AppModel.SelectedUser),
        nameof(AppModel.LocalVolumes), nameof(AppModel.SessionVolumes), nameof(AppModel.LocalVolumePopover),
        nameof(AppModel.CameraShown), nameof(AppModel.CameraFocus),
    };

    public MemberPanel(AppServices app) : base(app.Model)
    {
        _openSettings = App.Current.OpenSettings;
        _blobs = app.Blobs;
        // A long comment arrives by its hash after the row and card are drawn.
        _blobs.PhaseChanged += OnBlobPhase;
        _popovers = new LocalVolumePopovers(app.Model, LocalVolumeAnchor.PlaceKind.Inspector);
        _grid.Children.Add(Ui.Scroll(_list).At(0, 0));
        var sep = Ui.Separator().At(0, 1);
        _grid.Children.Add(sep);
        _grid.Children.Add(_cardHost.At(0, 2));
        Refresh(new HashSet<string>());
    }

    public override FrameworkElement Root => _grid;

    private void OnBlobPhase(object? sender, BlobPhaseChangedEventArgs e)
    {
        if (Model.State.Users.Values.Any(u => ProfileActions.CommentHash(u) == e.Hash)) Mark("Blobs");
    }

    public override void Dispose()
    {
        _blobs.PhaseChanged -= OnBlobPhase;
        base.Dispose();
    }

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        if (changed.Count == 1 && changed.Contains(nameof(AppModel.Level)) && _selfTalking == Model.SelfTalking) return;
        _selfTalking = Model.SelfTalking;
        var s = Model.State;
        var me = s.SelfUser;
        var members = me is not null ? Model.Members(me.Channel) : [];
        var keep = new HashSet<uint>();
        var want = new List<UIElement>();
        _inChannel.Text = $"In this channel — {members.Count}";
        want.Add(_inChannel);
        foreach (var u in members) want.Add(Row(u, keep));
        if (me is not null)
        {
            var listeners = s.Users.Values.Where(u => u.Listening.Contains(me.Channel) && u.Channel != me.Channel).ToList();
            listeners.Sort(Tree.UserOrder);
            if (listeners.Count > 0)
            {
                want.Add(_listening);
                foreach (var u in listeners) want.Add(Row(u, keep));
            }
        }
        // In place, so a row (a flyout's anchor) never leaves the tree while it stays.
        for (var i = 0; i < want.Count; i++)
        {
            if (i < _list.Children.Count && ReferenceEquals(_list.Children[i], want[i])) continue;
            var at = _list.Children.IndexOf(want[i]);
            if (at >= 0) _list.Children.RemoveAt(at);
            _list.Children.Insert(i, want[i]);
        }
        while (_list.Children.Count > want.Count) _list.Children.RemoveAt(_list.Children.Count - 1);
        foreach (var k in _rows.Keys.Where(k => !keep.Contains(k)).ToList()) _rows.Remove(k);

        if (Model.SelectedUser is { } sel && s.Users.Get(sel) is { } picked)
        {
            // Rebuilt only when the person or their record changed (not on a volume change).
            if (picked != _cardFor || _cardHost.Child is null || changed.Contains("Blobs")) _cardHost.Child = Card(picked);
            _cardFor = picked;
            _cardHost.Visibility = Visibility.Visible;
            _grid.Children[1].Visibility = Visibility.Visible;
        }
        else
        {
            _cardFor = null;
            _cardHost.Child = null;
            _cardHost.Visibility = Visibility.Collapsed;
            _grid.Children[1].Visibility = Visibility.Collapsed;
        }
        _popovers.Sync(x => _rows.GetValueOrDefault(x));
    }

    private static TextBlock Section(string text)
    {
        var t = Ui.Text(text, 12, FontWeights.SemiBold, Brand.Secondary);
        t.Margin = new Thickness(8, 8, 0, 4);
        return t;
    }

    private Border Row(User user, HashSet<uint> keep)
    {
        var isSelf = user.Session == Model.State.Session;
        var g = Ui.Columns("auto", "*", "auto");
        g.ColumnSpacing = 8;
        g.Children.Add(AvatarView.For(user, Talking.Of(Model, user), 24).At(0));
        var name = Ui.HStack(4, Ui.Text(user.Name, 14, color: isSelf ? Brand.AccentBrush : null));
        if (isSelf) name.Children.Add(Ui.Text("(you)", 14, color: Brand.Secondary));
        var mid = Ui.VStack(0, name);
        if (Comments.Has(user) && CommentSource.Text(user, _blobs) is { Length: > 0 } c)
            mid.Children.Add(Ui.Caption(Markdown.PlainText(c)));
        g.Children.Add(mid.At(1));
        var right = Ui.HStack(5);
        if (UserGlyphs.LocalVolume(Model, user.Session) is { } lv) right.Children.Add(lv);
        if (CameraBadges.For(Model, user) is { } cam) right.Children.Add(cam);
        right.Children.Add(UserGlyphs.For(user));
        g.Children.Add(right.At(2));
        var selected = Model.SelectedUser == user.Session;
        // Kept per user: the local volume flyout stays anchored across refreshes.
        if (!_rows.TryGetValue(user.Session, out var row))
        {
            row = new Border { CornerRadius = new CornerRadius(6), Padding = new Thickness(8, 5, 8, 5) };
            var session = user.Session;
            row.Tapped += (_, _) => Model.SelectedUser = session;
            row.DoubleTapped += (_, _) =>
            {
                if (session != Model.State.Session) Model.ChatTarget = ChatTarget.User(session);
            };
            row.ContextFlyout = MenuBuilder.Dynamic(() =>
            {
                if (Model.State.Users.Get(session) is { } u) Model.EnsurePermissions(u.Channel);
                Model.EnsurePermissions(Neo.Core.Channel.RootId);
                return Menus.User(Model.State, session);
            }, e =>
            {
                if (e.Action is MenuAction.OpenDialog(DialogRoute.LocalVolume(var s)))
                    Model.LocalVolumePopover = new LocalVolumeAnchor(s, LocalVolumeAnchor.PlaceKind.Inspector);
                else MenuActions.Perform(e.Action!, Model, _openSettings);
            });
            _rows[user.Session] = row;
        }
        row.Child = g;
        row.Background = selected ? Brand.Res("SubtleFillColorSecondaryBrush") : Brand.Transparent;
        keep.Add(user.Session);
        return row;
    }

    /// <summary>The picked person: state, comment and quick actions (MemberCard).</summary>
    private FrameworkElement Card(User user)
    {
        var isSelf = user.Session == Model.State.Session;
        var p = Ui.VStack(10);
        p.Padding = new Thickness(14, 12, 14, 14);
        var head = Ui.HStack(10, AvatarView.For(user, Model.Talking.Context(user.Session), 36),
            Ui.VStack(2, Ui.Text(user.Name, 15, FontWeights.SemiBold), Ui.Caption(user.UserId is not null ? "Registered" : "Guest")));
        p.Children.Add(head);
        if (user.Bridged) p.Children.Add(Ui.Notice(Glyph.Unlock, Classic.Tooltip, Brand.WarnBrush));
        if (Comments.Has(user))
        {
            var text = CommentSource.Text(user, _blobs);
            var comment = text is null
                ? Ui.Text(CommentSource.Failed(user, _blobs) ? "The comment could not be loaded." : "Loading the comment…", 13, color: Brand.Secondary) : (FrameworkElement)Ui.Markdown(text, 13, maxLines: 4);
            comment.DoubleTapped += (_, _) => Model.OpenDialog(new DialogRoute.Comment(isSelf ? null : user.Session));
            p.Children.Add(comment.Tip("Double-click to read it all"));
        }
        if (isSelf)
        {
            p.Children.Add(Ui.HStack(8,
                Small(Ui.Button("Edit Comment…", () => Model.OpenDialog(new DialogRoute.Comment(null)))),
                Small(Ui.Button("Change Avatar…", () => Model.OpenDialog(new DialogRoute.Avatar())))));
        }
        else
        {
            var session = user.Session;
            // Keeps itself in step with the stored volume, so a drag is not cut by a refresh.
            p.Children.Add(new LocalVolumeControls(Model, session, compact: false, sliderWidth: 120).Root);
            p.Children.Add(Ui.HStack(8,
                Small(Ui.Button("Message", () => Model.ChatTarget = ChatTarget.User(session))),
                Small(Ui.Button("Info", () => Model.OpenDialog(new DialogRoute.UserInfo(session))))));
        }
        return p;
    }

    private static Button Small(Button b)
    {
        b.Padding = new Thickness(10, 3, 10, 4);
        b.FontSize = 12;
        return b;
    }
}

/// <summary>Comment helpers (CommentEditor.swift CommentText.has).</summary>
public static class Comments
{
    public static bool Has(User u) => ProfileActions.CommentHash(u) is not null || !string.IsNullOrEmpty(u.Comment);
}
