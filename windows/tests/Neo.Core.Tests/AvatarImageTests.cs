// A port of macos/Tests/NeoKitTests/AvatarImageTests.swift (web
// avatarImage.test.ts: sizes, crop, format choice, fit, words), plus the
// pipeline on synthetic images. The Mac runs the pipeline through ImageIO;
// here the decoding and encoding are IImageCodec's (WIC in Neo.Platform,
// tested there), so these cases run the pipeline's own logic (orientation
// sizing, the crop, the scaling, the alpha check, the fit) over TestCodec.

using Neo.Core;
using A = Neo.Core.AvatarImage;

namespace Neo.Core.Tests;

public class AvatarImageTests
{
    [Fact]
    public void OrientationTurnsAQuarter()
    {
        foreach (var o in new[] { 1, 2, 3, 4 }) Assert.Equal((4000, 3000), A.OrientedSize(4000, 3000, o));
        foreach (var o in new[] { 5, 6, 7, 8 }) Assert.Equal((3000, 4000), A.OrientedSize(4000, 3000, o));
    }

    [Fact]
    public void DecodesBigPicturesSmall()
    {
        Assert.Equal((800, 600, false), A.WorkingSize(800, 600));
        Assert.Equal((1536, A.WorkShort, true), A.WorkingSize(6000, 4000));
        Assert.Equal((A.WorkLong, 410, true), A.WorkingSize(40000, 2000));
    }

    [Fact]
    public void NeverUpscalesTheOutputPastTheCrop()
    {
        Assert.Equal(A.Sizes, A.OutputSizes(1024));
        Assert.Equal([100, 96, 64, 48, 32], A.OutputSizes(100));
        Assert.Equal([32], A.OutputSizes(10));
    }

    [Fact]
    public void CropStartsCentredAndStaysInside()
    {
        Assert.Equal(new A.Crop(1, 300, 200), A.CentreCrop(600, 400));
        Assert.Equal((100.0, 0.0, 400.0), A.CropRect(A.CentreCrop(600, 400), 600, 400));
        Assert.Equal(new A.Crop(1, 200, 200), A.ClampCrop(new A.Crop(1, 0, 0), 600, 400));
        Assert.Equal(new A.Crop(4, 550, 350), A.ClampCrop(new A.Crop(9, 600, 400), 600, 400));
        Assert.Equal(1, A.ClampCrop(new A.Crop(0.2, 300, 200), 600, 400).Zoom);
    }

    [Fact]
    public void PansAndZooms()
    {
        // 400 px of picture in a 200 pt view: 2 picture px per view point.
        var c = A.PanCrop(A.CentreCrop(600, 400), 20, 0, 200, 600, 400);
        Assert.Equal(260, c.Cx);
        Assert.Equal(400, A.PanCrop(c, -1000, 0, 200, 600, 400).Cx);
        Assert.Equal(new A.Crop(2, 300, 200), A.ZoomCrop(A.CentreCrop(600, 400), 2, 600, 400));
        Assert.Equal(4, A.ZoomCrop(A.CentreCrop(600, 400), 10, 600, 400).Zoom);
        Assert.Equal(1, A.ZoomCrop(A.CentreCrop(600, 400), 0.1, 600, 400).Zoom);
    }

    private static bool Eq(List<(ValueList<string> Types, ValueList<int> Sides)> a, params (string[] Types, int[] Sides)[] b) =>
        a.Count == b.Length && a.Zip(b).All(p => p.First.Types.SequenceEqual(p.Second.Types) && p.First.Sides.SequenceEqual(p.Second.Sides));

    [Fact]
    public void FormatChoice()
    {
        Assert.Equal(["image/webp", "image/jpeg", "image/png"], A.Formats(A.Types, false));
        Assert.Equal(["image/webp", "image/png", "image/jpeg"], A.Formats(A.Types, true));
        Assert.Equal(["image/png", "image/jpeg"], A.Formats(["image/png", "image/jpeg"], true));
        Assert.Empty(A.Formats(["image/gif"], false));
        var all = A.Sizes.ToArray();
        Assert.True(Eq(A.FitPasses(A.Types, false, A.Sizes), (["image/webp", "image/jpeg", "image/png"], all)));
        Assert.True(Eq(A.FitPasses(A.Types, true, A.Sizes),
            (["image/webp", "image/png"], [256, 192, 128]),
            (["image/webp", "image/png", "image/jpeg"], all)));
        Assert.True(Eq(A.FitPasses(["image/png"], true, A.Sizes), (["image/png"], all)));
        Assert.True(Eq(A.FitPasses(["image/jpeg"], true, A.Sizes), (["image/jpeg"], all)));
        Assert.True(Eq(A.FitPasses(A.Types, true, [64, 32]), (["image/webp", "image/png", "image/jpeg"], [64, 32])));
    }

    /// <summary>A fake encoder: lossy bytes grow with area and quality, PNG with area only; logs each call.</summary>
    private sealed class FakeEncoder
    {
        public List<(int Px, string Type, double? Q)> Calls { get; } = [];
        public bool Webp = true;
        public double PerPx = 1.0;
        public double Png = 3.0;

        public A.Encoded? Encode(int px, string type, double? q)
        {
            Calls.Add((px, type, q));
            if (type == "image/webp" && !Webp) return null;
            double area = px * px;
            var size = type == "image/png" ? (int)(area * Png) : (int)Math.Round(area * PerPx * (0.1 + q!.Value), MidpointRounding.AwayFromZero);
            return new A.Encoded(new byte[size], type);
        }
    }

    [Fact]
    public void FitTakesTheTopQualityWhenItFits()
    {
        var e = new FakeEncoder();
        var f = A.FitEncoding(e.Encode, 128 << 10, ["image/webp", "image/jpeg"]);
        Assert.True(f?.Px == 256 && f.Type == "image/webp" && f.Quality == A.QMax);
        Assert.Single(e.Calls);
    }

    [Fact]
    public void FitBisectsQualityBeforeGoingASizeDown()
    {
        var e = new FakeEncoder();
        var limit = (int)(256 * 256 * 0.7);
        var f = A.FitEncoding(e.Encode, limit, ["image/webp"])!;
        Assert.Equal(256, f.Px);
        Assert.True(f.Encoded.Size <= limit);
        Assert.True(f.Quality > 0.55 && f.Quality <= 0.6);
    }

    [Fact]
    public void FitStepsDownAndUsesTheFloorAtTheLastSize()
    {
        var e = new FakeEncoder();
        Assert.Equal(128, A.FitEncoding(e.Encode, (int)(128 * 128 * (0.1 + A.QMin)), ["image/webp"])?.Px);
        var last = A.FitEncoding(e.Encode, (int)Math.Ceiling(32 * 32 * (0.1 + A.QFloor)), ["image/webp"]);
        Assert.True(last?.Px == 32 && last.Quality == A.QFloor);
    }

    [Fact]
    public void FitSkipsATypeTheEncoderCannotWrite()
    {
        var e = new FakeEncoder { Webp = false };
        var f = A.FitEncoding(e.Encode, 128 << 10, ["image/webp", "image/jpeg"]);
        Assert.Equal("image/jpeg", f?.Type);
        Assert.Single(e.Calls, c => c.Type == "image/webp");
    }

    [Fact]
    public void PngHasNoQuality()
    {
        var e = new FakeEncoder();
        var f = A.FitEncoding(e.Encode, 100_000, ["image/png", "image/jpeg"]);
        Assert.True(f?.Px == 256 && f.Type == "image/jpeg");
        Assert.Equal(128, A.FitEncoding(e.Encode, 100_000, ["image/png"])?.Px);
    }

    [Fact]
    public void FitIsNilWhenNothingFitsAndAlwaysUnderTheLimit()
    {
        var e = new FakeEncoder();
        Assert.Null(A.FitEncoding(e.Encode, 50, A.Types));
        Assert.Null(A.FitEncoding(e.Encode, 0, ["image/webp"]));
        e.PerPx = 2.3;
        var limit = 300;
        while (limit < 400_000)
        {
            if (A.FitEncoding(e.Encode, limit, A.Formats(A.Types, false)) is { } f) Assert.True(f.Encoded.Size <= limit);
            limit = (int)Math.Round(limit * 1.7, MidpointRounding.AwayFromZero);
        }
    }

    [Fact]
    public void Words()
    {
        Assert.Equal("38 KB", A.Kb(38 * 1024 + 100));
        Assert.Equal("2.5 KB", A.Kb(2560));
        Assert.Equal("128 KB", A.Kb(128 << 10));
        Assert.Equal("256 × 256 · WebP · 38 KB", A.Readout(256, "image/webp", 38 * 1024));
        Assert.Equal("The server allows avatars of 0.3 KB at most; even a 32 × 32 picture does not fit.", A.TooSmallMessage(300));
        Assert.Equal("This server does not accept avatars.", A.TooSmallMessage(0));
    }
}

public class AvatarPipelineTests
{
    private static readonly TestCodec Codec = new();

    [Fact]
    public void OpensAndAppliesTheOrientation()
    {
        var png = Codec.Encode(TestCodec.Picture(600, 400), "image/png", null)!;
        var s = AvatarPipeline.Load(Codec, png);
        Assert.True(s.Width == 600 && s.Height == 400 && s.Format == "PNG");
        var turned = AvatarPipeline.Load(Codec, TestCodec.Write(TestCodec.Picture(600, 400), "JPEG", orientation: 6, quality: 0.9));
        Assert.True(turned.Width == 400 && turned.Height == 600 && turned.Format == "JPEG");
    }

    [Fact]
    public void DecodesBigPicturesAtTheWorkingSize()
    {
        var s = AvatarPipeline.Load(Codec, TestCodec.Write(TestCodec.Picture(3000, 2000), "JPEG", quality: 0.9));
        Assert.Equal(A.WorkShort, Math.Min(s.Width, s.Height));
    }

    [Fact]
    public void RefusesWhatIsNotAPicture()
    {
        Assert.Throws<AvatarException>(() => AvatarPipeline.Load(Codec, ReadOnlySpan<byte>.Empty));
        Assert.Throws<AvatarException>(() => AvatarPipeline.Load(Codec, "%PDF-1.4 not really"u8));
    }

    [Fact]
    public void APhotoFitsTheDefaultLimitAtFullSize()
    {
        var s = AvatarPipeline.Load(Codec, TestCodec.Write(TestCodec.Picture(1200, 800), "JPEG", quality: 0.9));
        var r = AvatarPipeline.EncodeAvatar(Codec, s, A.CentreCrop(s.Width, s.Height), 128 << 10);
        Assert.Equal(256, r.Px);
        Assert.True(r.Data.Length <= 128 << 10);
        Assert.True(r.Mime is "image/webp" or "image/jpeg");
        var back = AvatarPipeline.Load(Codec, r.Data);
        Assert.True(back.Width == 256 && back.Height == 256);
    }

    [Fact]
    public void ATransparentLogoKeepsItsTransparency()
    {
        var s = new AvatarSource(TestCodec.Picture(800, 600, transparent: true), "PNG");
        var r = AvatarPipeline.EncodeAvatar(Codec, s, A.CentreCrop(800, 600), 128 << 10);
        Assert.True(r.Mime is "image/png" or "image/webp");
        Assert.True(AvatarPipeline.HasAlpha(AvatarPipeline.Load(Codec, r.Data).Image));
    }

    [Fact]
    public void ATightLimitStepsDownAndNothingFitsAtZero()
    {
        var s = new AvatarSource(TestCodec.Picture(1200, 800), "PNG");
        var crop = A.CentreCrop(1200, 800);
        var r = AvatarPipeline.EncodeAvatar(Codec, s, crop, 3 << 10);
        Assert.True(r.Data.Length <= 3 << 10);
        var e = Assert.Throws<AvatarException>(() => AvatarPipeline.EncodeAvatar(Codec, s, crop, 0));
        Assert.Equal(A.TooSmallMessage(0), e.Message);
    }

    [Fact]
    public void RendersTheCropNotTheWholePicture()
    {
        // Left half red, right half blue; a crop of the right edge is blue.
        var img = new RgbaImage(400, 200);
        for (var y = 0; y < 200; y++)
        {
            for (var x = 0; x < 400; x++)
            {
                var p = img.Pixel(x, y);
                p[0] = x < 200 ? (byte)255 : (byte)0;
                p[2] = x < 200 ? (byte)0 : (byte)255;
                p[3] = 255;
            }
        }
        var output = AvatarPipeline.Render(new AvatarSource(img, "PNG"), new A.Crop(2, 350, 100), 8, false);
        Assert.True(output.Pixels[0] < 20 && output.Pixels[2] > 230);
    }
}
