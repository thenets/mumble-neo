// The application (the Windows App.xaml.cs): reads the launch options,
// builds the shared services (Neo.Shell AppServices) on the platform it is
// given, then the main window, the theme and Settings. Built once, in
// activate, with the GLib SynchronizationContext current (Program).

using Neo.Core;

namespace Neo.Linux.App;

public sealed class NeoApp
{
    private readonly Adw.Application _app;
    private readonly LaunchOptions _launch;
    private readonly Func<PlatformServices> _platform;
    private AppServices? _services;
    private DesktopServices? _desktop;
    private MainWindow? _window;
    private SettingsDialog? _settings;
    private ChatDesktop? _chatDesktop;
    private TestMode? _testMode;
    private UpdateUi? _updates;
    private bool _shutDown;

    public NeoApp(Adw.Application app, LaunchOptions launch, Func<PlatformServices> platform)
    {
        _app = app;
        _launch = launch;
        _platform = platform;
    }

    /// <summary>The application while it runs (the views open Settings and quit through it).</summary>
    public static NeoApp? Current { get; private set; }

    public AppServices Services => _services ?? throw new InvalidOperationException("not activated");

    public DesktopServices Desktop => _desktop ?? new DesktopServices();

    public MainWindow? Window => _window;

    public LaunchOptions Launch => _launch;

    /// <summary>Self-update (Updates.cs): the bar, the schedule, Settings' Updates section.</summary>
    public UpdateUi? Updates => _updates;

    /// <summary>The GApplication (notifications, test mode's toast-click).</summary>
    public Adw.Application GApp => _app;

    public void Activate()
    {
        if (_window is not null)
        {
            _window.Present();
            return;
        }
        Current = this;
        Menus.Product = "Linux app";
        Brand.Install();
        _services = new AppServices(_launch, _platform());
        AvatarView.Store = _services.Blobs;
        _desktop = LinuxPlatform.Desktop(_services, _app, this);
        ApplyTheme(_services.Model.Settings.Settings.Theme);
        _services.Model.Settings.Changed += (_, e) =>
        {
            if (e.OldValue.Theme != e.NewValue.Theme) ApplyTheme(e.NewValue.Theme);
        };
        try
        {
            _updates = new UpdateUi(_services, Quit);
        }
        catch (Exception e)
        {
            Log.Error("updater", e);
        }
        _window = new MainWindow(_app, _services, () => OpenSettings(null), _updates?.Banner);
        // Close to the tray ("Keep running in the tray when closed", on by
        // default): the session goes on, the tray brings the window back.
        // Without a tray (the desktop shows none) closing quits.
        _window.Window.OnCloseRequest += (_, _) =>
        {
            if (_shutDown || _desktop?.Tray is not { Registered: true } || !_services.Prefs.CloseToTray) return false;
            HideWindow();
            return true;
        };
        _window.Present();
        // Notifications, cues and the launcher badge for the chat.
        try
        {
            _chatDesktop = new ChatDesktop(_services.Model, _desktop, _window, testMode: _launch.Test is not null);
        }
        catch (Exception e)
        {
            Log.Error("chat desktop", e);
        }
        _services.StartScenario(d => _services.Model.OpenDialog(d));
        if (_launch.Test is { } test)
        {
            try
            {
                _testMode = new TestMode(test, this, Quit);
            }
            catch (Exception e)
            {
                Log.Error("test mode", e);
                Quit();
            }
        }
        if (_launch.OpenSettings) AppServices.After(500, () => OpenSettings(_launch.SettingsPane));
        _updates?.Start();
        // Started by the update helper: say the new version is up, or it puts the old one back.
        AppUpdates.SignalReady();
    }

    /// <summary>The tray's left click: show the window, or hide it when it is in front already.</summary>
    public void ToggleWindow()
    {
        if (WindowVisible && _services?.Model.WindowFocused == true) HideWindow();
        else ShowWindow();
    }

    /// <summary>Bring the main window back and to the front.</summary>
    public void ShowWindow() => _window?.Present();

    /// <summary>Hide the main window; the session goes on.</summary>
    public void HideWindow()
    {
        _settings?.Close();
        if (_window is not null) _window.Window.Visible = false;
    }

    public bool WindowVisible => _window?.Window.Visible == true;

    /// <summary>The colour scheme: forced (NEO_APPEARANCE), else the stored choice; applies to every window at once.</summary>
    private void ApplyTheme(ThemeChoice stored) =>
        Adw.StyleManager.GetDefault().ColorScheme = Themes.Scheme(_launch.Appearance, stored);

    /// <summary>Open Settings (or bring it to a pane).</summary>
    public void OpenSettings(SettingsPane? pane)
    {
        if (_window is null || _services is null) return;
        if (_settings is null)
        {
            _settings = new SettingsDialog(_services, pane ?? SettingsPane.Profile);
            _settings.Closed += () => _settings = null;
            _settings.Present(_window.Window);
        }
        else if (pane is { } p)
        {
            _settings.Show(p);
        }
    }

    public SettingsDialog? Settings => _settings;

    public void CloseSettings() => _settings?.Close();

    /// <summary>Quit cleanly: disconnect, stop the audio, end the main loop.</summary>
    public void Quit()
    {
        Shutdown();
        _app.Quit();
    }

    public void Shutdown()
    {
        if (_shutDown) return;
        _shutDown = true;
        _settings?.Close();
        // Test mode first: its "neotest quit" is out, its control port closes.
        _testMode?.Dispose();
        _testMode = null;
        _chatDesktop?.Dispose();
        _chatDesktop = null;
        _updates?.Dispose();
        _window?.Dispose();
        _desktop?.Dispose();
        _services?.Dispose();
    }
}
