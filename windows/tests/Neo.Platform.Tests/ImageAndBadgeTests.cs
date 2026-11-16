using System.Runtime.InteropServices.WindowsRuntime;
using Neo.Core;
using Neo.Platform.Imaging;
using Neo.Platform.Shell;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

namespace Neo.Platform.Tests;

public class WicImageCodecTests
{
    /// <summary>W x H, a red marker in the top-left quadrant, half-transparent blue elsewhere.</summary>
    private static RgbaImage Pattern(int w, int h)
    {
        var img = new RgbaImage(w, h);
        for (var y = 0; y < h; y++)
        {
            for (var x = 0; x < w; x++)
            {
                var p = img.Pixel(x, y);
                if (x < w / 2 && y < h / 2) { p[0] = 255; p[1] = 0; p[2] = 0; p[3] = 255; }
                else { p[0] = 0; p[1] = 0; p[2] = 255; p[3] = 128; }
            }
        }
        return img;
    }

    [WindowsFact]
    public void PngRoundTripKeepsPixelsAndStraightAlpha()
    {
        var codec = new WicImageCodec();
        var src = Pattern(40, 30);
        var png = codec.Encode(src, "image/png", null);
        Assert.NotNull(png);
        Assert.Equal(0x89, png![0]);
        var info = codec.Probe(png);
        Assert.Equal(new ImageInfo(40, 30, 1, "PNG"), info);
        var back = codec.Decode(png, 1000);
        Assert.NotNull(back);
        Assert.Equal(40, back!.Width);
        Assert.Equal(30, back.Height);
        Assert.Equal(src.Pixels, back.Pixels);
    }

    [WindowsFact]
    public void JpegEncodesAtAQualityAndDecodesScaledDown()
    {
        var codec = new WicImageCodec();
        var src = Pattern(400, 200);
        var hi = codec.Encode(src, "image/jpeg", 0.95)!;
        var lo = codec.Encode(src, "image/jpeg", 0.2)!;
        Assert.Equal(0xFF, hi[0]);
        Assert.Equal(0xD8, hi[1]);
        Assert.True(lo.Length < hi.Length, $"q0.2 {lo.Length} >= q0.95 {hi.Length}");
        Assert.Equal("JPEG", codec.Probe(hi)?.Format);
        var small = codec.Decode(hi, 100)!;
        Assert.Equal(100, small.Width);
        Assert.Equal(50, small.Height);
        // JPEG has no alpha: opaque, and the marker is still red at the top left.
        var p = small.Pixel(10, 10);
        Assert.Equal(255, p[3]);
        Assert.True(p[0] > 200 && p[2] < 60, $"rgb {p[0]},{p[1]},{p[2]}");
        // Never scaled up.
        Assert.Equal(400, codec.Decode(hi, 4000)!.Width);
    }

    [WindowsFact]
    public void AppliesExifOrientation()
    {
        var codec = new WicImageCodec();
        var jpeg = EncodeJpegWithOrientation(Pattern(60, 20), orientation: 6); // stored landscape, shown rotated 90° clockwise
        var info = codec.Probe(jpeg)!;
        Assert.Equal(6, info.Orientation);
        Assert.Equal(60, info.Width);
        var img = codec.Decode(jpeg, 1000)!;
        Assert.Equal(20, img.Width);
        Assert.Equal(60, img.Height);
        // Rotated clockwise, the top-left marker ends up at the top right.
        var tr = img.Pixel(img.Width - 3, 3);
        var tl = img.Pixel(2, 3);
        Assert.True(tr[0] > 200 && tr[2] < 60, $"top right {tr[0]},{tr[1]},{tr[2]}");
        Assert.True(tl[2] > 120, $"top left {tl[0]},{tl[1]},{tl[2]}");
        // Scaled: the longer (oriented) side to 30.
        var half = codec.Decode(jpeg, 30)!;
        Assert.Equal((10, 30), (half.Width, half.Height));
    }

    [WindowsFact]
    public void WebpIsNotWrittenAndJunkIsNotAnImage()
    {
        var codec = new WicImageCodec();
        Assert.Null(codec.Encode(Pattern(8, 8), "image/webp", 0.8));
        Assert.Null(codec.Probe("not an image at all"u8));
        Assert.Null(codec.Decode("not an image at all"u8, 64));
    }

    [WindowsFact]
    public void DrivesTheAvatarPipeline()
    {
        // The portable pipeline over this codec: a picture with transparency stays PNG (no WebP encoder).
        var codec = new WicImageCodec();
        var png = codec.Encode(Pattern(600, 400), "image/png", null)!;
        var src = AvatarPipeline.Load(codec, png);
        Assert.Equal("PNG", src.Format);
        var result = AvatarPipeline.EncodeAvatar(codec, src, AvatarImage.CentreCrop(src.Width, src.Height), 256 * 1024);
        Assert.Equal("image/png", result.Mime);
        Assert.Equal((result.Px, result.Px), (codec.Probe(result.Data)!.Width, codec.Probe(result.Data)!.Height));
        // An opaque photo becomes JPEG.
        var photo = new RgbaImage(300, 300);
        for (var i = 0; i < photo.Pixels.Length; i += 4) { photo.Pixels[i] = (byte)(i % 251); photo.Pixels[i + 1] = 90; photo.Pixels[i + 2] = 40; photo.Pixels[i + 3] = 255; }
        var jpg = codec.Encode(photo, "image/jpeg", 0.9)!;
        var r2 = AvatarPipeline.EncodeAvatar(codec, AvatarPipeline.Load(codec, jpg), AvatarImage.CentreCrop(300, 300), 64 * 1024);
        Assert.Equal("image/jpeg", r2.Mime);
    }

    private static byte[] EncodeJpegWithOrientation(RgbaImage img, ushort orientation)
    {
        using var stream = new InMemoryRandomAccessStream();
        var enc = BitmapEncoder.CreateAsync(BitmapEncoder.JpegEncoderId, stream).AsTask().GetAwaiter().GetResult();
        enc.SetPixelData(BitmapPixelFormat.Rgba8, BitmapAlphaMode.Ignore, (uint)img.Width, (uint)img.Height, 96, 96, img.Pixels);
        enc.BitmapProperties.SetPropertiesAsync(new Dictionary<string, BitmapTypedValue>
        {
            ["System.Photo.Orientation"] = new BitmapTypedValue(orientation, Windows.Foundation.PropertyType.UInt16),
        }).AsTask().GetAwaiter().GetResult();
        enc.FlushAsync().AsTask().GetAwaiter().GetResult();
        var bytes = new byte[stream.Size];
        using var reader = new DataReader(stream.GetInputStreamAt(0));
        reader.LoadAsync((uint)stream.Size).AsTask().GetAwaiter().GetResult();
        reader.ReadBytes(bytes);
        return bytes;
    }
}

public class BadgeIconTests
{
    [Fact]
    public void LabelsCapAtNinePlus()
    {
        Assert.Equal("1", BadgeIcon.Label(1));
        Assert.Equal("9", BadgeIcon.Label(9));
        Assert.Equal("9+", BadgeIcon.Label(10));
        Assert.Equal("9+", BadgeIcon.Label(250));
    }

    [Theory]
    [InlineData(16)]
    [InlineData(24)]
    [InlineData(32)]
    public void DrawsARedDiscWithWhiteDigits(int size)
    {
        var px = BadgeIcon.Render(7, size);
        Assert.Equal(size * size, px.Length);
        Assert.Equal(0u, px[0] >> 24); // corners transparent
        Assert.Equal(0u, px[size * size - 1] >> 24);
        Assert.Contains(px, p => p == 0xFFFFFFFF); // the digit
        // An opaque red pixel near the left edge, on the middle row.
        var edge = px[(size / 2) * size + 2];
        Assert.Equal(0xFFu, edge >> 24);
        Assert.True(((edge >> 16) & 0xFF) > 0xA0 && (edge & 0xFF) < 0x40, $"0x{edge:X8}");
        // Different counts, different pictures.
        Assert.NotEqual(px, BadgeIcon.Render(1, size));
        Assert.NotEqual(BadgeIcon.Render(9, size), BadgeIcon.Render(12, size));
    }

    [WindowsFact]
    public void MakesAnIcon()
    {
        var icon = TaskbarBadge.CreateIcon(BadgeIcon.Render(3, 16), 16);
        Assert.NotEqual(0, icon);
        Assert.True(TaskbarBadge.DestroyIcon(icon));
    }
}
