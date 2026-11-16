// The avatar pipeline's arithmetic: a port of
// macos/Sources/NeoKit/Blobs/AvatarImage.swift (web avatarImage.ts and its
// tests): the working size a picture is decoded at, the square crop, the
// formats the server takes and the order to try them in, and the fit: the
// best size and quality whose encoding stays under the server's live
// max_avatar_bytes. AvatarPipeline does the decoding and encoding (through
// an IImageCodec: WIC on Windows).

using System.Globalization;

namespace Neo.Core;

public static class AvatarImage
{
    /// <summary>The media types the server takes as an avatar (session/blob_server.go avatarMimes; it sniffs the bytes too).</summary>
    public static readonly ValueList<string> Types = ["image/png", "image/jpeg", "image/webp"];

    /// <summary>The output side, px.</summary>
    public const int Size = 256;

    /// <summary>The sides tried, largest first, when the output does not fit.</summary>
    public static readonly ValueList<int> Sizes = [256, 192, 128, 96, 64, 48, 32];

    public const double MaxZoom = 4.0;

    /// <summary>The decoded copy's short side: enough for Size at MaxZoom.</summary>
    public const int WorkShort = 256 * 4;

    /// <summary>The decoded copy's long side, at most.</summary>
    public const int WorkLong = 8192;

    /// <summary>Lossy quality: tried first, the lowest at a size before going a size down, the lowest at the last size.</summary>
    public const double QMax = 0.9;
    public const double QMin = 0.5;
    public const double QFloor = 0.1;

    /// <summary>Transparency is kept down to this side before a picture is flattened into a JPEG.</summary>
    public const int AlphaMin = 128;

    private static double Round(double x) => Math.Round(x, MidpointRounding.AwayFromZero);

    // sizes

    /// <summary>The displayed size of a stored w×h under EXIF orientation o (5–8 turn it a quarter).</summary>
    public static (int Width, int Height) OrientedSize(int w, int h, int o = 1) => o is >= 5 and <= 8 ? (h, w) : (w, h);

    /// <summary>The size to decode a w×h image at: scaled down (never up) to WorkShort / WorkLong.</summary>
    public static (int Width, int Height, bool Scaled) WorkingSize(int w, int h)
    {
        var s = Math.Min(1, Math.Min((double)WorkShort / Math.Min(w, h), (double)WorkLong / Math.Max(w, h)));
        if (s >= 1) return (w, h, false);
        return (Math.Max(1, (int)Round(w * s)), Math.Max(1, (int)Round(h * s)), true);
    }

    /// <summary>The sides to try for a crop whose source square is side px: no upscaling past the source.</summary>
    public static ValueList<int> OutputSizes(double side)
    {
        var last = Sizes[^1];
        var first = Math.Max(last, Math.Min(Size, (int)Round(side)));
        return Sizes.Where(s => s < first).Prepend(first).ToValueList();
    }

    // crop

    public sealed record Crop(
        /// <summary>≥ 1: 1 = the short side fills the square.</summary>
        double Zoom,
        /// <summary>Centre of the crop in image pixels.</summary>
        double Cx,
        double Cy);

    /// <summary>Clamp a crop so the square stays inside the image.</summary>
    public static Crop ClampCrop(Crop c, double w, double h)
    {
        var zoom = Math.Min(MaxZoom, Math.Max(1, c.Zoom));
        var half = Math.Min(w, h) / zoom / 2;
        return new Crop(zoom, Math.Min(w - half, Math.Max(half, c.Cx)), Math.Min(h - half, Math.Max(half, c.Cy)));
    }

    /// <summary>The source square for a crop (top-left origin).</summary>
    public static (double Sx, double Sy, double Side) CropRect(Crop c, double w, double h)
    {
        var k = ClampCrop(c, w, h);
        var side = Math.Min(w, h) / k.Zoom;
        return (k.Cx - side / 2, k.Cy - side / 2, side);
    }

    /// <summary>The largest centred square: what a picked image starts as.</summary>
    public static Crop CentreCrop(double w, double h) => new(1, w / 2, h / 2);

    /// <summary>Move the crop by (dx, dy) view points of a view view wide (dragging right moves the picture right).</summary>
    public static Crop PanCrop(Crop c, double dx, double dy, double view, double w, double h)
    {
        var k = ClampCrop(c, w, h);
        var per = Math.Min(w, h) / k.Zoom / view;
        return ClampCrop(new Crop(k.Zoom, k.Cx - dx * per, k.Cy - dy * per), w, h);
    }

    /// <summary>Zoom by a factor about the crop's centre.</summary>
    public static Crop ZoomCrop(Crop c, double factor, double w, double h)
    {
        var k = ClampCrop(c, w, h);
        return ClampCrop(new Crop(k.Zoom * factor, k.Cx, k.Cy), w, h);
    }

    // format and fit

    /// <summary>The types to try, best first: WebP, then PNG for transparency or JPEG for a photo; only those allowed.</summary>
    public static ValueList<string> Formats(IEnumerable<string> allowed, bool alpha)
    {
        string[] pref = alpha ? ["image/webp", "image/png", "image/jpeg"] : ["image/webp", "image/jpeg", "image/png"];
        var a = allowed.ToHashSet();
        return pref.Where(a.Contains).ToValueList();
    }

    /// <summary>The fit's passes, (types, sides) each: a transparent picture tries the types that keep alpha down to AlphaMin first.</summary>
    public static List<(ValueList<string> Types, ValueList<int> Sides)> FitPasses(IEnumerable<string> allowed, bool alpha, ValueList<int> sizes)
    {
        var all = Formats(allowed, alpha);
        var every = (all, sizes);
        if (!alpha) return [every];
        var keep = all.Where(KeepsAlpha).ToValueList();
        var big = sizes.Where(s => s >= AlphaMin).ToValueList();
        return !keep.IsEmpty && !big.IsEmpty && keep.Count < all.Count ? [(keep, big), every] : [every];
    }

    public static bool IsLossy(string type) => type is "image/jpeg" or "image/webp";
    public static bool KeepsAlpha(string type) => type != "image/jpeg";

    public sealed record Encoded(byte[] Data, string Type)
    {
        public int Size => Data.Length;
    }

    public sealed record Fit(Encoded Encoded, int Px, string Type, double? Quality = null);

    /// <summary>
    /// The best encoding under maxBytes: at each side (largest first), each
    /// type in order; a lossy type at QMax, else the highest quality down to
    /// QMin (QFloor at the last side) that fits, by bisection. A type the
    /// encoder cannot produce (null) is skipped from then on.
    /// </summary>
    public static Fit? FitEncoding(Func<int, string, double?, Encoded?> encode, int maxBytes, IEnumerable<string> formats, IReadOnlyList<int>? sizes = null)
    {
        sizes ??= Sizes;
        if (maxBytes <= 0) return null;
        var skip = new HashSet<string>();
        var types = formats.ToList();
        Encoded? Fits(Encoded? b, string type)
        {
            if (b is null || b.Type != type)
            {
                skip.Add(type);
                return null;
            }
            return b.Size <= maxBytes ? b : null;
        }
        for (var i = 0; i < sizes.Count; i++)
        {
            var px = sizes[i];
            foreach (var type in types)
            {
                if (skip.Contains(type)) continue;
                if (!IsLossy(type))
                {
                    if (Fits(encode(px, type, null), type) is { } b) return new Fit(b, px, type);
                    continue;
                }
                if (Fits(encode(px, type, QMax), type) is { } top) return new Fit(top, px, type, QMax);
                if (skip.Contains(type)) continue;
                var lo = i == sizes.Count - 1 ? QFloor : QMin;
                if (Fits(encode(px, type, lo), type) is not { } low) continue;
                var best = new Fit(low, px, type, lo);
                var hi = QMax;
                for (var step = 0; step < 5; step++)
                {
                    var q = Round((lo + hi) / 2 * 1000) / 1000;
                    if (encode(px, type, q) is { } b2 && b2.Type == type && b2.Size <= maxBytes)
                    {
                        best = new Fit(b2, px, type, q);
                        lo = q;
                    }
                    else
                    {
                        hi = q;
                    }
                }
                return best;
            }
        }
        return null;
    }

    // words

    /// <summary>Bytes as KB (1024), one decimal under 10 KB: "38 KB", "2.5 KB".</summary>
    public static string Kb(int bytes)
    {
        var k = bytes / 1024.0;
        var v = k < 10 ? Round(k * 10) / 10 : Round(k);
        return v == Math.Round(v) ? $"{(long)v} KB" : v.ToString(CultureInfo.InvariantCulture) + " KB";
    }

    public static string TypeLabel(string type) => type switch
    {
        "image/webp" => "WebP",
        "image/jpeg" => "JPEG",
        "image/png" => "PNG",
        _ => type,
    };

    /// <summary>"256 × 256 · WebP · 38 KB"</summary>
    public static string Readout(int px, string type, int bytes) => $"{px} × {px} · {TypeLabel(type)} · {Kb(bytes)}";

    /// <summary>Why nothing fits, with the limit.</summary>
    public static string TooSmallMessage(int maxBytes)
    {
        if (maxBytes <= 0) return "This server does not accept avatars.";
        var px = Sizes[^1];
        return $"The server allows avatars of {Kb(maxBytes)} at most; even a {px} × {px} picture does not fit.";
    }
}
