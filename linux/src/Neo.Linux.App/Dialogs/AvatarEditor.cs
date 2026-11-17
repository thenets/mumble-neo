// Your avatar (the Windows AvatarEditor.cs, macos/Sources/NeoUI/
// AvatarEditor.swift, the web's AvatarUploaderDialog): pick a picture
// (Choose Image…, or drop a file), drag and zoom the round crop (drag, the
// wheel or the Zoom slider), see what will be sent ("256 × 256 · JPEG · 38 KB
// · limit 128 KB"), Upload; or Remove to go back to initials. The picture
// work is Neo.Core's AvatarPipeline over the blob store's IImageCodec; with
// no codec (this build of the Linux app has none yet) a picture cannot be
// opened, and the dialog says so, while Remove still works. The crop is
// drawn with Cairo from the decoded working copy (CairoPixels).

using Neo.Core;

namespace Neo.Linux.App;

public sealed class AvatarBody : LiveDialogBody
{
    /// <summary>The crop square's side (AvatarEditor.view).</summary>
    public const double Side = 220;

    /// <summary>The file types the picker offers (what an image codec commonly decodes).</summary>
    private static readonly string[] Extensions = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff"];

    private readonly BlobStore _blobs;
    private readonly Gtk.Box _root = Ui.VBox(12);
    private readonly Gtk.DrawingArea _area = Gtk.DrawingArea.New();
    private readonly Gtk.Box _placeholder;
    private readonly Gtk.Box _now = Ui.HBox(10);
    private readonly Gtk.Button _choose;
    private readonly Gtk.Box _zoomBox;
    private readonly Gtk.Scale _zoom = Gtk.Scale.NewWithRange(Gtk.Orientation.Horizontal, 1, AvatarImage.MaxZoom, 0.01);
    private readonly Gtk.Label _readout = Ui.Caption("", wrap: true);
    private Gtk.Button? _upload;
    private Gtk.Button? _remove;
    private AvatarSource? _source;
    private Cairo.ImageSurface? _surface;
    private AvatarImage.Crop _crop = new(1, 0, 0);
    private AvatarImage.Crop? _dragStart;
    private AvatarResult? _result;
    private string? _problem;
    private bool _encoding;
    private bool _loading;
    private bool _busy;
    private int _seq;
    private bool _syncingZoom;
    private byte[]? _nowHash;
    private bool _nowDrawn;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State) };

    public AvatarBody(AppModel model, BlobStore blobs) : base(model)
    {
        _blobs = blobs;
        _root.Append(Ui.DialogHeader(Icon.Person, "Change Avatar", "A picture everyone on the server sees next to your name."));

        // The crop: the picture under a dimmed outside and a white circle.
        _area.ContentWidth = (int)Side;
        _area.ContentHeight = (int)Side;
        _area.SetDrawFunc(Draw);
        _area.TooltipText = "Avatar crop";
        _placeholder = Ui.VBox(8, Ui.Icon("image-x-generic-symbolic", 34, "dim-label"), Ui.Text("Drop a picture here", "dim-label", xalign: 0.5f));
        _placeholder.Halign = Gtk.Align.Center;
        _placeholder.Valign = Gtk.Align.Center;
        _placeholder.CanTarget = false;
        var crop = Gtk.Overlay.New();
        crop.Child = _area;
        crop.AddOverlay(_placeholder);
        crop.Halign = Gtk.Align.Start;
        crop.Valign = Gtk.Align.Start;
        crop.Overflow = Gtk.Overflow.Hidden;

        var drag = Gtk.GestureDrag.New();
        drag.OnDragBegin += (_, _) =>
        {
            if (_source is not null) _dragStart = _crop;
        };
        drag.OnDragUpdate += (_, e) =>
        {
            if (_dragStart is { } start) SetCrop(AvatarImage.PanCrop(start, e.OffsetX, e.OffsetY, Side, W, H), encode: false);
        };
        drag.OnDragEnd += (_, _) => EndDrag();
        drag.OnCancel += (_, _) => EndDrag();
        _area.AddController(drag);

        var scroll = Gtk.EventControllerScroll.New(Gtk.EventControllerScrollFlags.Vertical);
        scroll.OnScroll += (_, e) =>
        {
            if (_source is null || e.Dy == 0) return false;
            SetCrop(AvatarImage.ZoomCrop(_crop, Math.Pow(1.1, -e.Dy), W, H));
            return true;
        };
        _area.AddController(scroll);

        var drop = Gtk.DropTarget.New(Gio.FileHelper.GetGType(), Gdk.DragAction.Copy);
        drop.OnDrop += (_, e) =>
        {
            if (e.Value.GetObject() is Gio.File f && f.GetPath() is { } path)
            {
                Open(path);
                return true;
            }
            return false;
        };
        crop.AddController(drop);

        // The side column: now, Choose, zoom, the readout.
        _choose = Ui.Button("Choose Image…", Choose);
        _choose.Halign = Gtk.Align.Start;
        _zoom.DrawValue = false;
        _zoom.WidthRequest = 170;
        _zoom.TooltipText = "Zoom";
        _zoom.OnValueChanged += (_, _) => OnZoom();
        _zoomBox = Ui.VBox(4, Ui.Caption("Zoom"), _zoom);
        var side = Ui.VBox(12, _now, _choose, _zoomBox, _readout);
        side.WidthRequest = 190;
        side.Hexpand = true;
        _root.Append(Ui.HBox(16, crop, side));

        if (_blobs.PendingAvatarFile is { } pending)
        {
            _blobs.PendingAvatarFile = null;
            Open(pending);
        }
        else if (LaunchOptions.Value("NEO_AVATAR_FILE") is { } shotFile)
        {
            // A screenshot setup (with NEO_DIALOG=avatar): a picture, and a
            // crop as NEO_AVATAR_CROP=zoom,dx,dy (dx, dy: a drag in view points).
            Open(shotFile, LaunchOptions.Value("NEO_AVATAR_CROP"));
        }
        Refresh();
    }

    public override Gtk.Widget Root => _root;

    public override int Width => 500;

    public AvatarResult? Result => _result;

    private int Max => ProfileActions.MaxAvatarBytes(Model);

    private double W => _source?.Width ?? 1;

    private double H => _source?.Height ?? 1;

    public override void Configure(DialogFrame f)
    {
        f.AddButton("Cancel");
        _remove = f.AddButton("Remove", () =>
        {
            Remove();
            return false;
        }, "destructive-action");
        _upload = f.AddButton("Upload", () =>
        {
            Upload();
            return false;
        }, "suggested-action");
        Update();
    }

    private async void Upload()
    {
        if (_result is not { } r) return;
        _busy = true;
        Update();
        var res = await ProfileActions.UploadAvatarAsync(r, Model, _blobs);
        _busy = false;
        Update();
        if (res is BlobResult.Ok) Model.CloseDialog();
    }

    private async void Remove()
    {
        _busy = true;
        Update();
        var res = await ProfileActions.RemoveAvatarAsync(Model);
        _busy = false;
        Update();
        if (res is CommandResult.Success) Model.CloseDialog();
    }

    public override void Dispose()
    {
        _seq++;
        _surface?.Dispose();
        _surface = null;
        base.Dispose();
    }

    protected override void Refresh()
    {
        // Only "Now" follows the model (your avatar can change while this is open).
        var me = Model.SelfUser;
        var hash = me?.AvatarHash?.ToByteArray();
        if (!_nowDrawn || !(hash ?? []).AsSpan().SequenceEqual(_nowHash ?? []))
        {
            _nowDrawn = true;
            _nowHash = hash;
            Ui.Clear(_now);
            if (me is not null)
            {
                _now.Append(AvatarView.For(me, null, 52));
                _now.Append(Ui.VBox(0, Ui.Caption("Now"), Ui.Text(me.Name, "heading")));
            }
        }
        Update();
    }

    /// <summary>The buttons, the zoom and the readout from the current state.</summary>
    private void Update()
    {
        var codec = _blobs.Codec is not null;
        _choose.Sensitive = !_busy && codec;
        _zoomBox.Visible = _source is not null;
        _placeholder.Visible = _source is null;
        var max = Max;
        string text;
        var problem = false;
        if (!codec)
        {
            text = "This computer has no image codec for the app yet, so a picture cannot be opened.";
            problem = true;
        }
        else if (_problem is not null)
        {
            text = _problem;
            problem = true;
        }
        else if (_result is { } r)
        {
            text = r.Readout + (max > 0 ? $" · limit {AvatarImage.Kb(max)}" : "");
        }
        else if (_loading || _encoding)
        {
            text = _loading ? "Opening…" : "Fitting…";
        }
        else
        {
            text = "PNG, JPEG, HEIC, WebP or GIF. Drag the picture to place it in the circle.";
        }
        _readout.SetText(text);
        if (problem)
        {
            _readout.RemoveCssClass("dim-label");
            _readout.AddCssClass("neo-danger");
        }
        else
        {
            _readout.RemoveCssClass("neo-danger");
            _readout.AddCssClass("dim-label");
        }
        if (_upload is not null) _upload.Sensitive = !_busy && _result is not null && !_encoding && Model.SelfUser is not null;
        if (_remove is not null) _remove.Sensitive = !_busy && Model.SelfUser?.AvatarHash is { Length: 32 };
        _area.QueueDraw();
    }

    // opening

    private async void Choose()
    {
        try
        {
            var dialog = Gtk.FileDialog.New();
            dialog.Title = "Choose Image";
            dialog.Modal = true;
            var filter = Gtk.FileFilter.New();
            filter.Name = "Images";
            foreach (var x in Extensions)
            {
                filter.AddSuffix(x);
            }
            dialog.DefaultFilter = filter;
            if ((_root.GetRoot() as Gtk.Window ?? NeoApp.Current?.Window?.Window) is not { } window) return;
            var file = await dialog.OpenAsync(window);
            if (file?.GetPath() is { } path) Open(path);
        }
        catch (GLib.GException e) when (e.Message.Contains("dismissed", StringComparison.OrdinalIgnoreCase) || e.Message.Contains("cancel", StringComparison.OrdinalIgnoreCase))
        {
            // Cancelled: nothing to open.
        }
        catch (Exception e)
        {
            Log.Error("avatar file picker", e);
            Model.ShowToast("The file picker could not open.", ToastKind.Error);
        }
    }

    /// <summary>Open a file (off the main loop: the codec decodes it to the working size), centre the crop, fit it.</summary>
    public async void Open(string path, string? crop = null)
    {
        if (_blobs.Codec is not { } codec) return;
        _problem = null;
        _result = null;
        _loading = true;
        var seq = ++_seq;
        Update();
        AvatarSource? s = null;
        string? problem = null;
        await Task.Run(() =>
        {
            try
            {
                s = AvatarPipeline.Load(codec, path);
            }
            catch (AvatarException e)
            {
                problem = e.Message;
            }
        });
        if (seq != _seq) return;
        _loading = false;
        _source = s;
        _problem = problem;
        _surface?.Dispose();
        _surface = null;
        if (s is not null)
        {
            _surface = Surface(s.Image);
            _crop = AvatarImage.CentreCrop(s.Width, s.Height);
            if (crop?.Split(',').Select(x => double.TryParse(x, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var v) ? v : 0).ToArray() is [var z, var dx, var dy])
                _crop = AvatarImage.PanCrop(AvatarImage.ZoomCrop(_crop, z, W, H), dx, dy, Side, W, H);
            Layout();
            Reencode();
        }
        Update();
    }

    /// <summary>The working picture as a Cairo surface (null when Cairo cannot make one).</summary>
    private static Cairo.ImageSurface? Surface(RgbaImage img)
    {
        try
        {
            var surface = new Cairo.ImageSurface(Cairo.Format.Argb32, img.Width, img.Height);
            surface.Flush();
            CairoPixels.FromRgba(img.Pixels, img.Width, img.Height, surface.GetData(), surface.Stride);
            surface.MarkDirty();
            return surface;
        }
        catch (Exception e)
        {
            Log.Error("avatar preview surface", e);
            return null;
        }
    }

    // the crop

    /// <summary>The zoom slider follows the crop; the picture is redrawn.</summary>
    private void Layout()
    {
        if (_source is null) return;
        _syncingZoom = true;
        _zoom.SetValue(AvatarImage.ClampCrop(_crop, W, H).Zoom);
        _syncingZoom = false;
        _area.QueueDraw();
    }

    private void Draw(Gtk.DrawingArea area, Cairo.Context cr, int width, int height)
    {
        // The square's background.
        RoundedRect(cr, 0, 0, width, height, 8);
        Brand.Foreground(cr, 0.06);
        cr.Fill();
        if (_source is null || _surface is null) return;
        var r = AvatarImage.CropRect(_crop, W, H);
        var k = Side / r.Side;
        cr.Save();
        RoundedRect(cr, 0, 0, width, height, 8);
        cr.Clip();
        cr.Scale(k, k);
        cr.SetSourceSurface(_surface, -r.Sx, -r.Sy);
        cr.Paint();
        cr.Restore();
        // The outside of the circle dimmed, and the circle.
        cr.FillRule = Cairo.FillRule.EvenOdd;
        cr.Rectangle(0, 0, width, height);
        cr.Arc(width / 2.0, height / 2.0, Side / 2, 0, 2 * Math.PI);
        cr.SetSourceRgba(0, 0, 0, 0.45);
        cr.Fill();
        cr.FillRule = Cairo.FillRule.Winding;
        cr.Arc(width / 2.0, height / 2.0, Side / 2 - 0.75, 0, 2 * Math.PI);
        cr.SetSourceRgba(1, 1, 1, 0.9);
        cr.LineWidth = 1.5;
        cr.Stroke();
    }

    private static void RoundedRect(Cairo.Context cr, double x, double y, double w, double h, double r)
    {
        cr.NewPath();
        cr.Arc(x + w - r, y + r, r, -Math.PI / 2, 0);
        cr.Arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
        cr.Arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
        cr.Arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
        cr.ClosePath();
    }

    private void SetCrop(AvatarImage.Crop c, bool encode = true)
    {
        _crop = c;
        Layout();
        if (encode) Reencode();
    }

    private void EndDrag()
    {
        if (_dragStart is null) return;
        _dragStart = null;
        Reencode();
    }

    private void OnZoom()
    {
        if (_syncingZoom || _source is null) return;
        var k = AvatarImage.ClampCrop(_crop, W, H);
        SetCrop(AvatarImage.ZoomCrop(k, _zoom.GetValue() / k.Zoom, W, H));
    }

    /// <summary>Encode the current crop off the main loop; the last request wins.</summary>
    private async void Reencode()
    {
        if (_source is not { } source || _blobs.Codec is not { } codec) return;
        var seq = ++_seq;
        var crop = _crop;
        var max = Max;
        _encoding = true;
        Update();
        AvatarResult? result = null;
        string? problem = null;
        await Task.Run(() =>
        {
            try
            {
                result = AvatarPipeline.EncodeAvatar(codec, source, crop, max);
            }
            catch (AvatarException e)
            {
                problem = e.Message;
            }
        });
        if (seq != _seq) return;
        _encoding = false;
        _result = result;
        _problem = problem;
        Update();
    }
}
