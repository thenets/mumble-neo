// The join window: a port of macos/Sources/NeoUI/JoinView.swift
// (web/src/components/JoinScreen.tsx). It stays up through the connection
// phases, so a refusal before the first sync (wrong password, name taken,
// unreachable) returns the same form with everything still typed in and the
// error under the field it concerns. Recent servers fill the form; an
// untrusted certificate asks in a dialog (TOFU, DialogPresenter).

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Neo.Core;

namespace Neo.App;

/// <summary>
/// The join form's one advanced field, "Admin token or account link code":
/// which of the two a pasted value is (JoinCode.swift, web joinCode.ts).
/// </summary>
public abstract record JoinCode
{
    private JoinCode() { }

    public sealed record AdminToken(string Value) : JoinCode;
    public sealed record LinkCode(string Value) : JoinCode;

    private const string Alphabet = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

    /// <summary>null for an empty field.</summary>
    public static JoinCode? Classify(string raw)
    {
        var v = raw.Trim();
        if (v.Length == 0) return null;
        var norm = new string(v.Where(c => c != '-' && !char.IsWhiteSpace(c)).ToArray()).ToUpperInvariant();
        return norm.Length == 10 && norm.All(c => Alphabet.Contains(c)) ? new LinkCode(v) : new AdminToken(v);
    }
}

public sealed class JoinView : View
{
    private readonly Grid _grid = Ui.Columns("auto", "auto", "*");
    private readonly TextBox _name = new() { PlaceholderText = "Your name" };
    private readonly TextBox _address = new() { PlaceholderText = "host:port" };
    private readonly PasswordBox _password = new() { PlaceholderText = "Optional", PasswordRevealMode = PasswordRevealMode.Peek };
    private readonly CheckBox _remember = new() { Content = "Remember password" };
    private readonly TextBox _code = new() { PlaceholderText = "XXXXX-XXXXX" };
    private readonly Expander _advanced = new()
    {
        Header = "Advanced",
        HorizontalAlignment = HorizontalAlignment.Stretch,
        HorizontalContentAlignment = HorizontalAlignment.Stretch,
    };
    private readonly Dictionary<ClientErrorField, TextBlock> _fieldErrors = [];
    private readonly StackPanel _formError = new() { Visibility = Visibility.Collapsed };
    private readonly ProgressRing _ring = new() { IsActive = false, Width = 18, Height = 18 };
    private readonly TextBlock _phase = Ui.Text("", 13, color: Brand.Secondary);
    private readonly Button _join;
    private readonly Button _cancel;
    private readonly ListView _recents = new() { SelectionMode = ListViewSelectionMode.None, IsItemClickEnabled = true };
    private readonly FrameworkElement _recentsPane;
    private readonly StackPanel _form = new() { Spacing = 14 };
    private ClientError? _shownError;
    private bool _syncing;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State) };

    public JoinView(AppServices app, Func<XamlRoot?> root) : base(app.Model)
    {
        _ = root;
        _join = Ui.Button("Join", Submit, accent: true);
        _cancel = Ui.Button("Cancel", () =>
        {
            if (Model.State.Status.IsJoining) Model.Disconnect();
            else Clear();
        });
        _join.MinWidth = 96;
        _cancel.MinWidth = 96;

        // Recent servers.
        var recentsHeader = Ui.Text("Recent Servers", 12, FontWeights.SemiBold, Brand.Secondary);
        recentsHeader.Margin = new Thickness(16, 16, 0, 6);
        _recents.ItemClick += (_, e) =>
        {
            if (e.ClickedItem is FrameworkElement { Tag: RecentServer r }) Pick(r);
        };
        var recents = Ui.Rows("auto", "*");
        recents.Width = 240;
        recents.Children.Add(recentsHeader.At(0, 0));
        recents.Children.Add(_recents.At(0, 1));
        _recentsPane = recents;
        _grid.Children.Add(recents.At(0));
        _grid.Children.Add(Ui.VSeparator().At(1));

        // The form.
        var header = Ui.VStack(6,
            new Border
            {
                Width = 72,
                Height = 72,
                CornerRadius = new CornerRadius(18),
                Background = Brand.AccentBrush,
                HorizontalAlignment = HorizontalAlignment.Center,
                Child = Ui.Icon(Glyph.Headphones, 36, Brand.White),
            },
            Center(Ui.Text("Join a Server", 28, FontWeights.Bold)),
            Center(Ui.Text("Voice chat with end-to-end encryption.", 14, color: Brand.Secondary)));
        header.Margin = new Thickness(0, 0, 0, 4);

        _password.PasswordChanged += (_, _) => { };
        _address.TextChanged += (_, _) =>
        {
            if (_syncing) return;
            if (Model.Settings.Settings.RememberPassword && _password.Password.Length == 0 && Model.Passwords.Password(_address.Text) is { } p)
                _password.Password = p;
            UpdateJoinEnabled();
        };
        _name.TextChanged += (_, _) => UpdateJoinEnabled();
        _remember.IsChecked = Model.Settings.Settings.RememberPassword;
        _remember.Click += (_, _) => Model.Settings.Update(s => s with { RememberPassword = _remember.IsChecked == true });
        _advanced.Content = Labelled("Admin token or account link code", _code, ClientErrorField.LinkCode);

        _form.Children.Add(Labelled("Display name", _name, ClientErrorField.Name));
        _form.Children.Add(Labelled("Server address", _address, ClientErrorField.Address));
        _form.Children.Add(Labelled("Password", _password, ClientErrorField.Password));
        _form.Children.Add(_remember);
        _form.Children.Add(_advanced);
        _form.Children.Add(_formError);
        foreach (var box in new Control[] { _name, _address, _password, _code })
            box.KeyDown += (_, e) =>
            {
                if (e.Key == Windows.System.VirtualKey.Enter) Submit();
            };

        var footer = Ui.Columns("auto", "*", "auto");
        footer.ColumnSpacing = 10;
        footer.Children.Add(Ui.HStack(8, _ring, _phase).At(0));
        footer.Children.Add(Ui.HStack(10, _cancel, _join).At(2));

        var column = Ui.VStack(18, header, Ui.Card(_form, 20), footer);
        column.MaxWidth = 460;
        column.Margin = new Thickness(28);
        column.HorizontalAlignment = HorizontalAlignment.Center;
        column.VerticalAlignment = VerticalAlignment.Center;
        var scroll = Ui.Scroll(column);
        _grid.Children.Add(scroll.At(2));

        Load();
        Model.Recents.PropertyChanged += OnRecents;
        Refresh(new HashSet<string>());
        _grid.Loaded += (_, _) => (_name.Text.Length == 0 ? _name : (Control)_address).Focus(FocusState.Programmatic);
    }

    public override FrameworkElement Root => _grid;

    private void OnRecents(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        _recents.Items.Clear();
        Mark("Recents");
    }

    public override void Dispose()
    {
        Model.Recents.PropertyChanged -= OnRecents;
        base.Dispose();
    }

    private static FrameworkElement Center(FrameworkElement e)
    {
        e.HorizontalAlignment = HorizontalAlignment.Center;
        return e;
    }

    private StackPanel Labelled(string label, Control field, ClientErrorField which)
    {
        var err = Ui.Text("", 13, color: Brand.DangerBrush, wrap: true);
        err.Visibility = Visibility.Collapsed;
        _fieldErrors[which] = err;
        field.HorizontalAlignment = HorizontalAlignment.Stretch;
        return Ui.VStack(4, Ui.Text(label, 13, FontWeights.Medium), field, err);
    }

    private void Load()
    {
        var s = Model.Settings.Settings;
        _syncing = true;
        _name.Text = s.DisplayName;
        _address.Text = s.DefaultAddress.Length == 0 ? (Model.Recents.Servers.FirstOrDefault()?.Address ?? "") : s.DefaultAddress;
        _password.Password = s.RememberPassword ? Model.Passwords.Password(_address.Text) ?? "" : "";
        _syncing = false;
        UpdateJoinEnabled();
    }

    private void Pick(RecentServer r)
    {
        _syncing = true;
        _address.Text = r.Address;
        _name.Text = r.Name;
        _password.Password = Model.Settings.Settings.RememberPassword ? Model.Passwords.Password(r.Address) ?? "" : "";
        _syncing = false;
        UpdateJoinEnabled();
    }

    private void Clear()
    {
        _code.Text = "";
        _advanced.IsExpanded = false;
        Load();
    }

    private void UpdateJoinEnabled() =>
        _join.IsEnabled = !Model.State.Status.IsJoining && _name.Text.Trim().Length > 0 && _address.Text.Trim().Length > 0;

    private void Submit()
    {
        var n = _name.Text.Trim();
        var a = _address.Text.Trim();
        if (n.Length == 0 || a.Length == 0 || Model.State.Status.IsJoining) return;
        var o = new ConnectOptions(a, n, _password.Password.Length == 0 ? null : _password.Password);
        switch (JoinCode.Classify(_code.Text))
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

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        var status = Model.State.Status;
        var busy = status.IsJoining;
        var error = Model.State.JoinError;
        var field = error?.JoinField;

        // Recent servers.
        var servers = Model.Recents.Servers;
        _recentsPane.Visibility = servers.IsEmpty ? Visibility.Collapsed : Visibility.Visible;
        _grid.Children[1].Visibility = _recentsPane.Visibility;
        if (_recents.Items.Count != servers.Count)
        {
            _recents.Items.Clear();
            foreach (var r in servers)
            {
                var row = Ui.VStack(1, Ui.Text(r.Address), Ui.Caption($"as {r.Name}"));
                row.Tag = r;
                row.Padding = new Thickness(0, 4, 0, 4);
                var forget = MenuBuilder.Item("Forget", () =>
                {
                    Model.Recents.Forget(r.Address);
                    Mark("Recents");
                });
                forget.Foreground = Brand.DangerBrush;
                row.ContextFlyout = new MenuFlyout { Items = { forget } };
                _recents.Items.Add(row);
            }
        }

        // Errors under their field, or under the form.
        foreach (var (f, t) in _fieldErrors)
        {
            var on = error is not null && field == f;
            t.Text = on ? ErrorText(error!) : "";
            t.Visibility = on ? Visibility.Visible : Visibility.Collapsed;
        }
        _formError.Children.Clear();
        if (error is not null && field is null)
        {
            _formError.Children.Add(Ui.Notice(Glyph.Warning, ErrorText(error), Brand.DangerBrush));
            _formError.Visibility = Visibility.Visible;
        }
        else
        {
            _formError.Visibility = Visibility.Collapsed;
        }
        if (error is not null && error != _shownError && field is { } ff)
        {
            if (ff == ClientErrorField.LinkCode) _advanced.IsExpanded = true;
            var box = ff switch
            {
                ClientErrorField.Name => (Control)_name,
                ClientErrorField.Address => _address,
                ClientErrorField.Password => _password,
                _ => _code,
            };
            box.Focus(FocusState.Programmatic);
        }
        _shownError = error;

        // Phase and buttons.
        _ring.IsActive = status.JoiningLabel is not null;
        _ring.Visibility = status.JoiningLabel is not null ? Visibility.Visible : Visibility.Collapsed;
        _phase.Text = status.JoiningLabel ?? "";
        foreach (var c in new Control[] { _name, _address, _password, _code, _remember }) c.IsEnabled = !busy;
        UpdateJoinEnabled();
    }
}
