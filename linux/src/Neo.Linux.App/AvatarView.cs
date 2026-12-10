// A round avatar (the Windows AvatarView, Theme.swift Avatar): the user's
// picture (fetched by hash through the blob store) or initials on their
// colour while there is none or it is loading (dimmed), and the speaking ring
// when talking. Drawn with Cairo; a picture is decoded by GTK itself
// (Gdk.Texture from the blob's bytes), so no image codec is needed to show one.

using Google.Protobuf;
using Neo.Core;

namespace Neo.Linux.App;

public sealed class AvatarView
{
    private readonly Gtk.Overlay _root = Gtk.Overlay.New();

    /// <summary>The widget to place.</summary>
    public Gtk.Widget Root => _root;

    /// <summary>The app's blob store (NeoApp sets it).</summary>
    public static BlobStore? Store { get; set; }

    private static readonly Dictionary<ByteString, Gdk.Texture?> Textures = [];

    private readonly Gtk.DrawingArea _area = Gtk.DrawingArea.New();
    private readonly Gtk.Picture _picture = Gtk.Picture.New();
    private readonly int _size;
    private uint _color;
    private string _initials = "?";
    private VoiceContext? _talking;
    private ByteString? _hash;
    private bool _loading;
    private bool _listening;

    /// <summary>Whose avatar this is (test mode's report of what is shown).</summary>
    public uint Session { get; private set; }

    public AvatarView(int size = 22)
    {
        _size = size;
        var outer = AvatarGeometry.Outer(size);
        _root.SetSizeRequest(outer, outer);
        _root.Halign = Gtk.Align.Center;
        _root.Valign = Gtk.Align.Center;
        _area.SetSizeRequest(outer, outer);
        _area.SetDrawFunc(Draw);
        _root.Child = _area;
        _picture.ContentFit = Gtk.ContentFit.Cover;
        // An overlay child gets the whole square whatever its size request
        // (the picture's natural size is the image's): the margins keep it
        // inside the speaking ring drawn under it.
        var margin = AvatarGeometry.PictureMargin(size);
        _picture.MarginStart = _picture.MarginEnd = _picture.MarginTop = _picture.MarginBottom = margin;
        _picture.SetSizeRequest(size, size);
        _picture.Halign = Gtk.Align.Fill;
        _picture.Valign = Gtk.Align.Fill;
        _picture.Overflow = Gtk.Overflow.Hidden;
        _picture.CanShrink = true;
        _picture.Visible = false;
        _picture.AddCssClass("neo-avatar-picture");
        _root.AddOverlay(_picture);
        _root.OnMap += (_, _) =>
        {
            Mapped.Add(this);
            Listen(true);
        };
        _root.OnUnmap += (_, _) =>
        {
            Mapped.Remove(this);
            Listen(false);
        };
    }

    public AvatarView Set(User user, VoiceContext? talking)
    {
        _color = Identicon.Color(user);
        _initials = Identicon.Initials(user.Name);
        _talking = talking;
        Session = user.Session;
        _root.TooltipText = talking is null ? user.Name : $"{user.Name}, talking";
        _hash = user.AvatarHash is { Length: 32 } h ? h : null;
        if (_hash is not null) Store?.Request(_hash);
        Paint();
        return this;
    }

    public static Gtk.Widget For(User user, VoiceContext? talking, int size = 22) => new AvatarView(size).Set(user, talking).Root;

    private static readonly HashSet<AvatarView> Mapped = [];

    /// <summary>The avatar views on screen now (test mode's "blobs").</summary>
    public static IReadOnlyCollection<AvatarView> OnScreen => Mapped;

    /// <summary>Whether a picture is shown (test mode's report).</summary>
    public bool ShowsPicture => _picture.Visible;

    private void Paint()
    {
        Gdk.Texture? tex = null;
        if (_hash is { } h && Store is { } store)
        {
            if (store.Phase(h) is BlobPhase.Ready && store.Data(h) is { } bytes)
            {
                if (!Textures.TryGetValue(h, out tex))
                {
                    try
                    {
                        tex = Gdk.Texture.NewFromBytes(GLib.Bytes.New(bytes));
                    }
                    catch (Exception e)
                    {
                        Log.Info($"avatar: cannot decode ({e.Message})");
                        tex = null;
                    }
                    Textures[h] = tex;
                }
            }
            else
            {
                Textures.Remove(h);
            }
            _loading = store.Phase(h) is BlobPhase.Loading;
        }
        else
        {
            _loading = false;
        }
        _picture.SetPaintable(tex);
        _picture.Visible = tex is not null;
        _area.QueueDraw();
    }

    private void Draw(Gtk.DrawingArea area, Cairo.Context cr, int width, int height)
    {
        var cx = width / 2.0;
        var cy = height / 2.0;
        var r = _size / 2.0;
        // The ring: green speaking, accent whispering, amber shouting.
        if (_talking is { } t)
        {
            Brand.Source(cr, t switch
            {
                VoiceContext.Whisper => Brand.Accent,
                VoiceContext.Shout => Brand.Warn,
                _ => Brand.Speaking,
            });
            cr.LineWidth = AvatarGeometry.RingWidth;
            cr.Arc(cx, cy, AvatarGeometry.RingRadius(_size), 0, 2 * Math.PI);
            cr.Stroke();
        }
        if (_picture.Visible) return;
        Brand.Source(cr, _color);
        cr.Arc(cx, cy, r, 0, 2 * Math.PI);
        cr.Fill();
        var layout = PangoCairo.Functions.CreateLayout(cr);
        var font = Pango.FontDescription.FromString($"Sans Bold {Math.Max(6, _size * 0.36):0.#}");
        layout.SetFontDescription(font);
        layout.SetText(_initials, -1);
        layout.GetPixelSize(out var tw, out var th);
        cr.SetSourceRgba(1, 1, 1, _loading ? 0.55 : 1);
        cr.MoveTo(cx - tw / 2.0, cy - th / 2.0);
        PangoCairo.Functions.ShowLayout(cr, layout);
    }

    private void Listen(bool on)
    {
        if (on == _listening || Store is not { } store) return;
        _listening = on;
        if (on)
        {
            store.PhaseChanged += OnPhase;
            Paint();
        }
        else
        {
            store.PhaseChanged -= OnPhase;
        }
    }

    private void OnPhase(object? sender, BlobPhaseChangedEventArgs e)
    {
        if (_hash is { } h && e.Hash == h) Paint();
    }
}
