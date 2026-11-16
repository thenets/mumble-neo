// Pictures for the views: the app's blob store (set once at launch, so every
// AvatarView finds it as SwiftUI's Avatar finds BlobStore in its environment)
// and decoded pictures turned into WinUI bitmaps, one per hash, shared by
// every view that shows it.

using System.Runtime.InteropServices.WindowsRuntime;
using Google.Protobuf;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Neo.Core;

namespace Neo.App;

public static class AvatarPictures
{
    private const int Cap = 256;
    private static readonly Dictionary<ByteString, ImageBrush> _brushes = [];
    private static readonly LinkedList<ByteString> _order = [];

    /// <summary>The avatar views on screen now (test mode reports what they show).</summary>
    public static HashSet<AvatarView> OnScreen { get; } = [];

    /// <summary>The app's blob store (AppServices sets it).</summary>
    public static BlobStore? Store { get; set; }

    /// <summary>The picture for a hash, filling a circle, when it is loaded and decodes; null otherwise.</summary>
    public static ImageBrush? Brush(ByteString hash)
    {
        if (Store is not { } store || store.Phase(hash) is not BlobPhase.Ready)
        {
            // Evicted from the store's memory (or failed): not shown any more.
            _brushes.Remove(hash);
            return null;
        }
        if (_brushes.TryGetValue(hash, out var b))
        {
            _order.Remove(hash);
            _order.AddLast(hash);
            return b;
        }
        if (store.Image(hash) is not { } img) return null;
        b = new ImageBrush { ImageSource = Bitmap(img), Stretch = Stretch.UniformToFill };
        _brushes[hash] = b;
        _order.AddLast(hash);
        while (_order.Count > Cap && _order.First is { } old)
        {
            _order.RemoveFirst();
            _brushes.Remove(old.Value);
        }
        return b;
    }

    /// <summary>A decoded picture (RGBA, straight alpha) as a WinUI bitmap (BGRA, premultiplied).</summary>
    public static WriteableBitmap Bitmap(RgbaImage img)
    {
        var bmp = new WriteableBitmap(img.Width, img.Height);
        var src = img.Pixels;
        var dst = new byte[src.Length];
        for (var i = 0; i < src.Length; i += 4)
        {
            var a = src[i + 3];
            dst[i] = (byte)(src[i + 2] * a / 255);
            dst[i + 1] = (byte)(src[i + 1] * a / 255);
            dst[i + 2] = (byte)(src[i] * a / 255);
            dst[i + 3] = a;
        }
        using (var s = bmp.PixelBuffer.AsStream()) s.Write(dst, 0, dst.Length);
        bmp.Invalidate();
        return bmp;
    }
}
