using Microsoft.UI.Xaml;
using Neo.Core;

namespace Neo.App;

/// <summary>
/// The application: reads the launch options, builds the shared services
/// (AppServices) and the main window, and opens Settings on request.
/// </summary>
public partial class App : Application
{
    private MainWindow? _window;
    private SettingsWindow? _settings;
    private AppServices? _services;
    private TestMode? _testMode;
    private ChatDesktop? _chatDesktop;
    private TrayIcon? _tray;
    private GlobalKeys? _globalKeys;
    private UpdateUi? _updates;
    private bool _quitting;
    private readonly LaunchOptions _launch = LaunchOptions.Current();

    public App()
    {
        InitializeComponent();
        // The application theme is fixed once a window exists: take the forced
        // one, or the stored choice. A later change in Settings re-themes the
        // windows' content (MainWindow.ApplyTheme).
        var theme = Themes.Element(_launch.Appearance) ?? StoredTheme();
        if (theme == ElementTheme.Dark) RequestedTheme = ApplicationTheme.Dark;
        else if (theme == ElementTheme.Light) RequestedTheme = ApplicationTheme.Light;
        UnhandledException += (_, e) => Log.Error("unhandled", e.Exception);
        AppDomain.CurrentDomain.UnhandledException += (_, e) => Log.Error("unhandled (domain)", e.ExceptionObject as Exception);
        TaskScheduler.UnobservedTaskException += (_, e) => Log.Error("unobserved task", e.Exception);
    }

    public static new App Current => (App)Application.Current;

    public AppServices Services => _services!;

    /// <summary>The main window (test mode finds its rows there).</summary>
    public MainWindow? Main => _window;
    public bool HasServices => _services is not null;

    /// <summary>The main window (test mode and the tray show and hide it).</summary>
    public MainWindow? Window => _window;

    /// <summary>The notification-area icon (null when the shell refused it).</summary>
    public TrayIcon? Tray => _tray;

    /// <summary>Self-update: the updater (when this launch runs it), its banner, its checks.</summary>
    public UpdateUi? Updates => _updates;

    /// <summary>The global keyboard hook (null when Windows refused it).</summary>
    public GlobalKeys? GlobalKeys => _globalKeys;

    private ElementTheme StoredTheme()
    {
        if (_launch.Ephemeral) return ElementTheme.Default;
        try
        {
            var s = new SettingsStore(new FileBlobStorage(_launch.DataDirectory)).Settings;
            return Themes.Element(s.Theme);
        }
        catch (IOException)
        {
            return ElementTheme.Default;
        }
    }

    /// <summary>Windows' pieces of the shared services: WASAPI, the CNG key, the Credential Manager, WIC, Media Foundation's cameras.</summary>
    private static PlatformServices Platform() => new()
    {
        AudioBackend = () => new Neo.Platform.Audio.WasapiBackend(Neo.Platform.Audio.WasapiOptions.FromEnvironment()),
        IdentityKeys = () => new Neo.Platform.Identity.CngIdentityKeySource(),
        Secrets = () => new Neo.Platform.Secrets.CredentialStore(),
        ImageCodec = () => new Neo.Platform.Imaging.WicImageCodec(),
        // MediaCapture + MediaFrameReader as NV12; test mode takes the synthetic camera instead (EngineFactory.Cameras).
        CameraDevices = Neo.Platform.Camera.WindowsCameras.Create,
    };

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        _services = new AppServices(_launch, Platform());
        AvatarPictures.Store = _services.Blobs;
        try
        {
            _updates = new UpdateUi(_services, Quit);
        }
        catch (Exception e)
        {
            Log.Error("updater", e);
        }
        _window = new MainWindow(_services, OpenSettings, _updates?.Banner);
        _window.Closed += (_, _) =>
        {
            _settings?.Close();
            _updates?.Dispose();
            _testMode?.Dispose();
            _chatDesktop?.Dispose();
            _tray?.Dispose();
            _globalKeys?.Dispose();
            _services.Dispose();
        };
        // Close to the tray (the desktop app's "Keep running in the tray when
        // closed", on by default): the session goes on, the tray brings it back.
        _window.AppWindow.Closing += (_, e) =>
        {
            if (_quitting || _tray is null || !_services.Prefs.CloseToTray) return;
            e.Cancel = true;
            HideWindow();
        };
        _window.Activate();
        // A process started hidden (a scheduled task, run-interactive.ps1)
        // takes SW_HIDE from its STARTUPINFO on the first show: show again.
        _window.AppWindow.Show();
        var hwnd = WinRT.Interop.WindowNative.GetWindowHandle(_window);
        // Explorer's TaskbarButtonCreated must reach the window if it runs elevated.
        Neo.Platform.Shell.TaskbarBadge.AllowTaskbarMessages(hwnd);
        // Focus, toasts, cues and the taskbar badge for the chat.
        try
        {
            _chatDesktop = new ChatDesktop(_services.Model, _window, hwnd, testMode: _launch.Test is not null);
        }
        catch (Exception e)
        {
            Log.Error("chat desktop", e);
        }
        // Global push-to-talk and voice-target keys, and the tray.
        _globalKeys = GlobalKeys.Install(_services.Keys);
        _tray = TrayIcon.Make(_services, ToggleWindow, ShowWindow, Quit);
        _services.StartScenario(d => _services.Model.OpenDialog(d));
        if (_launch.Test is { } test)
        {
            try
            {
                _testMode = new TestMode(test, _services, hwnd, Quit);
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
        global::Neo.Shell.AppUpdates.SignalReady();
    }

    /// <summary>Quit cleanly: disconnect, stop the audio (closing NEO_TEST_RECORD), then end the app (exit 0).</summary>
    public void Quit()
    {
        _quitting = true;
        _settings?.Close();
        _testMode?.Dispose();
        _testMode = null;
        _chatDesktop?.Dispose();
        _chatDesktop = null;
        _tray?.Dispose();
        _tray = null;
        _globalKeys?.Dispose();
        _globalKeys = null;
        _updates?.Dispose();
        _updates = null;
        _services?.Dispose();
        Exit();
    }

    /// <summary>Bring the main window back and to the front (the tray).</summary>
    public void ShowWindow()
    {
        if (_window is null) return;
        _window.AppWindow.Show();
        if (_window.AppWindow.Presenter is Microsoft.UI.Windowing.OverlappedPresenter { State: Microsoft.UI.Windowing.OverlappedPresenterState.Minimized } p)
            p.Restore();
        _window.Activate();
    }

    /// <summary>Hide the main window to the tray; the session goes on.</summary>
    public void HideWindow()
    {
        _settings?.Close();
        _window?.AppWindow.Hide();
    }

    public bool WindowVisible => _window?.AppWindow.IsVisible == true;

    /// <summary>The tray's left click: show the window, or hide it when it is in front already.</summary>
    public void ToggleWindow()
    {
        if (WindowVisible && _services?.Model.WindowFocused == true) HideWindow();
        else ShowWindow();
    }

    public void CloseSettings() => _settings?.Close();

    /// <summary>The Settings window, while open.</summary>
    public SettingsWindow? Settings => _settings;

    /// <summary>Open (or bring forward) the Settings window.</summary>
    public void OpenSettings() => OpenSettings(null);

    public void OpenSettings(SettingsPane? pane)
    {
        if (_settings is null)
        {
            _settings = new SettingsWindow(_services!, pane ?? SettingsPane.Profile);
            _settings.Closed += (_, _) => _settings = null;
        }
        else if (pane is { } p)
        {
            _settings.Show(p);
        }
        _settings.Activate();
    }
}
