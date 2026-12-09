// The eleven panes of the Settings window. Each control is bound to one field of
// the stored Settings through Binder: it writes with SettingsStore.Update and
// is brought back in line (Sync) after any change, from here or elsewhere
// (the voice dock's auto-enhance, the menus), without being rebuilt, so a
// slider being dragged keeps its drag.

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Neo.Core;

namespace Neo.App;

/// <summary>Controls bound to the stored settings.</summary>
public sealed class Binder(SettingsStore store)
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

    /// <summary>Run apply now and after every change (visibility, enabled, labels).</summary>
    public void When(Action<Settings> apply)
    {
        _syncs.Add(apply);
        apply(store.Settings);
    }

    public ToggleSwitch Toggle(Func<Settings, bool> get, Func<Settings, bool, Settings> set)
    {
        var t = new ToggleSwitch { OnContent = "", OffContent = "", MinWidth = 0 };
        t.Toggled += (_, _) => Write(s => set(s, t.IsOn));
        When(s => t.IsOn = get(s));
        return t;
    }

    public CheckBox Check(string label, Func<Settings, bool> get, Func<Settings, bool, Settings> set)
    {
        var c = new CheckBox { Content = label };
        c.Click += (_, _) => Write(s => set(s, c.IsChecked == true));
        When(s => c.IsChecked = get(s));
        return c;
    }

    public TextBox Text(Func<Settings, string> get, Func<Settings, string, Settings> set, string placeholder = "", double width = 260)
    {
        var t = new TextBox { PlaceholderText = placeholder, Width = width };
        t.TextChanged += (_, _) => Write(s => set(s, t.Text));
        When(s =>
        {
            if (t.Text != get(s)) t.Text = get(s);
        });
        return t;
    }

    public ComboBox Combo<T>(IEnumerable<(T Value, string Label)> items, Func<Settings, T> get, Func<Settings, T, Settings> set, double width = 260)
    {
        var c = new ComboBox { MinWidth = width };
        var list = items.ToList();
        foreach (var (_, label) in list) c.Items.Add(label);
        c.SelectionChanged += (_, _) =>
        {
            if (c.SelectedIndex >= 0) Write(s => set(s, list[c.SelectedIndex].Value));
        };
        When(s =>
        {
            var i = list.FindIndex(x => EqualityComparer<T>.Default.Equals(x.Value, get(s)));
            if (c.SelectedIndex != i) c.SelectedIndex = i;
        });
        return c;
    }

    /// <summary>A slider with its value printed beside it.</summary>
    public StackPanel Slider(double min, double max, double step, Func<Settings, double> get, Func<Settings, double, Settings> set,
        Func<double, string> format, double width = 220)
    {
        var sl = new Slider { Minimum = min, Maximum = max, StepFrequency = step, Width = width, VerticalAlignment = VerticalAlignment.Center };
        var label = Ui.Text("", 13);
        label.Width = 64;
        label.TextAlignment = TextAlignment.Right;
        sl.ValueChanged += (_, e) =>
        {
            label.Text = format(e.NewValue);
            Write(s => set(s, e.NewValue));
        };
        When(s =>
        {
            if (Math.Abs(sl.Value - get(s)) > 1e-9) sl.Value = get(s);
            label.Text = format(get(s));
        });
        return Ui.HStack(8, sl, label);
    }
}

/// <summary>One pane's content.</summary>
public sealed class SettingsPaneView : IDisposable
{
    private readonly AppServices _app;
    private readonly AppModel _model;
    private readonly Binder _b;

    public StackPanel Root { get; } = new() { Spacing = 0 };

    public SettingsPaneView(AppServices app, SettingsPane pane)
    {
        _app = app;
        _model = app.Model;
        _b = new Binder(_model.Settings);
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

    /// <summary>Bring every control in line with the stored settings.</summary>
    public void Sync() => _b.Sync();

    public void Dispose() { }

    private void Section(string? header, IEnumerable<UIElement> rows, string? footer = null)
    {
        if (header is not null) Root.Children.Add(Ui.Header(header));
        else Root.Children.Add(new Border { Height = 14 });
        Root.Children.Add(Ui.Group(rows));
        if (footer is not null) Root.Children.Add(Ui.Footer(footer));
    }

    // Profile

    private void Profile()
    {
        Section(null,
        [
            Ui.Row("Display name", _b.Text(s => s.DisplayName, (s, v) => s with { DisplayName = v }, "Your name")),
            Ui.Row("Default server", _b.Text(s => s.DefaultAddress, (s, v) => s with { DefaultAddress = v }, "host:port")),
            Ui.Row("Remember server passwords", _b.Toggle(s => s.RememberPassword, (s, v) => s with { RememberPassword = v })),
        ], "Passwords are kept in Windows Credential Manager.");
    }

    // Voice

    private void Voice()
    {
        _app.Devices.Refresh();
        var pttRow = Ui.Row("Push-to-talk key", Recorder(KeyRecording.Kind.Code, s => s.PttKey, (s, v) => s with { PttKey = v }, false));
        _b.When(s => pttRow.Visibility = s.MicMode == MicMode.Vad ? Visibility.Collapsed : Visibility.Visible);
        var hint = Ui.Footer("");
        _b.When(s => hint.Text = MicModes.Hint(s.MicMode));
        Root.Children.Add(Ui.Header("Transmit"));
        Root.Children.Add(Ui.Group(
        [
            Ui.Row("Mode", _b.Combo(MicModes.All.Select(m => (m, MicModes.Label(m))), s => s.MicMode, (s, v) => s with { MicMode = v })),
            pttRow,
            Ui.Row("Microphone", DeviceCombo(_app.Devices.Inputs, s => s.InputDeviceId, (s, v) => s with { InputDeviceId = v })),
        ]));
        Root.Children.Add(hint);

        Section(null, [Ui.Row("Auto-enhance input", _b.Toggle(s => s.AudioAuto, (s, v) => s with { AudioAuto = v }))],
            "Sets the gain and opens the gate when you speak, from your microphone's own levels.");

        var manual = Ui.Group(
        [
            Ui.Row("Input gain", _b.Slider(Settings.InputGainRange.Min, Settings.InputGainRange.Max, 1, s => s.InputGainDb,
                (s, v) => s with { InputGainDb = v }, v => $"{v:0} dB")),
            Ui.Row("Open threshold", _b.Slider(-60, -6, 1, s => s.OpenThresholdDb, (s, v) => s with { OpenThresholdDb = v }, v => $"{v:0} dB")),
            Ui.Row("Release after", _b.Slider(0, 1500, 50, s => s.ReleaseAfterMs, (s, v) => s with { ReleaseAfterMs = v }, v => $"{v:0} ms")),
        ]);
        _b.When(s =>
        {
            manual.Opacity = s.AudioAuto ? 0.5 : 1;
            manual.IsHitTestVisible = !s.AudioAuto;
        });
        Root.Children.Add(Ui.Header("Manual"));
        Root.Children.Add(manual);

        var agc = _b.Toggle(s => s.AutoGain, (s, v) => s with { AutoGain = v });
        _b.When(s => agc.IsEnabled = VoiceProcessing(s));
        var note = Ui.Footer("");
        _b.When(s => note.Text = ProcessingNote(s));
        Root.Children.Add(Ui.Header("Processing"));
        Root.Children.Add(Ui.Group(
        [
            Ui.Row("Echo cancellation", _b.Toggle(s => s.EchoCancellation, (s, v) => s with { EchoCancellation = v })),
            Ui.Row("Noise suppression", _b.Toggle(s => s.NoiseSuppression != NoiseSuppression.Off,
                (s, v) => s with { NoiseSuppression = v ? NoiseSuppression.Rnnoise : NoiseSuppression.Off })),
            Ui.Row("Automatic gain control", agc),
        ]));
        Root.Children.Add(note);
    }

    /// <summary>Whether the system's voice processing runs (it does all three).</summary>
    public static bool VoiceProcessing(Settings s) => s.EchoCancellation || s.NoiseSuppression != NoiseSuppression.Off;

    public static string ProcessingNote(Settings s) => (s.EchoCancellation, s.NoiseSuppression != NoiseSuppression.Off) switch
    {
        (true, true) => "Windows voice processing cancels echo, removes background noise and, if you like, levels your voice.",
        (false, false) => "The raw microphone, with no processing. Use headphones, or others hear themselves.",
        _ => "Windows voice processing cancels echo and removes noise together: while either is on, both apply.",
    };

    private ComboBox DeviceCombo(IReadOnlyList<AudioDevice> devices, Func<Settings, string> get, Func<Settings, string, Settings> set)
    {
        var saved = get(_b.S);
        var items = new List<(string, string)> { ("", "System default") };
        items.AddRange(StaticAudioDevices.Choices(devices, saved).Select(d => (d.Id, d.Name)));
        return _b.Combo(items, get, set, 300);
    }

    // Playback

    private void Playback()
    {
        _app.Devices.Refresh();
        Section("Output",
        [
            Ui.Row("Output device", DeviceCombo(_app.Devices.Outputs, s => s.OutputDeviceId, (s, v) => s with { OutputDeviceId = v })),
            Ui.Row("Volume", _b.Slider(Settings.OutputVolumeRange.Min, Settings.OutputVolumeRange.Max, 5, s => s.OutputVolume,
                (s, v) => s with { OutputVolume = v }, v => $"{v:0}%")),
            Ui.Row("Auto-enhance output", _b.Toggle(s => s.OutputAuto, (s, v) => s with { OutputAuto = v })),
        ]);
        Section("Jitter buffer",
        [
            Ui.Row("Minimum", _b.Slider(Settings.JitterMinRange.Min, Settings.JitterMinRange.Max, 10, s => s.JitterMinMs,
                (s, v) => s with { JitterMinMs = v }, v => $"{v:0} ms")),
            Ui.Row("Maximum", _b.Slider(Settings.JitterMaxRange.Min, Settings.JitterMaxRange.Max, 10, s => s.JitterMaxMs,
                (s, v) => s with { JitterMaxMs = v }, v => $"{v:0} ms")),
        ]);
    }

    // Video

    private void Video()
    {
        var present = CameraMenu.Devices(_app);
        var saved = _b.S.CameraDeviceId;
        var devices = new List<(string, string)> { ("", "System default") };
        devices.AddRange(present.Select(d => (d.Id, d.Name)));
        if (saved.Length > 0 && present.All(d => d.Id != saved)) devices.Add((saved, "Saved camera (not connected)"));
        var quality = WithNote(Ui.Row("Camera quality",
            _b.Combo(CameraQualities.Order.Select(q => (q, q.Label())), s => s.CameraQuality, (s, v) => s with { CameraQuality = v })), out var qualityNote);
        _b.When(s => qualityNote.Text = s.CameraQuality.SendDescription());
        var support = _model.CameraSupport;
        Section("Your camera",
        [
            Ui.Row("Camera", _b.Combo(devices, s => s.CameraDeviceId, (s, v) => s with { CameraDeviceId = v }, 300)),
            quality,
        ], support.Encode ? "The most your camera sends; it steps down by itself when your connection needs it." : support.Reason);

        var view = WithNote(Ui.Row("Incoming video quality",
            _b.Combo(CameraQualities.Order.Select(q => (q, q.Label())), s => s.CameraViewQuality, (s, v) => s with { CameraViewQuality = v })), out var viewNote);
        _b.When(s => viewNote.Text = s.CameraViewQuality.ViewDescription());
        Section("Other people’s cameras",
        [
            view,
            Ui.Row("Show cameras automatically", _b.Toggle(s => s.CameraAutoShow, (s, v) => s with { CameraAutoShow = v })),
        ], "With automatic showing off, click the camera mark beside a name to show that camera.");
    }

    /// <summary>A form row with a caption under its label that the caller keeps current.</summary>
    private static Grid WithNote(Grid row, out TextBlock note)
    {
        note = Ui.Caption("", wrap: true);
        ((StackPanel)row.Children[0]).Children.Add(note);
        return row;
    }

    // Shortcuts

    private FrameworkElement Recorder(KeyRecording.Kind kind, Func<Settings, string> get, Func<Settings, string, Settings> set, bool allowsNone)
    {
        var r = new KeyRecorder(kind, get(_b.S), allowsNone);
        r.Changed += v => _model.Settings.Update(s => set(s, v));
        _b.When(s =>
        {
            if (r.Value != get(s)) r.Value = get(s);
        });
        return r.Root;
    }

    private void Shortcuts()
    {
        // What the global keys could not do (KeyRouter: TransmitKeys.RegistrationErrors), else a key that types text.
        // The keyboard hook takes no key away from other apps: a global key that types text still types there.
        var keys = _app.Keys.Keys;
        var warn = new StackPanel { Margin = new Thickness(2, 6, 0, 0) };
        _b.When(s =>
        {
            warn.Children.Clear();
            if (keys.RegistrationErrors.TryGetValue("ptt", out var e))
            {
                warn.Children.Add(Ui.Notice(Glyph.Warning, e, Brand.DangerBrush));
            }
            else if (s.GlobalPttKey.Length > 0 && Accelerator.TypesText(s.GlobalPttKey))
            {
                warn.Children.Add(Ui.Notice(Glyph.Warning,
                    $"“{Accelerator.Label(s.GlobalPttKey)}” types text: holding it to talk also types it into the app in front.", Brand.WarnBrush));
            }
        });
        var pttFooter = Ui.Footer("");
        _b.When(s => pttFooter.Text = s.MicMode == MicMode.Vad
            ? "Push to talk is off: the mic mode is Voice activity (Voice settings)."
            : "Hold either key to talk. The global key works while another app is in front, and needs no permission.");
        Root.Children.Add(Ui.Header("Push to talk"));
        Root.Children.Add(Ui.Group(
        [
            Ui.Row("In the window", Recorder(KeyRecording.Kind.Code, s => s.PttKey, (s, v) => s with { PttKey = v }, false)),
            Ui.Row("Everywhere", Recorder(KeyRecording.Kind.Accelerator, s => s.GlobalPttKey, (s, v) => s with { GlobalPttKey = v }, true)),
        ]));
        Root.Children.Add(warn);
        Root.Children.Add(pttFooter);

        Section(null, [Ui.ValueRow("Mute / deafen", "M / D")],
            "In the main window, while no text field has focus. Ctrl+Shift+M and Ctrl+Shift+D work while typing too, and the tray icon's menu has both.");

        Root.Children.Add(Ui.Header("Voice targets"));
        var targets = _b.S.VoiceTargets;
        var rows = new List<UIElement>();
        if (targets.IsEmpty) rows.Add(Ui.Text("No whisper or shout targets yet.", 14, color: Brand.Secondary));
        foreach (var t in targets)
        {
            var id = t.Id;
            string Get(Settings s) => s.VoiceTargets.FirstOrDefault(b => b.Id == id)?.Key ?? "";
            Settings Set(Settings s, string key)
            {
                var list = s.VoiceTargets.ToList();
                var i = list.FindIndex(b => b.Id == id);
                if (i < 0) return s;
                list[i] = list[i] with { Key = key };
                return s with { VoiceTargets = list };
            }
            var row = Ui.Row(t.Label.Length == 0 ? $"Target {t.Id}" : t.Label, Recorder(KeyRecording.Kind.Binding, Get, Set, true), "");
            var sub = (TextBlock)((StackPanel)row.Children[0]).Children[1];
            _b.When(s =>
            {
                var key = Get(s);
                var error = keys.RegistrationErrors.GetValueOrDefault($"target-{id}");
                sub.Text = error ?? (key.Length == 0 ? "" : Accelerator.CodeTypesText(key) ? "In the window only (the key types text)" : "Everywhere");
                sub.Foreground = error is null ? Brand.Secondary : Brand.DangerBrush;
                sub.Visibility = sub.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
            });
            rows.Add(row);
        }
        Root.Children.Add(Ui.Group(rows));
        Root.Children.Add(Ui.Footer("Hold a target's key to whisper or shout to it, in any mic mode."));
    }

    // Text & Chat

    private void Chat()
    {
        Section("Sending",
        [
            Ui.Row("Send with", _b.Combo(
                [(SendKey.Enter, "Enter (Shift+Enter for a new line)"), (SendKey.CtrlEnter, "Ctrl+Enter (Enter for a new line)")],
                s => s.SendKey, (s, v) => s with { SendKey = v }, 300)),
        ]);
        Section("Messages",
        [
            Ui.Row("Highlight messages that mention me", _b.Toggle(s => s.HighlightMentions, (s, v) => s with { HighlightMentions = v })),
            Ui.Row("Group messages from the same person", _b.Toggle(s => s.GroupMessages, (s, v) => s with { GroupMessages = v })),
        ]);
        Section("Sounds",
        [
            Ui.Row("Sound for new messages", _b.Toggle(s => s.NotifySound, (s, v) => s with { NotifySound = v })),
            Ui.Row("Sound when someone joins or leaves your channel", _b.Toggle(s => s.PresenceSound, (s, v) => s with { PresenceSound = v })),
        ]);
    }

    // Appearance

    private void Appearance()
    {
        Section(null,
        [
            Ui.Row("Appearance", _b.Combo([(ThemeChoice.System, "System"), (ThemeChoice.Light, "Light"), (ThemeChoice.Dark, "Dark")],
                s => s.Theme, (s, v) => s with { Theme = v }, 160)),
            Ui.Row("Chat text size", _b.Combo(Enumerable.Range(0, 5).Select(i => (i, $"{100 + i * 10}%")), s => s.TextScale,
                (s, v) => s with { TextScale = v }, 160)),
            Ui.Row("Reduce motion", _b.Toggle(s => s.ReduceMotion, (s, v) => s with { ReduceMotion = v })),
            Ui.Row("Always show the member list", _b.Toggle(s => s.AlwaysShowMembers, (s, v) => s with { AlwaysShowMembers = v })),
        ]);
    }

    // Identity

    private void Identity()
    {
        var id = _model.Identity;
        var fp = Ui.Mono(id is null ? "—" : InfoFormat.Grouped(id.Fingerprint));
        fp.TextAlignment = TextAlignment.Right;
        var rows = new List<UIElement> { Ui.Row("Fingerprint", fp) };
        if (id is not null) rows.Add(Ui.ValueRow("Created", Ui.DateTime(id.Created)));
        Section(null, rows,
            "Your identity is a key kept on this PC. Servers know you by it. To use your account from another device, create a link code there and enter it here when you join.");
        var linked = Ui.Button("Linked devices and keys…", () => _model.OpenDialog(new DialogRoute.Identity()), enabled: _model.State.Synced);
        linked.Margin = new Thickness(0, 14, 0, 0);
        Root.Children.Add(linked);
    }

    // Tokens

    private void Tokens()
    {
        var address = _model.State.Synced ? _model.Address : _b.S.DefaultAddress;
        var tokens = _b.S.Tokens(address);
        var rows = new List<UIElement>();
        if (address.Length == 0)
        {
            rows.Add(Ui.Text("Join a server to manage its tokens.", 14, color: Brand.Secondary));
        }
        else
        {
            foreach (var t in tokens)
            {
                var token = t;
                var remove = Ui.IconButton(Glyph.Remove, $"Remove {t}", () => SetTokens(address, tokens.Where(x => x != token)));
                rows.Add(Ui.Row(t, remove));
            }
            var box = new TextBox { PlaceholderText = "New token", Width = 260 };
            var add = Ui.Button("Add", () => { });
            void Add()
            {
                if (box.Text.Trim().Length == 0) return;
                SetTokens(address, tokens.Append(box.Text));
            }
            add.Click += (_, _) => Add();
            box.KeyDown += (_, e) =>
            {
                if (e.Key == Windows.System.VirtualKey.Enter) Add();
            };
            add.IsEnabled = false;
            box.TextChanged += (_, _) => add.IsEnabled = box.Text.Trim().Length > 0;
            rows.Add(Ui.HStack(8, box, add));
        }
        Section(address.Length == 0 ? "Tokens" : $"Tokens for {address}", rows,
            "A token puts you in the server's matching #token group, which may let you into channels.");
    }

    /// <summary>What the audio devices actually opened (Neo.Audio's AudioEngineReport, from Neo.Platform's WASAPI side).</summary>
    private void AudioEngine()
    {
        var c = _app.Live?.Audio.Controller;
        var rows = new List<UIElement>();
        if (c?.EngineReport is not { } r || !c.Running)
        {
            rows.Add(Ui.Text(c is null ? "No audio engine (demo mode)." : c.LastError is { } err ? $"Not running: {err}" : "Starts when you join a server.",
                14, color: Brand.Secondary));
        }
        else
        {
            string Name(string? id, IReadOnlyList<AudioDevice> list) =>
                id is null ? "—" : list.FirstOrDefault(d => d.Id == id)?.Name ?? id;
            rows.Add(Ui.ValueRow("Microphone", r.InputDeviceId is null ? "None (no capture)" : Name(r.InputDeviceId, _app.Devices.Inputs)));
            if (r.InputDeviceId is not null) rows.Add(Ui.ValueRow("Input format", FormatOf(r.InputRate, r.InputChannels) + (r.CaptureFirstChannelOnly ? ", first channel" : "")));
            rows.Add(Ui.ValueRow("Output", Name(r.OutputDeviceId, _app.Devices.Outputs)));
            rows.Add(Ui.ValueRow("Output format", FormatOf(r.OutputRate, r.OutputChannels)));
            rows.Add(Ui.ValueRow("Processing", r.Processing ?? "—"));
            rows.Add(Ui.ValueRow("Voice processing", r.VoiceProcessing ? (r.Agc ? "on, with automatic gain" : "on") : "off"));
            foreach (var n in r.Notes) rows.Add(Ui.Notice(Glyph.Info, n, Brand.Secondary));
            if (c.LastError is { } e) rows.Add(Ui.Notice(Glyph.Warning, e, Brand.WarnBrush));
        }
        Section("Audio engine", rows,
            "What Windows actually opened: echo cancellation and noise suppression run in the driver's communications processing, or in the Voice Capture DSP when the driver has none.");
    }

    private static string FormatOf(double rate, int channels) =>
        $"{rate / 1000:0.#} kHz, {(channels == 1 ? "mono" : channels == 2 ? "stereo" : $"{channels} channels")}";

    private void SetTokens(string address, IEnumerable<string> list)
    {
        _model.Settings.Update(s => s with { AccessTokens = Settings.WithTokens(s.AccessTokens, address, list) });
        if (_model.State.Synced)
            _ = _model.RunAsync(new ClientCommand.Tokens(_model.Settings.Settings.Tokens(address)), "Updating tokens");
        App.Current.OpenSettings(SettingsPane.Tokens);
    }

    // Connection

    private void Connection()
    {
        var session = new List<UIElement> { Ui.ValueRow("Server", _model.State.Synced ? _model.Address : "Not connected") };
        if (_model.Stats is { } st)
        {
            session.Add(Ui.ValueRow("Transport", st.Transport == TransportPath.Quic ? "QUIC (UDP)" : "WebSocket relay"));
            if (st.RttMs is { } r) session.Add(Ui.ValueRow("Round trip", $"{Math.Round(r)} ms"));
        }
        Section("Session", session);
        Updates();
        Section("About", AppServices.Versions.Select(v => (UIElement)Ui.ValueRow(v.Item1, v.Item2)));
    }

    /// <summary>Self-update (the Mac's Settings › Connection › Updates): channel, daily checks, last check, Check now / Restart now.</summary>
    private void Updates()
    {
        var ui = App.Current.Updates;
        var rows = new List<UIElement> { Ui.ValueRow("Installed", global::Neo.Update.AppBuild.Current.Display) };
        if (ui?.Updater is not { } u)
        {
            rows.Add(Ui.Notice(Glyph.Info, ui?.Switch.Explanation ?? "Updates are off.", Brand.Secondary));
            Section("Updates", rows);
            return;
        }
        var channels = Ui.HStack(16);
        foreach (var c in new[] { global::Neo.Update.UpdateChannel.Stable, global::Neo.Update.UpdateChannel.Beta })
        {
            var channel = c;
            var label = global::Neo.Update.UpdateChannels.Label(c);
            // Radio buttons, not a combo box: the pane is redrawn while connected, which would close an open drop-down.
            var rb = new RadioButton { Content = label, GroupName = "update-channel", IsChecked = u.Channel == c, MinWidth = 0 };
            rb.Checked += (_, _) => u.Channel = channel;
            channels.Children.Add(rb.Named(label + " channel"));
        }
        rows.Add(Ui.Row("Channel", channels, "Beta gets new versions first, and newer stable ones too."));
        var auto = Ui.Toggle(u.AutomaticChecks, on => u.AutomaticChecks = on).Named("Check for updates automatically");
        rows.Add(Ui.Row("Check automatically", auto, "Once a day. Never restarts by itself during a call."));
        rows.Add(Ui.ValueRow("Last check", UpdateWords.LastCheck(u.LastCheck, DateTimeOffset.Now)));
        var status = Ui.Text(UpdateWords.Status(u.Status, u.Staged, u.RestartPending), 14, wrap: true);
        status.Foreground = u.Status.Phase is global::Neo.Update.UpdatePhase.Failed && u.Staged is null ? Brand.WarnBrush : Brand.Secondary;
        var g = Ui.Columns("*", "auto");
        g.ColumnSpacing = 16;
        status.VerticalAlignment = VerticalAlignment.Center;
        g.Children.Add(status.At(0));
        var buttons = Ui.HStack(8);
        if (u.Staged is not null && u.Status.Phase != global::Neo.Update.UpdatePhase.Applying)
            buttons.Children.Add(Ui.Button("Restart now", () => ui.RestartNow(), accent: true).Named("Restart now"));
        if (u.Status.Phase == global::Neo.Update.UpdatePhase.CannotInstall)
            buttons.Children.Add(Ui.Button("Download page", UpdateUi.OpenDownloadPage).Named("Download page"));
        buttons.Children.Add(Ui.Button("Check now", ui.CheckNow, enabled: !u.Busy && u.Status.Phase != global::Neo.Update.UpdatePhase.Applying).Named("Check now"));
        buttons.VerticalAlignment = VerticalAlignment.Center;
        g.Children.Add(buttons.At(1));
        rows.Add(g);
        if (ui.Outcome is { } o) rows.Add(Ui.Notice(o.Ok ? Glyph.Info : Glyph.Warning, o.Describe(global::Neo.Update.AppBuild.Current), o.Ok ? Brand.Secondary : Brand.WarnBrush));
        Section("Updates", rows, "Updates come from dist.thenets.org, signed with the Mumble Neo release key, and replace this folder; your settings and identity are kept elsewhere and stay as they are.");
    }

    // Diagnostics

    private void Diagnostics()
    {
        var meter = new LevelMeter();
        meter.Root.Width = 200;
        meter.Set(_model.Level, false, _model.Mic);
        var mic = _model.Mic;
        var loop = new ToggleSwitch
        {
            OnContent = "",
            OffContent = "",
            MinWidth = 0,
            IsOn = _app.Keys.Keys.Loopback,
            IsEnabled = _model.State.Synced,
        };
        // Through TransmitKeys, as the Mac's toggle: a held voice-target key wins meanwhile.
        loop.Toggled += (_, _) => _app.Keys.Keys.SetLoopback(loop.IsOn);
        Section("Input",
        [
            Ui.Row("Level", meter.Root),
            Ui.ValueRow("Microphone", mic.State.ToString().ToLowerInvariant() + (mic.Problem is { } p ? $" ({p.ToString().ToLowerInvariant()})" : "")),
            Ui.Row("Loopback test", loop),
        ], "The loopback test sends your voice to the server, which sends it straight back: you hear yourself as others would, one round trip later. The mic stays open while it is on, whatever the mic mode.");

        var net = new List<UIElement>();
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
            net.Add(Ui.Text("Not connected.", 14, color: Brand.Secondary));
        }
        Section("Network", net);
        AudioEngine();
        if (_model.Stats?.Speakers is { Count: > 0 } speakers)
        {
            Section("Speakers", speakers.Keys.Order().Select(s =>
            {
                var sp = speakers[s];
                return (UIElement)Ui.ValueRow(_model.State.Users.Get(s)?.Name ?? $"#{s}",
                    $"buffer {(int)sp.BufferedMs} ms · lost {sp.Lost} · late {sp.Late}");
            }));
        }
    }
}
