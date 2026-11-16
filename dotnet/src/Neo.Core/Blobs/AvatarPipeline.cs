// Your avatar's pipeline: a port of
// macos/Sources/NeoKit/Blobs/AvatarPipeline.swift (the web's avatarUpload.ts).
// The Mac does the image work with ImageIO; here decoding and encoding are
// behind IImageCodec, which Neo.Platform implements with WIC. Cropping,
// scaling, the alpha check and the fit are plain C# on RgbaImage:
//
//   - open: any image the codec decodes, EXIF orientation applied, decoded
//     straight to a working copy of at most WorkShort on its short side (so a
//     50 MP photo never sits in memory at full size)
//   - encode: the square crop at up to 256 px in the best type the server
//     takes (WebP when the codec can write it, else PNG for transparency,
//     JPEG flattened on white for a photo), quality then size stepped down
//     until it fits the live max_avatar_bytes (AvatarImage.FitEncoding)
//   - upload with BlobStore.PutAsync(Avatar); remove with userState.resetAvatar

namespace Neo.Core;

/// <summary>
/// A decoded picture: Width × Height pixels, 4 bytes each, R G B A with
/// straight (not premultiplied) alpha, rows top to bottom.
/// </summary>
public sealed class RgbaImage
{
    public RgbaImage(int width, int height, byte[]? pixels = null)
    {
        if (width < 1 || height < 1) throw new ArgumentOutOfRangeException(nameof(width), "an image has pixels");
        Width = width;
        Height = height;
        Pixels = pixels ?? new byte[width * height * 4];
        if (Pixels.Length != width * height * 4) throw new ArgumentException("pixel buffer size", nameof(pixels));
    }

    public int Width { get; }
    public int Height { get; }
    public byte[] Pixels { get; }

    public Span<byte> Pixel(int x, int y) => Pixels.AsSpan((y * Width + x) * 4, 4);
}

/// <summary>What a codec reads from a file's header.</summary>
public sealed record ImageInfo(
    /// <summary>The stored size, before orientation.</summary>
    int Width,
    int Height,
    /// <summary>EXIF orientation, 1 to 8 (1 when there is none).</summary>
    int Orientation,
    /// <summary>What it was read as ("PNG", "JPEG", "HEIC", "WebP", "GIF", "TIFF", "BMP", …), for the readout.</summary>
    string Format);

/// <summary>Image decoding and encoding (WIC in Neo.Platform). Thread-safe.</summary>
public interface IImageCodec
{
    /// <summary>The header of an image, or null when the bytes are not an image the codec opens.</summary>
    ImageInfo? Probe(ReadOnlySpan<byte> data);

    /// <summary>
    /// The first frame, EXIF orientation applied, scaled down (never up) so
    /// its longer side is at most maxPixelSize; null when it cannot be decoded.
    /// </summary>
    RgbaImage? Decode(ReadOnlySpan<byte> data, int maxPixelSize);

    /// <summary>
    /// Encode as a MIME type (image/png, image/jpeg, image/webp; quality 0...1
    /// for the lossy ones); null when the codec cannot write that type.
    /// </summary>
    byte[]? Encode(RgbaImage image, string mime, double? quality);
}

/// <summary>A decoded picture, oriented, at its working size.</summary>
public sealed record AvatarSource(RgbaImage Image, string Format)
{
    public int Width => Image.Width;
    public int Height => Image.Height;
}

public sealed record AvatarResult(byte[] Data, int Px, string Mime)
{
    public string Readout => AvatarImage.Readout(Px, Mime, Data.Length);
}

/// <summary>Why a picture could not be opened or encoded; the message is the sentence to show.</summary>
public sealed class AvatarException(string message) : Exception(message);

public static class AvatarPipeline
{
    /// <summary>Open a file as a picture (the exception's message is the sentence to show).</summary>
    public static AvatarSource Load(IImageCodec codec, string path)
    {
        byte[] data;
        try
        {
            data = File.ReadAllBytes(path);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            throw new AvatarException("That file could not be read.");
        }
        return Load(codec, data);
    }

    public static AvatarSource Load(IImageCodec codec, ReadOnlySpan<byte> data)
    {
        if (data.IsEmpty) throw new AvatarException("That file is empty.");
        if (codec.Probe(data) is not { } info)
            throw new AvatarException("That file is not an image this PC can open. Choose a PNG, JPEG, HEIC, WebP or GIF image.");
        var max = int.MaxValue;
        if (info.Width > 0 && info.Height > 0)
        {
            var oriented = AvatarImage.OrientedSize(info.Width, info.Height, info.Orientation);
            var work = AvatarImage.WorkingSize(oriented.Width, oriented.Height);
            max = Math.Max(work.Width, work.Height);
        }
        var img = codec.Decode(data, max)
            ?? throw new AvatarException($"That {info.Format} image could not be read; the file may be damaged. Try another image.");
        return new AvatarSource(img, info.Format);
    }

    /// <summary>The crop drawn at px × px (flattened on white for a type without alpha).</summary>
    public static RgbaImage Render(AvatarSource s, AvatarImage.Crop crop, int px, bool flatten)
    {
        var r = AvatarImage.CropRect(crop, s.Width, s.Height);
        var output = Resample(s.Image, r.Sx, r.Sy, r.Side, r.Side, px, px);
        if (flatten) Flatten(output);
        return output;
    }

    /// <summary>
    /// The source rectangle (sx, sy, sw, sh) drawn into outW × outH: an area
    /// average (box filter) over premultiplied colour, so a downscale is
    /// smooth and transparent pixels do not darken their neighbours.
    /// </summary>
    internal static RgbaImage Resample(RgbaImage src, double sx, double sy, double sw, double sh, int outW, int outH)
    {
        var output = new RgbaImage(outW, outH);
        var kx = sw / outW;
        var ky = sh / outH;
        var sp = src.Pixels;
        var dp = output.Pixels;
        for (var y = 0; y < outH; y++)
        {
            var y0 = Math.Clamp(sy + y * ky, 0, src.Height);
            var y1 = Math.Clamp(y0 + Math.Max(ky, 1e-9), 0, src.Height);
            for (var x = 0; x < outW; x++)
            {
                var x0 = Math.Clamp(sx + x * kx, 0, src.Width);
                var x1 = Math.Clamp(x0 + Math.Max(kx, 1e-9), 0, src.Width);
                double r = 0, g = 0, b = 0, a = 0, wsum = 0;
                var iy1 = Math.Min(src.Height - 1, (int)Math.Ceiling(y1) - 1);
                var ix1 = Math.Min(src.Width - 1, (int)Math.Ceiling(x1) - 1);
                for (var iy = (int)Math.Floor(y0); iy <= Math.Max((int)Math.Floor(y0), iy1); iy++)
                {
                    var wy = Math.Min(iy + 1, y1) - Math.Max(iy, y0);
                    if (wy <= 0) wy = 1e-9;
                    for (var ix = (int)Math.Floor(x0); ix <= Math.Max((int)Math.Floor(x0), ix1); ix++)
                    {
                        var wx = Math.Min(ix + 1, x1) - Math.Max(ix, x0);
                        if (wx <= 0) wx = 1e-9;
                        var w = wx * wy;
                        var cx = Math.Clamp(ix, 0, src.Width - 1);
                        var cy = Math.Clamp(iy, 0, src.Height - 1);
                        var o = (cy * src.Width + cx) * 4;
                        var al = sp[o + 3] / 255.0;
                        r += sp[o] * al * w;
                        g += sp[o + 1] * al * w;
                        b += sp[o + 2] * al * w;
                        a += al * w;
                        wsum += w;
                    }
                }
                var d = (y * outW + x) * 4;
                if (a > 0)
                {
                    dp[d] = (byte)Math.Clamp(Math.Round(r / a), 0, 255);
                    dp[d + 1] = (byte)Math.Clamp(Math.Round(g / a), 0, 255);
                    dp[d + 2] = (byte)Math.Clamp(Math.Round(b / a), 0, 255);
                }
                dp[d + 3] = (byte)Math.Clamp(Math.Round(a / wsum * 255), 0, 255);
            }
        }
        return output;
    }

    /// <summary>Composite onto white, fully opaque (for a type without alpha).</summary>
    internal static void Flatten(RgbaImage img)
    {
        var p = img.Pixels;
        for (var i = 0; i < p.Length; i += 4)
        {
            var a = p[i + 3] / 255.0;
            for (var c = 0; c < 3; c++) p[i + c] = (byte)Math.Round(p[i + c] * a + 255 * (1 - a));
            p[i + 3] = 255;
        }
    }

    /// <summary>Whether any pixel is not fully opaque.</summary>
    public static bool HasAlpha(RgbaImage img)
    {
        var p = img.Pixels;
        for (var i = 3; i < p.Length; i += 4)
        {
            if (p[i] < 255) return true;
        }
        return false;
    }

    /// <summary>The crop, encoded to fit maxBytes (the exception says why nothing fits).</summary>
    public static AvatarResult EncodeAvatar(IImageCodec codec, AvatarSource s, AvatarImage.Crop crop, int maxBytes, IEnumerable<string>? allowed = null)
    {
        if (maxBytes <= 0) throw new AvatarException(AvatarImage.TooSmallMessage(maxBytes));
        var types = (allowed ?? AvatarImage.Types).ToList();
        var side = AvatarImage.CropRect(crop, s.Width, s.Height).Side;
        var sizes = AvatarImage.OutputSizes(side);
        var drawn = new Dictionary<(int, bool), RgbaImage>();
        RgbaImage Image(int px, bool flatten)
        {
            if (!drawn.TryGetValue((px, flatten), out var c))
            {
                c = Render(s, crop, px, flatten);
                drawn[(px, flatten)] = c;
            }
            return c;
        }
        var alpha = HasAlpha(Image(sizes[0], false));
        AvatarImage.Encoded? Enc(int px, string type, double? q) =>
            codec.Encode(Image(px, alpha && !AvatarImage.KeepsAlpha(type)), type, q) is { } d ? new AvatarImage.Encoded(d, type) : null;
        foreach (var (passTypes, sides) in AvatarImage.FitPasses(types, alpha, sizes))
        {
            if (AvatarImage.FitEncoding(Enc, maxBytes, passTypes, sides) is { } f) return new AvatarResult(f.Encoded.Data, f.Px, f.Type);
        }
        throw new AvatarException(AvatarImage.TooSmallMessage(maxBytes));
    }

    /// <summary>Decode a fetched avatar for display (null when it is not an image).</summary>
    public static RgbaImage? Decode(IImageCodec codec, ReadOnlySpan<byte> data, int maxPixel = 256) =>
        codec.Probe(data) is null ? null : codec.Decode(data, maxPixel);
}
