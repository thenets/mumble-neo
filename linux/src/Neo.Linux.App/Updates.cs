// Self-update in the Linux app (docs/linux.md "Updates"): Neo.Update's
// Updater with Neo.Platform.Linux's installer for how the app was installed
// (LinuxInstall: the AppImage replaces itself; the Flatpak only says a new
// bundle is out), run on the GTK main loop. The Windows app's Updates.cs on
// libadwaita:
//
// - Checks: daily by itself (a GLib timer; the first 30 s after launch), and
//   from "Check now" in Settings › Connection › Updates (channel, automatic
//   checks, last check) or "Check for Updates…" in the tray menu.
// - The bar under the header bar says "update ready" with Restart now /
//   Later; while a session is up it says restarting disconnects, and offers
//   "When I disconnect". A scheduled update found during a session is held
//   until it ends: no restart ever cuts a call by itself. "Restart now" in
//   Settings during a session asks first (an AdwAlertDialog with the same
//   three choices), since Settings covers the bar.
// - The same bar says what a check by hand found (up to date, nothing on the
//   channel yet, cannot update here: the download page), that a newer
//   Flatpak bundle is out (also after a scheduled check, once per build),
//   and, once, how the last update went (NEO_UPDATE_RESULT from the helper).
// - Off in debug builds, test mode and on the fake engine (NEO_UPDATER=1 on,
//   =0 off); NEO_UPDATE_FEED and NEO_UPDATE_PUBKEY point it at a test site.

using Neo.Core;
using Neo.Platform.Linux.Updates;
using Neo.Update;

namespace Neo.Linux.App;

public sealed class UpdateUi : IDisposable
{
    private readonly AppServices _app;
    private readonly IUpdateInstaller? _installer;
    private readonly Gtk.Revealer _revealer = Gtk.Revealer.New();
    private readonly Gtk.Box _bar = Ui.HBox(12);
    private readonly Gtk.Image _icon = Ui.Icon(Icon.Info, 16);
    private readonly Gtk.Label _title = Ui.Text("", "heading");
    private readonly Gtk.Label _message = Ui.Text("", wrap: true);
    private readonly Gtk.Box _buttons = Ui.HBox(6);
    private uint _timer;
    private UpdateBar.Kind _banner = UpdateBar.Kind.None;
    private StagedUpdate? _prompted;
    private bool _manualPending;
    private long _noticedBuild;
    private bool _disposed;

    public Updater? Updater { get; }
    public UpdaterSwitch Switch { get; }
    public LinuxInstall Install { get; }

    /// <summary>How the update before this launch went, once (NEO_UPDATE_RESULT).</summary>
    public UpdateOutcome? Outcome { get; }

    /// <summary>The bar under the header bar (MainWindow adds it as a top bar).</summary>
    public Gtk.Widget Banner => _revealer;

    /// <summary>The words on the bar now (test mode, logs).</summary>
    public string BannerText => _banner == UpdateBar.Kind.None ? "" : $"{_title.GetText()}: {_message.GetText()}";

    /// <summary>The status, the channel or the prefs changed (Settings rebuilds its section).</summary>
    public event Action? Changed;

    public UpdateUi(AppServices app, Action quit)
    {
        _app = app;
        Outcome = AppUpdates.TakeOutcome();
        Install = LinuxInstall.Current();
        try
        {
            _installer = Install.Installer();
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
        Switch = AppUpdates.Decide(app.Launch, debug, _installer is not null);
        if (Switch.On)
        {
            // Forced on (NEO_UPDATER=1) in a copy that is neither an AppImage nor a Flatpak: it checks, and says it cannot install.
            Updater = AppUpdates.Make(app, Switch, _installer ?? new UnpackagedUpdateInstaller(UpdateTarget.ProcessArch), quit);
            Updater.Changed += OnChanged;
            Updater.Prompt += OnPrompt;
            app.Model.PropertyChanged += OnModel;
        }

        _icon.Valign = Gtk.Align.Start;
        _icon.MarginTop = 2;
        var text = Ui.VBox(2, _title, _message);
        text.Hexpand = true;
        text.Valign = Gtk.Align.Center;
        _buttons.Valign = Gtk.Align.Center;
        var close = Ui.IconButton(Icon.Close, "Dismiss", Dismiss, "flat circular");
        close.Valign = Gtk.Align.Center;
        _bar.Append(_icon);
        _bar.Append(text);
        _bar.Append(_buttons);
        _bar.Append(close);
        _bar.AddCssClass("neo-update-bar");
        _revealer.Child = _bar;
        _revealer.TransitionType = Gtk.RevealerTransitionType.SlideDown;
        _revealer.RevealChild = false;
    }

    /// <summary>After the main window is up: say how the last update went, clean up, start the schedule.</summary>
    public void Start()
    {
        if (Outcome is { } o) Notice(o.Ok ? UpdateBar.Tone.Success : UpdateBar.Tone.Error, o.Ok ? "Updated" : "Update not installed", o.Describe(AppBuild.Current));
        if (Updater is null)
        {
            if (Switch.Explanation is { } why) Log.Info($"updater: off ({Install.Kind}): {why}");
            return;
        }
        Log.Info($"updater: on ({Install.Kind}), {AppBuild.Current.Display}, {Updater.ManifestUrl}");
        (_installer as AppImageUpdateInstaller)?.CleanUp(line => Log.Info($"updater: {line}"));
        AppServices.After(UpdatePolicy.FirstCheckDelay.TotalMilliseconds, () =>
        {
            if (_disposed || Updater is not { } u) return;
            _ = u.TickAsync();
            // Then every half hour: the check itself runs once a day (UpdatePolicy.Due).
            _timer = GLib.Functions.TimeoutAdd(GLib.Constants.PRIORITY_DEFAULT, 30 * 60 * 1000, () =>
            {
                if (_disposed) return false;
                _ = Updater?.TickAsync();
                return true;
            });
        });
    }

    /// <summary>"Check now" / "Check for Updates…": the result goes to the bar.</summary>
    public void CheckNow()
    {
        if (Updater is null)
        {
            Notice(UpdateBar.Tone.Info, "Updates", Switch.Explanation ?? "Updates are off.");
            return;
        }
        if (Updater.Staged is { } s && !Updater.Busy) ShowReady(s);
        _manualPending = true;
        _ = Updater.CheckAsync(manual: true);
    }

    /// <summary>"Restart now" from Settings: during a session it asks first, over parent.</summary>
    public void RestartNow(Gtk.Widget parent)
    {
        if (Updater is not { } u) return;
        var r = u.RestartNow();
        if (r == RestartResult.NeedsConfirmation && u.Staged is { } s) Confirm(s, parent);
        else if (r == RestartResult.Failed) Failed(u);
    }

    private void Confirm(StagedUpdate s, Gtk.Widget parent)
    {
        var d = Adw.AlertDialog.New($"Restart to install {s.Version}?",
            UpdateWords.Ready(s, busy: true, _app.Model.Address, restartPending: false));
        d.AddResponse("cancel", "Cancel");
        d.AddResponse("idle", "When I Disconnect");
        d.AddResponse("restart", "Restart Now");
        d.SetResponseAppearance("restart", Adw.ResponseAppearance.Destructive);
        d.DefaultResponse = "idle";
        d.CloseResponse = "cancel";
        d.OnResponse += (_, e) =>
        {
            if (Updater is not { } u) return;
            switch (e.Response)
            {
                case "restart":
                    if (u.RestartNow(confirmed: true) == RestartResult.Failed) Failed(u);
                    break;
                case "idle":
                    u.RestartWhenIdle();
                    if (u.Staged is { } st) ShowReady(st);
                    break;
            }
        };
        d.Present(parent);
    }

    private void Failed(Updater u) =>
        Notice(UpdateBar.Tone.Error, "Update not installed", u.Status.Message ?? "The update could not start.", force: true);

    private void OnPrompt(StagedUpdate s) => ShowReady(s);

    private void OnModel(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        // The bar's words depend on the session (restarting disconnects).
        if (e.PropertyName == nameof(AppModel.State) && _banner == UpdateBar.Kind.Ready && _prompted is { } s) ShowReady(s);
    }

    private void OnChanged()
    {
        if (_disposed || Updater is not { } u) return;
        var st = u.Status;
        if (!u.Busy)
        {
            var manual = _manualPending;
            _manualPending = false;
            switch (UpdateBar.AfterCheck(st.Phase, manual, st.Build, _noticedBuild, u.Staged is not null))
            {
                case UpdateBar.Say.UpToDate:
                    Notice(UpdateBar.Tone.Success, "You’re up to date",
                        $"Mumble Neo {AppBuild.Current.Version} is the newest on the {u.Channel.Label()} channel." + (st.Message is { } m ? $" {m}" : ""));
                    break;
                case UpdateBar.Say.NotPublished:
                    Notice(UpdateBar.Tone.Info, "No releases yet", st.Message ?? "No releases on this channel yet.");
                    break;
                case UpdateBar.Say.Available:
                    _noticedBuild = st.Build;
                    Notice(UpdateBar.Tone.Warning, $"Mumble Neo {st.Version} is available", st.Message ?? "", download: true);
                    break;
                case UpdateBar.Say.Failed:
                    Notice(UpdateBar.Tone.Error, "Cannot check for updates", st.Message ?? "");
                    break;
            }
        }
        if (_banner == UpdateBar.Kind.Ready && u.Staged is null) Hide();
        Changed?.Invoke();
    }

    private void ShowReady(StagedUpdate s)
    {
        if (_disposed || Updater is not { } u) return;
        _prompted = s;
        _banner = UpdateBar.Kind.Ready;
        var busy = AppUpdates.Busy(_app.Model);
        var pending = u.RestartPending;
        SetTone(UpdateBar.Tone.Success);
        _title.SetText("Update ready");
        _message.SetText(UpdateWords.Ready(s, busy, _app.Model.Address, pending));
        GirLifetime.Clear(_buttons);
        foreach (var b in UpdateBar.ReadyButtons(busy, pending))
        {
            _buttons.Append(b switch
            {
                UpdateBar.Button.RestartNow => Ui.Button("Restart now", () =>
                {
                    if (u.RestartNow(confirmed: true) == RestartResult.Failed) Failed(u);
                }, "suggested-action"),
                UpdateBar.Button.WhenIdle => Ui.Button("When I disconnect", () =>
                {
                    u.RestartWhenIdle();
                    ShowReady(s);
                }),
                UpdateBar.Button.Cancel => Ui.Button("Cancel", () =>
                {
                    u.Later();
                    Hide();
                }),
                _ => Ui.Button("Later", () =>
                {
                    u.Later();
                    Hide();
                }),
            });
        }
        _revealer.RevealChild = true;
        Log.Info($"updater: bar: {_message.GetText()}");
    }

    private void Notice(UpdateBar.Tone tone, string title, string message, bool download = false, bool force = false)
    {
        if (_disposed) return;
        // A ready update keeps the bar: a notice only replaces it when nothing is ready.
        if (!force && _banner == UpdateBar.Kind.Ready && Updater?.Staged is not null) return;
        _banner = UpdateBar.Kind.Notice;
        SetTone(tone);
        _title.SetText(title);
        _message.SetText(message);
        GirLifetime.Clear(_buttons);
        if (download) _buttons.Append(Ui.Button("Open the download page", OpenDownloadPage));
        _revealer.RevealChild = true;
        Log.Info($"updater: bar: {title}: {message}");
    }

    private void SetTone(UpdateBar.Tone tone)
    {
        foreach (var t in Enum.GetValues<UpdateBar.Tone>()) _bar.RemoveCssClass(UpdateBar.Css(t));
        _bar.AddCssClass(UpdateBar.Css(tone));
        _icon.SetFromIconName(tone switch
        {
            UpdateBar.Tone.Warning => Icon.Warning,
            UpdateBar.Tone.Error => Icon.Error,
            UpdateBar.Tone.Success => "emblem-ok-symbolic",
            _ => Icon.Info,
        });
    }

    private void Dismiss()
    {
        if (_banner == UpdateBar.Kind.Ready) Updater?.Later();
        Hide();
    }

    private void Hide()
    {
        _banner = UpdateBar.Kind.None;
        _revealer.RevealChild = false;
    }

    /// <summary>The download page in the default browser (through the OpenURI portal inside a Flatpak).</summary>
    public static async void OpenDownloadPage()
    {
        try
        {
            await Gtk.UriLauncher.New(UpdateFeed.DownloadPage).LaunchAsync(NeoApp.Current?.Window?.Window);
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
        if (_timer != 0) GLib.Functions.SourceRemove(_timer);
        _timer = 0;
        if (Updater is { } u)
        {
            u.Changed -= OnChanged;
            u.Prompt -= OnPrompt;
            _app.Model.PropertyChanged -= OnModel;
        }
    }
}
