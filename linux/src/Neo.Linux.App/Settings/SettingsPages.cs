// The eleven panes of Settings (the Windows Settings/SettingsPanes.cs), as
// libadwaita preference groups and rows. Each control is bound to one field
// of the stored Settings through SettingsBinder: it writes with
// SettingsStore.Update and is brought back in line (Sync) after any change,
// from here or elsewhere (the voice dock's auto-enhance, the menus), without
// being rebuilt, so a slider being dragged keeps its drag. Fields that do not
// apply yet stay in storage untouched.

using System.ComponentModel;
using Neo.Core;

namespace Neo.Linux.App;

/// <summary>Controls bound to the stored settings.</summary>
public sealed class SettingsBinder(SettingsStore store)
{
    private readonly List<Action<Settings>> _syncs = [];
    private bool _syncing;

    public Settings S => store.Settings;

    public void Sync()
    {
        _syncing = true;
        try
        {
            foreach (var s in _syncs) s(store.Settings);
        }
        finally
        {
            _syncing = false;
        }
    }

    private void Write(Func<Settings, Settings> f)
    {
        if (!_syncing) store.Update(f);
    }

    /// <summary>Run apply now and after every change (visibility, sensitivity, labels).</summary>
    public void When(Action<Settings> apply)
    {
        _syncs.Add(apply);
        var was = _syncing;
        _syncing = true;
        try
        {
            apply(store.Settings);
        }
        finally
        {
            _syncing = was;
        }
    }

    public Adw.SwitchRow Switch(string title, Func<Settings, bool> get, Func<Settings, bool, Settings> set, string? subtitle = null)
    {
        var r = Adw.SwitchRow.New();
        SettingsRows.Plain(r, title, subtitle);
        When(s => r.Active = get(s));
        r.OnNotify += (_, e) =>
        {
            if (e.Pspec.GetName() == "active") Write(s => set(s, r.Active));
        };
        return r;
    }

    public Adw.EntryRow Entry(string title, Func<Settings, string> get, Func<Settings, string, Settings> set)
    {
        var r = Adw.EntryRow.New();
        r.UseMarkup = false;
        r.Title = title;
        When(s =>
        {
            if (r.GetText() != get(s)) r.SetText(get(s));
        });
        r.OnChanged += (_, _) => Write(s => set(s, r.GetText()));
        return r;
    }

    public Adw.ComboRow Combo<T>(string title, IEnumerable<(T Value, string Label)> items, Func<Settings, T> get, Func<Settings, T, Settings> set)
    {
        var list = items.ToList();
        var r = Adw.ComboRow.New();
        SettingsRows.Plain(r, title);
        r.Model = Gtk.StringList.New([.. list.Select(x => x.Label)]);
        When(s =>
        {
            var i = list.FindIndex(x => EqualityComparer<T>.Default.Equals(x.Value, get(s)));
            // Not in the list: GTK_INVALID_LIST_POSITION shows nothing chosen.
            var pos = i < 0 ? uint.MaxValue : (uint)i;
            if (r.Selected != pos) r.Selected = pos;
        });
        r.OnNotify += (_, e) =>
        {
            if (e.Pspec.GetName() != "selected") return;
            var i = r.Selected;
            if (i < list.Count) Write(s => set(s, list[(int)i].Value));
        };
        return r;
    }

    /// <summary>A row with a slider and its value printed beside it.</summary>
    public Adw.ActionRow Slider(string title, double min, double max, double step, Func<Settings, double> get,
        Func<Settings, double, Settings> set, Func<double, string> format)
    {
        var r = Adw.ActionRow.New();
        SettingsRows.Plain(r, title);
        var scale = Gtk.Scale.NewWithRange(Gtk.Orientation.Horizontal, min, max, step);
        scale.DrawValue = false;
        scale.WidthRequest = 220;
        scale.Valign = Gtk.Align.Center;
        var label = Ui.Text("", "dim-label numeric", xalign: 1);
        label.WidthChars = 7;
        When(s =>
        {
            if (Math.Abs(scale.GetValue() - get(s)) > 1e-9) scale.SetValue(get(s));
            label.SetText(format(get(s)));
        });
        scale.OnValueChanged += (_, _) =>
        {
            // The step: GtkScale itself moves continuously.
            var v = Math.Round(scale.GetValue() / step) * step;
            label.SetText(format(v));
            Write(s => set(s, v));
        };
        r.AddSuffix(Ui.HBox(8, scale, label));
        return r;
    }
}

/// <summary>Row builders for the panes (plain text, not markup).</summary>
public static class SettingsRows
{
    private static Gtk.CssProvider? _css;

    /// <summary>Titles and subtitles as plain text (libadwaita reads them as markup otherwise).</summary>
    public static T Plain<T>(T row, string title, string? subtitle = null) where T : Adw.PreferencesRow
    {
        row.UseMarkup = false;
        row.Title = title;
        if (subtitle is not null && row is Adw.ActionRow a) a.Subtitle = subtitle;
        return row;
    }

    public static Adw.ActionRow Row(string title, Gtk.Widget? suffix = null, string? subtitle = null)
    {
        var r = Plain(Adw.ActionRow.New(), title, subtitle);
        if (suffix is not null)
        {
            suffix.Valign = Gtk.Align.Center;
            r.AddSuffix(suffix);
        }
        return r;
    }

    /// <summary>A dimmed row of text where a list is empty ("Not connected.").</summary>
    public static Adw.ActionRow Placeholder(string text)
    {
        var r = Row(text);
        r.AddCssClass("dim-label");
        return r;
    }

    /// <summary>A group with an optional title and description (the Windows header and footer).</summary>
    public static Adw.PreferencesGroup Group(string? title, string? description, params Gtk.Widget[] rows)
    {
        var g = Adw.PreferencesGroup.New();
        if (title is not null) g.Title = Ui.Escape(title);
        if (description is not null) g.Description = Ui.Escape(description);
        foreach (var r in rows) g.Add(r);
        return g;
    }

    /// <summary>A row whose subtitle is an error (red), or not.</summary>
    public static void ErrorSubtitle(Adw.ActionRow row, bool error)
    {
        Install();
        if (error) row.AddCssClass("neo-subtitle-error");
        else row.RemoveCssClass("neo-subtitle-error");
    }

    private static void Install()
    {
        if (_css is not null || Gdk.Display.GetDefault() is not { } display) return;
        _css = Gtk.CssProvider.New();
        _css.LoadFromString(".neo-subtitle-error .subtitle { color: #ed4245; opacity: 1; }");
        Gtk.StyleContext.AddProviderForDisplay(display, _css, 600);
    }
}

/// <summary>One pane's groups.</summary>
public sealed class SettingsPaneView : IDisposable
{
    private readonly AppServices _app;
    private readonly AppModel _model;
    private readonly SettingsBinder _b;
    private readonly List<Adw.PreferencesGroup> _groups = [];
    private readonly List<Action> _dispose = [];

    public IReadOnlyList<Adw.PreferencesGroup> Groups => _groups;

    public SettingsPane Pane { get; }

    public SettingsPaneView(AppServices app, SettingsPane pane)
    {
        _app = app;
        _model = app.Model;
        _b = new SettingsBinder(_model.Settings);
        Pane = pane;
        switch (pane)
        {
            case SettingsPane.Profile: Profile(); break;
            case SettingsPane.Voice: Voice(); break;
            case SettingsPane.Playback: Playback(); break;
            case SettingsPane.Video: Video(); break;
            case SettingsPane.Shortcuts: Shortcuts(); break;
            case SettingsPane.Chat: Chat(); break;
            case SettingsPane.Appearance: Appearance(); break;
            case SettingsPane.Identity: Identity(); break;
            case SettingsPane.Tokens: Tokens(); break;
            case SettingsPane.Connection: Connection(); break;
            case SettingsPane.Diagnostics: Diagnostics(); break;
        }
    }

    /// <summary>The page icon of a pane (Adwaita symbolic names).</summary>
    public static string IconOf(SettingsPane p) => p switch
    {
        SettingsPane.Profile => Icon.Person,
        SettingsPane.Voice => Icon.Mic,
        SettingsPane.Playback => Icon.Speaker,
        SettingsPane.Video => CameraBadges.IconName,
        SettingsPane.Shortcuts => Icon.Keyboard,
        SettingsPane.Chat => Icon.Chat,
        SettingsPane.Appearance => Icon.Palette,
        SettingsPane.Identity => Icon.Key,
        SettingsPane.Tokens => Icon.Ticket,
        SettingsPane.Connection => Icon.Network,
        _ => Icon.Pulse,
    };

    /// <summary>Bring every control in line with the stored settings.</summary>
    public void Sync() => _b.Sync();

    public void Dispose()
    {
        foreach (var d in _dispose) d();
        _dispose.Clear();
    }

    private Adw.PreferencesGroup Section(string? title, string? description, params Gtk.Widget[] rows)
    {
        var g = SettingsRows.Group(title, description, rows);
        _groups.Add(g);
        return g;
    }

    private static Adw.ActionRow Row(string title, Gtk.Widget? suffix = null, string? subtitle = null) => SettingsRows.Row(title, suffix, subtitle);

    // Profile

    private void Profile()
    {
        Section(null, "Passwords are kept in the desktop's keyring (Secret Service) when you choose to remember them.",
            _b.Entry("Display name", s => s.DisplayName, (s, v) => s with { DisplayName = v }),
            _b.Entry("Default server (host:port)", s => s.DefaultAddress, (s, v) => s with { DefaultAddress = v }),
            _b.Switch("Remember server passwords", s => s.RememberPassword, (s, v) => s with { RememberPassword = v }));
    }

    // Voice

    private KeyRecorder Recorder(KeyRecording.Kind kind, Func<Settings, string> get, Func<Settings, string, Settings> set, bool allowsNone)
    {
        var r = new KeyRecorder(kind, get(_b.S), allowsNone, _app.Keys.Keys);
        r.Changed += v => _model.Settings.Update(s => set(s, v));
        _b.When(s =>
        {
            if (!r.Listening && r.Value != get(s)) r.Value = get(s);
        });
        return r;
    }

    private void Voice()
    {
        var pttRow = Row("Push-to-talk key", Recorder(KeyRecording.Kind.Code, s => s.PttKey, (s, v) => s with { PttKey = v }, false).Root);
        _b.When(s => pttRow.Visible = s.MicMode != MicMode.Vad);
        var transmit = Section("Transmit", null,
            _b.Combo("Mode", MicModes.All.Select(m => (m, MicModes.Label(m))), s => s.MicMode, (s, v) => s with { MicMode = v }),
            pttRow,
            DeviceCombo("Microphone", _app.Devices.Inputs, s => s.InputDeviceId, (s, v) => s with { InputDeviceId = v }));
        _b.When(s => transmit.Description = Ui.Escape(MicModes.Hint(s.MicMode)));

        Section(null, "Sets the gain and opens the gate when you speak, from your microphone's own levels.",
            _b.Switch("Auto-enhance input", s => s.AudioAuto, (s, v) => s with { AudioAuto = v }));

        var manual = Section("Manual", null,
            _b.Slider("Input gain", Settings.InputGainRange.Min, Settings.InputGainRange.Max, 1, s => s.InputGainDb,
                (s, v) => s with { InputGainDb = v }, v => $"{v:0} dB"),
            _b.Slider("Open threshold", -60, -6, 1, s => s.OpenThresholdDb, (s, v) => s with { OpenThresholdDb = v }, v => $"{v:0} dB"),
            _b.Slider("Release after", 0, 1500, 50, s => s.ReleaseAfterMs, (s, v) => s with { ReleaseAfterMs = v }, v => $"{v:0} ms"));
        _b.When(s =>
        {
            manual.Sensitive = !s.AudioAuto;
            manual.Description = s.AudioAuto ? "Auto-enhance sets these while it is on." : "";
        });

        var agc = _b.Switch("Automatic gain control", s => s.AutoGain, (s, v) => s with { AutoGain = v });
        _b.When(s => agc.Sensitive = SettingsLogic.VoiceProcessing(s));
        var processing = Section("Processing", null,
            _b.Switch("Echo cancellation", s => s.EchoCancellation, (s, v) => s with { EchoCancellation = v }),
            _b.Switch("Noise suppression", s => s.NoiseSuppression != NoiseSuppression.Off,
                (s, v) => s with { NoiseSuppression = v ? NoiseSuppression.Rnnoise : NoiseSuppression.Off }),
            agc);
        _b.When(s => processing.Description = Ui.Escape(SettingsLogic.ProcessingNote(s)));
    }

    private Adw.ComboRow DeviceCombo(string title, IReadOnlyList<AudioDevice> devices, Func<Settings, string> get, Func<Settings, string, Settings> set)
    {
        var items = new List<(string, string)> { ("", "System default") };
        items.AddRange(StaticAudioDevices.Choices(devices, get(_b.S)).Select(d => (d.Id, d.Name)));
        return _b.Combo(title, items, get, set);
    }

    // Video

    private void Video()
    {
        var devices = new List<(string, string)> { ("", "System default") };
        var present = CameraMenu.Devices(_app);
        devices.AddRange(present.Select(d => (d.Id, d.Name)));
        var saved = _b.S.CameraDeviceId;
        if (saved.Length > 0 && present.All(d => d.Id != saved)) devices.Add((saved, "Saved camera (not connected)"));
        var quality = _b.Combo("Camera quality", CameraQualities.Order.Select(q => (q, q.Label())), s => s.CameraQuality, (s, v) => s with { CameraQuality = v });
        _b.When(s => quality.Subtitle = s.CameraQuality.SendDescription());
        var support = _model.CameraSupport;
        Section("Your camera",
            support.Encode ? "The most your camera sends; it steps down by itself when your connection needs it." : support.Reason ?? "",
            _b.Combo("Camera", devices, s => s.CameraDeviceId, (s, v) => s with { CameraDeviceId = v }),
            quality);

        var view = _b.Combo("Incoming video quality", CameraQualities.Order.Select(q => (q, q.Label())), s => s.CameraViewQuality,
            (s, v) => s with { CameraViewQuality = v });
        _b.When(s => view.Subtitle = s.CameraViewQuality.ViewDescription());
        Section("Other people’s cameras", "With automatic showing off, click the camera mark beside a name to show that camera.",
            view,
            _b.Switch("Show cameras automatically", s => s.CameraAutoShow, (s, v) => s with { CameraAutoShow = v }));
    }

    // Playback

    private void Playback()
    {
        Section("Output", null,
            DeviceCombo("Output device", _app.Devices.Outputs, s => s.OutputDeviceId, (s, v) => s with { OutputDeviceId = v }),
            _b.Slider("Volume", Settings.OutputVolumeRange.Min, Settings.OutputVolumeRange.Max, 5, s => s.OutputVolume,
                (s, v) => s with { OutputVolume = v }, v => $"{v:0}%"),
            _b.Switch("Auto-enhance output", s => s.OutputAuto, (s, v) => s with { OutputAuto = v }));
        Section("Jitter buffer", null,
            _b.Slider("Minimum", Settings.JitterMinRange.Min, Settings.JitterMinRange.Max, 10, s => s.JitterMinMs,
                (s, v) => s with { JitterMinMs = v }, v => $"{v:0} ms"),
            _b.Slider("Maximum", Settings.JitterMaxRange.Min, Settings.JitterMaxRange.Max, 10, s => s.JitterMaxMs,
                (s, v) => s with { JitterMaxMs = v }, v => $"{v:0} ms"));
    }

    // Shortcuts

    private void Shortcuts()
    {
        // What the global keys could not do (KeyRouter: TransmitKeys.RegistrationErrors, or no global
        // key source on this desktop: KeyRouter.GlobalFailure), else a key that types text.
        var router = _app.Keys;
        var global = router.GlobalFailure is null;
        var note = Ui.VBox(0);
        note.MarginTop = 8;
        var ptt = Section("Push to talk", null,
            Row("In the window", Recorder(KeyRecording.Kind.Code, s => s.PttKey, (s, v) => s with { PttKey = v }, false).Root),
            Row("Everywhere", Recorder(KeyRecording.Kind.Accelerator, s => s.GlobalPttKey, (s, v) => s with { GlobalPttKey = v }, true).Root),
            note);
        _b.When(s =>
        {
            ptt.Description = Ui.Escape(SettingsLogic.PttFooter(s.MicMode, router.GlobalFailure is null));
            Ui.Clear(note);
            if (SettingsLogic.GlobalPttNote(router.Keys.RegistrationErrors, s.GlobalPttKey, router.GlobalFailure) is { } n)
                note.Append(Ui.Notice(Icon.Warning, n.Text, n.Error ? "neo-danger" : "neo-warn"));
            note.Visible = note.GetFirstChild() is not null;
        });

        Section(null, "In the main window, while no text field has focus. Ctrl+Shift+M and Ctrl+Shift+D work while typing too.",
            Ui.ValueRow("Mute / deafen", "M / D"));

        var targets = _b.S.VoiceTargets;
        var rows = new List<Gtk.Widget>();
        if (targets.IsEmpty) rows.Add(SettingsRows.Placeholder("No whisper or shout targets yet."));
        foreach (var t in targets)
        {
            var id = t.Id;
            var recorder = Recorder(KeyRecording.Kind.Binding, s => SettingsLogic.TargetKey(s, id),
                (s, key) => SettingsLogic.WithTargetKey(s, id, key), true);
            var row = Row(t.Label.Length == 0 ? $"Target {t.Id}" : t.Label, recorder.Root);
            _b.When(s =>
            {
                var error = router.Keys.RegistrationErrors.GetValueOrDefault($"target-{id}");
                var sub = SettingsLogic.TargetNote(SettingsLogic.TargetKey(s, id), error, global);
                row.Subtitle = sub;
                SettingsRows.ErrorSubtitle(row, error is not null);
            });
            rows.Add(row);
        }
        Section("Voice targets", "Hold a target's key to whisper or shout to it, in any mic mode.", [.. rows]);
    }

    // Text & Chat

    private void Chat()
    {
        Section("Sending", null,
            _b.Combo("Send with", [(SendKey.Enter, "Enter (Shift+Enter for a new line)"), (SendKey.CtrlEnter, "Ctrl+Enter (Enter for a new line)")],
                s => s.SendKey, (s, v) => s with { SendKey = v }));
        Section("Messages", null,
            _b.Switch("Highlight messages that mention me", s => s.HighlightMentions, (s, v) => s with { HighlightMentions = v }),
            _b.Switch("Group messages from the same person", s => s.GroupMessages, (s, v) => s with { GroupMessages = v }));
        Section("Sounds", null,
            _b.Switch("Sound for new messages", s => s.NotifySound, (s, v) => s with { NotifySound = v }),
            _b.Switch("Sound when someone joins or leaves your channel", s => s.PresenceSound, (s, v) => s with { PresenceSound = v }));
    }

    // Appearance

    private void Appearance()
    {
        Section(null, null,
            _b.Combo("Appearance", [(ThemeChoice.System, "System"), (ThemeChoice.Light, "Light"), (ThemeChoice.Dark, "Dark")],
                s => s.Theme, (s, v) => s with { Theme = v }),
            _b.Combo("Chat text size", Enumerable.Range(0, 5).Select(i => (i, $"{100 + i * 10}%")), s => s.TextScale,
                (s, v) => s with { TextScale = v }),
            _b.Switch("Reduce motion", s => s.ReduceMotion, (s, v) => s with { ReduceMotion = v }),
            _b.Switch("Always show the member list", s => s.AlwaysShowMembers, (s, v) => s with { AlwaysShowMembers = v }));
    }

    // Identity

    private void Identity()
    {
        var id = _model.Identity;
        var rows = new List<Gtk.Widget> { Ui.ValueRow("Fingerprint", id is null ? "—" : InfoFormat.Grouped(id.Fingerprint), mono: true) };
        if (id is not null) rows.Add(Ui.ValueRow("Created", Ui.DateTime(id.Created)));
        Section(null,
            "Your identity is a key kept on this computer. Servers know you by it. To use your account from another device, create a link code there and enter it here when you join.",
            [.. rows]);
        var synced = _model.State.Synced;
        var linked = Row("Linked devices and keys", Ui.Icon(Icon.ChevronRight), synced ? null : "Join a server first");
        linked.Activatable = synced;
        linked.Sensitive = synced;
        linked.OnActivated += (_, _) => _model.OpenDialog(new DialogRoute.Identity());
        Section(null, null, linked);
    }

    // Tokens

    private void Tokens()
    {
        var address = SettingsLogic.TokensAddress(_model.State.Synced, _model.Address, _b.S);
        var tokens = _b.S.Tokens(address).ToList();
        const string about = "A token puts you in the server's matching #token group, which may let you into channels.";
        if (address.Length == 0)
        {
            Section("Tokens", about, SettingsRows.Placeholder("Join a server to manage its tokens."));
            return;
        }
        var rows = new List<Gtk.Widget>();
        foreach (var t in tokens)
        {
            var token = t;
            rows.Add(Row(t, Ui.IconButton(Icon.Remove, $"Remove {t}", () => SetTokens(address, tokens.Where(x => x != token)))));
        }
        var entry = Adw.EntryRow.New();
        entry.UseMarkup = false;
        entry.Title = "New token";
        var add = Ui.Button("Add", () => { }, "flat", enabled: false);
        add.Valign = Gtk.Align.Center;
        void Add()
        {
            if (SettingsLogic.AddToken(tokens, entry.GetText()) is { } list) SetTokens(address, list);
        }
        add.OnClicked += (_, _) => Add();
        entry.OnEntryActivated += (_, _) => Add();
        entry.OnChanged += (_, _) => add.Sensitive = SettingsLogic.AddToken(tokens, entry.GetText()) is not null;
        entry.AddSuffix(add);
        rows.Add(entry);
        Section($"Tokens for {address}", about, [.. rows]);
    }

    /// <summary>Store a server's tokens and, joined, send them (the dialog redraws the pane on the change).</summary>
    private void SetTokens(string address, IEnumerable<string> list)
    {
        _model.Settings.Update(s => s with { AccessTokens = Settings.WithTokens(s.AccessTokens, address, list) });
        if (_model.State.Synced)
            _ = _model.RunAsync(new ClientCommand.Tokens(_model.Settings.Settings.Tokens(address)), "Updating tokens");
    }

    // Connection

    private void Connection()
    {
        var session = new List<Gtk.Widget> { Ui.ValueRow("Server", _model.State.Synced ? _model.Address : "Not connected") };
        if (_model.Stats is { } st)
        {
            session.Add(Ui.ValueRow("Transport", st.Transport == TransportPath.Quic ? "QUIC (UDP)" : "WebSocket relay"));
            if (st.RttMs is { } r) session.Add(Ui.ValueRow("Round trip", $"{Math.Round(r)} ms"));
        }
        Section("Session", null, [.. session]);
        Updates();
        Section("About", null, [.. AppServices.Versions.Select(v => (Gtk.Widget)Ui.ValueRow(v.Item1, v.Item2))]);
    }

    /// <summary>Self-update (the Windows Settings › Connection › Updates): channel, daily checks, last check, Check now / Restart now.</summary>
    private void Updates()
    {
        var ui = NeoApp.Current?.Updates;
        var kind = ui?.Install.Kind ?? Neo.Platform.Linux.Updates.LinuxInstallKind.Other;
        var rows = new List<Gtk.Widget> { Ui.ValueRow("Installed", Neo.Update.AppBuild.Current.Display) };
        if (ui?.Updater is not { } u)
        {
            rows.Add(SettingsRows.Placeholder(ui?.Switch.Explanation ?? "Updates are off."));
            Section("Updates", kind == Neo.Platform.Linux.Updates.LinuxInstallKind.Other ? null : UpdateBar.Footnote(kind), [.. rows]);
            return;
        }
        // Stable / Beta as a toggle group, not a combo: the pane is rebuilt while connected, which would close an open drop-down.
        var channels = Adw.ToggleGroup.New();
        foreach (var c in new[] { Neo.Update.UpdateChannel.Stable, Neo.Update.UpdateChannel.Beta })
        {
            var t = Adw.Toggle.New();
            t.Name = Neo.Update.UpdateChannels.Id(c);
            t.Label = Neo.Update.UpdateChannels.Label(c);
            channels.Add(t);
        }
        channels.ActiveName = Neo.Update.UpdateChannels.Id(u.Channel);
        channels.OnNotify += (_, e) =>
        {
            if (e.Pspec.GetName() == "active-name") u.Channel = Neo.Update.UpdateChannels.Parse(channels.ActiveName);
        };
        rows.Add(Row("Channel", channels, "Beta gets new versions first, and newer stable ones too."));
        var auto = Adw.SwitchRow.New();
        SettingsRows.Plain(auto, "Check automatically", "Once a day. Never restarts by itself during a call.");
        auto.Active = u.AutomaticChecks;
        auto.OnNotify += (_, e) =>
        {
            if (e.Pspec.GetName() == "active" && auto.Active != u.AutomaticChecks) u.AutomaticChecks = auto.Active;
        };
        rows.Add(auto);
        rows.Add(Ui.ValueRow("Last check", UpdateWords.LastCheck(u.LastCheck, DateTimeOffset.Now)));
        var status = Row(UpdateWords.Status(u.Status, u.Staged, u.RestartPending));
        status.TitleLines = 0;
        SettingsRows.ErrorSubtitle(status, false);
        if (u.Status.Phase is Neo.Update.UpdatePhase.Failed && u.Staged is null) status.AddCssClass("neo-warn");
        var buttons = Ui.HBox(6);
        buttons.Valign = Gtk.Align.Center;
        if (u.Staged is not null && u.Status.Phase != Neo.Update.UpdatePhase.Applying)
            buttons.Append(Ui.Button("Restart now", () => ui.RestartNow(NeoApp.Current?.Settings?.Dialog ?? (Gtk.Widget?)NeoApp.Current?.Window?.Window ?? status), "suggested-action"));
        if (u.Status.Phase == Neo.Update.UpdatePhase.CannotInstall) buttons.Append(Ui.Button("Download page", UpdateUi.OpenDownloadPage));
        buttons.Append(Ui.Button("Check now", ui.CheckNow, enabled: !u.Busy && u.Status.Phase != Neo.Update.UpdatePhase.Applying));
        status.AddSuffix(buttons);
        rows.Add(status);
        if (ui.Outcome is { } o)
            rows.Add(Row(o.Describe(Neo.Update.AppBuild.Current)).Css(o.Ok ? "dim-label" : "neo-warn"));
        Section("Updates", UpdateBar.Footnote(kind), [.. rows]);
    }

    // Diagnostics

    private void Diagnostics()
    {
        var meter = new LevelMeter();
        meter.Root.WidthRequest = 200;
        meter.Set(_model.Level, false, _model.Mic);
        // The meter follows the level as it comes (the rest of the pane is redrawn on its own changes).
        void OnLevel(object? sender, PropertyChangedEventArgs e)
        {
            if (e.PropertyName is nameof(AppModel.Level) or nameof(AppModel.Mic)) meter.Set(_model.Level, false, _model.Mic);
        }
        _model.PropertyChanged += OnLevel;
        _dispose.Add(() => _model.PropertyChanged -= OnLevel);

        var loop = Adw.SwitchRow.New();
        SettingsRows.Plain(loop, "Loopback test");
        loop.Active = _app.Keys.Keys.Loopback;
        loop.Sensitive = _model.State.Synced;
        // Through TransmitKeys, as the Mac's toggle: a held voice-target key wins meanwhile.
        loop.OnNotify += (_, e) =>
        {
            if (e.Pspec.GetName() == "active" && loop.Active != _app.Keys.Keys.Loopback) _app.Keys.Keys.SetLoopback(loop.Active);
        };
        Section("Input",
            "The loopback test sends your voice to the server, which sends it straight back: you hear yourself as others would, one round trip later. The mic stays open while it is on, whatever the mic mode.",
            Row("Level", meter.Root),
            Ui.ValueRow("Microphone", SettingsLogic.MicLabel(_model.Mic)),
            loop);

        var net = new List<Gtk.Widget>();
        if (_model.Stats is { } st)
        {
            net.Add(Ui.ValueRow("Transport", st.Transport.RawValue() + (st.FallbackStream ? " (voice on the stream)" : "")));
            net.Add(Ui.ValueRow("Round trip", st.RttMs is { } r ? $"{(int)r} ms" : "—"));
            net.Add(Ui.ValueRow("Voice round trip", st.VoiceRttMs is { } v ? $"{(int)v} ms" : "—"));
            net.Add(Ui.ValueRow("Datagrams sent / received", $"{st.DatagramsSent} / {st.DatagramsRecv}"));
            net.Add(Ui.ValueRow("Frames encoded", $"{st.FramesEncoded}"));
        }
        else
        {
            net.Add(SettingsRows.Placeholder("Not connected."));
        }
        Section("Network", null, [.. net]);
        AudioEngine();
        if (_model.Stats?.Speakers is { Count: > 0 } speakers)
        {
            Section("Speakers", null, [.. speakers.Keys.Order().Select(s =>
            {
                var sp = speakers[s];
                return (Gtk.Widget)Ui.ValueRow(_model.State.Users.Get(s)?.Name ?? $"#{s}",
                    $"buffer {(int)sp.BufferedMs} ms · lost {sp.Lost} · late {sp.Late}");
            })]);
        }
    }

    /// <summary>What the audio devices actually opened (Neo.Audio's AudioEngineReport).</summary>
    private void AudioEngine()
    {
        var c = _app.Live?.Audio.Controller;
        var rows = new List<Gtk.Widget>();
        if (c?.EngineReport is not { } r || !c.Running)
        {
            rows.Add(SettingsRows.Placeholder(c is null ? "No audio engine (demo mode)."
                : c.LastError is { } err ? $"Not running: {err}" : "Starts when you join a server."));
        }
        else
        {
            string Name(string? id, IReadOnlyList<AudioDevice> list) =>
                id is null ? "—" : list.FirstOrDefault(d => d.Id == id)?.Name ?? id;
            rows.Add(Ui.ValueRow("Microphone", r.InputDeviceId is null ? "None (no capture)" : Name(r.InputDeviceId, _app.Devices.Inputs)));
            if (r.InputDeviceId is not null)
                rows.Add(Ui.ValueRow("Input format", SettingsLogic.FormatOf(r.InputRate, r.InputChannels) + (r.CaptureFirstChannelOnly ? ", first channel" : "")));
            rows.Add(Ui.ValueRow("Output", Name(r.OutputDeviceId, _app.Devices.Outputs)));
            rows.Add(Ui.ValueRow("Output format", SettingsLogic.FormatOf(r.OutputRate, r.OutputChannels)));
            rows.Add(Ui.ValueRow("Processing", r.Processing ?? "—"));
            rows.Add(Ui.ValueRow("Voice processing", r.VoiceProcessing ? (r.Agc ? "on, with automatic gain" : "on") : "off"));
            foreach (var n in r.Notes) rows.Add(Row(n).Css("dim-label"));
            if (c.LastError is { } e) rows.Add(Row(e).Css("neo-warn"));
        }
        Section("Audio engine", "What the audio system actually opened: the devices, their formats and the processing in use.", [.. rows]);
    }
}
