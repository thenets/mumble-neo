// Neo.Core's IImageCodec over WIC, through its WinRT face
// (Windows.Graphics.Imaging: BitmapDecoder / BitmapEncoder are WIC's
// decoders and encoders, with EXIF orientation and scaling done by
// BitmapTransform in the decoder). The Mac's counterpart is ImageIO.
//
//   - Probe: the stored size, EXIF orientation (System.Photo.Orientation)
//     and the codec's name;
//   - Decode: the first frame, orientation applied, scaled down (never up,
//     Fant) so the longer side is at most maxPixelSize, as RGBA with straight
//     alpha, rows top to bottom;
//   - Encode: PNG, or JPEG at a quality; null for WebP (Windows has a WebP
//     decoder, no encoder).
// Thread-safe: every call is self-contained. The async WinRT operations are
// waited on synchronously (they complete on the thread pool, so this does
// not need, or block, a UI thread's dispatcher).

using System.Runtime.InteropServices.WindowsRuntime;
using System.Runtime.Versioning;
using Neo.Core;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

namespace Neo.Platform.Imaging;

[SupportedOSPlatform("windows10.0.17763.0")]
public sealed class WicImageCodec : IImageCodec
{
    public ImageInfo? Probe(ReadOnlySpan<byte> data)
    {
        try
        {
            using var stream = ToStream(data);
            var dec = BitmapDecoder.CreateAsync(stream).AsTask().GetAwaiter().GetResult();
            return new ImageInfo((int)dec.PixelWidth, (int)dec.PixelHeight, Orientation(dec), FormatName(dec.DecoderInformation.CodecId));
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            return null;
        }
    }

    public RgbaImage? Decode(ReadOnlySpan<byte> data, int maxPixelSize)
    {
        try
        {
            using var stream = ToStream(data);
            var dec = BitmapDecoder.CreateAsync(stream).AsTask().GetAwaiter().GetResult();
            int w = (int)dec.PixelWidth, h = (int)dec.PixelHeight;
            if (w < 1 || h < 1) return null;
            var orientation = Orientation(dec);
            var swap = orientation >= 5 && orientation <= 8;
            var scale = maxPixelSize > 0 ? Math.Min(1.0, maxPixelSize / (double)Math.Max(w, h)) : 1.0;
            // Scaling happens before the rotation: these are stored-orientation sizes.
            var sw = Math.Max(1, (int)Math.Round(w * scale));
            var sh = Math.Max(1, (int)Math.Round(h * scale));
            var transform = new BitmapTransform
            {
                ScaledWidth = (uint)sw,
                ScaledHeight = (uint)sh,
                InterpolationMode = BitmapInterpolationMode.Fant,
            };
            var px = dec.GetPixelDataAsync(BitmapPixelFormat.Rgba8, BitmapAlphaMode.Straight, transform,
                ExifOrientationMode.RespectExifOrientation, ColorManagementMode.ColorManageToSRgb).AsTask().GetAwaiter().GetResult();
            var bytes = px.DetachPixelData();
            var (ow, oh) = swap ? (sh, sw) : (sw, sh);
            if (bytes.Length != ow * oh * 4)
            {
                // The decoder did not rotate after all (no orientation support for this codec).
                if (bytes.Length == sw * sh * 4) (ow, oh) = (sw, sh);
                else return null;
            }
            return new RgbaImage(ow, oh, bytes);
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            return null;
        }
    }

    public byte[]? Encode(RgbaImage image, string mime, double? quality)
    {
        Guid id;
        BitmapAlphaMode alpha;
        switch (mime)
        {
            case "image/png":
                id = BitmapEncoder.PngEncoderId;
                alpha = BitmapAlphaMode.Straight;
                break;
            case "image/jpeg":
                id = BitmapEncoder.JpegEncoderId;
                alpha = BitmapAlphaMode.Ignore;
                break;
            default:
                return null;
        }
        try
        {
            using var stream = new InMemoryRandomAccessStream();
            BitmapEncoder enc;
            if (id == BitmapEncoder.JpegEncoderId)
            {
                var q = (float)Math.Clamp(quality ?? 0.9, 0.0, 1.0);
                var props = new BitmapPropertySet { ["ImageQuality"] = new BitmapTypedValue(q, Windows.Foundation.PropertyType.Single) };
                enc = BitmapEncoder.CreateAsync(id, stream, props).AsTask().GetAwaiter().GetResult();
            }
            else
            {
                enc = BitmapEncoder.CreateAsync(id, stream).AsTask().GetAwaiter().GetResult();
            }
            enc.SetPixelData(BitmapPixelFormat.Rgba8, alpha, (uint)image.Width, (uint)image.Height, 96, 96, image.Pixels);
            enc.FlushAsync().AsTask().GetAwaiter().GetResult();
            var size = (uint)stream.Size;
            var result = new byte[size];
            stream.Seek(0);
            using var reader = new DataReader(stream.GetInputStreamAt(0));
            reader.LoadAsync(size).AsTask().GetAwaiter().GetResult();
            reader.ReadBytes(result);
            return result;
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            return null;
        }
    }

    private static InMemoryRandomAccessStream ToStream(ReadOnlySpan<byte> data)
    {
        var s = new InMemoryRandomAccessStream();
        using (var w = new DataWriter(s.GetOutputStreamAt(0)))
        {
            w.WriteBytes(data.ToArray());
            w.StoreAsync().AsTask().GetAwaiter().GetResult();
            w.FlushAsync().AsTask().GetAwaiter().GetResult();
            w.DetachStream();
        }
        s.Seek(0);
        return s;
    }

    private static int Orientation(BitmapDecoder dec)
    {
        try
        {
            var props = dec.BitmapProperties.GetPropertiesAsync(["System.Photo.Orientation"]).AsTask().GetAwaiter().GetResult();
            if (props.TryGetValue("System.Photo.Orientation", out var v) && v.Value is ushort o && o is >= 1 and <= 8) return o;
        }
        catch (Exception)
        {
            // Formats without metadata (BMP, some PNGs) throw: no orientation.
        }
        return 1;
    }

    private static string FormatName(Guid codec)
    {
        if (codec == BitmapDecoder.PngDecoderId) return "PNG";
        if (codec == BitmapDecoder.JpegDecoderId) return "JPEG";
        if (codec == BitmapDecoder.GifDecoderId) return "GIF";
        if (codec == BitmapDecoder.BmpDecoderId) return "BMP";
        if (codec == BitmapDecoder.TiffDecoderId) return "TIFF";
        if (codec == BitmapDecoder.HeifDecoderId) return "HEIC";
        if (codec == BitmapDecoder.WebpDecoderId) return "WebP";
        if (codec == BitmapDecoder.IcoDecoderId) return "ICO";
        if (codec == BitmapDecoder.JpegXRDecoderId) return "JPEG XR";
        return "image";
    }
}
