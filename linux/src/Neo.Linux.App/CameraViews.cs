// Camera video in the GTK shell (web/src/components/Camera.tsx, the Mac's
// CameraViews.swift): the grid of camera tiles above the chat (your own
// preview first, mirrored, then your channel's cameras), the camera badge
// beside names, and the camera menu of the voice dock. What the grid shows
// and where is Neo.Shell's CameraGrid; the pictures come from
// AppServices.CameraFrames (the engine's sink).
//
// Pictures: CameraFrames.Updated fires on a decoder (or the capture) thread;
// CameraTextures takes the newest frame there, converts it to BGRA (mirrored
// for the preview: CameraPixels) and posts once per main-loop turn, where it
// becomes a GdkMemoryTexture in the tile's GtkPicture (scaled by GSK, letter-
// boxed by ContentFit.Contain). Older pictures are dropped, never queued.
// Each replaced texture's wrapper is disposed at once: a 720p texture is
// 3.6 MB the GC cannot see.
//
// Each tile is reported to the model (ReportCameraTile) on every layout and
// removal, so the wanted set and libneo's Auto cap follow what is on screen.

using System.Buffers;
using Neo.Core;

namespace Neo.Linux.App;

/// <summary>The newest picture of each camera as a texture, on the main loop.</summary>
public sealed class CameraTextures : IDisposable
{
    private readonly record struct Pending(byte[] Buffer, int Width, int Height, bool Mirrored);

    private readonly CameraFrameStore _store;
    private readonly SynchronizationContext? _context = SynchronizationContext.Current;
    private readonly Lock _lock = new();
    private readonly Dictionary<uint, Pending> _pending = [];
    private bool _posted;
    private bool _disposed;

    /// <summary>A new texture of a camera (main loop): the receiver owns it (dispose the one it replaces).</summary>
    public event Action<uint, Gdk.Texture, int, int, bool>? Changed;

    /// <summary>No more pictures of a camera (main loop).</summary>
    public event Action<uint>? Ended;

    public CameraTextures(CameraFrameStore store)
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
            CameraPixels.ToBgra(f, buffer, mirrored);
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
        if (post) Post(Flush);
    }

    private void OnEnded(uint session)
    {
        Pending old;
        lock (_lock)
        {
            if (_pending.Remove(session, out old)) { }
        }
        if (old.Buffer is not null) ArrayPool<byte>.Shared.Return(old.Buffer);
        Post(() =>
        {
            if (!_disposed) Ended?.Invoke(session);
        });
    }

    private void Post(Action a)
    {
        if (_context is { } c) c.Post(_ => a(), null);
        else a();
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
                if (!_disposed)
                {
                    var stride = p.Width * 4;
                    using var bytes = GLib.Bytes.New(p.Buffer.AsSpan(0, stride * p.Height));
                    var texture = Gdk.MemoryTexture.New(p.Width, p.Height, Gdk.MemoryFormat.B8g8r8a8Premultiplied, bytes, (nuint)stride);
                    if (Changed is { } changed) changed(session, texture, p.Width, p.Height, p.Mirrored);
                    else texture.Dispose();
                }
            }
            catch (Exception e)
            {
                Log.Error("camera: texture", e);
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
/// The camera grid: a size probe (a DrawingArea that draws nothing) under a
/// GtkFixed holding the tiles at CameraGrid.Layout's places. Hidden while it
/// has no tile.
/// </summary>
public sealed class CameraGridView : View
{
    private readonly AppServices _app;
    private readonly Gtk.Overlay _root = Gtk.Overlay.New();
    private readonly Gtk.DrawingArea _probe = Gtk.DrawingArea.New();
    private readonly Gtk.Fixed _fixed = Gtk.Fixed.New();
    private readonly CameraTextures _textures;
    private readonly Dictionary<uint, CameraTileView> _tiles = [];
    private readonly Dictionary<uint, CameraTile> _reported = [];
    private List<CameraGridTile> _order = [];
    private int _width;
    private int _height;
    private int? _focus;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string>
    {
        nameof(AppModel.State), nameof(AppModel.LocalCamera), nameof(AppModel.CameraShown), nameof(AppModel.CameraFocus),
    };

    /// <summary>The grid on screen now (test mode).</summary>
    public static CameraGridView? Current { get; private set; }

    /// <summary>The tiles or the focus changed (Workspace sizes the split).</summary>
    public event Action? Changed;

    public CameraGridView(AppServices app) : base(app.Model)
    {
        _app = app;
        _probe.Hexpand = true;
        _probe.Vexpand = true;
        _probe.OnResize += (_, e) =>
        {
            _width = e.Width;
            _height = e.Height;
            Relayout();
        };
        _root.Child = _probe;
        _root.AddOverlay(_fixed);
        _root.AddCssClass("neo-camera-grid");
        _root.Visible = false;
        _root.OnNotify += (_, e) =>
        {
            if (e.Pspec.GetName() == "visible") Report();
        };
        _textures = new CameraTextures(app.CameraFrames);
        _textures.Changed += OnTexture;
        _textures.Ended += session =>
        {
            if (_tiles.TryGetValue(session, out var t)) t.Clear();
        };
        Current = this;
        Refresh(new HashSet<string>());
    }

    public override Gtk.Widget Root => _root;

    public bool HasTiles => _order.Count > 0;

    public bool Focused => _focus is not null;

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

    public (int Width, int Height) Size => (_width, _height);

    private void OnTexture(uint session, Gdk.Texture texture, int w, int h, bool mirrored)
    {
        if (_tiles.TryGetValue(session, out var t)) t.Show(texture, w, h, mirrored);
        else texture.Dispose();
    }

    protected override void Refresh(IReadOnlySet<string> changed)
    {
        var tiles = CameraGrid.Tiles(Model);
        var keys = tiles.Select(t => t.FrameSession).ToHashSet();
        foreach (var gone in _tiles.Keys.Where(k => !keys.Contains(k)).ToList())
        {
            var view = _tiles[gone];
            _fixed.Remove(view.Root);
            view.Dispose();
            GirLifetime.Release(view.Root);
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
                _fixed.Put(view.Root, 0, 0);
            }
            view.Set(t, Model.CameraFocus == t.Session && !t.Self);
        }
        var focus = CameraGrid.FocusIndex(tiles, Model.CameraFocus);
        var reshaped = tiles.Count != _order.Count || focus != _focus;
        _order = tiles;
        _focus = focus;
        _root.Visible = tiles.Count > 0;
        Relayout();
        if (reshaped) Changed?.Invoke();
    }

    private void Relayout()
    {
        var rects = CameraGrid.Layout(_order.Count, _width, _height, _focus);
        for (var i = 0; i < _order.Count; i++)
        {
            var view = _tiles[_order[i].FrameSession];
            var r = i < rects.Count ? rects[i] : default;
            view.Place(_fixed, r);
        }
        Report();
    }

    /// <summary>Each other person's tile to the model: its size in pixels, or hidden.</summary>
    private void Report()
    {
        var rects = CameraGrid.Layout(_order.Count, _width, _height, _focus);
        var scale = Math.Max(1, _root.GetScaleFactor());
        for (var i = 0; i < _order.Count; i++)
        {
            var t = _order[i];
            if (t.Self) continue;
            var r = i < rects.Count ? rects[i] : default;
            var tile = new CameraTile(_root.Visible && r.Width > 1 && r.Height > 1, r.Width, r.Height, scale);
            if (_reported.TryGetValue(t.Session, out var was) && was == tile) continue;
            _reported[t.Session] = tile;
            Model.ReportCameraTile(t.Session, tile);
        }
    }

    public override void Dispose()
    {
        base.Dispose();
        if (Current == this) Current = null;
        _textures.Dispose();
        foreach (var (k, v) in _tiles)
        {
            v.Dispose();
            if (k != CameraFrames.Self) Model.ReportCameraTile(k, null);
        }
        _tiles.Clear();
    }
}

/// <summary>One tile: a black rounded box of the tile's size, the picture letterboxed over it, the name in a pill.</summary>
public sealed class CameraTileView : IDisposable
{
    private readonly AppModel _model;
    private readonly Gtk.Overlay _root = Gtk.Overlay.New();
    private readonly Gtk.Box _box = Ui.VBox(0);
    private readonly Gtk.Picture _picture = Gtk.Picture.New();
    private readonly Gtk.Box _placeholder;
    private readonly Gtk.Spinner _spinner = Gtk.Spinner.New();
    private readonly Gtk.Label _name = Ui.Text("", "neo-camera-name");
    private Gdk.Texture? _texture;
    private CameraGridTile? _tile;

    public CameraTileView(AppModel model)
    {
        _model = model;
        _root.Child = _box;
        _root.Overflow = Gtk.Overflow.Hidden;
        _root.AddCssClass("neo-camera-tile");
        _picture.ContentFit = Gtk.ContentFit.Contain;
        _picture.CanShrink = true;
        _picture.Hexpand = true;
        _picture.Vexpand = true;
        _root.AddOverlay(_picture);
        _placeholder = Ui.VBox(6, _spinner, Ui.Icon("camera-video-symbolic", 28, "neo-camera-placeholder"));
        _placeholder.Halign = Gtk.Align.Center;
        _placeholder.Valign = Gtk.Align.Center;
        _root.AddOverlay(_placeholder);
        _name.Halign = Gtk.Align.Start;
        _name.Valign = Gtk.Align.End;
        _name.Margins(0, 6, 6, 6);
        _root.AddOverlay(_name);
        Ui.OnClick(_root, (_, _, _) =>
        {
            if (_tile is not { Self: false } t) return;
            _model.FocusCamera(_model.CameraFocus == t.Session ? null : t.Session);
        });
    }

    public Gtk.Widget Root => _root;
    public int PictureWidth { get; private set; }
    public int PictureHeight { get; private set; }
    public bool Mirrored { get; private set; }

    public void Set(CameraGridTile tile, bool focused)
    {
        _tile = tile;
        _name.SetText(tile.Self ? $"{tile.Name} (you){(tile.Live ? "" : " · starting…")}" : tile.Name);
        _spinner.Spinning = tile.Self && !tile.Live;
        _spinner.Visible = tile.Self && !tile.Live;
        _placeholder.Visible = _texture is null;
        if (focused) _root.AddCssClass("focused");
        else _root.RemoveCssClass("focused");
        _root.TooltipText = tile.Self
            ? "Your camera (mirrored for you; others see it the right way round)"
            : focused ? "Back to the camera grid" : $"Enlarge {tile.Name}’s camera";
    }

    public void Place(Gtk.Fixed parent, CameraTileRect r)
    {
        _box.SetSizeRequest(Math.Max(0, (int)Math.Round(r.Width)), Math.Max(0, (int)Math.Round(r.Height)));
        _root.Visible = r.Width > 1 && r.Height > 1;
        parent.Move(_root, Math.Round(r.X), Math.Round(r.Y));
    }

    public void Show(Gdk.Texture texture, int w, int h, bool mirrored)
    {
        var old = _texture;
        _texture = texture;
        _picture.SetPaintable(texture);
        old?.Dispose();
        PictureWidth = w;
        PictureHeight = h;
        Mirrored = mirrored;
        _placeholder.Visible = false;
    }

    public void Clear()
    {
        _picture.SetPaintable(null);
        _texture?.Dispose();
        _texture = null;
        PictureWidth = PictureHeight = 0;
        _placeholder.Visible = true;
    }

    public void Dispose() => Clear();
}

/// <summary>The camera mark beside a name (CameraGrid.Badge): an icon, or a small button when it does something.</summary>
public static class CameraBadges
{
    public const string IconName = "camera-video-symbolic";

    public static Gtk.Widget? For(AppModel model, User user)
    {
        if (CameraGrid.Badge(model, user) is not { } badge) return null;
        if (badge.Action == CameraBadgeAction.None) return Ui.Icon(IconName, 12, "neo-accent").Tip(badge.Tooltip);
        var session = user.Session;
        var action = badge.Action;
        var b = Ui.IconButton(IconName, badge.Tooltip, () => CameraGrid.Act(model, session, action), "flat circular neo-camera-badge");
        if (badge.Pressed) b.AddCssClass("pressed");
        b.Valign = Gtk.Align.Center;
        return b;
    }
}

/// <summary>The camera menu's entries (the dock's camera button): the device, then the quality.</summary>
public static class CameraMenu
{
    public static List<(MenuEntry, Action?)> Items(AppServices app)
    {
        var model = app.Model;
        var s = model.Settings.Settings;
        var devices = Devices(app);
        var items = new List<(MenuEntry, Action?)>
        {
            MenuPopover.Note("Camera"),
            MenuPopover.Local("System default", () => model.SetCameraDevice(""), s.CameraDeviceId.Length == 0),
        };
        foreach (var d in devices)
        {
            var id = d.Id;
            items.Add(MenuPopover.Local(d.Name, () => model.SetCameraDevice(id), s.CameraDeviceId == id));
        }
        items.Add(MenuPopover.Separator());
        items.Add(MenuPopover.Note("Camera quality"));
        foreach (var q in CameraQualities.Order)
        {
            var quality = q;
            items.Add(MenuPopover.Local(q.Label(), () => model.SetCameraQuality(quality), s.CameraQuality == q, q.SendDescription()));
        }
        return items;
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
