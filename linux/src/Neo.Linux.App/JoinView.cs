// The join view (the Windows JoinView.cs, macos JoinView.swift, web
// JoinScreen.tsx). It stays up through the connection phases, so a refusal
// before the first sync (wrong password, name taken, unreachable) returns the
// same form with everything still typed in and the error under the field it
// concerns. Recent servers fill the form; an untrusted certificate asks in a
// dialog (TOFU, DialogPresenter).

using Neo.Core;

namespace Neo.Linux.App;

public sealed class JoinView : View
{
    private readonly Gtk.Box _root = Ui.HBox(0);
    private readonly Adw.EntryRow _name = Adw.EntryRow.New();
    private readonly Adw.EntryRow _address = Adw.EntryRow.New();
    private readonly Adw.PasswordEntryRow _password = Adw.PasswordEntryRow.New();
    private readonly Adw.SwitchRow _remember = Adw.SwitchRow.New();
    private readonly Adw.ExpanderRow _advanced = Adw.ExpanderRow.New();
    private readonly Adw.EntryRow _code = Adw.EntryRow.New();
    private readonly Dictionary<ClientErrorField, Gtk.Label> _fieldErrors = [];
    private readonly Dictionary<ClientErrorField, Gtk.Widget> _fieldRows = [];
    private readonly Gtk.Box _formError = Ui.VBox(0);
    private readonly Gtk.Spinner _spinner = Gtk.Spinner.New();
    private readonly Gtk.Label _phase = Ui.Text("", "dim-label");
    private readonly Gtk.Button _join;
    private readonly Gtk.Button _cancel;
    private readonly Gtk.ListBox _recents = Gtk.ListBox.New();
    private readonly Gtk.Widget _recentsPane;
    private readonly Gtk.Separator _recentsSeparator = Ui.Separator(Gtk.Orientation.Vertical);
    private ClientError? _shownError;
    private bool _syncing;
    private int _recentsShown = -1;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State) };

    public JoinView(AppServices app) : base(app.Model)
    {
        _join = Ui.Button("Join", Submit, "suggested-action pill");
        _cancel = Ui.Button("Cancel", () =>
        {
            if (Model.State.Status.IsJoining) Model.Disconnect();
            else Clear();
        }, "pill");
        _join.WidthRequest = 110;
        _cancel.WidthRequest = 110;

        // Recent servers.
        var recentsHeader = Ui.Text("Recent Servers", "heading").Margins(16, 12, 6, 16);
        _recents.AddCssClass("navigation-sidebar");
        _recents.SelectionMode = Gtk.SelectionMode.None;
        _recents.ActivateOnSingleClick = true;
        _recents.OnRowActivated += (_, e) =>
        {
            var i = e.Row.GetIndex();
            if (i >= 0 && i < Model.Recents.Servers.Count) Pick(Model.Recents.Servers[i]);
        };
        var recents = Ui.VBox(0, recentsHeader, Ui.Scroll(_recents));
        recents.WidthRequest = 240;
        recents.AddCssClass("neo-sidebar");
        _recentsPane = recents;
        _root.Append(recents);
        _root.Append(_recentsSeparator);

        // The form.
        var icon = Ui.Icon(Icon.Headphones, 40);
        var iconBox = Gtk.CenterBox.New();
        iconBox.CenterWidget = icon;
        iconBox.AddCssClass("neo-join-icon");
        iconBox.Halign = Gtk.Align.Center;
        var header = Ui.VBox(6,
            iconBox,
            Ui.Text("Join a Server", "title-1", xalign: 0.5f),
            Ui.Text("Voice chat with end-to-end encryption.", "dim-label", xalign: 0.5f));
        header.MarginBottom = 4;

        _name.Title = "Display name";
        _address.Title = "Server address";
        _password.Title = "Password";
        _remember.Title = "Remember password";
        _advanced.Title = "Advanced";
        _code.Title = "Admin token or account link code";
        _advanced.AddRow(_code);
        _address.OnChanged += (_, _) =>
        {
            if (_syncing) return;
            if (Model.Settings.Settings.RememberPassword && _password.GetText().Length == 0 && Model.Passwords.Password(_address.GetText()) is { } p)
                _password.SetText(p);
            UpdateJoinEnabled();
        };
        _name.OnChanged += (_, _) => UpdateJoinEnabled();
        _remember.Active = Model.Settings.Settings.RememberPassword;
        _remember.OnNotify += (_, e) =>
        {
            if (e.Pspec.GetName() == "active" && !_syncing && _remember.Active != Model.Settings.Settings.RememberPassword)
                Model.Settings.Update(s => s with { RememberPassword = _remember.Active });
        };
        foreach (var row in new Adw.EntryRow[] { _name, _address, _password, _code }) row.OnEntryActivated += (_, _) => Submit();

        var list = Ui.BoxedList(_name, _address, _password, _remember, _advanced);
        var form = Ui.VBox(6, list);
        _fieldRows[ClientErrorField.Name] = _name;
        _fieldRows[ClientErrorField.Address] = _address;
        _fieldRows[ClientErrorField.Password] = _password;
        _fieldRows[ClientErrorField.LinkCode] = _code;
        foreach (var f in _fieldRows.Keys)
        {
            var err = Ui.Text("", "error", wrap: true);
            err.Visible = false;
            err.MarginStart = 4;
            _fieldErrors[f] = err;
            form.Append(err);
        }
        form.Append(_formError);

        var footer = Ui.HBox(10, _spinner, _phase.Expand(), _cancel, _join);
        footer.MarginTop = 4;

        var column = Ui.VBox(18, header, form, footer);
        column.Margins(28);
        column.Valign = Gtk.Align.Center;
        var clamp = Adw.Clamp.New();
        clamp.MaximumSize = 460;
        clamp.Child = column;
        var scroll = Ui.Scroll(clamp);
        scroll.Hexpand = true;
        _root.Append(scroll);

        Load();
        Model.Recents.PropertyChanged += OnRecents;
        Refresh(new HashSet<string>());
        GLib.Functions.IdleAdd(GLib.Constants.PRIORITY_DEFAULT_IDLE, () =>
        {
            if (!Disposed) (_name.GetText().Length == 0 ? _name : _address).GrabFocusWithoutSelecting();
            return false;
        });
    }

    public override Gtk.Widget Root => _root;

    private void OnRecents(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        _recentsShown = -1;
        Mark("Recents");
    }

    public override void Dispose()
    {
        Model.Recents.PropertyChanged -= OnRecents;
        base.Dispose();
    }

    private void Load()
    {
        var s = Model.Settings.Settings;
        _syncing = true;
        _name.SetText(s.DisplayName);
        var address = s.DefaultAddress.Length == 0 ? (Model.Recents.Servers.FirstOrDefault()?.Address ?? "") : s.DefaultAddress;
        _address.SetText(address);
        _password.SetText(s.RememberPassword ? Model.Passwords.Password(address) ?? "" : "");
        _syncing = false;
        UpdateJoinEnabled();
    }

    private void Pick(RecentServer r)
    {
        _syncing = true;
        _address.SetText(r.Address);
        _name.SetText(r.Name);
        _password.SetText(Model.Settings.Settings.RememberPassword ? Model.Passwords.Password(r.Address) ?? "" : "");
        _syncing = false;
        UpdateJoinEnabled();
    }

    private void Clear()
    {
        _code.SetText("");
        _advanced.Expanded = false;
        Load();
    }

    private void UpdateJoinEnabled() =>
        _join.Sensitive = !Model.State.Status.IsJoining && _name.GetText().Trim().Length > 0 && _address.GetText().Trim().Length > 0;

    private void Submit()
    {
        var n = _name.GetText().Trim();
        var a = _address.GetText().Trim();
        if (n.Length == 0 || a.Length == 0 || Model.State.Status.IsJoining) return;
        var pw = _password.GetText();
        var o = new ConnectOptions(a, n, pw.Length == 0 ? null : pw);
        switch (JoinCode.Classify(_code.GetText()))
        {
            case JoinCode.AdminToken(var t): o = o with { AdminToken = t }; break;
            case JoinCode.LinkCode(var c): o = o with { LinkCode = c }; break;
        }
        Model.Join(o);
    }

    private static string ErrorText(ClientError e)
    {
        if (e.Code == ErrorCode.Banned && e.BanExpires is { } at && at > 0)
            return $"{e.Message} The ban ends {Ui.DateTime(at)}.";
        return e.Message;
    }

    private void FillRecents()
    {
        var servers = Model.Recents.Servers;
        if (_recentsShown == servers.Count) return;
        _recentsShown = servers.Count;
        _recents.RemoveAll();
        foreach (var r in servers)
        {
            var row = Ui.VBox(1, Ui.Text(r.Address), Ui.Caption($"as {r.Name}"));
            row.Margins(4, 4, 4, 4);
            var address = r.Address;
            Ui.OnContext(row, (x, y) => MenuPopover.ShowAt(row, x, y,
                [new MenuEntry("Forget", new MenuAction.Disconnect(), Danger: true)],
                _ =>
                {
                    Model.Recents.Forget(address);
                    _recentsShown = -1;
                    Mark("Recents");
                }));
            _recents.Append(row);
        }
    }

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        var status = Model.State.Status;
        var busy = status.IsJoining;
        var error = Model.State.JoinError;
        var field = error?.JoinField;

        // Recent servers.
        var any = !Model.Recents.Servers.IsEmpty;
        _recentsPane.Visible = any;
        _recentsSeparator.Visible = any;
        FillRecents();

        // Errors under their field, or under the form.
        foreach (var (f, t) in _fieldErrors)
        {
            var on = error is not null && field == f;
            t.SetText(on ? ErrorText(error!) : "");
            t.Visible = on;
            if (on) _fieldRows[f].AddCssClass("error");
            else _fieldRows[f].RemoveCssClass("error");
        }
        Ui.Clear(_formError);
        if (error is not null && field is null) _formError.Append(Ui.Notice(Icon.Warning, ErrorText(error), "error"));
        _formError.Visible = error is not null && field is null;
        if (error is not null && error != _shownError && field is { } ff)
        {
            if (ff == ClientErrorField.LinkCode) _advanced.Expanded = true;
            _fieldRows[ff].GrabFocus();
        }
        _shownError = error;

        // Phase and buttons.
        var joining = status.JoiningLabel is not null;
        _spinner.Spinning = joining;
        _spinner.Visible = joining;
        _phase.SetText(status.JoiningLabel ?? "");
        foreach (var w in new Gtk.Widget[] { _name, _address, _password, _code, _remember }) w.Sensitive = !busy;
        UpdateJoinEnabled();
    }
}
