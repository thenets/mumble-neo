// Local volume and local mute for one user (macos/Sources/NeoUI/LocalVolumePopover.swift,
// web LocalVolumePopover.tsx). Local means local: it changes only what you
// hear, and is remembered by the user's identity fingerprint. The user
// context menu's "Local volume…" opens it as a flyout on the row the menu
// came from (AppModel.LocalVolumePopover names whose and which list); from
// elsewhere it is the dialog.

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Neo.Core;

namespace Neo.App;

/// <summary>The slider, mute and reset: in the flyout and in the dialog.</summary>
public sealed class LocalVolumeControls
{
    private readonly AppModel _model;
    private readonly uint _session;
    private readonly Slider _slider = new() { Minimum = 0, Maximum = 200, StepFrequency = 5, Width = 180, VerticalAlignment = VerticalAlignment.Center };
    private readonly TextBlock _pct = Ui.Text("", 13);
    private readonly CheckBox _mute = new() { Content = "Mute for me" };
    private readonly Button _reset;
    private readonly FontIcon _speaker = Ui.Icon(Glyph.Speaker, 14, Brand.Secondary);
    private bool _syncing;

    public StackPanel Root { get; } = new() { Spacing = 10 };

    public LocalVolumeControls(AppModel model, uint session, bool compact, double sliderWidth = 180)
    {
        _model = model;
        _session = session;
        _slider.Width = sliderWidth;
        _pct.Width = 52;
        _pct.TextWrapping = TextWrapping.NoWrap;
        _pct.TextTrimming = TextTrimming.None;
        _pct.TextAlignment = TextAlignment.Right;
        if (compact)
        {
            var name = model.State.Users.Get(session)?.Name ?? "Local volume";
            Root.Children.Add(Ui.HStack(4, Ui.Text(name, 14, FontWeights.SemiBold), Ui.Caption("· only for you")));
        }
        Root.Children.Add(Ui.HStack(8, _speaker, _slider, Ui.Icon(Glyph.Volume3, 14, Brand.Secondary), _pct));
        _reset = Ui.Button("Reset", () => _model.SetLocal(_session, volume: 1, muted: false));
        var bottom = Ui.Columns("*", "auto");
        bottom.Children.Add(_mute.At(0));
        bottom.Children.Add(_reset.At(1));
        Root.Children.Add(bottom);
        _slider.ValueChanged += (_, e) =>
        {
            if (!_syncing) _model.SetLocal(_session, volume: Math.Round(e.NewValue / 5) * 5 / 100);
        };
        _mute.Click += (_, _) => _model.SetLocal(_session, muted: _mute.IsChecked == true);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(_slider, $"Local volume for {model.State.Users.Get(session)?.Name ?? "this user"}");
        Sync();
        _model.PropertyChanged += OnChanged;
        Root.Unloaded += (_, _) => _model.PropertyChanged -= OnChanged;
        Root.Loaded += (_, _) =>
        {
            _model.PropertyChanged -= OnChanged;
            _model.PropertyChanged += OnChanged;
            Sync();
        };
    }

    private void OnChanged(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName is nameof(AppModel.LocalVolumes) or nameof(AppModel.SessionVolumes)) Sync();
    }

    private void Sync()
    {
        var local = _model.LocalSettingsFor(_session);
        var v = local.Volume ?? 1;
        _syncing = true;
        _slider.Value = Math.Round(v * 100);
        _mute.IsChecked = local.Muted == true;
        _syncing = false;
        _pct.Text = $"{Math.Round(v * 100)}%";
        _speaker.Glyph = local.Muted == true ? Glyph.SpeakerOff : Glyph.Speaker;
        _reset.IsEnabled = v != 1 || local.Muted == true;
    }
}

/// <summary>
/// The flyout of one list (sidebar or member panel): shown on the row of
/// AppModel.LocalVolumePopover when it names this list, and clearing it when
/// dismissed.
/// </summary>
public sealed class LocalVolumePopovers(AppModel model, LocalVolumeAnchor.PlaceKind place)
{
    private Flyout? _open;
    private uint? _session;

    public void Sync(Func<uint, FrameworkElement?> row)
    {
        var want = model.LocalVolumePopover is { } a && a.Place == place ? a.Session : (uint?)null;
        // Already showing (or about to) for the same person: nothing to do.
        if (want == _session && (_open is not null || want is null)) return;
        _open?.Hide();
        _open = null;
        _session = want;
        if (want is not { } s) return;
        if (row(s) is not { } at)
        {
            Log.Info($"volume popover ({place}): no row for session {s}");
            return;
        }
        var f = new Flyout
        {
            Content = new LocalVolumeControls(model, s, compact: true).Root,
            Placement = FlyoutPlacementMode.Right,
        };
        f.Closed += (_, _) =>
        {
            Log.Info($"volume popover ({place}) closed");
            if (!ReferenceEquals(_open, f)) return;
            _open = null;
            _session = null;
            if (model.LocalVolumePopover?.Session == s) model.LocalVolumePopover = null;
        };
        _open = f;
        // After layout, so the row is in the tree.
        AppServices.After(50, () =>
        {
            if (!ReferenceEquals(_open, f)) return;
            if (at.XamlRoot is null) Log.Info($"volume popover ({place}): the row is not in the tree");
            Ui.ShowAt(f, at);
        });
    }
}
