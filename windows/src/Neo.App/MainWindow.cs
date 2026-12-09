// The main window (the Mac's AppDelegate window and RootView/MainView): Mica,
// a custom title bar carrying the Server and Whisper menus, Members and
// Settings (TitleBar.cs), the update banner (Updates.cs), then the join view until a sync and the workspace
// after it: channel tree | chat | member panel, the camera grid above the
// chat and the voice dock under it, the connection banner and toasts on top,
// and the dialogs.

using Microsoft.UI;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Neo.Core;
using Windows.Graphics;

namespace Neo.App;

public sealed class MainWindow : Window
{
    private readonly AppServices _app;
    private readonly AppModel _model;
    private readonly Action _openSettings;
    private readonly Grid _root = new();
    private readonly Grid _body = new();
    private TitleBar? _titleBar;
    private readonly List<View> _views = [];
    private bool? _showingWorkspace;
    private Workspace? _workspace;
    private DialogPresenter? _dialogs;

    /// <param name="banner">The update banner (UpdateUi), in a row of its own under the title bar.</param>
    public MainWindow(AppServices app, Action openSettings, FrameworkElement? banner = null)
    {
        _app = app;
        _model = app.Model;
        _openSettings = openSettings;
        Title = "Mumble Neo";
        SystemBackdrop = new MicaBackdrop();
        ExtendsContentIntoTitleBar = true;
        AppWindow.TitleBar.PreferredHeightOption = TitleBarHeightOption.Tall;
        Place(app.Launch);

        _root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        _root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        _root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        _root.RequestedTheme = Themes.Element(_app.Launch.Appearance) ?? Themes.Element(_model.Settings.Settings.Theme);
        if (banner is not null)
        {
            Grid.SetRow(banner, 1);
            _root.Children.Add(banner);
        }
        Grid.SetRow(_body, 2);
        _root.Children.Add(_body);
        Content = _root;

        _root.ActualThemeChanged += (_, _) => Rebuild();
        _root.Loaded += (_, _) => Rebuild();
        _model.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName == nameof(AppModel.State) && _showingWorkspace != _model.State.Synced) ShowBody();
        };
        _model.Settings.Changed += (_, e) =>
        {
            if (e.OldValue.Theme != e.NewValue.Theme && _app.Launch.Appearance is null)
                _root.RequestedTheme = Themes.Element(e.NewValue.Theme);
        };
        // AppModel.WindowFocused: ChatDesktop (activation, visibility, minimised).
        // M, D, the push-to-talk and voice-target keys (KeyRouter).
        var keys = new WindowKeys(app.Keys, this, _root);
        Closed += (_, _) => keys.Dispose();
    }

    /// <summary>Size and place the window (NEO_FRAME, NEO_SIZE, else 1100 x 720 centred).</summary>
    private void Place(LaunchOptions o)
    {
        var scale = 1.0;
        if (o.Frame is { } f)
        {
            AppWindow.MoveAndResize(new RectInt32(f.X, f.Y, f.W, f.H));
            return;
        }
        var (w, h) = o.Size ?? (1100, 720);
        var area = DisplayArea.GetFromWindowId(AppWindow.Id, DisplayAreaFallback.Primary).WorkArea;
        w = Math.Min((int)(w * scale), area.Width);
        h = Math.Min((int)(h * scale), area.Height);
        AppWindow.MoveAndResize(new RectInt32(area.X + (area.Width - w) / 2, area.Y + (area.Height - h) / 2, w, h));
    }

    /// <summary>Build the content for the current theme (code-built views pick their brushes when made).</summary>
    private void Rebuild()
    {
        Brand.CurrentTheme = _root.ActualTheme == ElementTheme.Dark ? ElementTheme.Dark : ElementTheme.Light;
        ApplyCaptionColors();
        if (_titleBar is not null) _root.Children.Remove(_titleBar.Root);
        _titleBar?.Dispose();
        _titleBar = new TitleBar(_model, _openSettings);
        _root.Children.Add(_titleBar.Root);
        SetTitleBar(_titleBar.DragRegion);
        _dialogs?.Dispose();
        _dialogs = new DialogPresenter(_app, () => _root.XamlRoot);
        _showingWorkspace = null;
        ShowBody();
    }

    /// <summary>The caption buttons drawn by the system, coloured for the theme.</summary>
    private void ApplyCaptionColors()
    {
        Brand.ApplyCaption(this, Brand.IsDark); // the window frame and its border
        var tb = AppWindow.TitleBar;
        var fg = Brand.IsDark ? Colors.White : Colors.Black;
        tb.ButtonForegroundColor = fg;
        tb.ButtonHoverForegroundColor = fg;
        tb.ButtonPressedForegroundColor = fg;
        tb.ButtonBackgroundColor = Colors.Transparent;
        tb.ButtonInactiveBackgroundColor = Colors.Transparent;
        tb.ButtonInactiveForegroundColor = Brand.WithAlpha(fg, 0.45);
        tb.ButtonHoverBackgroundColor = Brand.WithAlpha(fg, 0.08);
        tb.ButtonPressedBackgroundColor = Brand.WithAlpha(fg, 0.14);
    }

    /// <summary>The join view until a sync, then the workspace.</summary>
    private void ShowBody()
    {
        var synced = _model.State.Synced;
        if (_showingWorkspace == synced) return;
        _showingWorkspace = synced;
        foreach (var v in _views) v.Dispose();
        _views.Clear();
        _workspace = null;
        _body.Children.Clear();
        View main = synced ? (_workspace = new Workspace(_app)) : new JoinView(_app, () => _root.XamlRoot);
        _views.Add(main);
        _body.Children.Add(main.Root);
        var toasts = new ToastStack(_model);
        _views.Add(toasts);
        _body.Children.Add(toasts.Root);
    }
}

/// <summary>
/// The signed-in layout: channel tree | chat (connection banner, camera grid,
/// chat, voice dock) | member panel, which the Members button collapses.
/// </summary>
public sealed class Workspace : View
{
    private readonly Grid _grid = new();
    private readonly ColumnDefinition _membersColumn;
    private readonly FrameworkElement _members;
    private readonly List<View> _children = [];
    private readonly Grid _middle = Ui.Rows("0", "*");

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.ShowMembers) };

    public Workspace(AppServices app) : base(app.Model)
    {
        _grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(260), MinWidth = 200 });
        _grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star), MinWidth = 360 });
        _membersColumn = new ColumnDefinition { Width = new GridLength(270) };
        _grid.ColumnDefinitions.Add(_membersColumn);

        var sidebar = Add(new ChannelSidebar(app));
        var sidebarHost = new Border
        {
            Child = sidebar.Root,
            BorderBrush = Brand.Divider,
            BorderThickness = new Thickness(0, 0, 1, 0),
            Background = Brand.Res("LayerOnMicaBaseAltFillColorTransparentBrush"),
        };
        _grid.Children.Add(sidebarHost.At(0));

        var center = Ui.Rows("auto", "*", "auto");
        var banner = Add(new ConnectionBanner(app.Model));
        center.Children.Add(banner.Root.At(0, 0));
        // The camera grid above the chat while it has tiles (CameraGridView.GridHeight of the column).
        Cameras = Add(new CameraGridView(app));
        _middle.Children.Add(Cameras.Root.At(0, 0));
        var chat = Add(new ChatView(app));
        _middle.Children.Add(chat.Root.At(0, 1));
        Cameras.Changed += FitCameras;
        _middle.SizeChanged += (_, _) => FitCameras();
        center.Children.Add(_middle.At(0, 1));
        var dock = Add(new VoiceDock(app));
        center.Children.Add(dock.Root.At(0, 2));
        center.Background = Brand.Res("LayerFillColorDefaultBrush");
        _grid.Children.Add(center.At(1));

        var members = Add(new MemberPanel(app));
        _members = new Border
        {
            Child = members.Root,
            BorderBrush = Brand.Divider,
            BorderThickness = new Thickness(1, 0, 0, 0),
            Background = Brand.Res("LayerOnMicaBaseAltFillColorTransparentBrush"),
        };
        _grid.Children.Add(_members.At(2));
        Refresh(new HashSet<string>());
    }

    public CameraGridView Cameras { get; }

    /// <summary>Give the camera grid its share of the column (on new tiles, an enlarged one, none, a resize).</summary>
    private void FitCameras()
    {
        var h = Cameras.HasTiles ? CameraGridView.GridHeight(_middle.ActualHeight, Cameras.Focused) : 0;
        var row = _middle.RowDefinitions[0];
        if (Math.Abs(row.Height.Value - h) > 0.5 || row.Height.GridUnitType != GridUnitType.Pixel) row.Height = new GridLength(h);
    }

    private T Add<T>(T v) where T : View
    {
        _children.Add(v);
        return v;
    }

    public override FrameworkElement Root => _grid;

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        var show = Model.ShowMembers;
        _membersColumn.Width = show ? new GridLength(270) : new GridLength(0);
        _members.Visibility = show ? Visibility.Visible : Visibility.Collapsed;
    }

    public override void Dispose()
    {
        base.Dispose();
        foreach (var c in _children) c.Dispose();
    }
}

/// <summary>While the session is lost: reconnecting in n s, with Retry now (MainView.swift ConnectionBanner).</summary>
public sealed class ConnectionBanner : View
{
    private readonly InfoBar _bar = new()
    {
        Severity = InfoBarSeverity.Warning,
        IsClosable = false,
        IsOpen = false,
        Title = "Connection lost.",
        CornerRadius = new CornerRadius(0),
        BorderThickness = new Thickness(0, 0, 0, 1),
    };
    private readonly DispatcherTimer _tick = new() { Interval = TimeSpan.FromSeconds(1) };

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State) };

    public ConnectionBanner(AppModel model) : base(model)
    {
        var retry = new Button { Content = "Retry Now" };
        retry.Click += (_, _) => Model.RetryNow();
        _bar.ActionButton = retry;
        _tick.Tick += (_, _) => Refresh(new HashSet<string>());
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(_bar, "Connection lost, reconnecting");
        Refresh(new HashSet<string>());
    }

    public override FrameworkElement Root => _bar;

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        if (Model.State.Status is ConnectionStatus.Reconnecting(var attempt, var retryAt, var lastError))
        {
            var secs = Math.Max(0, (int)Math.Ceiling(retryAt / 1000 - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() / 1000.0));
            _bar.Title = $"Connection lost. Reconnecting{(secs > 0 ? $" in {secs} s" : "…")}";
            _bar.Message = $"{lastError.Message} Attempt {attempt}.";
            _bar.IsOpen = true;
            if (!_tick.IsEnabled) _tick.Start();
        }
        else
        {
            _bar.IsOpen = false;
            _tick.Stop();
        }
    }

    public override void Dispose()
    {
        _tick.Stop();
        base.Dispose();
    }
}

/// <summary>The toasts, top centre, at most four (MainView.swift ToastStack).</summary>
public sealed class ToastStack : View
{
    private readonly StackPanel _panel = new()
    {
        Spacing = 6,
        HorizontalAlignment = HorizontalAlignment.Center,
        VerticalAlignment = VerticalAlignment.Top,
        Margin = new Thickness(0, 10, 0, 0),
    };

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.Toasts) };

    public ToastStack(AppModel model) : base(model) => Refresh(new HashSet<string>());

    public override FrameworkElement Root => _panel;

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        _panel.Children.Clear();
        foreach (var t in Model.Toasts)
        {
            var error = t.Kind == ToastKind.Error;
            var close = Ui.IconButton(Glyph.Close, "Dismiss", () => Model.DismissToast(t.Id), 10);
            var row = Ui.HStack(10,
                Ui.Icon(error ? Glyph.Warning : Glyph.Info, 14, error ? Brand.DangerBrush : Brand.AccentBrush),
                Ui.Text(t.Message, 13, wrap: true),
                close);
            ((TextBlock)row.Children[1]).MaxWidth = 520;
            _panel.Children.Add(new Border
            {
                Child = row,
                Padding = new Thickness(14, 6, 6, 6),
                CornerRadius = new CornerRadius(18),
                Background = Brand.Res("AcrylicInAppFillColorDefaultBrush"),
                BorderBrush = Brand.CardStroke,
                BorderThickness = new Thickness(1),
                Shadow = new ThemeShadow(),
                Translation = new System.Numerics.Vector3(0, 0, 16),
            });
        }
    }
}
