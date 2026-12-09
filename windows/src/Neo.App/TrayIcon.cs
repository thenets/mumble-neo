// The notification-area icon (the Mac's StatusItemController.swift, the
// desktop app's tray.ts), through H.NotifyIcon.WinUI: the session's state at
// a glance (grey when not connected; a green, amber or red dot for talking,
// muted, deafened: the desktop app's icons, desktop/build/app-icons), the
// state in words as the tooltip, a left click shows or hides the window, and
// the right-click menu is TrayModel.Menu as a native popup menu.

using System.Windows.Input;
using H.NotifyIcon;
using Microsoft.UI.Xaml.Controls;
using Neo.Core;

namespace Neo.App;

public sealed class TrayIcon : IDisposable
{
    private readonly AppServices _app;
    private readonly AppModel _model;
    private readonly Action _toggleWindow;
    private readonly Action _showWindow;
    private readonly Action _quit;
    private readonly TaskbarIcon _icon;
    private readonly Dictionary<TrayState, byte[]?> _icons = [];
    private List<TrayItem>? _menu;
    private string? _tooltip;
    private bool _disposed;

    private TrayIcon(AppServices app, Action toggleWindow, Action showWindow, Action quit)
    {
        _app = app;
        _model = app.Model;
        _toggleWindow = toggleWindow;
        _showWindow = showWindow;
        _quit = quit;
        _icon = new TaskbarIcon
        {
            ContextMenuMode = ContextMenuMode.PopupMenu,
            NoLeftClickDelay = true,
            LeftClickCommand = new Command(() => _toggleWindow()),
        };
        State = TrayModel.Of(_model);
        _icon.Icon = IconFor(State);
        Refresh();
        _icon.ForceCreate(false); // no efficiency mode: this process plays audio while hidden
        _model.PropertyChanged += OnModel;
        _model.Settings.Changed += OnSettings;
    }

    /// <summary>The tray icon, or null when the shell has no notification area for us (the app works without it).</summary>
    public static TrayIcon? Make(AppServices app, Action toggleWindow, Action showWindow, Action quit)
    {
        try
        {
            return new TrayIcon(app, toggleWindow, showWindow, quit);
        }
        catch (Exception e)
        {
            Log.Error("no tray icon", e);
            return null;
        }
    }

    public TrayState State { get; private set; }

    public string Tooltip => _tooltip ?? "";

    /// <summary>The menu as it is now (test mode reports it).</summary>
    public IReadOnlyList<TrayItem> MenuItems => _menu ?? [];

    /// <summary>The icon's state changed (test mode says it).</summary>
    public event Action<TrayState>? StateChanged;

    private void OnModel(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(AppModel.State) or nameof(AppModel.Level) or nameof(AppModel.Address)) SafeRefresh();
    }

    private void OnSettings(object? sender, SettingsChangedEventArgs e) => SafeRefresh();

    /// <summary>The tray never takes the model's notifications (and the app) down with it.</summary>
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
        var st = TrayModel.Of(_model);
        var tip = TrayModel.Tooltip(_model);
        if (tip != _tooltip)
        {
            _tooltip = tip;
            _icon.ToolTipText = tip;
        }
        if (st != State)
        {
            State = st;
            _icon.Icon = IconFor(st);
            StateChanged?.Invoke(st);
        }
        var menu = TrayModel.Menu(_model, _app.Prefs.CloseToTray, updates: App.Current.Updates?.Updater is not null);
        if (_menu is null || !_menu.SequenceEqual(menu))
        {
            _menu = menu;
            _icon.ContextFlyout = Build(menu);
        }
    }

    private MenuFlyout Build(List<TrayItem> items)
    {
        var f = new MenuFlyout();
        foreach (var it in items)
        {
            if (it.Separator)
            {
                f.Items.Add(new MenuFlyoutSeparator());
                continue;
            }
            var action = it.Action;
            MenuFlyoutItem item = it.Checked is { } on
                ? new ToggleMenuFlyoutItem { Text = it.Label, IsChecked = on }
                : new MenuFlyoutItem { Text = it.Label };
            item.IsEnabled = it.Enabled;
            if (action != TrayAction.None) item.Command = new Command(() => Perform(action));
            f.Items.Add(item);
        }
        return f;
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
                App.Current.Updates?.CheckNow();
                break;
        }
    }

    /// <summary>Open the menu at a screen point, as a right click would (test mode's screenshots).</summary>
    public void ShowMenu(int x, int y) => _icon.ShowContextMenu(new System.Drawing.Point(x, y));

    /// <summary>
    /// A new Icon each time: TaskbarIcon disposes the one it replaces, so a
    /// cached Icon would be dead the second time round (the ICO bytes are cached).
    /// </summary>
    private System.Drawing.Icon? IconFor(TrayState s)
    {
        if (!_icons.TryGetValue(s, out var ico))
        {
            ico = LoadIco(TrayModel.IconName(s));
            _icons[s] = ico;
        }
        if (ico is null) return null;
        try
        {
            return new System.Drawing.Icon(new MemoryStream(ico));
        }
        catch (Exception e)
        {
            Log.Error($"tray icon {s}", e);
            return null;
        }
    }

    /// <summary>tray-&lt;name&gt;.png (32 px) and @2x (64 px) from the app's Assets, as one ICO of PNG entries.</summary>
    private static byte[]? LoadIco(string name)
    {
        try
        {
            var dir = Path.Combine(AppContext.BaseDirectory, "Assets");
            var pngs = new List<(int Px, byte[] Data)> { (32, File.ReadAllBytes(Path.Combine(dir, $"tray-{name}.png"))) };
            var hi = Path.Combine(dir, $"tray-{name}@2x.png");
            if (File.Exists(hi)) pngs.Add((64, File.ReadAllBytes(hi)));
            return Ico(pngs);
        }
        catch (Exception e)
        {
            Log.Error($"tray icon {name}", e);
            return null;
        }
    }

    /// <summary>An ICO file whose entries are PNGs (what Windows reads since Vista; desktop/scripts/icons.mjs writes the same).</summary>
    public static byte[] Ico(IReadOnlyList<(int Px, byte[] Data)> pngs)
    {
        using var ms = new MemoryStream();
        using var w = new BinaryWriter(ms);
        w.Write((ushort)0);
        w.Write((ushort)1);
        w.Write((ushort)pngs.Count);
        var offset = 6 + 16 * pngs.Count;
        foreach (var (px, data) in pngs)
        {
            w.Write((byte)(px >= 256 ? 0 : px));
            w.Write((byte)(px >= 256 ? 0 : px));
            w.Write((byte)0); // palette
            w.Write((byte)0); // reserved
            w.Write((ushort)1); // planes
            w.Write((ushort)32); // bits per pixel
            w.Write(data.Length);
            w.Write(offset);
            offset += data.Length;
        }
        foreach (var (_, data) in pngs) w.Write(data);
        w.Flush();
        return ms.ToArray();
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _model.PropertyChanged -= OnModel;
        _model.Settings.Changed -= OnSettings;
        _icon.Dispose();
    }

    private sealed class Command(Action run) : ICommand
    {
        public event EventHandler? CanExecuteChanged { add { } remove { } }
        public bool CanExecute(object? parameter) => true;
        public void Execute(object? parameter) => run();
    }
}
