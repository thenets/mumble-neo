// The voice dock along the bottom of the chat (the Windows VoiceDock.cs,
// macos VoiceDock.swift): mute and deafen as AdwSplitButtons (the arrow
// opens the device menu, and the mute one the mic mode), the push-to-talk
// badge, auto-enhance, the level meter, the transport and round trip, and
// disconnect.

using Neo.Core;

namespace Neo.Linux.App;

public sealed class VoiceDock : View
{
    private readonly AppServices _app;
    private readonly Gtk.Box _root = Ui.HBox(10);
    private readonly Adw.SplitButton _mute = Adw.SplitButton.New();
    private readonly Adw.SplitButton _deafen = Adw.SplitButton.New();
    private readonly Adw.SplitButton _camera = Adw.SplitButton.New();
    private readonly Gtk.Box _ptt;
    private readonly Gtk.Label _pttText = Ui.Text("");
    private readonly Gtk.Image _pttIcon = Ui.Icon(Icon.Hand, 14);
    private readonly Gtk.ToggleButton _auto = Gtk.ToggleButton.New();
    private readonly LevelMeter _meter = new();
    private readonly Gtk.Box _transport = Ui.HBox(5);
    private readonly Gtk.Button _disconnect;
    private bool _syncing;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.Level), nameof(AppModel.Stats), nameof(AppModel.Mic), nameof(AppModel.Address),
        nameof(AppModel.LocalCamera),
    };

    /// <summary>The dock on screen now (test mode opens its menus for screenshots).</summary>
    public static VoiceDock? Current { get; private set; }

    public VoiceDock(AppServices app) : base(app.Model)
    {
        _app = app;
        _mute.IconName = Icon.Mic;
        _mute.DropdownTooltip = "Microphone and voice activation";
        _mute.OnClicked += (_, _) => Model.ToggleSelfMute();
        _mute.Popover = MenuPopover.Dynamic(MuteMenu);
        _mute.Direction = Gtk.ArrowType.Up;

        _deafen.IconName = Icon.Headphones;
        _deafen.DropdownTooltip = "Output device";
        _deafen.OnClicked += (_, _) => Model.ToggleSelfDeaf();
        _deafen.Popover = MenuPopover.Dynamic(OutputMenu);
        _deafen.Direction = Gtk.ArrowType.Up;

        // The camera: the button turns it on or off, the arrow picks the device and the quality.
        _camera.IconName = CameraBadges.IconName;
        _camera.DropdownTooltip = "Camera and camera quality";
        _camera.OnClicked += (_, _) => Model.ToggleCamera();
        _camera.Popover = MenuPopover.Dynamic(() => CameraMenu.Items(_app));
        _camera.Direction = Gtk.ArrowType.Up;

        // The push-to-talk badge lights while the key is held.
        _app.Keys.Keys.PropertyChanged += OnKeys;
        Current = this;
        _ptt = Ui.HBox(4, _pttIcon, _pttText).Css("neo-ptt");
        _ptt.Valign = Gtk.Align.Center;

        _auto.IconName = Icon.Wand;
        _auto.TooltipText = "Auto-enhance input: gain and noise handled for you";
        _auto.AddCssClass("flat");
        _auto.OnToggled += (_, _) =>
        {
            if (!_syncing) Model.Settings.Update(s => s with { AudioAuto = _auto.Active });
        };

        _disconnect = Ui.IconButton(Icon.HangUp, "Disconnect", () => Model.Disconnect(), "neo-hangup circular");

        _meter.Root.Hexpand = true;
        _meter.Root.Halign = Gtk.Align.Fill;
        _transport.Valign = Gtk.Align.Center;
        _root.Append(_mute);
        _root.Append(_deafen);
        _root.Append(_camera);
        _root.Append(_ptt);
        _root.Append(_auto);
        _root.Append(_meter.Root);
        _root.Append(_transport);
        _root.Append(_disconnect);
        _root.AddCssClass("card");
        _root.AddCssClass("neo-dock");
        Refresh(new HashSet<string>());
    }

    public override Gtk.Widget Root => _root;

    /// <summary>Open the microphone (mute) or output (deafen) menu, as the split button's arrow does.</summary>
    public void OpenMenu(bool input) => (input ? _mute : _deafen).Popup();

    /// <summary>Open the camera menu, as the camera button's arrow does (test mode).</summary>
    public void OpenCameraMenu() => _camera.Popup();

    /// <summary>Whether one of the dock's menus is on screen (test mode).</summary>
    public bool MenuOpen => _mute.Popover?.GetMapped() == true || _deafen.Popover?.GetMapped() == true || _camera.Popover?.GetMapped() == true;

    public void CloseMenus()
    {
        _mute.Popdown();
        _deafen.Popdown();
        _camera.Popdown();
    }

    private void OnKeys(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(TransmitKeys.PttDown)) Mark("ptt");
    }

    public override void Dispose()
    {
        _app.Keys.Keys.PropertyChanged -= OnKeys;
        if (Current == this) Current = null;
        base.Dispose();
    }

    private List<(MenuEntry, Action?)> OutputMenu()
    {
        _app.Devices.Refresh();
        return DeviceItems("Output", _app.Devices.Outputs, Model.Settings.Settings.OutputDeviceId,
            id => Model.Settings.Update(s => s with { OutputDeviceId = id }));
    }

    private List<(MenuEntry, Action?)> MuteMenu()
    {
        _app.Devices.Refresh();
        var st = Model.Settings.Settings;
        var items = DeviceItems("Microphone", _app.Devices.Inputs, st.InputDeviceId, id => Model.Settings.Update(s => s with { InputDeviceId = id }));
        items.Add(MenuPopover.Separator());
        items.Add(MenuPopover.Note("Voice activation"));
        foreach (var m in MicModes.All)
        {
            var mode = m;
            items.Add(MenuPopover.Local(MicModes.Label(m), () => Model.Settings.Update(s => s with { MicMode = mode }), st.MicMode == m,
                MicModes.ShortHint(m, st.PttKey, st.GlobalPttKey)));
        }
        return items;
    }

    private static List<(MenuEntry, Action?)> DeviceItems(string title, IReadOnlyList<AudioDevice> list, string selected, Action<string> pick)
    {
        var items = new List<(MenuEntry, Action?)> { MenuPopover.Note(title), MenuPopover.Local("System default", () => pick(""), selected.Length == 0) };
        foreach (var d in StaticAudioDevices.Choices(list, selected))
        {
            var id = d.Id;
            items.Add(MenuPopover.Local(d.Name, () => pick(id), selected == d.Id));
        }
        return items;
    }

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        var me = Model.SelfUser;
        var muted = me?.SelfMute == true;
        var deaf = me?.SelfDeaf == true;
        var st = Model.Settings.Settings;

        _mute.IconName = muted ? Icon.MicOff : Icon.Mic;
        Tone(_mute, muted);
        _mute.TooltipText = muted ? "Unmute (M)" : "Mute (M)";
        _deafen.IconName = deaf ? Icon.SpeakerOff : Icon.Headphones;
        Tone(_deafen, deaf);
        _deafen.TooltipText = deaf ? "Undeafen (D)" : "Deafen (D)";

        var camOn = Model.OwnCamera is not OwnCamera.Idle;
        var blocker = Model.CameraBlocker;
        if (camOn) _camera.AddCssClass("suggested-action");
        else _camera.RemoveCssClass("suggested-action");
        _camera.Sensitive = camOn || blocker is null;
        _camera.TooltipText = camOn ? "Turn your camera off" : blocker ?? "Turn your camera on";

        // The push-to-talk badge, while a push-to-talk mode is on: lit while the key is held.
        var down = _app.Keys.Keys.PttDown;
        _ptt.Visible = st.MicMode != MicMode.Vad;
        _pttText.SetText(KeyCodes.Label(st.PttKey));
        _pttIcon.SetFromIconName(down ? Icon.Mic : Icon.Hand);
        if (down) _ptt.AddCssClass("down");
        else _ptt.RemoveCssClass("down");
        _ptt.TooltipText = $"{MicModes.Label(st.MicMode)}: {MicModes.Hint(st.MicMode)}";

        _syncing = true;
        _auto.Active = st.AudioAuto;
        _syncing = false;

        _meter.Set(Model.Level, muted || deaf, Model.Mic);

        GirLifetime.Clear(_transport);
        if (Model.Stats is { } s)
        {
            var rtt = s.RttMs ?? 0;
            var dot = Ui.Text("●", rtt > 150 ? "neo-warn" : "neo-speaking");
            _transport.Append(dot);
            _transport.Append(Ui.Text(s.Transport == TransportPath.Quic ? "QUIC" : "Relay", "heading caption"));
            if (s.RttMs is { } r) _transport.Append(Ui.Caption($"{Math.Round(r)} ms"));
            _transport.TooltipText = s.Transport == TransportPath.Relay ? "On the WebSocket relay" + (s.FallbackReason is { } why ? $": {why}" : "") : "QUIC (UDP)";
        }
        _disconnect.TooltipText = $"Disconnect from {Model.Address}";
    }

    private static void Tone(Gtk.Widget w, bool danger)
    {
        if (danger) w.AddCssClass("neo-danger");
        else w.RemoveCssClass("neo-danger");
    }
}

/// <summary>The microphone level: a bar with the gate's threshold, green while it is open (VoiceDock.swift LevelMeter).</summary>
public sealed class LevelMeter
{
    private readonly Gtk.DrawingArea _area = Gtk.DrawingArea.New();
    private readonly Gtk.Label _problem = Ui.Text("Microphone unavailable", "caption error");
    private LevelEvent? _level;
    private bool _muted;

    public Gtk.Box Root { get; } = Ui.VBox(2);

    public LevelMeter()
    {
        _area.HeightRequest = 6;
        _area.WidthRequest = 40;
        _area.SetDrawFunc(Draw);
        _problem.Visible = false;
        Root.Append(_problem);
        Root.Append(_area);
        Root.Valign = Gtk.Align.Center;
    }

    public void Set(LevelEvent? level, bool muted, MicStatus mic)
    {
        _level = level;
        _muted = muted;
        _problem.Visible = mic.State == MicState.Failed;
        Root.TooltipText = level is { } l ? $"Input {Math.Round(l.Db)} dBFS" : "No input";
        _area.QueueDraw();
    }

    private static double Frac(double db) => Math.Min(1, Math.Max(0, (db + 60) / 60));

    private static void Rounded(Cairo.Context cr, double x, double y, double w, double h)
    {
        var r = Math.Min(h / 2, w / 2);
        cr.MoveTo(x + r, y);
        cr.Arc(x + w - r, y + r, r, -Math.PI / 2, Math.PI / 2);
        cr.Arc(x + r, y + r, r, Math.PI / 2, 3 * Math.PI / 2);
        cr.ClosePath();
    }

    private void Draw(Gtk.DrawingArea area, Cairo.Context cr, int width, int height)
    {
        Brand.Foreground(cr, 0.12);
        Rounded(cr, 0, 0, width, height);
        cr.Fill();
        var frac = _level is { } l ? Frac(l.Db) : 0;
        if (_muted) Brand.Foreground(cr, 0.35);
        else if (_level?.Open == true) Brand.Source(cr, Brand.Speaking);
        else Brand.Foreground(cr, 0.3);
        Rounded(cr, 0, 0, Math.Max(height, width * frac), height);
        cr.Fill();
        if (_level?.ThresholdDb is { } t)
        {
            Brand.Foreground(cr, 0.5);
            cr.Rectangle(width * Frac(t), 0, 1.5, height);
            cr.Fill();
        }
    }
}
