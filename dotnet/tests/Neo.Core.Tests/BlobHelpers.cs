using System.Collections.Concurrent;
using System.IO.Compression;
using Neo.Core;

namespace Neo.Core.Tests;

/// <summary>
/// Runs an async test body on one thread with a SynchronizationContext, as the
/// app's UI thread does (BlobStore and AppModel assume one thread; Swift's
/// tests get that from @MainActor).
/// </summary>
internal sealed class SingleThreadContext : SynchronizationContext
{
    private readonly BlockingCollection<(SendOrPostCallback, object?)> _queue = [];

    public override void Post(SendOrPostCallback d, object? state) => _queue.Add((d, state));

    public override void Send(SendOrPostCallback d, object? state) => throw new NotSupportedException();

    public static void Run(Func<Task> body)
    {
        var prev = Current;
        var ctx = new SingleThreadContext();
        SetSynchronizationContext(ctx);
        try
        {
            var t = body();
            t.ContinueWith(_ => ctx._queue.CompleteAdding(), TaskScheduler.Default);
            foreach (var (d, s) in ctx._queue.GetConsumingEnumerable()) d(s);
            t.GetAwaiter().GetResult();
        }
        finally
        {
            SetSynchronizationContext(prev);
        }
    }

    /// <summary>Wait (up to 3 s) for a condition reached asynchronously.</summary>
    public static async Task<bool> Until(Func<bool> cond)
    {
        for (var i = 0; i < 300; i++)
        {
            if (cond()) return true;
            await Task.Delay(10);
        }
        return cond();
    }
}

/// <summary>
/// A stand-in for the WIC codec: "PNG" (lossless) and "JPEG" (lossy, no
/// alpha) in a tiny container (magic, type, EXIF orientation, size, deflated
/// pixels), no WebP writer (as ImageIO without one). Orientations 5 to 8 turn
/// the picture a quarter clockwise, 1 to 4 leave it as is: enough to check
/// the pipeline asks for the oriented size.
/// </summary>
internal sealed class TestCodec : IImageCodec
{
    private static readonly byte[] Magic = "TIMG"u8.ToArray();

    public static byte[] Write(RgbaImage img, string format, int orientation = 1, double quality = 1)
    {
        var px = (byte[])img.Pixels.Clone();
        if (format == "JPEG")
        {
            var step = (int)Math.Round((1 - quality) * 64) + 1;
            for (var i = 0; i < px.Length; i++) px[i] = i % 4 == 3 ? (byte)255 : (byte)(px[i] / step * step);
        }
        using var ms = new MemoryStream();
        ms.Write(Magic);
        ms.WriteByte(format == "PNG" ? (byte)0 : (byte)1);
        ms.WriteByte((byte)orientation);
        ms.Write(BitConverter.GetBytes(img.Width));
        ms.Write(BitConverter.GetBytes(img.Height));
        using (var z = new DeflateStream(ms, CompressionLevel.Optimal, leaveOpen: true)) z.Write(px);
        return ms.ToArray();
    }

    public ImageInfo? Probe(ReadOnlySpan<byte> data)
    {
        if (data.Length < 14 || !data[..4].SequenceEqual(Magic)) return null;
        return new ImageInfo(BitConverter.ToInt32(data[6..10]), BitConverter.ToInt32(data[10..14]), data[5], data[4] == 0 ? "PNG" : "JPEG");
    }

    public RgbaImage? Decode(ReadOnlySpan<byte> data, int maxPixelSize)
    {
        if (Probe(data) is not { } info) return null;
        var px = new byte[info.Width * info.Height * 4];
        try
        {
            using var z = new DeflateStream(new MemoryStream(data[14..].ToArray()), CompressionMode.Decompress);
            z.ReadExactly(px);
        }
        catch (Exception e) when (e is InvalidDataException or EndOfStreamException)
        {
            return null;
        }
        var img = new RgbaImage(info.Width, info.Height, px);
        if (info.Orientation is >= 5 and <= 8)
        {
            var turned = new RgbaImage(img.Height, img.Width);
            for (var y = 0; y < img.Height; y++)
                for (var x = 0; x < img.Width; x++)
                    img.Pixel(x, y).CopyTo(turned.Pixel(img.Height - 1 - y, x));
            img = turned;
        }
        var longer = Math.Max(img.Width, img.Height);
        if (longer <= maxPixelSize) return img;
        var k = (double)maxPixelSize / longer;
        int w = Math.Max(1, (int)Math.Round(img.Width * k)), h = Math.Max(1, (int)Math.Round(img.Height * k));
        return AvatarPipeline.Resample(img, 0, 0, img.Width, img.Height, w, h);
    }

    public byte[]? Encode(RgbaImage image, string mime, double? quality) => mime switch
    {
        "image/png" => Write(image, "PNG"),
        "image/jpeg" => Write(image, "JPEG", 1, quality ?? 0.9),
        _ => null,
    };

    /// <summary>A w×h picture: noisy colour (a photo) or a disc on transparency (a logo).</summary>
    public static RgbaImage Picture(int w, int h, bool transparent = false)
    {
        var img = new RgbaImage(w, h);
        if (transparent)
        {
            for (var y = 0; y < h; y++)
            {
                for (var x = 0; x < w; x++)
                {
                    double dx = (x + 0.5 - w / 2.0) / (w / 4.0), dy = (y + 0.5 - h / 2.0) / (h / 4.0);
                    if (dx * dx + dy * dy <= 1)
                    {
                        var p = img.Pixel(x, y);
                        p[0] = 26;
                        p[1] = 153;
                        p[2] = 64;
                        p[3] = 255;
                    }
                }
            }
            return img;
        }
        // Patches of random colour, 6 px square, with a little grain: like a photo, it compresses some.
        for (var y = 0; y < h; y++)
        {
            for (var x = 0; x < w; x++)
            {
                var s = (uint)(x / 6 * 7919 + y / 6 * 104_729) * 1_103_515_245 + 12345;
                var grain = (byte)((x * 31 + y * 17) % 5);
                var p = img.Pixel(x, y);
                p[0] = (byte)((s >> 8) + grain);
                p[1] = (byte)((s >> 16) + grain);
                p[2] = (byte)((s >> 4) + grain);
                p[3] = 255;
            }
        }
        return img;
    }
}
