// The identity dialog (the Windows IdentityDialog.cs,
// macos/Sources/NeoUI/IdentityDialog.swift, web IdentityDialog.tsx) over
// Neo.Core's IdentityModel: this computer's key, registering, a link code for
// another device, the key list.

using Neo.Core;

namespace Neo.Linux.App;

public sealed class IdentityBody : LiveDialogBody
{
    private readonly IdentityModel _m;
    private readonly Gtk.Box _root = Ui.VBox(0);
    private uint? _keysFor;
    private bool _loaded;
    private bool _disposed;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State), nameof(AppModel.Identity) };

    public IdentityBody(AppModel model) : base(model)
    {
        _m = new IdentityModel(model);
        _m.PropertyChanged += (_, _) => Mark();
        // The link code's countdown.
        GLib.Functions.TimeoutAdd(GLib.Constants.PRIORITY_DEFAULT, 1000, () =>
        {
            if (_disposed) return false;
            if (_m.Code is not null) Mark();
            return true;
        });
        Refresh();
    }

    public override Gtk.Widget Root => _root;

    public override int Width => 540;

    public override void Dispose()
    {
        _disposed = true;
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
        Ui.Clear(_root);
        _root.Append(Ui.DialogHeader(Icon.Key, "Identity",
            "Your identity is a key pair kept on this computer; there is no password."));

        _root.Append(DialogParts.Header("This computer"));
        var fp = _m.Identity?.Fingerprint;
        var rows = new List<Gtk.Widget> { DialogParts.Row("Fingerprint", DialogParts.Fingerprint(fp, fp is null ? "…" : InfoFormat.Grouped(fp), Model)) };
        if (_m.Identity is { Created: > 0 } id) rows.Add(Ui.ValueRow("Created", Ui.DateTime(id.Created)));
        rows.Add(Ui.ValueRow("Account", _m.AccountLine));
        _root.Append(DialogParts.Group(rows));

        if (_m.Me is { } me && !_m.Registered)
        {
            _root.Append(DialogParts.Header("Register"));
            var p = Ui.VBox(10);
            if (_m.CanSelfRegister == false)
                p.Append(Ui.Notice(Icon.Warning, "This server does not let you register yourself; ask an admin.", "neo-warn"));
            var reg = Ui.Button($"Register as {me.Name}", () => _ = _m.RegisterAsync(), "suggested-action",
                enabled: !_m.Busy && _m.CanSelfRegister != false);
            reg.Halign = Gtk.Align.Start;
            p.Append(reg);
            _root.Append(DialogParts.Card(p));
            _root.Append(DialogParts.Footer(
                "Registering reserves your name and lets you link other devices. Admins can then add you to groups. Already registered in a browser? Create a link code there (Identity and linked browsers), then enter it on this computer’s join form under Advanced."));
        }
        if (_m.Registered)
        {
            _root.Append(DialogParts.Header("Add another device"));
            _root.Append(DialogParts.Card(LinkCodeRow()));
            _root.Append(DialogParts.Footer("Create a one-time code, then enter it on the other device’s join screen. It links that device’s key to your account."));
            _root.Append(DialogParts.Header("Your keys"));
            if (_m.KeysError is { } err)
                _root.Append(DialogParts.Card(Ui.Notice(Icon.Warning, err, "neo-warn")));
            else if (_m.Keys is { } keys)
                _root.Append(DialogParts.Group(keys.Select(KeyRow)));
            else
                _root.Append(DialogParts.Card(Ui.Text("Loading…", "dim-label")));
        }
    }

    private Gtk.Widget LinkCodeRow()
    {
        var left = _m.CodeLeft(Reducer.Now());
        if (_m.Code is { } code && left > 0)
        {
            var t = Ui.Text(code.Code, "monospace title-2", select: true);
            t.TooltipText = $"Link code {code.Code}";
            var expires = Ui.Caption($"expires in {InfoFormat.Span(left)}");
            expires.Hexpand = true;
            expires.Xalign = 1;
            return Ui.HBox(10, t, Ui.CopyButton(code.Code, "Code", Model), expires);
        }
        var b = Ui.Button(_m.Code is null ? "Create Link Code" : "The code expired; create a new one", () => _ = _m.CreateCodeAsync(),
            enabled: !_m.Busy);
        b.Halign = Gtk.Align.Start;
        return b;
    }

    private Gtk.Widget KeyRow(string fingerprint)
    {
        var mine = fingerprint == _m.Identity?.Fingerprint;
        var confirming = _m.ConfirmKey == fingerprint;
        var t = Ui.Text(fingerprint, "monospace caption").Tip(fingerprint);
        t.Hexpand = true;
        var g = Ui.HBox(8, t);
        if (mine) g.Append(Ui.Pill("this computer", "neo-accent"));
        var remove = Ui.Button(_m.RemoveLabel(fingerprint), () => _ = _m.PressRemoveAsync(fingerprint),
            confirming ? "destructive-action" : null, enabled: _m.CanRemove);
        remove.Valign = Gtk.Align.Center;
        var shortFp = fingerprint[..Math.Min(12, fingerprint.Length)];
        if ((_m.Keys?.Count ?? 0) <= 1) remove.TooltipText = "The last key cannot be removed";
        else remove.TooltipText = confirming ? $"Really remove key {shortFp}?" : $"Remove key {shortFp}";
        g.Append(remove);
        return g.Margins(8, 12, 8, 12);
    }
}
