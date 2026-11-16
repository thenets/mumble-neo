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
    private readonly LaunchOptions _launch = LaunchOptions.Current();

    public App()
    {
        InitializeComponent();
        // The application theme is fixed once a window exists: take the forced
        // one, or the stored choice. A later change in Settings re-themes the
        // windows' content (MainWindow.ApplyTheme).
        var theme = _launch.Appearance ?? StoredTheme();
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

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        _services = new AppServices(_launch);
        _window = new MainWindow(_services, OpenSettings);
        _window.Closed += (_, _) =>
        {
            _settings?.Close();
            _testMode?.Dispose();
            _chatDesktop?.Dispose();
            _services.Dispose();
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
    }

    /// <summary>Quit cleanly: disconnect, stop the audio (closing NEO_TEST_RECORD), then end the app (exit 0).</summary>
    public void Quit()
    {
        _settings?.Close();
        _testMode?.Dispose();
        _testMode = null;
        _chatDesktop?.Dispose();
        _chatDesktop = null;
        _services?.Dispose();
        Exit();
    }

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
