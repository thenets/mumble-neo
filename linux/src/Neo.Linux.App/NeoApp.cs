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
        _desktop = LinuxPlatform.Desktop(_services);
        _services.Keys.AttachGlobal(_desktop.GlobalKeys, _desktop.GlobalKeys is null ? _desktop.GlobalKeysFailure : null);
        ApplyTheme(_services.Model.Settings.Settings.Theme);
        _services.Model.Settings.Changed += (_, e) =>
        {
            if (e.OldValue.Theme != e.NewValue.Theme) ApplyTheme(e.NewValue.Theme);
        };
        _window = new MainWindow(_app, _services, () => OpenSettings(null));
        _window.Present();
        _services.StartScenario(d => _services.Model.OpenDialog(d));
        if (_launch.OpenSettings) AppServices.After(500, () => OpenSettings(_launch.SettingsPane));
    }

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
        _window?.Dispose();
        _desktop?.Dispose();
        _services?.Dispose();
    }
}
