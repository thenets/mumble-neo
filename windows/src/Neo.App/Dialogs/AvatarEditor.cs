// Your avatar (macos/Sources/NeoUI/AvatarEditor.swift, the web's
// AvatarUploaderDialog): pick a picture (Choose Image…, or drop a file),
// drag and zoom the round crop (mouse drag, the wheel or the Zoom slider),
// see what will be sent ("256 × 256 · JPEG · 38 KB · limit 128 KB"), Upload;
// or Remove to go back to initials. The picture work is Neo.Core's
// AvatarPipeline over WIC (Neo.Platform's WicImageCodec): JPEG, or PNG for
// transparency; WebP and HEIC open but are never written.

using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Neo.Core;
using Windows.ApplicationModel.DataTransfer;
using Windows.Storage;
using Windows.Storage.Pickers;

namespace Neo.App;

public sealed class AvatarBody : LiveDialogBody
{
    /// <summary>The crop square's side (AvatarEditor.view).</summary>
    public const double Side = 220;

    private const string PhotoGlyph = "";

    /// <summary>The file types the picker offers: what WIC decodes on a stock Windows 11 (HEIC with the extension).</summary>
    private static readonly string[] Extensions = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".heic", ".heif", ".bmp", ".tif", ".tiff"];

    private readonly BlobStore _blobs;
    private readonly StackPanel _root = new() { Spacing = 12 };
    private readonly Grid _cropArea = new() { Width = Side, Height = Side, Background = Brand.Subtle, CornerRadius = new CornerRadius(8) };
    private readonly Canvas _canvas = new() { Width = Side, Height = Side };
    private readonly Image _image = new() { Stretch = Stretch.Fill };
    private readonly UIElement _overlay;
    private readonly StackPanel _placeholder;
    private readonly StackPanel _now = Ui.HStack(10);
    private readonly Button _choose;
    private readonly StackPanel _zoomBox;
    private readonly Slider _zoom = new() { Minimum = 1, Maximum = AvatarImage.MaxZoom, StepFrequency = 0.01, Width = 170 };
    private readonly TextBlock _readout = Ui.Caption("", wrap: true);
    private AvatarSource? _source;
    private AvatarImage.Crop _crop = new(1, 0, 0);
    private AvatarImage.Crop? _dragStart;
    private Windows.Foundation.Point _dragFrom;
    private AvatarResult? _result;
    private string? _problem;
    private bool _encoding;
    private bool _loading;
    private bool _busy;
    private int _seq;
    private bool _syncingZoom;
    private byte[]? _nowHash;

    protected override IReadOnlySet<string>? Watches { get; } = new HashSet<string> { nameof(AppModel.State) };

    public AvatarBody(AppModel model, BlobStore blobs) : base(model)
    {
        _blobs = blobs;
        _root.Children.Add(Ui.DialogHeader(Glyph.Avatar, "Change Avatar", "A picture everyone on the server sees next to your name."));

        // The crop: the picture under a dimmed outside and a white circle.
        _canvas.Children.Add(_image);
        _canvas.Clip = new RectangleGeometry { Rect = new Windows.Foundation.Rect(0, 0, Side, Side) };
        var outside = new GeometryGroup { FillRule = FillRule.EvenOdd };
        outside.Children.Add(new RectangleGeometry { Rect = new Windows.Foundation.Rect(0, 0, Side, Side) });
        outside.Children.Add(new EllipseGeometry { Center = new Windows.Foundation.Point(Side / 2, Side / 2), RadiusX = Side / 2, RadiusY = Side / 2 });
        var overlay = new Grid { IsHitTestVisible = false };
        overlay.Children.Add(new Microsoft.UI.Xaml.Shapes.Path { Data = outside, Fill = new SolidColorBrush(Windows.UI.Color.FromArgb(115, 0, 0, 0)) });
        overlay.Children.Add(new Ellipse { Width = Side - 1.5, Height = Side - 1.5, StrokeThickness = 1.5, Stroke = new SolidColorBrush(Windows.UI.Color.FromArgb(230, 255, 255, 255)) });
        _overlay = overlay;
        _placeholder = Ui.VStack(8, Ui.Icon(PhotoGlyph, 34, Brand.Secondary), Ui.Text("Drop a picture here", 13, color: Brand.Secondary));
        _placeholder.HorizontalAlignment = HorizontalAlignment.Center;
        _placeholder.VerticalAlignment = VerticalAlignment.Center;
        _placeholder.IsHitTestVisible = false;
        _cropArea.Children.Add(_canvas);
        _cropArea.Children.Add(_overlay);
        _cropArea.Children.Add(_placeholder);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(_cropArea, "Avatar crop");
        _cropArea.PointerPressed += OnPressed;
        _cropArea.PointerMoved += OnMoved;
        _cropArea.PointerReleased += OnReleased;
        _cropArea.PointerCaptureLost += (_, _) => EndDrag();
        _cropArea.PointerWheelChanged += OnWheel;
        _cropArea.AllowDrop = true;
        _cropArea.DragOver += (_, e) =>
        {
            if (e.DataView.Contains(StandardDataFormats.StorageItems)) e.AcceptedOperation = DataPackageOperation.Copy;
        };
        _cropArea.Drop += OnDrop;

        // The side column: now, Choose, zoom, the readout.
        _choose = Ui.Button("Choose Image…", Choose);
        _zoom.ValueChanged += OnZoom;
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(_zoom, "Zoom");
        _zoomBox = Ui.VStack(4, Ui.Caption("Zoom"), _zoom);
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetAutomationId(_readout, "avatar-readout");
        var side = Ui.VStack(12, _now, _choose, _zoomBox, _readout);
        side.Width = 190;
        var g = Ui.Columns("auto", "*");
        g.ColumnSpacing = 16;
        g.Children.Add(_cropArea.At(0));
        g.Children.Add(side.At(1));
        _root.Children.Add(g);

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

    public override FrameworkElement Root => _root;

    public override double Width => 500;

    public AvatarResult? Result => _result;

    private int Max => ProfileActions.MaxAvatarBytes(Model);

    private double W => _source?.Width ?? 1;

    private double H => _source?.Height ?? 1;

    public override void Configure(ContentDialog d)
    {
        d.PrimaryButtonText = "Upload";
        d.SecondaryButtonText = "Remove";
        d.CloseButtonText = "Cancel";
        d.DefaultButton = ContentDialogButton.Primary;
        d.PrimaryButtonClick += async (_, e) =>
        {
            e.Cancel = true;
            if (_result is not { } r) return;
            _busy = true;
            Update();
            var res = await ProfileActions.UploadAvatarAsync(r, Model, _blobs);
            _busy = false;
            Update();
            if (res is BlobResult.Ok) Model.CloseDialog();
        };
        d.SecondaryButtonClick += async (_, e) =>
        {
            e.Cancel = true;
            _busy = true;
            Update();
            var res = await ProfileActions.RemoveAvatarAsync(Model);
            _busy = false;
            Update();
            if (res is CommandResult.Success) Model.CloseDialog();
        };
        Update();
    }

    protected override void Refresh()
    {
        // Only "Now" follows the model (your avatar can change while this is open).
        var me = Model.SelfUser;
        var hash = me?.AvatarHash?.ToByteArray();
        if (_now.Children.Count == 0 || !(hash ?? []).AsSpan().SequenceEqual(_nowHash ?? []))
        {
            _nowHash = hash;
            _now.Children.Clear();
            if (me is not null)
            {
                _now.Children.Add(AvatarView.For(me, null, 52));
                _now.Children.Add(Ui.VStack(0, Ui.Caption("Now"), Ui.Text(me.Name, 15, FontWeights.SemiBold)));
            }
        }
        Update();
    }

    /// <summary>The buttons, the zoom and the readout from the current state.</summary>
    private void Update()
    {
        var codec = _blobs.Codec is not null;
        _choose.IsEnabled = !_busy && codec;
        _zoomBox.Visibility = _source is null ? Visibility.Collapsed : Visibility.Visible;
        _placeholder.Visibility = _source is null ? Visibility.Visible : Visibility.Collapsed;
        _overlay.Visibility = _source is null ? Visibility.Collapsed : Visibility.Visible;
        _image.Visibility = _source is null ? Visibility.Collapsed : Visibility.Visible;
        var max = Max;
        if (!codec)
        {
            _readout.Text = "This PC has no Windows image codec, so a picture cannot be opened.";
            _readout.Foreground = Brand.DangerBrush;
        }
        else if (_problem is not null)
        {
            _readout.Text = _problem;
            _readout.Foreground = Brand.DangerBrush;
        }
        else if (_result is { } r)
        {
            _readout.Text = r.Readout + (max > 0 ? $" · limit {AvatarImage.Kb(max)}" : "");
            _readout.Foreground = Brand.Secondary;
        }
        else if (_loading || _encoding)
        {
            _readout.Text = _loading ? "Opening…" : "Fitting…";
            _readout.Foreground = Brand.Secondary;
        }
        else
        {
            _readout.Text = "PNG, JPEG, HEIC, WebP or GIF. Drag the picture to place it in the circle.";
            _readout.Foreground = Brand.Secondary;
        }
        if (Dialog is { } d)
        {
            d.IsPrimaryButtonEnabled = !_busy && _result is not null && !_encoding && Model.SelfUser is not null;
            d.IsSecondaryButtonEnabled = !_busy && Model.SelfUser?.AvatarHash is { Length: 32 };
        }
    }

    // opening

    private async void Choose()
    {
        if (Root.XamlRoot is not { } xr) return;
        try
        {
            var picker = new FileOpenPicker { ViewMode = PickerViewMode.Thumbnail, SuggestedStartLocation = PickerLocationId.PicturesLibrary };
            foreach (var x in Extensions) picker.FileTypeFilter.Add(x);
            // Unpackaged: the picker needs its owner window.
            var hwnd = Microsoft.UI.Win32Interop.GetWindowFromWindowId(xr.ContentIslandEnvironment.AppWindowId);
            WinRT.Interop.InitializeWithWindow.Initialize(picker, hwnd);
            if (await picker.PickSingleFileAsync() is { } file) Open(file.Path);
        }
        catch (Exception e)
        {
            Log.Error("avatar file picker", e);
            Model.ShowToast("The file picker could not open.", ToastKind.Error);
        }
    }

    private async void OnDrop(object sender, DragEventArgs e)
    {
        if (!e.DataView.Contains(StandardDataFormats.StorageItems)) return;
        var items = await e.DataView.GetStorageItemsAsync();
        if (items.OfType<StorageFile>().FirstOrDefault() is { } f) Open(f.Path);
    }

    /// <summary>Open a file (off the UI thread: WIC decodes it to the working size), centre the crop, fit it.</summary>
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
        if (s is not null)
        {
            _image.Source = AvatarPictures.Bitmap(s.Image);
            _crop = AvatarImage.CentreCrop(s.Width, s.Height);
            if (crop?.Split(',').Select(x => double.TryParse(x, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var v) ? v : 0).ToArray() is [var z, var dx, var dy])
                _crop = AvatarImage.PanCrop(AvatarImage.ZoomCrop(_crop, z, W, H), dx, dy, Side, W, H);
            Layout();
            Reencode();
        }
        Update();
    }

    // the crop

    /// <summary>Place the picture under the square for the current crop.</summary>
    private void Layout()
    {
        if (_source is null) return;
        var r = AvatarImage.CropRect(_crop, W, H);
        var k = Side / r.Side;
        _image.Width = W * k;
        _image.Height = H * k;
        Canvas.SetLeft(_image, -r.Sx * k);
        Canvas.SetTop(_image, -r.Sy * k);
        _syncingZoom = true;
        _zoom.Value = AvatarImage.ClampCrop(_crop, W, H).Zoom;
        _syncingZoom = false;
    }

    private void SetCrop(AvatarImage.Crop c, bool encode = true)
    {
        _crop = c;
        Layout();
        if (encode) Reencode();
    }

    private void OnPressed(object sender, PointerRoutedEventArgs e)
    {
        if (_source is null) return;
        _dragStart = _crop;
        _dragFrom = e.GetCurrentPoint(_cropArea).Position;
        _cropArea.CapturePointer(e.Pointer);
        e.Handled = true;
    }

    private void OnMoved(object sender, PointerRoutedEventArgs e)
    {
        if (_dragStart is not { } start) return;
        var p = e.GetCurrentPoint(_cropArea).Position;
        SetCrop(AvatarImage.PanCrop(start, p.X - _dragFrom.X, p.Y - _dragFrom.Y, Side, W, H), encode: false);
    }

    private void OnReleased(object sender, PointerRoutedEventArgs e)
    {
        _cropArea.ReleasePointerCapture(e.Pointer);
        EndDrag();
    }

    private void EndDrag()
    {
        if (_dragStart is null) return;
        _dragStart = null;
        Reencode();
    }

    private void OnWheel(object sender, PointerRoutedEventArgs e)
    {
        if (_source is null) return;
        var delta = e.GetCurrentPoint(_cropArea).Properties.MouseWheelDelta;
        if (delta == 0) return;
        SetCrop(AvatarImage.ZoomCrop(_crop, Math.Pow(1.1, delta / 120.0), W, H));
        e.Handled = true;
    }

    private void OnZoom(object sender, RangeBaseValueChangedEventArgs e)
    {
        if (_syncingZoom || _source is null) return;
        var k = AvatarImage.ClampCrop(_crop, W, H);
        SetCrop(AvatarImage.ZoomCrop(k, e.NewValue / k.Zoom, W, H));
    }

    /// <summary>Encode the current crop off the UI thread; the last request wins.</summary>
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
