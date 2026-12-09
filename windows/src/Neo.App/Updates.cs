// Self-update in the Windows app (docs/windows.md "Updates"): Neo.Update's
// Updater with Neo.Platform's WindowsUpdateInstaller, run on the UI thread.
//
// - Checks: daily by itself (a timer; the first 30 s after launch), and from
//   "Check for Updates…" in the tray menu or "Check now" in Settings ›
//   Connection › Updates (channel, automatic checks, last check).
// - The banner under the title bar (an InfoBar) says "update ready" with
//   Restart now / Later; while a session is up it says restarting
//   disconnects, and offers "When I disconnect" (the Mac's choice). A
//   scheduled update found during a session is held until it ends: no
//   restart ever cuts a call by itself.
// - The same banner says what a check by hand found (up to date, nothing on
//   the channel yet, cannot update here: the download page), and, once,
//   how the last update went (NEO_UPDATE_RESULT from the helper).
// - Off in debug builds, test mode and on the fake engine (NEO_UPDATER=1 on,
//   =0 off); NEO_UPDATE_FEED and NEO_UPDATE_PUBKEY point it at a test site.

using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Neo.Core;
using Neo.Platform.Updates;
using Neo.Update;

namespace Neo.App;

public sealed class UpdateUi : IDisposable
{
    private readonly AppServices _app;
    private readonly DispatcherQueue _queue;
    private readonly InfoBar _bar = new() { IsOpen = false, IsClosable = true, Margin = new Thickness(12, 0, 12, 8) };
    private readonly WindowsUpdateInstaller? _installer;
    private DispatcherQueueTimer? _timer;
    private BannerKind _banner = BannerKind.None;
    private StagedUpdate? _prompted;
    private bool _manualPending;
    private bool _disposed;

    private enum BannerKind { None, Ready, Notice }

    public Updater? Updater { get; }
    public UpdaterSwitch Switch { get; }

    /// <summary>How the update before this launch went, once (NEO_UPDATE_RESULT).</summary>
    public UpdateOutcome? Outcome { get; }

    /// <summary>The banner under the title bar (MainWindow puts it in its own row).</summary>
    public FrameworkElement Banner => _bar;

    /// <summary>The status, the channel or the prefs changed (Settings redraws its section).</summary>
    public event Action? Changed;

    public UpdateUi(AppServices app, Action quit)
    {
        _app = app;
        _queue = DispatcherQueue.GetForCurrentThread();
        Outcome = global::Neo.Shell.AppUpdates.TakeOutcome();
        try
        {
            _installer = WindowsUpdateInstaller.ForThisProcess();
        }
        catch (UpdateException e)
        {
            Log.Info($"updater: {e.Message}");
        }
#if DEBUG
        const bool debug = true;
#else
        const bool debug = false;
#endif
        Switch = global::Neo.Shell.AppUpdates.Decide(app.Launch, debug, _installer is not null);
        if (Switch.On && _installer is not null)
        {
            Updater = global::Neo.Shell.AppUpdates.Make(app, Switch, _installer, quit);
            Updater.Changed += OnChanged;
            Updater.Prompt += OnPrompt;
            app.Model.PropertyChanged += OnModel;
        }
        _bar.CloseButtonClick += (_, _) =>
        {
            if (_banner == BannerKind.Ready) Updater?.Later();
            _banner = BannerKind.None;
        };
    }

    /// <summary>After the main window is up: say how the last update went, clean up, start the schedule.</summary>
    public void Start()
    {
        if (Outcome is { } o) Notice(o.Ok ? InfoBarSeverity.Success : InfoBarSeverity.Error, o.Ok ? "Updated" : "Update not installed", o.Describe(AppBuild.Current));
        if (Updater is null)
        {
            if (Switch.Explanation is { } why) Log.Info($"updater: off: {why}");
            return;
        }
        Log.Info($"updater: on, {AppBuild.Current.Display}, {Updater.ManifestUrl}");
        _installer?.CleanUp(line => Log.Info($"updater: {line}"));
        _timer = _queue.CreateTimer();
        _timer.Interval = UpdatePolicy.FirstCheckDelay;
        _timer.IsRepeating = false;
        _timer.Tick += (_, _) =>
        {
            _ = Updater.TickAsync();
            // Then every half hour: the check itself runs once a day (UpdatePolicy.Due).
            _timer!.Interval = TimeSpan.FromMinutes(30);
            _timer.IsRepeating = true;
            _timer.Start();
        };
        _timer.Start();
    }

    /// <summary>"Check for Updates…" / "Check now": the result goes to the banner.</summary>
    public void CheckNow()
    {
        if (Updater is null)
        {
            Notice(InfoBarSeverity.Informational, "Updates", Switch.Explanation ?? "Updates are off.");
            return;
        }
        if (Updater.Staged is { } s && !Updater.Busy)
        {
            // Already downloaded: show it again, and look for a newer one meanwhile.
            ShowReady(s);
        }
        _manualPending = true;
        _ = Updater.CheckAsync(manual: true);
    }

    /// <summary>"Restart now" (Settings, the banner). During a session the banner asks first.</summary>
    public void RestartNow()
    {
        if (Updater is null) return;
        var r = Updater.RestartNow(confirmed: _banner == BannerKind.Ready && _bar.IsOpen);
        if (r == RestartResult.NeedsConfirmation && Updater.Staged is { } s) ShowReady(s);
        else if (r == RestartResult.Failed) Notice(InfoBarSeverity.Error, "Update not installed", Updater.Status.Message ?? "The update could not start.", force: true);
    }

    private void OnPrompt(StagedUpdate s) => ShowReady(s);

    private void OnModel(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        // The banner's words depend on the session (restarting disconnects).
        if (e.PropertyName == nameof(AppModel.State) && _banner == BannerKind.Ready && _prompted is { } s) ShowReady(s);
    }

    private void OnChanged()
    {
        if (_disposed || Updater is not { } u) return;
        if (_manualPending && !u.Busy)
        {
            _manualPending = false;
            var st = u.Status;
            switch (st.Phase)
            {
                case UpdatePhase.UpToDate:
                    Notice(InfoBarSeverity.Success, "You're up to date",
                        $"Mumble Neo {AppBuild.Current.Version} is the newest on the {u.Channel.Label()} channel." + (st.Message is { } m ? $" {m}" : ""));
                    break;
                case UpdatePhase.NotPublished:
                    Notice(InfoBarSeverity.Informational, $"No releases on the {u.Channel.Label()} channel yet", st.Message ?? "");
                    break;
                case UpdatePhase.CannotInstall:
                    Notice(InfoBarSeverity.Warning, $"Mumble Neo {st.Version} is available", st.Message ?? "", download: true);
                    break;
                case UpdatePhase.Failed when u.Staged is null:
                    Notice(InfoBarSeverity.Error, "Cannot check for updates", st.Message ?? "");
                    break;
            }
        }
        if (_banner == BannerKind.Ready && u.Staged is null) Hide();
        Changed?.Invoke();
    }

    private void ShowReady(StagedUpdate s)
    {
        if (_disposed || Updater is not { } u) return;
        _prompted = s;
        _banner = BannerKind.Ready;
        var busy = global::Neo.Shell.AppUpdates.Busy(_app.Model);
        var pending = u.RestartPending;
        _bar.Severity = InfoBarSeverity.Success;
        _bar.Title = "Update ready";
        _bar.Message = UpdateWords.Ready(s, busy, _app.Model.Address, pending);
        var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(0, 0, 0, 12) };
        buttons.Children.Add(Ui.Button("Restart now", () =>
        {
            if (u.RestartNow(confirmed: true) == RestartResult.Failed)
                Notice(InfoBarSeverity.Error, "Update not installed", u.Status.Message ?? "The update could not start.", force: true);
        }, accent: true).Named("Restart now"));
        if (busy && !pending) buttons.Children.Add(Ui.Button("When I disconnect", () => { u.RestartWhenIdle(); ShowReady(s); }).Named("When I disconnect"));
        buttons.Children.Add(Ui.Button(pending ? "Cancel" : "Later", () => { u.Later(); Hide(); }).Named(pending ? "Cancel" : "Later"));
        _bar.Content = buttons;
        _bar.IsOpen = true;
        Log.Info($"updater: banner: {_bar.Message}");
    }

    private void Notice(InfoBarSeverity severity, string title, string message, bool download = false, bool force = false)
    {
        if (_disposed) return;
        // A ready update keeps the banner: a notice only replaces it when nothing is ready.
        if (!force && _banner == BannerKind.Ready && Updater?.Staged is not null) return;
        _banner = BannerKind.Notice;
        _bar.Severity = severity;
        _bar.Title = title;
        _bar.Message = message;
        _bar.Content = download
            ? new StackPanel
            {
                Orientation = Orientation.Horizontal,
                Margin = new Thickness(0, 0, 0, 12),
                Children = { Ui.Button("Open the download page", OpenDownloadPage).Named("Open the download page") },
            }
            : null;
        _bar.IsOpen = true;
        Log.Info($"updater: banner: {title}: {message}");
    }

    private void Hide()
    {
        _banner = BannerKind.None;
        _bar.IsOpen = false;
    }

    public static void OpenDownloadPage()
    {
        try
        {
            System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(UpdateFeed.DownloadPage) { UseShellExecute = true });
        }
        catch (Exception e)
        {
            Log.Error("updater: cannot open the download page", e);
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _timer?.Stop();
        if (Updater is { } u)
        {
            u.Changed -= OnChanged;
            u.Prompt -= OnPrompt;
            _app.Model.PropertyChanged -= OnModel;
        }
    }
}
