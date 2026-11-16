// The local volume popover of one list (sidebar or member panel): shown
// beside the row of AppModel.LocalVolumePopover when it names this list, and
// clearing it when dismissed (LocalVolumePopover.swift's popover).
//
// A Popup, not a Flyout: a Flyout light-dismisses as soon as the window is
// not in front (and a window started from a scheduled task, as the VM's
// screenshots are, never is). This one closes on a press outside it, on Esc,
// or when the model says so.

using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Neo.Core;

namespace Neo.App;

public sealed class LocalVolumePopovers(AppModel model, LocalVolumeAnchor.PlaceKind place)
{
    private Popup? _open;
    private uint? _session;
    private UIElement? _root;
    private PointerEventHandler? _outside;

    public void Sync(Func<uint, FrameworkElement?> row)
    {
        var want = model.LocalVolumePopover is { } a && a.Place == place ? a.Session : (uint?)null;
        // Already showing (or about to) for the same person: nothing to do.
        if (want == _session && (_open is not null || want is null)) return;
        Close(clearModel: false);
        _session = want;
        if (want is not { } s) return;
        if (row(s) is not { } at)
        {
            Log.Info($"volume popover ({place}): no row for session {s}");
            return;
        }
        var content = new Border
        {
            Child = new LocalVolumeControls(model, s, compact: true).Root,
            Padding = new Thickness(14),
            Width = 300,
            CornerRadius = new CornerRadius(8),
            Background = Brand.Res("AcrylicInAppFillColorDefaultBrush"),
            BorderBrush = Brand.CardStroke,
            BorderThickness = new Thickness(1),
            Shadow = new ThemeShadow(),
            Translation = new System.Numerics.Vector3(0, 0, 32),
        };
        var popup = new Popup { Child = content, IsLightDismissEnabled = false };
        _open = popup;
        // After layout, so the row is in the tree and measured.
        AppServices.After(50, () =>
        {
            if (!ReferenceEquals(_open, popup)) return;
            if (at.XamlRoot is not { } xr || xr.Content is not UIElement root)
            {
                Log.Info($"volume popover ({place}): the row is not in the tree");
                return;
            }
            popup.XamlRoot = xr;
            var p = at.TransformToVisual(root).TransformPoint(new Windows.Foundation.Point(0, 0));
            var w = 300.0;
            var x = p.X + at.ActualWidth + 6;
            if (x + w > xr.Size.Width - 8) x = Math.Max(8, p.X - w - 6);
            var y = Math.Min(p.Y, Math.Max(8, xr.Size.Height - 140));
            popup.HorizontalOffset = x;
            popup.VerticalOffset = y;
            popup.IsOpen = true;
            content.KeyDown += (_, e) =>
            {
                if (e.Key == Windows.System.VirtualKey.Escape) Close(clearModel: true);
            };
            _root = root;
            _outside = (_, e) =>
            {
                var pt = e.GetCurrentPoint(content).Position;
                if (pt.X < 0 || pt.Y < 0 || pt.X > content.ActualWidth || pt.Y > content.ActualHeight) Close(clearModel: true);
            };
            root.AddHandler(UIElement.PointerPressedEvent, _outside, handledEventsToo: true);
        });
    }

    private void Close(bool clearModel)
    {
        if (_root is not null && _outside is not null) _root.RemoveHandler(UIElement.PointerPressedEvent, _outside);
        _root = null;
        _outside = null;
        var s = _session;
        if (_open is not null) _open.IsOpen = false;
        _open = null;
        if (!clearModel) return;
        _session = null;
        if (s is not null && model.LocalVolumePopover?.Session == s) model.LocalVolumePopover = null;
    }
}
