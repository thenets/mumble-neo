// Camera video in the WinUI shell (web/src/components/Camera.tsx, the Mac's
// CameraViews.swift, the Linux app's CameraViews.cs): the grid of camera
// tiles above the chat (your own preview first, mirrored, then your
// channel's cameras), the camera badge beside names, and the camera menu of
// the voice dock. What the grid shows and where is Neo.Shell's CameraGrid;
// the pictures come from AppServices.CameraFrames (the engine's sink).
//
// Pictures: CameraFrames.Updated fires on a decoder (or the capture) thread;
// CameraBitmaps takes the newest frame there, converts it to BGRA
// (VideoFrame.ToBgra, BT.601) into a pooled buffer and posts once per
// dispatcher turn, where it is copied into the tile's WriteableBitmap (an
// Image, Stretch.Uniform: the letterboxing). Your preview is mirrored by the
// Image's transform. Older pictures are dropped, never queued.
//
// Each tile is reported to the model (ReportCameraTile) on every layout and
// removal, so the wanted set and libneo's Auto cap follow what is on screen.

using System.Buffers;
using System.Runtime.InteropServices.WindowsRuntime;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Neo.Core;

namespace Neo.App;

/// <summary>The newest picture of each camera as BGRA, handed over on the UI thread.</summary>
public sealed class CameraBitmaps : IDisposable
{
    private readonly record struct Pending(byte[] Buffer, int Width, int Height, bool Mirrored);

    private readonly CameraFrameStore _store;
    private readonly DispatcherQueue _queue = DispatcherQueue.GetForCurrentThread();
    private readonly Lock _lock = new();
    private readonly Dictionary<uint, Pending> _pending = [];
    private bool _posted;
    private volatile bool _disposed;

    /// <summary>A new picture of a camera (UI thread): BGRA, rows of Width*4; the buffer is valid only during the call.</summary>
    public event Action<uint, byte[], int, int, bool>? Changed;

    /// <summary>No more pictures of a camera (UI thread).</summary>
    public event Action<uint>? Ended;

    public CameraBitmaps(CameraFrameStore store)
    {
        _store = store;
        _store.Updated += OnUpdated;
        _store.Ended += OnEnded;
    }

    private void OnUpdated(uint session)
    {
        if (_disposed || _store.Take(session) is not { } f) return;
        byte[] buffer;
        int w = f.Width, h = f.Height;
        var mirrored = f.Mirrored;
        try
        {
            buffer = ArrayPool<byte>.Shared.Rent(w * h * 4);
            f.ToBgra(buffer.AsSpan(0, w * h * 4));
        }
        finally
        {
            f.Dispose();
        }
        Pending old;
        bool post;
        lock (_lock)
        {
            _pending.TryGetValue(session, out old);
            _pending[session] = new Pending(buffer, w, h, mirrored);
            post = !_posted;
            _posted = true;
        }
        if (old.Buffer is not null) ArrayPool<byte>.Shared.Return(old.Buffer);
        if (post && !_queue.TryEnqueue(DispatcherQueuePriority.Normal, Flush))
        {
            lock (_lock) _posted = false;
        }
    }

    private void OnEnded(uint session)
    {
        Pending old;
        lock (_lock)
        {
            _pending.Remove(session, out old);
        }
        if (old.Buffer is not null) ArrayPool<byte>.Shared.Return(old.Buffer);
        _queue.TryEnqueue(DispatcherQueuePriority.Normal, () =>
        {
            if (!_disposed) Ended?.Invoke(session);
        });
    }

    private void Flush()
    {
        List<(uint, Pending)> all;
        lock (_lock)
        {
            all = [.. _pending.Select(p => (p.Key, p.Value))];
            _pending.Clear();
            _posted = false;
        }
        foreach (var (session, p) in all)
        {
            try
            {
                if (!_disposed) Changed?.Invoke(session, p.Buffer, p.Width, p.Height, p.Mirrored);
            }
            catch (Exception e)
            {
                Log.Error("camera: bitmap", e);
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(p.Buffer);
            }
        }
    }

    public void Dispose()
    {
        _disposed = true;
        _store.Updated -= OnUpdated;
        _store.Ended -= OnEnded;
        lock (_lock)
        {
            foreach (var p in _pending.Values) ArrayPool<byte>.Shared.Return(p.Buffer);
            _pending.Clear();
        }
    }
}

/// <summary>
/// The camera grid: a Canvas holding the tiles at CameraGrid.Layout's places
/// in the space the workspace gives it. Collapsed while it has no tile.
/// </summary>
public sealed class CameraGridView : View
{
    private readonly Grid _root = new() { Margin = new Thickness(12, 8, 12, 4) };
    private readonly Canvas _canvas = new();
    private readonly CameraBitmaps _bitmaps;
    private readonly Dictionary<uint, CameraTileView> _tiles = [];
    private readonly Dictionary<uint, CameraTile> _reported = [];
    private List<CameraGridTile> _order = [];
    private double _width;
    private double _height;
    private int? _focus;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.LocalCamera), nameof(AppModel.CameraShown), nameof(AppModel.CameraFocus),
    };

    /// <summary>The grid on screen now (test mode).</summary>
    public static CameraGridView? Current { get; private set; }

    /// <summary>The tiles or the focus changed (the workspace sizes the grid's row).</summary>
    public event Action? Changed;

    public CameraGridView(AppServices app) : base(app.Model)
    {
        _root.Children.Add(_canvas);
        _root.Visibility = Visibility.Collapsed;
        _root.SizeChanged += (_, e) =>
        {
            _width = e.NewSize.Width;
            _height = e.NewSize.Height;
            Relayout();
        };
        _bitmaps = new CameraBitmaps(app.CameraFrames);
        _bitmaps.Changed += (session, bgra, w, h, mirrored) =>
        {
            if (_tiles.TryGetValue(session, out var t)) t.Show(bgra, w, h, mirrored);
        };
        _bitmaps.Ended += session =>
        {
            if (_tiles.TryGetValue(session, out var t)) t.Clear();
        };
        Current = this;
        Refresh(new HashSet<string>());
    }

    public override FrameworkElement Root => _root;

    public bool HasTiles => _order.Count > 0;

    public bool Focused => _focus is not null;

    public (double Width, double Height) Size => (_width, _height);

    /// <summary>The grid's height in a chat column of this height (as the Mac and Linux: 45%, 62% with a camera enlarged, at least 160).</summary>
    public static double GridHeight(double column, bool focused)
    {
        if (column <= 0) return 0;
        var want = Math.Round(column * (focused ? 0.62 : 0.45));
        return Math.Min(Math.Max(160, want), Math.Max(0, column - 160));
    }

    /// <summary>The tiles as drawn: tile, place, picture (test mode's camera-tiles).</summary>
    public IEnumerable<(CameraGridTile Tile, CameraTileRect Rect, int PictureWidth, int PictureHeight, bool Mirrored, bool Focused)> Drawn()
    {
        var rects = CameraGrid.Layout(_order.Count, _width, _height, _focus);
        for (var i = 0; i < _order.Count && i < rects.Count; i++)
        {
            var t = _tiles[_order[i].FrameSession];
            yield return (_order[i], rects[i], t.PictureWidth, t.PictureHeight, t.Mirrored, _focus == i);
        }
    }

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        var tiles = CameraGrid.Tiles(Model);
        var keys = tiles.Select(t => t.FrameSession).ToHashSet();
        foreach (var gone in _tiles.Keys.Where(k => !keys.Contains(k)).ToList())
        {
            var view = _tiles[gone];
            _canvas.Children.Remove(view.Root);
            view.Clear();
            _tiles.Remove(gone);
            if (gone != CameraFrames.Self)
            {
                _reported.Remove(gone);
                Model.ReportCameraTile(gone, null);
            }
        }
        foreach (var t in tiles)
        {
            if (!_tiles.TryGetValue(t.FrameSession, out var view))
            {
                view = new CameraTileView(Model);
                _tiles[t.FrameSession] = view;
                _canvas.Children.Add(view.Root);
            }
            view.Set(t, Model.CameraFocus == t.Session && !t.Self);
        }
        var focus = CameraGrid.FocusIndex(tiles, Model.CameraFocus);
        var reshaped = tiles.Count != _order.Count || focus != _focus;
        _order = tiles;
        _focus = focus;
        _root.Visibility = tiles.Count > 0 ? Visibility.Visible : Visibility.Collapsed;
        Relayout();
        if (reshaped) Changed?.Invoke();
    }

    private void Relayout()
    {
        var rects = CameraGrid.Layout(_order.Count, _width, _height, _focus);
        for (var i = 0; i < _order.Count; i++)
        {
            var r = i < rects.Count ? rects[i] : default;
            _tiles[_order[i].FrameSession].Place(r);
        }
        Report();
    }

    /// <summary>Each other person's tile to the model: its size and the window's scale, or hidden.</summary>
    private void Report()
    {
        var rects = CameraGrid.Layout(_order.Count, _width, _height, _focus);
        var scale = _root.XamlRoot?.RasterizationScale ?? 1;
        var shown = _root.Visibility == Visibility.Visible;
        for (var i = 0; i < _order.Count; i++)
        {
            var t = _order[i];
            if (t.Self) continue;
            var r = i < rects.Count ? rects[i] : default;
            var tile = new CameraTile(shown && r.Width > 1 && r.Height > 1, r.Width, r.Height, scale);
            if (_reported.TryGetValue(t.Session, out var was) && was == tile) continue;
            _reported[t.Session] = tile;
            Model.ReportCameraTile(t.Session, tile);
        }
    }

    public override void Dispose()
    {
        base.Dispose();
        if (Current == this) Current = null;
        _bitmaps.Dispose();
        foreach (var (k, v) in _tiles)
        {
            v.Clear();
            if (k != CameraFrames.Self) Model.ReportCameraTile(k, null);
        }
        _tiles.Clear();
    }
}

/// <summary>One tile: a dark rounded box of the tile's size, the picture letterboxed in it, the name in a pill.</summary>
public sealed class CameraTileView
{
    private readonly AppModel _model;
    private readonly Border _box;
    private readonly Image _image = new() { Stretch = Stretch.Uniform, RenderTransformOrigin = new Windows.Foundation.Point(0.5, 0.5) };
    private readonly ScaleTransform _flip = new();
    private readonly StackPanel _placeholder;
    private readonly ProgressRing _spinner = new() { Width = 22, Height = 22, IsActive = false, Foreground = Brand.White };
    private readonly TextBlock _name = Ui.Text("", 11, FontWeights.SemiBold, Brand.White);
    private WriteableBitmap? _bitmap;
    private CameraGridTile? _tile;

    public CameraTileView(AppModel model)
    {
        _model = model;
        _image.RenderTransform = _flip;
        _placeholder = Ui.VStack(6, _spinner, Ui.Icon(Glyph.Camera, 28, Brand.Brush(Microsoft.UI.Colors.White, 0.5)));
        _placeholder.HorizontalAlignment = HorizontalAlignment.Center;
        _placeholder.VerticalAlignment = VerticalAlignment.Center;
        var pill = new Border
        {
            Child = _name,
            Background = Brand.Brush(Microsoft.UI.Colors.Black, 0.55),
            CornerRadius = new CornerRadius(9),
            Padding = new Thickness(8, 2, 8, 3),
            Margin = new Thickness(6),
            HorizontalAlignment = HorizontalAlignment.Left,
            VerticalAlignment = VerticalAlignment.Bottom,
        };
        var layers = new Grid();
        layers.Children.Add(_image);
        layers.Children.Add(_placeholder);
        layers.Children.Add(pill);
        _box = new Border
        {
            Child = layers,
            Background = Brand.Brush(Microsoft.UI.Colors.Black, 0.88),
            BorderBrush = Brand.Brush(Microsoft.UI.Colors.White, 0.08),
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(10),
        };
        _box.Tapped += (_, _) =>
        {
            if (_tile is not { Self: false } t) return;
            _model.FocusCamera(_model.CameraFocus == t.Session ? null : t.Session);
        };
    }

    public FrameworkElement Root => _box;
    public int PictureWidth { get; private set; }
    public int PictureHeight { get; private set; }
    public bool Mirrored { get; private set; }

    public void Set(CameraGridTile tile, bool focused)
    {
        _tile = tile;
        _name.Text = tile.Self ? $"{tile.Name} (you){(tile.Live ? "" : " · starting…")}" : tile.Name;
        var starting = tile.Self && !tile.Live;
        _spinner.IsActive = starting;
        _spinner.Visibility = starting ? Visibility.Visible : Visibility.Collapsed;
        _placeholder.Visibility = _bitmap is null ? Visibility.Visible : Visibility.Collapsed;
        _box.BorderBrush = focused ? Brand.AccentBrush : Brand.Brush(Microsoft.UI.Colors.White, 0.08);
        _box.BorderThickness = new Thickness(focused ? 2 : 1);
        var tip = tile.Self
            ? "Your camera (mirrored for you; others see it the right way round)"
            : focused ? "Back to the camera grid" : $"Enlarge {tile.Name}’s camera";
        ToolTipService.SetToolTip(_box, tip);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(_box, tile.Self ? $"{tile.Name}, your camera" : $"{tile.Name}’s camera");
    }

    public void Place(CameraTileRect r)
    {
        _box.Width = Math.Max(0, Math.Round(r.Width));
        _box.Height = Math.Max(0, Math.Round(r.Height));
        _box.Visibility = r.Width > 1 && r.Height > 1 ? Visibility.Visible : Visibility.Collapsed;
        Canvas.SetLeft(_box, Math.Round(r.X));
        Canvas.SetTop(_box, Math.Round(r.Y));
    }

    /// <summary>A new picture (BGRA, opaque, rows of w*4) into the tile's bitmap.</summary>
    public void Show(byte[] bgra, int w, int h, bool mirrored)
    {
        if (_bitmap is null || _bitmap.PixelWidth != w || _bitmap.PixelHeight != h)
        {
            _bitmap = new WriteableBitmap(w, h);
            _image.Source = _bitmap;
        }
        bgra.CopyTo(0, _bitmap.PixelBuffer, 0, w * h * 4);
        _bitmap.Invalidate();
        _flip.ScaleX = mirrored ? -1 : 1;
        PictureWidth = w;
        PictureHeight = h;
        Mirrored = mirrored;
        _placeholder.Visibility = Visibility.Collapsed;
    }

    public void Clear()
    {
        _image.Source = null;
        _bitmap = null;
        PictureWidth = PictureHeight = 0;
        _placeholder.Visibility = Visibility.Visible;
    }
}

/// <summary>The camera mark beside a name (CameraGrid.Badge): an icon, or a small button when it does something.</summary>
public static class CameraBadges
{
    public static FrameworkElement? For(AppModel model, User user)
    {
        if (CameraGrid.Badge(model, user) is not { } badge) return null;
        if (badge.Action == CameraBadgeAction.None) return Ui.Icon(Glyph.Camera, 11, Brand.AccentBrush).Tip(badge.Tooltip);
        var session = user.Session;
        var action = badge.Action;
        var b = new Button
        {
            Content = Ui.Icon(Glyph.Camera, 11, Brand.AccentBrush),
            Padding = new Thickness(4, 2, 4, 2),
            MinWidth = 0,
            MinHeight = 0,
            BorderThickness = new Thickness(0),
            CornerRadius = new CornerRadius(9),
            Background = badge.Pressed ? Brand.Brush(Brand.Accent, 0.18) : Brand.Transparent,
            VerticalAlignment = VerticalAlignment.Center,
        };
        b.Click += (_, _) => CameraGrid.Act(model, session, action);
        b.Tip(badge.Tooltip);
        return b.Named(badge.Label);
    }
}

/// <summary>The camera menu's entries (the dock's camera button): the device, then the quality.</summary>
public static class CameraMenu
{
    public static void Fill(MenuFlyout f, AppServices app)
    {
        f.Items.Clear();
        var model = app.Model;
        var s = model.Settings.Settings;
        f.Items.Add(MenuBuilder.Header("Camera"));
        f.Items.Add(MenuBuilder.Radio("System default", s.CameraDeviceId.Length == 0, () => model.SetCameraDevice(""), "camera-device"));
        foreach (var d in Devices(app))
        {
            var id = d.Id;
            f.Items.Add(MenuBuilder.Radio(d.Name, s.CameraDeviceId == id, () => model.SetCameraDevice(id), "camera-device"));
        }
        f.Items.Add(new MenuFlyoutSeparator());
        f.Items.Add(MenuBuilder.Header("Camera quality"));
        foreach (var q in CameraQualities.Order)
        {
            var quality = q;
            var item = MenuBuilder.Radio(q.Label(), s.CameraQuality == q, () => model.SetCameraQuality(quality), "camera-quality");
            ToolTipService.SetToolTip(item, q.SendDescription());
            f.Items.Add(item);
        }
    }

    /// <summary>The cameras present now (none without the live engine, as in the fake scenarios).</summary>
    public static IReadOnlyList<Neo.Video.CameraDeviceInfo> Devices(AppServices app)
    {
        try
        {
            return app.Live?.Camera?.Devices() ?? [];
        }
        catch (Exception e)
        {
            Log.Error("camera: devices", e);
            return [];
        }
    }
}
