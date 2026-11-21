// User information (the Windows UserInfoDialog.cs,
// macos/Sources/NeoUI/UserInfoDialog.swift, web UserInfoDialog.tsx) over
// Neo.Core's UserInfoModel, with line charts of the last two minutes of
// ping, loss and bandwidth.

using Neo.Core;

namespace Neo.Linux.App;

public sealed class UserInfoBody : LiveDialogBody
{
    private readonly UserInfoModel _m;
    private readonly CancellationTokenSource _poll = new();
    private readonly Gtk.Box _root = Ui.VBox(0);
    private readonly Gtk.Box _head = Ui.VBox(6);
    private readonly Gtk.Box _body = Ui.VBox(0);
    private readonly LineChart _ping = new("Ping", "ms");
    private readonly LineChart _loss = new("Loss", "%");
    private readonly LineChart _bandwidth = new("Bandwidth", "kbit/s");
    private readonly Gtk.Box _chartsCard;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State), nameof(AppModel.Talking) };

    public UserInfoBody(AppModel model, uint session) : base(model)
    {
        _m = new UserInfoModel(model, session);
        _m.PropertyChanged += (_, _) => Mark();
        _chartsCard = DialogParts.Card(Ui.VBox(14, _ping.Root, _loss.Root, _bandwidth.Root));
        _root.Append(_head);
        _root.Append(_body);
        _ = _m.PollAsync(_poll.Token);
        Refresh();
    }

    public override Gtk.Widget Root => _root;

    public override int Width => 560;

    /// <summary>
    /// A fixed height: the body is only "Loading…" when the dialog is
    /// presented, and an AdwDialog that does not follow its content keeps the
    /// height it had then (the charts and tables arrived into a 225 px
    /// sheet). As tall as the window allows, the rest scrolls.
    /// </summary>
    public override int Height => 720;

    public override void Dispose()
    {
        _poll.Cancel();
        base.Dispose();
    }

    protected override void Refresh()
    {
        var user = _m.User;
        Ui.Clear(_head);
        var face = user is not null
            ? AvatarView.For(user, Model.Talking.Context(user.Session), 40)
            : Ui.Icon(Icon.Person, 30, "dim-label");
        var where = user is not null ? $"in {Tree.ChannelPath(Model.State.Channels, user.Channel)}" : "has left the server";
        var top = Ui.HBox(12, face, Ui.VBox(2, Ui.Text(_m.Name, "title-3"), Ui.Text(where, "dim-label", wrap: true)).Expand());
        top.MarginBottom = 6;
        _head.Append(top);
        if (user is not null && UserInfoModel.Flags(user) is { Count: > 0 } flags)
        {
            var tags = Ui.HBox(6);
            foreach (var f in flags) tags.Append(Ui.Pill(f, "dim-label"));
            _head.Append(tags);
        }

        Ui.Clear(_body);
        if (user?.Bridged == true)
        {
            _body.Append(DialogParts.Card(Ui.Notice(Icon.Unlock,
                $"Classic Mumble client. {Classic.Tooltip} The server’s bridge does their end-to-end encryption, so nothing said where they can hear it is end-to-end encrypted.",
                "neo-warn")));
        }
        if (_m.Error is { } err) _body.Append(DialogParts.Card(Ui.Notice(Icon.Warning, err, "neo-warn")));
        if (_m.Stats is { } s)
        {
            _body.Append(DialogParts.Header("Last two minutes"));
            UpdateCharts();
            _body.Append(_chartsCard);
            _body.Append(DialogParts.Header("Identity"));
            _body.Append(DialogParts.Group(DialogParts.InfoRows(UserInfoModel.IdentityRows(s, user), Model)));
            _body.Append(DialogParts.Header("Connection"));
            _body.Append(DialogParts.Group(DialogParts.InfoRows(UserInfoModel.ConnectionRows(s), Model)));
            _body.Append(DialogParts.Header("Voice packets"));
            _body.Append(DialogParts.Card(PacketTable(UserInfoModel.PacketRows(s))));
            _body.Append(DialogParts.Footer(
                $"“To {_m.Name}” is what their client received; “To server” is what the server received from them. Refreshes every 2 s."));
        }
        else if (_m.Error is null)
        {
            _body.Append(DialogParts.Card(Ui.Text("Loading…", "dim-label")));
        }
    }

    private void UpdateCharts()
    {
        var samples = _m.History.Samples;
        var to = $"To {_m.Name}";
        if (samples.Count < 2)
        {
            _ping.Set([], "Collecting samples…", legend: false);
            _loss.Set([], "Collecting samples…", legend: false);
            _bandwidth.Set([], "Collecting samples…", legend: false);
            return;
        }
        _ping.Set(
        [
            new LineChart.Series(to, Brand.Accent, samples.Select(x => (x.T, x.PingMs)).ToList()),
            new LineChart.Series("Server", Brand.Speaking, samples.Select(x => (x.T, x.ServerPingMs)).ToList()),
        ]);
        _loss.Set(
        [
            new LineChart.Series(to, Brand.Accent, samples.Select(x => (x.T, x.LossToClient)).ToList()),
            new LineChart.Series("Server", Brand.Speaking, samples.Select(x => (x.T, x.LossToServer)).ToList()),
        ], "No voice packets counted yet");
        _bandwidth.Set([new LineChart.Series("kbit/s", Brand.Accent, samples.Select(x => (x.T, (double?)x.Kbps)).ToList(), Fill: true)], legend: false);
    }

    private Gtk.Grid PacketTable(List<(string Measure, string ToClient, string ToServer)> rows)
    {
        var g = Gtk.Grid.New();
        g.ColumnSpacing = 16;
        g.RowSpacing = 4;
        void Add(int row, Gtk.Widget a, Gtk.Widget b, Gtk.Widget c)
        {
            b.Hexpand = true;
            c.Hexpand = true;
            g.Attach(a, 0, row, 1, 1);
            g.Attach(b, 1, row, 1, 1);
            g.Attach(c, 2, row, 1, 1);
        }
        Add(0, Ui.Text(""), Ui.Text($"To {_m.Name}", "heading"), Ui.Text("To server", "heading"));
        var i = 1;
        foreach (var (m, a, b) in rows) Add(i++, Ui.Text(m, "dim-label"), Ui.Text(a, "numeric"), Ui.Text(b, "numeric"));
        return g;
    }
}
