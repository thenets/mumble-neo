// The tray icon (the Windows TrayIcon.cs): Neo.Platform.Linux's
// StatusNotifierTray driven by Neo.Shell's TrayModel. The icon (the desktop
// app's tray-<state>.png, in Assets/ next to the executable, decoded by the
// GdkPixbuf codec), the tooltip and the menu follow the model; a left click
// shows or hides the window, a menu pick runs its TrayAction. Without a
// StatusNotifierWatcher (stock GNOME without the AppIndicator extension) Make
// returns null and the app runs without a tray, and without closing to one.

using Neo.Core;
using Neo.Platform.Linux.Desktop;

namespace Neo.Linux.App;

public sealed class LinuxTray : IDisposable
{
    private readonly AppServices _app;
    private readonly AppModel _model;
    private readonly StatusNotifierTray _tray;
    private readonly Action _toggleWindow;
    private readonly Action _showWindow;
    private readonly Action _quit;
    private readonly Dictionary<TrayState, IReadOnlyList<TrayPixmap>> _icons = [];
    private List<TrayItem>? _menu;
    private string? _tooltip;
    private bool _disposed;

    private LinuxTray(AppServices app, StatusNotifierTray tray, Action toggleWindow, Action showWindow, Action quit)
    {
        _app = app;
        _model = app.Model;
        _tray = tray;
        _toggleWindow = toggleWindow;
        _showWindow = showWindow;
        _quit = quit;
        State = TrayModel.Of(_model);
        _tray.SetIcon(IconFor(State), "audio-headphones-symbolic");
        Refresh();
        _tray.Activated += () => _toggleWindow();
        _tray.MenuOpening += SafeRefresh;
        _tray.MenuClicked += Perform;
        _model.PropertyChanged += OnModel;
        _model.Settings.Changed += OnSettings;
    }

    /// <summary>The tray, or null when the desktop shows no tray icons (logged; the app works without it).</summary>
    public static async Task<LinuxTray?> MakeAsync(AppServices app, Action toggleWindow, Action showWindow, Action quit)
    {
        try
        {
            var tray = await StatusNotifierTray.StartAsync(id: "mumble-neo", title: "Mumble Neo", context: SynchronizationContext.Current);
            return new LinuxTray(app, tray, toggleWindow, showWindow, quit);
        }
        catch (Exception e)
        {
            Log.Error("no tray icon", e);
            return null;
        }
    }

    public TrayState State { get; private set; }

    public string Tooltip => _tooltip ?? "";

    /// <summary>Registered with the desktop's StatusNotifierWatcher now.</summary>
    public bool Registered => _tray.Registered;

    /// <summary>The menu as it is now (test mode reports it).</summary>
    public IReadOnlyList<TrayItem> MenuItems => _menu ?? [];

    /// <summary>The icon's state changed (test mode says it).</summary>
    public event Action<TrayState>? StateChanged;

    private void OnModel(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(AppModel.State) or nameof(AppModel.Level) or nameof(AppModel.Address)) SafeRefresh();
    }

    private void OnSettings(object? sender, SettingsChangedEventArgs e) => SafeRefresh();

    private void SafeRefresh()
    {
        try
        {
            Refresh();
        }
        catch (Exception e)
        {
            Log.Error("tray refresh", e);
        }
    }

    /// <summary>Bring the icon, tooltip and menu in line with the model (cheap when nothing changed).</summary>
    public void Refresh()
    {
        if (_disposed) return;
        var tip = TrayModel.Tooltip(_model);
        if (tip != _tooltip)
        {
            _tooltip = tip;
            _tray.SetToolTip(tip);
        }
        var st = TrayModel.Of(_model);
        if (st != State)
        {
            State = st;
            _tray.SetIcon(IconFor(st), "audio-headphones-symbolic");
            StateChanged?.Invoke(st);
        }
        var menu = TrayModel.Menu(_model, _app.Prefs.CloseToTray, updates: NeoApp.Current?.Updates?.Updater is not null);
        if (_menu is null || !_menu.SequenceEqual(menu))
        {
            _menu = menu;
            _tray.SetMenu(menu);
        }
    }

    /// <summary>Run a menu pick (also test mode's way in).</summary>
    public void Perform(TrayAction a)
    {
        if (TrayModel.Perform(a, _model)) return;
        switch (a)
        {
            case TrayAction.Show: _showWindow(); break;
            case TrayAction.ToggleCloseToTray:
                _app.Prefs.CloseToTray = !_app.Prefs.CloseToTray;
                Refresh();
                break;
            case TrayAction.Quit: _quit(); break;
            case TrayAction.CheckForUpdates:
                _showWindow();
                NeoApp.Current?.Updates?.CheckNow();
                break;
        }
    }

    /// <summary>tray-&lt;state&gt;.png and @2x from Assets/, as ARGB pixmaps (none without the codec: the themed icon name stands in).</summary>
    private IReadOnlyList<TrayPixmap> IconFor(TrayState s)
    {
        if (_icons.TryGetValue(s, out var have)) return have;
        var list = new List<TrayPixmap>();
        try
        {
            var codec = PixbufImageCodec.Create();
            var dir = Path.Combine(AppContext.BaseDirectory, "Assets");
            foreach (var file in new[] { $"tray-{TrayModel.IconName(s)}.png", $"tray-{TrayModel.IconName(s)}@2x.png" })
            {
                var path = Path.Combine(dir, file);
                if (File.Exists(path) && codec.Decode(File.ReadAllBytes(path), 256) is { } img) list.Add(TrayPixmap.FromRgba(img));
            }
        }
        catch (Exception e)
        {
            Log.Error($"tray icon {s}", e);
        }
        _icons[s] = list;
        return list;
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _model.PropertyChanged -= OnModel;
        _model.Settings.Changed -= OnSettings;
        _tray.Dispose();
    }
}
