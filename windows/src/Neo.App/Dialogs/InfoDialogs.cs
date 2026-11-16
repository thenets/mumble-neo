// Server information, encryption details and the Classic warning
// (macos/Sources/NeoUI/InfoDialogs.swift; web ServerInfoDialog.tsx and
// EncryptionDialog.tsx). The Classic warning is the native dialog behind the
// chat's not-end-to-end-encrypted bar.

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Neo.Core;

namespace Neo.App;

public static class InfoRows
{
    /// <summary>Info rows as label / value lines (monospaced and copyable where marked).</summary>
    public static IEnumerable<UIElement> For(IEnumerable<InfoRow> rows, AppModel model)
    {
        foreach (var r in rows)
        {
            if (!r.Copyable)
            {
                yield return Ui.ValueRow(r.Label, r.Value);
                continue;
            }
            var v = Ui.Mono(r.Value);
            v.MaxLines = 3;
            v.MaxWidth = 300;
            v.TextAlignment = TextAlignment.Right;
            yield return Ui.Row(r.Label, Ui.HStack(6, v, Ui.CopyButton(r.Value, r.Label, model)));
        }
    }
}

public sealed class ServerInfoBody : LiveDialogBody
{
    private readonly StackPanel _root = new() { Spacing = 0 };

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State), nameof(AppModel.Stats) };

    public ServerInfoBody(AppModel model) : base(model) => Refresh();

    public override FrameworkElement Root => _root;

    public override double Width => 540;

    protected override void Refresh()
    {
        var s = Model.State;
        var info = Model.ServerInfo;
        _root.Children.Clear();
        _root.Children.Add(Ui.DialogHeader(Glyph.Server, ServerInfoRows.Title(s.Config, info), ServerInfoRows.Subtitle(info) ?? Model.Address));
        if (s.WelcomeText.Trim().Length > 0)
        {
            _root.Children.Add(Ui.Header("Welcome"));
            _root.Children.Add(Ui.Card(Ui.Markdown(s.WelcomeText), 12));
        }
        _root.Children.Add(Ui.Header("Server"));
        if (info is not null)
            _root.Children.Add(Ui.Group(InfoRows.For(ServerInfoRows.Server(info, s.Users.Count, s.Config, Reducer.Now()), Model)));
        else
            _root.Children.Add(Ui.Card(Ui.Text("The server's details are known once connected.", 14, color: Brand.Secondary, wrap: true), 12));
        _root.Children.Add(Ui.Header("This connection"));
        var conn = new List<UIElement>
        {
            Ui.ValueRow("Transport", Model.Stats is { } st ? (st.Transport == TransportPath.Quic ? "QUIC (WebTransport)" : "WebSocket relay") : "—"),
        };
        if (Model.Stats?.RttMs is { } r) conn.Add(Ui.ValueRow("Round trip", $"{Math.Round(r)} ms"));
        if (Model.Stats?.FallbackReason is { } why) conn.Add(Ui.ValueRow("Why the relay", why));
        conn.Add(Ui.ValueRow("Voice", Classic.Audience(s).Count == 0 ? "End-to-end encrypted" : "Not end-to-end encrypted in your channel"));
        _root.Children.Add(Ui.Group(conn));
        if (s.Config is { } c)
        {
            _root.Children.Add(Ui.Header("Limits"));
            _root.Children.Add(Ui.Group(InfoRows.For(ServerInfoRows.Limits(c), Model)));
        }
    }
}

public sealed class EncryptionBody : LiveDialogBody
{
    private readonly StackPanel _root = new() { Spacing = 0 };

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.Stats), nameof(AppModel.Identity), nameof(AppModel.Talking),
    };

    public EncryptionBody(AppModel model) : base(model) => Refresh();

    public override FrameworkElement Root => _root;

    public override double Width => 540;

    protected override void Refresh()
    {
        var s = Model.State;
        var rows = EncryptionInfo.Rows(s);
        var e2e = Classic.Audience(s).Count == 0;
        _root.Children.Clear();
        _root.Children.Add(Ui.DialogHeader(e2e ? Glyph.Shield : Glyph.Unlock, "Encryption Details", EncryptionInfo.Description(s),
            e2e ? Brand.SpeakingBrush : Brand.WarnBrush));
        _root.Children.Add(Ui.Card(e2e
            ? Ui.Notice(Glyph.Lock, EncryptionInfo.E2eeNotice, Brand.Primary)
            : Ui.Notice(Glyph.Warning, $"{Classic.Warning} {EncryptionInfo.ClassicNotice}", Brand.WarnBrush), 12));

        _root.Children.Add(Ui.Header("Classic Mumble clients"));
        if (rows.Count == 0)
        {
            _root.Children.Add(Ui.Card(Ui.Text(EncryptionInfo.NoClassic, 14, color: Brand.Secondary, wrap: true), 12));
        }
        else
        {
            _root.Children.Add(Ui.Group(rows.Select(r =>
            {
                var g = Ui.Columns("auto", "*", "auto");
                g.ColumnSpacing = 8;
                g.Children.Add(AvatarView.For(r.User, Model.Talking.Context(r.User.Session), 22).At(0));
                g.Children.Add(Ui.VStack(1, Ui.Text(r.User.Name, 14, FontWeights.SemiBold), Ui.Caption(r.WhereText)).At(1));
                g.Children.Add(Ui.Pill(r.Tag, r.Via is null ? Windows.UI.Color.FromArgb(255, 128, 128, 128) : Brand.Warn, 0.18).Tip(Classic.Tooltip).At(2));
                return (UIElement)g;
            })));
        }
        _root.Children.Add(Ui.Footer(EncryptionInfo.ClassicHint));

        _root.Children.Add(Ui.Header("This PC"));
        var fp = Model.Identity?.Fingerprint;
        var fpText = Ui.Mono(fp is null ? "…" : InfoFormat.Fingerprint(fp));
        fpText.TextAlignment = TextAlignment.Right;
        fpText.MaxWidth = 280;
        var fpRow = Ui.HStack(6, fpText);
        if (fp is not null) fpRow.Children.Add(Ui.CopyButton(fp, "Fingerprint", Model));
        var mine = new List<UIElement>
        {
            Ui.Row("Fingerprint (SHA-256)", fpRow),
            Ui.ValueRow("Verified peer keys", $"{Model.Stats?.E2eePeersVerified ?? 0}"),
        };
        if (Model.Stats?.E2eePeersFailed is int failed && failed > 0) mine.Add(Ui.ValueRow("Failed peer keys", $"{failed}", color: Brand.WarnBrush));
        mine.Add(Ui.ValueRow("Text and files", EncryptionInfo.TextAndFiles));
        _root.Children.Add(Ui.Group(mine));
    }
}

public sealed class ClassicWarningBody : LiveDialogBody
{
    private readonly StackPanel _root = new() { Spacing = 12 };

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State), nameof(AppModel.Talking) };

    public ClassicWarningBody(AppModel model) : base(model) => Refresh();

    public override FrameworkElement Root => _root;

    protected override void Refresh()
    {
        var rows = EncryptionInfo.Rows(Model.State).Where(r => r.Via is not null).ToList();
        _root.Children.Clear();
        _root.Children.Add(Ui.DialogHeader(Glyph.Unlock, "Not end-to-end encrypted", "The server can hear this channel.", Brand.WarnBrush));
        _root.Children.Add(Ui.Text(
            "Classic Mumble clients connect through a bridge in the server, which encrypts and decrypts their audio for them. While one of them can hear your channel, so can the server: its process, its host and its operator.",
            14, wrap: true));
        var list = Ui.VStack(6);
        if (rows.Count == 0) list.Children.Add(Ui.Text("Nobody using a classic client can hear your channel now.", 14, color: Brand.Secondary, wrap: true));
        foreach (var r in rows)
        {
            var g = Ui.Columns("auto", "*", "auto");
            g.ColumnSpacing = 8;
            g.Children.Add(AvatarView.For(r.User, Model.Talking.Context(r.User.Session), 22).At(0));
            g.Children.Add(Ui.Text(r.User.Name).At(1));
            g.Children.Add(Ui.Text(r.WhereText, 14, color: Brand.Secondary).At(2));
            list.Children.Add(g);
        }
        _root.Children.Add(list);
        var more = Ui.Button("Encryption Details…", () => Model.OpenDialog(new DialogRoute.Encryption()));
        more.HorizontalAlignment = HorizontalAlignment.Right;
        _root.Children.Add(more);
    }
}
