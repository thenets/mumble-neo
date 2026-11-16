// Server information, encryption details and the Classic warning (the
// Windows InfoDialogs.cs, macos/Sources/NeoUI/InfoDialogs.swift; web
// ServerInfoDialog.tsx and EncryptionDialog.tsx). The Classic warning is the
// native dialog behind the chat's not-end-to-end-encrypted bar. Also the
// section pieces the dialogs share (DialogParts: the Windows Ui.Header,
// Footer, Card, Group and Row).

using Neo.Core;

namespace Neo.Linux.App;

/// <summary>The sections of a dialog: a heading, a boxed list or a card, a footnote.</summary>
public static class DialogParts
{
    /// <summary>A section heading above a group.</summary>
    public static Gtk.Label Header(string text)
    {
        var l = Ui.Text(text, "heading", wrap: true);
        l.MarginTop = 18;
        l.MarginBottom = 8;
        return l;
    }

    /// <summary>A footnote under a group.</summary>
    public static Gtk.Label Footer(string text)
    {
        var l = Ui.Caption(text, wrap: true);
        l.MarginTop = 6;
        return l;
    }

    /// <summary>A card (libadwaita's "card") holding one widget, padded.</summary>
    public static Gtk.Box Card(Gtk.Widget child, int padding = 12)
    {
        child.Margins(padding);
        var b = Ui.VBox(0, child);
        b.AddCssClass("card");
        return b;
    }

    /// <summary>Rows in a boxed list.</summary>
    public static Gtk.ListBox Group(IEnumerable<Gtk.Widget> rows) => Ui.BoxedList(rows.ToArray());

    /// <summary>A row with a label and a control at its end (the Windows Ui.Row).</summary>
    public static Adw.ActionRow Row(string label, Gtk.Widget control, string? sub = null)
    {
        var r = Adw.ActionRow.New();
        r.Title = Ui.Escape(label);
        if (sub is not null) r.Subtitle = Ui.Escape(sub);
        control.Valign = Gtk.Align.Center;
        r.AddSuffix(control);
        return r;
    }

    /// <summary>A row of a user: avatar, name (and a line under it), something at the end.</summary>
    public static Gtk.Box UserLine(AppModel model, User user, Gtk.Widget text, Gtk.Widget? end)
    {
        var g = Ui.HBox(8, AvatarView.For(user, model.Talking.Context(user.Session), 22), text.Expand());
        if (end is not null) g.Append(end);
        return g;
    }

    /// <summary>Info rows as label / value lines (monospaced and copyable where marked).</summary>
    public static IEnumerable<Gtk.Widget> InfoRows(IEnumerable<InfoRow> rows, AppModel model)
    {
        foreach (var r in rows)
        {
            if (!r.Copyable)
            {
                yield return Ui.ValueRow(r.Label, r.Value);
                continue;
            }
            var v = Ui.Text(r.Value, "monospace", wrap: true, select: true, maxLines: 3, xalign: 1);
            v.MaxWidthChars = 34;
            yield return Row(r.Label, Ui.HBox(6, v, Ui.CopyButton(r.Value, r.Label, model)));
        }
    }

    /// <summary>A fingerprint at a row's end, with Copy once it is known.</summary>
    public static Gtk.Box Fingerprint(string? fp, string shown, AppModel model, int maxChars = 32)
    {
        var t = Ui.Text(shown, "monospace", wrap: true, select: true, xalign: 1);
        t.MaxWidthChars = maxChars;
        var row = Ui.HBox(6, t);
        if (fp is not null) row.Append(Ui.CopyButton(fp, "Fingerprint", model));
        return row;
    }
}

public sealed class ServerInfoBody : LiveDialogBody
{
    private readonly Gtk.Box _root = Ui.VBox(0);

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State), nameof(AppModel.Stats) };

    public ServerInfoBody(AppModel model) : base(model) => Refresh();

    public override Gtk.Widget Root => _root;

    public override int Width => 540;

    protected override void Refresh()
    {
        var s = Model.State;
        var info = Model.ServerInfo;
        Ui.Clear(_root);
        _root.Append(Ui.DialogHeader(Icon.Server, ServerInfoRows.Title(s.Config, info), ServerInfoRows.Subtitle(info) ?? Model.Address));
        if (s.WelcomeText.Trim().Length > 0)
        {
            _root.Append(DialogParts.Header("Welcome"));
            _root.Append(DialogParts.Card(Ui.Markdown(s.WelcomeText)));
        }
        _root.Append(DialogParts.Header("Server"));
        if (info is not null)
            _root.Append(DialogParts.Group(DialogParts.InfoRows(ServerInfoRows.Server(info, s.Users.Count, s.Config, Reducer.Now()), Model)));
        else
            _root.Append(DialogParts.Card(Ui.Text("The server's details are known once connected.", "dim-label", wrap: true)));
        _root.Append(DialogParts.Header("This connection"));
        var conn = new List<Gtk.Widget>
        {
            Ui.ValueRow("Transport", Model.Stats is { } st ? (st.Transport == TransportPath.Quic ? "QUIC (WebTransport)" : "WebSocket relay") : "—"),
        };
        if (Model.Stats?.RttMs is { } r) conn.Add(Ui.ValueRow("Round trip", $"{Math.Round(r)} ms"));
        if (Model.Stats?.FallbackReason is { } why) conn.Add(Ui.ValueRow("Why the relay", why));
        conn.Add(Ui.ValueRow("Voice", Classic.Audience(s).Count == 0 ? "End-to-end encrypted" : "Not end-to-end encrypted in your channel"));
        _root.Append(DialogParts.Group(conn));
        if (s.Config is { } c)
        {
            _root.Append(DialogParts.Header("Limits"));
            _root.Append(DialogParts.Group(DialogParts.InfoRows(ServerInfoRows.Limits(c), Model)));
        }
    }
}

public sealed class EncryptionBody : LiveDialogBody
{
    private readonly Gtk.Box _root = Ui.VBox(0);

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.Stats), nameof(AppModel.Identity), nameof(AppModel.Talking),
    };

    public EncryptionBody(AppModel model) : base(model) => Refresh();

    public override Gtk.Widget Root => _root;

    public override int Width => 540;

    protected override void Refresh()
    {
        var s = Model.State;
        var rows = EncryptionInfo.Rows(s);
        var e2e = Classic.Audience(s).Count == 0;
        Ui.Clear(_root);
        _root.Append(Ui.DialogHeader(e2e ? Icon.Shield : Icon.Unlock, "Encryption Details", EncryptionInfo.Description(s),
            e2e ? "neo-speaking" : "neo-warn"));
        _root.Append(DialogParts.Card(e2e
            ? Ui.Notice(Icon.Lock, EncryptionInfo.E2eeNotice, "")
            : Ui.Notice(Icon.Warning, $"{Classic.Warning} {EncryptionInfo.ClassicNotice}", "neo-warn")));

        _root.Append(DialogParts.Header("Classic Mumble clients"));
        if (rows.Count == 0)
        {
            _root.Append(DialogParts.Card(Ui.Text(EncryptionInfo.NoClassic, "dim-label", wrap: true)));
        }
        else
        {
            _root.Append(DialogParts.Group(rows.Select(r =>
            {
                var text = Ui.VBox(1, Ui.Text(r.User.Name, "heading"), Ui.Caption(r.WhereText, wrap: true));
                var pill = Ui.Pill(r.Tag, r.Via is null ? "dim-label" : "warn").Tip(Classic.Tooltip);
                return (Gtk.Widget)DialogParts.UserLine(Model, r.User, text, pill).Margins(8, 12, 8, 12);
            })));
        }
        _root.Append(DialogParts.Footer(EncryptionInfo.ClassicHint));

        _root.Append(DialogParts.Header("This computer"));
        var fp = Model.Identity?.Fingerprint;
        var mine = new List<Gtk.Widget>
        {
            DialogParts.Row("Fingerprint (SHA-256)", DialogParts.Fingerprint(fp, fp is null ? "…" : InfoFormat.Fingerprint(fp), Model, 28)),
            Ui.ValueRow("Verified peer keys", $"{Model.Stats?.E2eePeersVerified ?? 0}"),
        };
        if (Model.Stats?.E2eePeersFailed is int failed && failed > 0) mine.Add(Ui.ValueRow("Failed peer keys", $"{failed}", tone: "neo-warn"));
        mine.Add(Ui.ValueRow("Text and files", EncryptionInfo.TextAndFiles));
        _root.Append(DialogParts.Group(mine));
    }
}

public sealed class ClassicWarningBody : LiveDialogBody
{
    private readonly Gtk.Box _root = Ui.VBox(12);

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State), nameof(AppModel.Talking) };

    public ClassicWarningBody(AppModel model) : base(model) => Refresh();

    public override Gtk.Widget Root => _root;

    protected override void Refresh()
    {
        var rows = EncryptionInfo.Rows(Model.State).Where(r => r.Via is not null).ToList();
        Ui.Clear(_root);
        _root.Append(Ui.DialogHeader(Icon.Unlock, "Not end-to-end encrypted", "The server can hear this channel.", "neo-warn"));
        _root.Append(Ui.Text(
            "Classic Mumble clients connect through a bridge in the server, which encrypts and decrypts their audio for them. While one of them can hear your channel, so can the server: its process, its host and its operator.",
            wrap: true));
        var list = Ui.VBox(6);
        if (rows.Count == 0) list.Append(Ui.Text("Nobody using a classic client can hear your channel now.", "dim-label", wrap: true));
        foreach (var r in rows) list.Append(DialogParts.UserLine(Model, r.User, Ui.Text(r.User.Name), Ui.Text(r.WhereText, "dim-label")));
        _root.Append(list);
        var more = Ui.Button("Encryption Details…", () => Model.OpenDialog(new DialogRoute.Encryption()));
        more.Halign = Gtk.Align.End;
        _root.Append(more);
    }
}
