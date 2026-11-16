// User information (macos/Sources/NeoUI/UserInfoDialog.swift, web
// UserInfoDialog.tsx) over Neo.Core's UserInfoModel, with line charts of the
// last two minutes of ping, loss and bandwidth.

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Neo.Core;

namespace Neo.App;

public sealed class UserInfoBody : LiveDialogBody
{
    private readonly UserInfoModel _m;
    private readonly CancellationTokenSource _poll = new();
    private readonly StackPanel _root = new() { Spacing = 0 };
    private readonly StackPanel _head = new() { Spacing = 6 };
    private readonly StackPanel _body = new() { Spacing = 0 };
    private readonly LineChart _ping = new("Ping", "ms");
    private readonly LineChart _loss = new("Loss", "%");
    private readonly LineChart _bandwidth = new("Bandwidth", "kbit/s");
    private readonly StackPanel _charts;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State), nameof(AppModel.Talking) };

    public UserInfoBody(AppModel model, uint session) : base(model)
    {
        _m = new UserInfoModel(model, session);
        _m.PropertyChanged += (_, _) => Mark();
        _charts = Ui.VStack(14, _ping.Root, _loss.Root, _bandwidth.Root);
        _root.Children.Add(_head);
        _root.Children.Add(_body);
        _ = _m.PollAsync(_poll.Token);
        Refresh();
    }

    public override FrameworkElement Root => _root;

    public override double Width => 560;

    public override void Dispose()
    {
        _poll.Cancel();
        base.Dispose();
    }

    protected override void Refresh()
    {
        var user = _m.User;
        _head.Children.Clear();
        var top = Ui.Columns("auto", "*");
        top.ColumnSpacing = 12;
        top.Margin = new Thickness(0, 0, 0, 6);
        top.Children.Add((user is not null
            ? (FrameworkElement)AvatarView.For(user, Model.Talking.Context(user.Session), 40)
            : Ui.Icon(Glyph.Person, 30, Brand.Secondary)).At(0));
        top.Children.Add(Ui.VStack(2, Ui.Text(_m.Name, 18, FontWeights.SemiBold),
            Ui.Text(user is not null ? $"in {Tree.ChannelPath(Model.State.Channels, user.Channel)}" : "has left the server", 13, color: Brand.Secondary)).At(1));
        _head.Children.Add(top);
        if (user is not null && UserInfoModel.Flags(user) is { Count: > 0 } flags)
        {
            var tags = Ui.HStack(6);
            foreach (var f in flags) tags.Children.Add(Ui.Pill(f, Windows.UI.Color.FromArgb(255, 128, 128, 128), 0.15, 12));
            _head.Children.Add(tags);
        }

        _body.Children.Clear();
        if (user?.Bridged == true)
        {
            _body.Children.Add(Ui.Card(Ui.Notice(Glyph.Unlock,
                $"Classic Mumble client. {Classic.Tooltip} The server’s bridge does their end-to-end encryption, so nothing said where they can hear it is end-to-end encrypted.",
                Brand.WarnBrush), 12));
        }
        if (_m.Error is { } err) _body.Children.Add(Ui.Card(Ui.Notice(Glyph.Warning, err, Brand.WarnBrush), 12));
        if (_m.Stats is { } s)
        {
            _body.Children.Add(Ui.Header("Last two minutes"));
            UpdateCharts();
            if (_charts.Parent is Panel p) p.Children.Remove(_charts);
            _body.Children.Add(Ui.Card(_charts, 12));
            _body.Children.Add(Ui.Header("Identity"));
            _body.Children.Add(Ui.Group(InfoRows.For(UserInfoModel.IdentityRows(s, user), Model)));
            _body.Children.Add(Ui.Header("Connection"));
            _body.Children.Add(Ui.Group(InfoRows.For(UserInfoModel.ConnectionRows(s), Model)));
            _body.Children.Add(Ui.Header("Voice packets"));
            _body.Children.Add(Ui.Card(PacketTable(UserInfoModel.PacketRows(s)), 12));
            _body.Children.Add(Ui.Footer(
                $"“To {_m.Name}” is what their client received; “To server” is what the server received from them. Refreshes every 2 s."));
        }
        else if (_m.Error is null)
        {
            _body.Children.Add(Ui.Card(Ui.Text("Loading…", 14, color: Brand.Secondary), 12));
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

    private Grid PacketTable(List<(string Measure, string ToClient, string ToServer)> rows)
    {
        var g = Ui.Columns("auto", "*", "*");
        g.ColumnSpacing = 16;
        g.RowSpacing = 4;
        void Add(int row, UIElement a, UIElement b, UIElement c)
        {
            g.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            g.Children.Add(((FrameworkElement)a).At(0, row));
            g.Children.Add(((FrameworkElement)b).At(1, row));
            g.Children.Add(((FrameworkElement)c).At(2, row));
        }
        Add(0, Ui.Text(""), Ui.Text($"To {_m.Name}", 13, FontWeights.SemiBold), Ui.Text("To server", 13, FontWeights.SemiBold));
        var i = 1;
        foreach (var (m, a, b) in rows) Add(i++, Ui.Text(m, 13, color: Brand.Secondary), Ui.Text(a, 13), Ui.Text(b, 13));
        return g;
    }
}
