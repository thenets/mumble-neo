// The identity dialog (macos/Sources/NeoUI/IdentityDialog.swift, web
// IdentityDialog.tsx) over Neo.Core's IdentityModel: this PC's key,
// registering, a link code for another device, the key list.

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Neo.Core;

namespace Neo.App;

public sealed class IdentityBody : LiveDialogBody
{
    private readonly IdentityModel _m;
    private readonly StackPanel _root = new() { Spacing = 0 };
    private readonly DispatcherTimer _tick = new() { Interval = TimeSpan.FromSeconds(1) };
    private uint? _keysFor;
    private bool _loaded;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State), nameof(AppModel.Identity) };

    public IdentityBody(AppModel model) : base(model)
    {
        _m = new IdentityModel(model);
        _m.PropertyChanged += (_, _) => Mark();
        _tick.Tick += (_, _) =>
        {
            if (_m.Code is not null) Mark();
        };
        _tick.Start();
        Refresh();
    }

    public override FrameworkElement Root => _root;

    public override double Width => 540;

    public override void Dispose()
    {
        _tick.Stop();
        base.Dispose();
    }

    protected override void Refresh()
    {
        // The key list follows your account (the Mac's .task(id: me.userId)).
        if (!_loaded || _m.Me?.UserId != _keysFor)
        {
            _loaded = true;
            _keysFor = _m.Me?.UserId;
            _ = _m.LoadKeysAsync();
        }
        _root.Children.Clear();
        _root.Children.Add(Ui.DialogHeader(Glyph.Key, "Identity",
            "Your identity is a key pair kept on this PC; there is no password."));

        _root.Children.Add(Ui.Header("This PC"));
        var fp = _m.Identity?.Fingerprint;
        var fpText = Ui.Mono(fp is null ? "…" : InfoFormat.Grouped(fp));
        fpText.TextAlignment = TextAlignment.Right;
        var fpRow = Ui.HStack(6, fpText);
        if (fp is not null) fpRow.Children.Add(Ui.CopyButton(fp, "Fingerprint", Model));
        var rows = new List<UIElement> { Ui.Row("Fingerprint", fpRow) };
        if (_m.Identity is { Created: > 0 } id) rows.Add(Ui.ValueRow("Created", Ui.DateTime(id.Created)));
        rows.Add(Ui.ValueRow("Account", _m.AccountLine));
        _root.Children.Add(Ui.Group(rows));

        if (_m.Me is { } me && !_m.Registered)
        {
            _root.Children.Add(Ui.Header("Register"));
            var p = Ui.VStack(10);
            if (_m.CanSelfRegister == false)
                p.Children.Add(Ui.Notice(Glyph.Warning, "This server does not let you register yourself; ask an admin.", Brand.WarnBrush));
            var reg = Ui.Button($"Register as {me.Name}", () => _ = _m.RegisterAsync(), accent: true);
            reg.IsEnabled = !_m.Busy && _m.CanSelfRegister != false;
            p.Children.Add(reg);
            _root.Children.Add(Ui.Card(p, 12));
            _root.Children.Add(Ui.Footer(
                "Registering reserves your name and lets you link other devices. Admins can then add you to groups. Already registered in a browser? Create a link code there (Identity and linked browsers), then enter it on this PC’s join form under Advanced."));
        }
        if (_m.Registered)
        {
            _root.Children.Add(Ui.Header("Add another device"));
            _root.Children.Add(Ui.Card(LinkCodeRow(), 12));
            _root.Children.Add(Ui.Footer("Create a one-time code, then enter it on the other device’s join screen. It links that device’s key to your account."));
            _root.Children.Add(Ui.Header("Your keys"));
            if (_m.KeysError is { } err)
                _root.Children.Add(Ui.Card(Ui.Notice(Glyph.Warning, err, Brand.WarnBrush), 12));
            else if (_m.Keys is { } keys)
                _root.Children.Add(Ui.Group(keys.Select(KeyRow)));
            else
                _root.Children.Add(Ui.Card(Ui.Text("Loading…", 14, color: Brand.Secondary), 12));
        }
    }

    private FrameworkElement LinkCodeRow()
    {
        var left = _m.CodeLeft(Reducer.Now());
        if (_m.Code is { } code && left > 0)
        {
            var g = Ui.Columns("auto", "auto", "*", "auto");
            g.ColumnSpacing = 10;
            var t = Ui.Mono(code.Code, 22, wrap: false);
            t.FontWeight = FontWeights.SemiBold;
            g.Children.Add(t.Named($"Link code {code.Code}").At(0));
            g.Children.Add(Ui.CopyButton(code.Code, "Code", Model).At(1));
            g.Children.Add(Ui.Caption($"expires in {InfoFormat.Span(left)}").At(3));
            return g;
        }
        var b = Ui.Button(_m.Code is null ? "Create Link Code" : "The code expired; create a new one", () => _ = _m.CreateCodeAsync());
        b.IsEnabled = !_m.Busy;
        return b;
    }

    private UIElement KeyRow(string fingerprint)
    {
        var mine = fingerprint == _m.Identity?.Fingerprint;
        var confirming = _m.ConfirmKey == fingerprint;
        var g = Ui.Columns("*", "auto", "auto");
        g.ColumnSpacing = 8;
        var t = Ui.Mono(fingerprint, 12, wrap: false);
        t.TextTrimming = TextTrimming.CharacterEllipsis;
        g.Children.Add(t.Tip(fingerprint).At(0));
        if (mine) g.Children.Add(Ui.Pill("this PC", Brand.Accent, 0.18).At(1));
        var remove = Ui.Button(_m.RemoveLabel(fingerprint), () => _ = _m.PressRemoveAsync(fingerprint));
        remove.IsEnabled = _m.CanRemove;
        if (confirming)
        {
            remove.Background = Brand.DangerBrush;
            remove.Foreground = Brand.White;
        }
        if ((_m.Keys?.Count ?? 0) <= 1) remove.Tip("The last key cannot be removed");
        remove.Named(confirming ? $"Really remove key {fingerprint[..Math.Min(12, fingerprint.Length)]}?" : $"Remove key {fingerprint[..Math.Min(12, fingerprint.Length)]}");
        g.Children.Add(remove.At(2));
        return g;
    }
}
