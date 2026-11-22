// The voice dock along the bottom of the chat (macos/Sources/NeoUI/VoiceDock.swift):
// mute and deafen as split buttons (the arrow opens the device menu, and the
// mute one the mic mode), the camera (the arrow opens the camera and its
// quality), the push-to-talk badge, auto-enhance, the level meter, the
// transport and round trip, and disconnect.

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Neo.Core;

namespace Neo.App;

public sealed class VoiceDock : View
{
    private readonly AppServices _app;
    private readonly Border _root;
    private readonly SplitButton _mute;
    private readonly SplitButton _deafen;
    private readonly SplitButton _camera;
    private readonly FontIcon _cameraIcon = Ui.Icon(Glyph.Camera, 16);
    private readonly FontIcon _muteIcon = Ui.Icon(Glyph.Mic, 16);
    private readonly FontIcon _deafIcon = Ui.Icon(Glyph.Headphones, 16);
    private readonly Border _ptt;
    private readonly TextBlock _pttText = Ui.Text("", 12, FontWeights.SemiBold);
    private readonly FontIcon _pttIcon = Ui.Icon(Glyph.Hand, 11);
    private readonly ToggleButton _auto;
    private readonly LevelMeter _meter = new();
    private readonly StackPanel _transport = Ui.HStack(5);
    private readonly Button _disconnect;
    private bool _syncing;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.Level), nameof(AppModel.Stats), nameof(AppModel.Mic), nameof(AppModel.Address),
        nameof(AppModel.LocalCamera),
    };

    public VoiceDock(AppServices app) : base(app.Model)
    {
        _app = app;
        _mute = new SplitButton { Content = _muteIcon, Padding = new Thickness(10, 6, 10, 6) };
        _mute.Click += (_, _) => Model.ToggleSelfMute();
        var muteMenu = new MenuFlyout();
        muteMenu.Opening += (_, _) => FillMuteMenu(muteMenu);
        _mute.Flyout = muteMenu;

        _deafen = new SplitButton { Content = _deafIcon, Padding = new Thickness(10, 6, 10, 6) };
        _deafen.Click += (_, _) => Model.ToggleSelfDeaf();
        var deafMenu = new MenuFlyout();
        deafMenu.Opening += (_, _) => FillOutputMenu(deafMenu);
        _deafen.Flyout = deafMenu;

        // The camera: the button turns it on or off, the arrow picks the device and the quality.
        // While something stops it (CameraBlocker) the button stays enabled and says why (a
        // disabled control shows no tooltip in WinUI).
        _camera = new SplitButton { Content = _cameraIcon, Padding = new Thickness(10, 6, 10, 6) };
        _camera.Click += (_, _) =>
        {
            if (Model.OwnCamera is OwnCamera.Idle && Model.CameraBlocker is { } why) Model.ShowToast(why);
            else Model.ToggleCamera();
        };
        var cameraMenu = new MenuFlyout();
        cameraMenu.Opening += (_, _) => CameraMenu.Fill(cameraMenu, _app);
        _camera.Flyout = cameraMenu;
        // The push-to-talk badge lights while the key is held.
        _app.Keys.Keys.PropertyChanged += OnKeys;
        Current = this;

        _ptt = new Border
        {
            Child = Ui.HStack(4, _pttIcon, _pttText),
            CornerRadius = new CornerRadius(10),
            Padding = new Thickness(8, 3, 8, 4),
            VerticalAlignment = VerticalAlignment.Center,
        };

        _auto = new ToggleButton { Content = Ui.Icon(Glyph.Wand, 16), Padding = new Thickness(10, 6, 10, 6) };
        _auto.Tip("Auto-enhance input: gain and noise handled for you");
        _auto.Click += (_, _) =>
        {
            if (!_syncing) Model.Settings.Update(s => s with { AudioAuto = _auto.IsChecked == true });
        };

        _disconnect = new Button { Content = Ui.Icon(Glyph.HangUp, 16, Brand.White), Padding = new Thickness(12, 6, 12, 6), Background = Brand.DangerBrush };
        _disconnect.Click += (_, _) => Model.Disconnect();

        var g = Ui.Columns("auto", "auto", "auto", "auto", "auto", "*", "auto", "auto");
        g.ColumnSpacing = 10;
        g.Children.Add(_mute.At(0));
        g.Children.Add(_deafen.At(1));
        g.Children.Add(_camera.At(2));
        g.Children.Add(_ptt.At(3));
        g.Children.Add(_auto.At(4));
        _meter.Root.MinWidth = 40;
        _meter.Root.MaxWidth = 200;
        _meter.Root.HorizontalAlignment = HorizontalAlignment.Left;
        g.Children.Add(_meter.Root.At(5));
        _transport.VerticalAlignment = VerticalAlignment.Center;
        g.Children.Add(_transport.At(6));
        g.Children.Add(_disconnect.At(7));
        _root = new Border
        {
            Child = g,
            Padding = new Thickness(12, 8, 12, 8),
            Margin = new Thickness(12, 0, 12, 12),
            CornerRadius = new CornerRadius(24),
            Background = Brand.CardBackground,
            BorderBrush = Brand.CardStroke,
            BorderThickness = new Thickness(1),
        };
        // A narrow chat column (the push-to-talk badge shown) has no room for the
        // transport: it gives way so disconnect stays whole (Diagnostics has it).
        _root.SizeChanged += (_, _) => Fit();
        Refresh(new HashSet<string>());
    }

    public override FrameworkElement Root => _root;

    /// <summary>The dock on screen now (test mode opens its menus for screenshots).</summary>
    public static VoiceDock? Current { get; private set; }

    /// <summary>Open the microphone (mute) or output (deafen) menu, as the split button's arrow does.</summary>
    public void OpenMenu(bool input)
    {
        var b = input ? _mute : _deafen;
        // A copy of the button's menu (the split button keeps its own flyout's
        // state), drawn inside the window so the app's own shot has it.
        var f = new MenuFlyout { ShouldConstrainToRootBounds = true };
        if (input) FillMuteMenu(f);
        else FillOutputMenu(f);
        _shown = f;
        f.ShowAt(b, new FlyoutShowOptions { Placement = FlyoutPlacementMode.TopEdgeAlignedLeft });
    }

    private MenuFlyout? _shown;

    /// <summary>Open the camera menu, as the camera button's arrow does (test mode's camera-menu).</summary>
    public void OpenCameraMenu()
    {
        var f = new MenuFlyout { ShouldConstrainToRootBounds = true };
        CameraMenu.Fill(f, _app);
        _shown = f;
        f.ShowAt(_camera, new FlyoutShowOptions { Placement = FlyoutPlacementMode.TopEdgeAlignedLeft });
    }

    /// <summary>Whether a menu opened by OpenMenu or OpenCameraMenu is open.</summary>
    public bool MenuOpen => _shown?.IsOpen == true;

    public void CloseMenus()
    {
        _mute.Flyout.Hide();
        _deafen.Flyout.Hide();
        _camera.Flyout.Hide();
        _shown?.Hide();
        _shown = null;
    }

    private void Fit()
    {
        var w = _root.ActualWidth;
        var need = _ptt.Visibility == Visibility.Visible ? 600 : 480;
        _transport.Visibility = w > 0 && w < need ? Visibility.Collapsed : Visibility.Visible;
    }

    private void OnKeys(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(TransmitKeys.PttDown)) Refresh(new HashSet<string>());
    }

    public override void Dispose()
    {
        _app.Keys.Keys.PropertyChanged -= OnKeys;
        if (Current == this) Current = null;
        base.Dispose();
    }

    private void FillOutputMenu(MenuFlyout f)
    {
        f.Items.Clear();
        _app.Devices.Refresh();
        DeviceItems(f.Items, "Output", _app.Devices.Outputs, Model.Settings.Settings.OutputDeviceId,
            id => Model.Settings.Update(s => s with { OutputDeviceId = id }));
    }

    private void FillMuteMenu(MenuFlyout f)
    {
        f.Items.Clear();
        _app.Devices.Refresh();
        var st = Model.Settings.Settings;
        DeviceItems(f.Items, "Microphone", _app.Devices.Inputs, st.InputDeviceId, id => Model.Settings.Update(s => s with { InputDeviceId = id }));
        f.Items.Add(new MenuFlyoutSeparator());
        f.Items.Add(MenuBuilder.Header("Voice activation"));
        foreach (var m in MicModes.All)
        {
            var mode = m;
            f.Items.Add(MenuBuilder.Radio(MicModes.Label(m), st.MicMode == m, () => Model.Settings.Update(s => s with { MicMode = mode }),
                "micmode", MicModes.ShortHint(m, st.PttKey, st.GlobalPttKey)));
        }
    }

    private static void DeviceItems(IList<MenuFlyoutItemBase> items, string title, IReadOnlyList<AudioDevice> list, string selected, Action<string> pick)
    {
        var group = "dev-" + title;
        items.Add(MenuBuilder.Header(title));
        items.Add(MenuBuilder.Radio("System default", selected.Length == 0, () => pick(""), group));
        foreach (var d in StaticAudioDevices.Choices(list, selected))
        {
            var id = d.Id;
            items.Add(MenuBuilder.Radio(d.Name, selected == d.Id, () => pick(id), group));
        }
    }

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        var me = Model.SelfUser;
        var muted = me?.SelfMute == true;
        var deaf = me?.SelfDeaf == true;
        var st = Model.Settings.Settings;

        _muteIcon.Glyph = muted ? Glyph.MicOff : Glyph.Mic;
        _muteIcon.Foreground = muted ? Brand.DangerBrush : Brand.Primary;
        _mute.Tip(muted ? "Unmute (M)" : "Mute (M)");
        _deafIcon.Glyph = deaf ? Glyph.SpeakerOff : Glyph.Headphones;
        _deafIcon.Foreground = deaf ? Brand.DangerBrush : Brand.Primary;
        _deafen.Tip(deaf ? "Undeafen (D)" : "Deafen (D)");

        // The camera: accent while starting or on; dimmed, saying why, while something stops it.
        var camOn = Model.OwnCamera is not OwnCamera.Idle;
        var blocker = camOn ? null : Model.CameraBlocker;
        _cameraIcon.Foreground = camOn ? Brand.White : Brand.Primary;
        if (camOn) _camera.Background = Brand.AccentBrush;
        else _camera.ClearValue(Control.BackgroundProperty);
        _cameraIcon.Opacity = blocker is null ? 1 : 0.45;
        _camera.Tip(camOn ? "Turn your camera off" : blocker ?? "Turn your camera on");

        // The push-to-talk badge, while a push-to-talk mode is on: lit while the key is held.
        var down = _app.Keys.Keys.PttDown;
        _ptt.Visibility = st.MicMode == MicMode.Vad ? Visibility.Collapsed : Visibility.Visible;
        _pttText.Text = KeyCodes.Label(st.PttKey);
        _pttIcon.Glyph = down ? Glyph.Mic : Glyph.Hand;
        _ptt.Background = down ? Brand.Brush(Brand.Speaking, 0.25) : Brand.Subtle;
        _ptt.Tip($"{MicModes.Label(st.MicMode)}: {MicModes.Hint(st.MicMode)}");
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(_ptt,
            $"{MicModes.Label(st.MicMode)}, {(down ? "talking" : MicModes.ShortHint(st.MicMode, st.PttKey, st.GlobalPttKey))}");

        _syncing = true;
        _auto.IsChecked = st.AudioAuto;
        _syncing = false;

        _meter.Set(Model.Level, muted || deaf, Model.Mic);

        _transport.Children.Clear();
        if (Model.Stats is { } s)
        {
            var rtt = s.RttMs ?? 0;
            _transport.Children.Add(new Ellipse { Width = 7, Height = 7, Fill = rtt > 150 ? Brand.WarnBrush : Brand.SpeakingBrush });
            _transport.Children.Add(Ui.Text(s.Transport == TransportPath.Quic ? "QUIC" : "Relay", 12, FontWeights.SemiBold));
            if (s.RttMs is { } r) _transport.Children.Add(Ui.Caption($"{Math.Round(r)} ms"));
            _transport.Tip(s.Transport == TransportPath.Relay ? "On the WebSocket relay" + (s.FallbackReason is { } why ? $": {why}" : "") : "QUIC (UDP)");
        }
        _disconnect.Tip($"Disconnect from {Model.Address}");
        Fit();
    }
}

/// <summary>The microphone level: a bar with the gate's threshold, green while it is open (VoiceDock.swift LevelMeter).</summary>
public sealed class LevelMeter
{
    private readonly Grid _track = new() { Height = 6, VerticalAlignment = VerticalAlignment.Center };
    private readonly Rectangle _bar = new() { RadiusX = 3, RadiusY = 3, HorizontalAlignment = HorizontalAlignment.Left, Width = 4 };
    private readonly Rectangle _threshold = new() { Width = 1.5, HorizontalAlignment = HorizontalAlignment.Left };
    private readonly TextBlock _problem = Ui.Text("Microphone unavailable", 10, color: Brand.DangerBrush);
    private LevelEvent? _level;

    public Grid Root { get; } = Ui.Rows("auto", "auto");

    public LevelMeter()
    {
        _track.Children.Add(new Rectangle { RadiusX = 3, RadiusY = 3, Fill = Brand.Subtle });
        _track.Children.Add(_bar);
        _track.Children.Add(_threshold);
        _problem.Visibility = Visibility.Collapsed;
        Root.Children.Add(_problem.At(0, 0));
        Root.Children.Add(_track.At(0, 1));
        Root.VerticalAlignment = VerticalAlignment.Center;
        _track.SizeChanged += (_, _) => Layout();
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(Root, "Input level");
    }

    public void Set(LevelEvent? level, bool muted, MicStatus mic)
    {
        _level = level;
        _bar.Fill = muted ? Brand.Secondary : level?.Open == true ? Brand.SpeakingBrush : Brand.Tertiary;
        _threshold.Fill = Brand.Primary;
        _threshold.Opacity = 0.5;
        _problem.Visibility = mic.State == MicState.Failed ? Visibility.Visible : Visibility.Collapsed;
        ToolTipService.SetToolTip(Root, level is { } l ? $"Input {Math.Round(l.Db)} dBFS" : "No input");
        Layout();
    }

    private static double Frac(double db) => Math.Min(1, Math.Max(0, (db + 60) / 60));

    private void Layout()
    {
        var w = _track.ActualWidth;
        if (w <= 0) return;
        _bar.Width = Math.Max(4, w * (_level is { } l ? Frac(l.Db) : 0));
        if (_level?.ThresholdDb is { } t)
        {
            _threshold.Visibility = Visibility.Visible;
            _threshold.Margin = new Thickness(w * Frac(t), 0, 0, 0);
        }
        else
        {
            _threshold.Visibility = Visibility.Collapsed;
        }
    }
}
