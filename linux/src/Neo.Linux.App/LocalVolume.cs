// Local volume and local mute for one user (the Windows LocalVolume.cs and
// LocalVolumePopover.cs, macos LocalVolumePopover.swift). Local means local:
// it changes only what you hear, and is remembered by the user's identity
// fingerprint. The user context menu's "Local volume…" opens it as a popover
// on the row the menu came from (AppModel.LocalVolumePopover names whose and
// which list); from elsewhere it is the dialog.

using Neo.Core;

namespace Neo.Linux.App;

/// <summary>The slider, mute and reset: in the popover, the member card and the dialog.</summary>
public sealed class LocalVolumeControls : IDisposable
{
    private readonly AppModel _model;
    private readonly uint _session;
    private readonly Gtk.Scale _slider = Gtk.Scale.NewWithRange(Gtk.Orientation.Horizontal, 0, 200, 5);
    private readonly Gtk.Label _pct = Ui.Text("", "numeric", xalign: 1);
    private readonly Gtk.CheckButton _mute = Gtk.CheckButton.NewWithLabel("Mute for me");
    private readonly Gtk.Button _reset;
    private readonly Gtk.Image _speaker = Ui.Icon(Icon.Speaker, 16, "dim-label");
    private bool _syncing;
    private bool _listening;

    public Gtk.Box Root { get; } = Ui.VBox(10);

    public LocalVolumeControls(AppModel model, uint session, bool compact, int sliderWidth = 180)
    {
        _model = model;
        _session = session;
        _slider.WidthRequest = sliderWidth;
        _slider.DrawValue = false;
        _slider.Hexpand = true;
        _slider.AddMark(100, Gtk.PositionType.Bottom, null);
        _pct.WidthChars = 5;
        if (compact)
        {
            var name = model.State.Users.Get(session)?.Name ?? "Local volume";
            Root.Append(Ui.HBox(4, Ui.Text(name, "heading"), Ui.Caption("· only for you")));
        }
        Root.Append(Ui.HBox(8, _speaker, _slider, Ui.Icon(Icon.Volume3, 16, "dim-label"), _pct));
        _reset = Ui.Button("Reset", () => _model.SetLocal(_session, volume: 1, muted: false));
        var bottom = Ui.HBox(8, _mute.Expand(), _reset);
        Root.Append(bottom);
        _slider.OnValueChanged += (_, _) =>
        {
            if (!_syncing) _model.SetLocal(_session, volume: Math.Round(_slider.GetValue() / 5) * 5 / 100);
        };
        _mute.OnToggled += (_, _) =>
        {
            if (!_syncing) _model.SetLocal(_session, muted: _mute.Active);
        };
        _slider.TooltipText = $"Local volume for {model.State.Users.Get(session)?.Name ?? "this user"}";
        Sync();
        Listen(true);
        Root.OnMap += (_, _) =>
        {
            Listen(true);
            Sync();
        };
        Root.OnUnmap += (_, _) => Listen(false);
    }

    private void Listen(bool on)
    {
        if (on == _listening) return;
        _listening = on;
        if (on) _model.PropertyChanged += OnChanged;
        else _model.PropertyChanged -= OnChanged;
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
        _slider.SetValue(Math.Round(v * 100));
        _mute.Active = local.Muted == true;
        _syncing = false;
        _pct.SetText($"{Math.Round(v * 100)}%");
        _speaker.SetFromIconName(local.Muted == true ? Icon.SpeakerOff : Icon.Speaker);
        _reset.Sensitive = v != 1 || local.Muted == true;
    }

    public void Dispose() => Listen(false);
}

/// <summary>
/// The local volume popover of one list (sidebar or member panel): shown
/// beside the row of AppModel.LocalVolumePopover when it names this list, and
/// clearing it when dismissed. Parented to the list, pointed at the row.
/// </summary>
public sealed class LocalVolumePopovers(AppModel model, LocalVolumeAnchor.PlaceKind place, Gtk.Widget parent, Gtk.PositionType side)
{
    private Gtk.Popover? _open;
    private LocalVolumeControls? _controls;
    private uint? _session;
    private bool _closing;

    /// <summary>Whether a popover is open (test mode).</summary>
    public bool IsOpen => _open is not null;

    public void Sync(Func<uint, Gtk.Widget?> row)
    {
        var want = model.LocalVolumePopover is { } a && a.Place == place ? a.Session : (uint?)null;
        if (want == _session && _open is not null)
        {
            // Rows are rebuilt: point at the new one, once it is laid out.
            if (want is { } s0) PointAt(_open, () => row(s0), popup: false);
            return;
        }
        if (want == _session && want is null) return;
        Close(clearModel: false);
        _session = want;
        if (want is not { } s) return;
        if (row(s) is not { } at)
        {
            Log.Info($"volume popover ({place}): no row for session {s}");
            return;
        }
        _controls = new LocalVolumeControls(model, s, compact: true);
        _controls.Root.Margins(8);
        _controls.Root.WidthRequest = 300;
        var p = Gtk.Popover.New();
        p.Child = _controls.Root;
        p.Position = side;
        p.SetParent(parent);
        _open = p;
        p.OnClosed += (_, _) =>
        {
            if (_closing) return;
            // Dismissed by the user (a click outside, Esc).
            SynchronizationContext.Current?.Post(_ => Close(clearModel: true), null);
        };
        PointAt(p, () => row(s) ?? at, popup: true);
    }

    /// <summary>
    /// Point the popover at the row (and show it, the first time) once the row
    /// is laid out. The lists rebuild their rows on every refresh, and a row
    /// just appended has no allocation yet: its bounds come back as (0, 0),
    /// which put the popover at the list's top-left corner instead of beside
    /// the row. So this waits, a frame at a time, for a row with a size.
    /// </summary>
    private void PointAt(Gtk.Popover p, Func<Gtk.Widget?> row, bool popup, int attempt = 0)
    {
        if (!ReferenceEquals(_open, p)) return;
        if (Laid(row(), parent) is { } b)
        {
            p.PointingTo = b;
            if (popup) p.Popup();
            return;
        }
        if (attempt >= 30)
        {
            // Never laid out (the row is scrolled away or collapsed): beside the list rather than not at all.
            Log.Info($"volume popover ({place}): the row has no place after {attempt} frames");
            if (popup) p.Popup();
            return;
        }
        AppServices.After(16, () => PointAt(p, row, popup, attempt + 1));
    }

    /// <summary>The row's bounds in the list, or null while it has no allocation (just appended, not laid out yet).</summary>
    private static Gdk.Rectangle? Laid(Gtk.Widget? w, Gtk.Widget target) =>
        w is null || !w.GetMapped() || w.GetWidth() <= 0 || w.GetHeight() <= 0 ? null : Ui.BoundsIn(w, target);

    /// <summary>
    /// Test mode: where the open popover points and where its row is now, both
    /// in the list's coordinates (null when none is open).
    /// </summary>
    public (Gdk.Rectangle Pointing, Gdk.Rectangle? Row)? Where(Func<uint, Gtk.Widget?> row)
    {
        if (_open is not { } p || _session is not { } s) return null;
        p.GetPointingTo(out var r);
        return (r, Laid(row(s), parent));
    }

    private void Close(bool clearModel)
    {
        var s = _session;
        if (_open is { } p)
        {
            _closing = true;
            p.Popdown();
            _closing = false;
            // Unparented and released on the next turn, as MenuPopover does:
            // the popover is still being taken down inside popdown.
            SynchronizationContext.Current?.Post(_ =>
            {
                p.Unparent();
                GirLifetime.Release(p);
            }, null);
        }
        _open = null;
        _controls?.Dispose();
        _controls = null;
        if (!clearModel) return;
        _session = null;
        if (s is not null && model.LocalVolumePopover?.Session == s) model.LocalVolumePopover = null;
    }
}
