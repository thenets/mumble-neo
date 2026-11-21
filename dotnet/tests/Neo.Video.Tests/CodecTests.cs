// libvpx through neovpx (dotnet/native/<rid>/), behind the codec seam.

using Neo.Core;
using Neo.Native;

namespace Neo.Video.Tests;

public class VpxTests
{
    private static List<(byte[] Data, bool Key, int Temporal)> EncodeClip(int frames, int width, int height, int temporal,
        params int[] forceKeyAt)
    {
        using var enc = new VpxEncoder(new VideoEncoderConfig(width, height, 30, 600_000, temporal));
        var output = new List<(byte[], bool, int)>();
        for (var i = 0; i < frames; i++)
        {
            using var f = SyntheticFrames.Make(width, height, 3, i);
            var r = enc.Encode(f, i * 33_333L, i == 0 || forceKeyAt.Contains(i));
            Assert.NotEqual(EncodeStatus.Failed, r.Status);
            if (r.Status == EncodeStatus.Encoded) output.Add((r.Data.ToArray(), r.Keyframe, r.Temporal));
        }
        return output;
    }

    [Fact]
    public void TheLibraryLoads()
    {
        var f = new VpxCodecFactory();
        Assert.True(f.Available, f.Reason);
        Assert.StartsWith("libvpx v1.", f.Version);
        Assert.Equal(3, f.TemporalLayers);
    }

    [Fact]
    public void L1T3RunsTheTemporalPatternAndRestartsItOnAKeyframe()
    {
        var clip = EncodeClip(24, 320, 180, 3, 10);
        Assert.Equal(24, clip.Count);
        Assert.True(clip[0].Key);
        Assert.Equal([0, 2, 1, 2, 0, 2, 1, 2], clip.Take(8).Select(c => c.Temporal));
        Assert.True(clip[10].Key);
        Assert.Equal(0, clip[10].Temporal);
        Assert.Equal([2, 1, 2, 0], clip.Skip(11).Take(4).Select(c => c.Temporal));
        Assert.Equal(2, clip.Count(c => c.Key));
        Assert.All(EncodeClip(8, 160, 90, 1), c => Assert.Equal(0, c.Temporal));
    }

    [Fact]
    public void EveryFrameDecodesAndTheBaseLayerAlone()
    {
        var clip = EncodeClip(24, 320, 180, 3);
        using var dec = new VpxDecoder();
        var pictures = 0;
        for (var i = 0; i < clip.Count; i++)
        {
            Assert.Equal(DecodeStatus.Picture, dec.Decode(clip[i].Data, out var pic));
            using (pic)
            {
                Assert.Equal((320, 180), (pic!.Width, pic.Height));
                using var src = SyntheticFrames.Make(320, 180, 3, i);
                var diff = 0L;
                for (var k = 0; k < src.Y.Length; k += 7) diff += Math.Abs(src.Y[k] - pic.Y[k]);
                Assert.True(diff / (src.Y.Length / 7) < 12, $"frame {i} differs by {diff / (src.Y.Length / 7)}");
            }
            pictures++;
        }
        Assert.Equal(24, pictures);
        // Temporal layer 0 alone (what a viewer capped at a quarter of the rate gets).
        using var t0 = new VpxDecoder();
        foreach (var c in clip.Where(c => c.Temporal == 0))
        {
            Assert.Equal(DecodeStatus.Picture, t0.Decode(c.Data, out var pic));
            pic!.Dispose();
        }
    }

    [Fact]
    public void ACorruptFrameFailsAndAResetWaitsForAKeyframe()
    {
        var clip = EncodeClip(6, 320, 180, 1);
        using var dec = new VpxDecoder();
        Assert.Equal(DecodeStatus.Failed, dec.Decode(new byte[] { 1, 2, 3, 4, 5, 6, 7, 8 }, out _));
        Assert.Equal(DecodeStatus.Failed, dec.Decode(default, out _));
        Assert.Equal(DecodeStatus.Picture, dec.Decode(clip[0].Data, out var p0));
        p0!.Dispose();
        dec.Reset();
        Assert.Equal(DecodeStatus.Failed, dec.Decode(clip[1].Data, out _));
        Assert.Equal(DecodeStatus.Picture, dec.Decode(clip[0].Data, out var p1));
        p1!.Dispose();
        // A size change at a keyframe.
        var small = EncodeClip(2, 160, 90, 1);
        Assert.Equal(DecodeStatus.Picture, dec.Decode(small[0].Data, out var p2));
        Assert.Equal((160, 90), (p2!.Width, p2.Height));
        p2.Dispose();
    }

    [Fact]
    public void ReconfigureAndBadInput()
    {
        using var enc = new VpxEncoder(new VideoEncoderConfig(320, 180, 30, 500_000, 3));
        enc.Reconfigure(200_000, 15);
        Assert.Equal((200_000u, 15), (enc.Config.BitrateBps, enc.Config.Fps));
        using var wrong = new VideoFrame(160, 90);
        Assert.Equal(EncodeStatus.Failed, enc.Encode(wrong, 0, true).Status);
        Assert.Throws<CameraException>(() => new VpxEncoder(new VideoEncoderConfig(0, 180, 30, 500_000, 1)));
        // Odd sizes work (a camera's half layer may be odd).
        using var odd = new VpxEncoder(new VideoEncoderConfig(321, 181, 30, 500_000, 1));
        using var f = SyntheticFrames.Make(321, 181, 1, 0);
        Assert.Equal(EncodeStatus.Encoded, odd.Encode(f, 0, true).Status);
    }

    [Fact]
    public void BitrateRoughlyFollowsTheTarget()
    {
        const int fps = 30, frames = 90;
        using var enc = new VpxEncoder(new VideoEncoderConfig(640, 360, fps, 800_000, 3));
        long bytes = 0;
        for (var i = 0; i < frames; i++)
        {
            using var f = SyntheticFrames.Make(640, 360, 5, i);
            var r = enc.Encode(f, i * 1_000_000L / fps, i == 0);
            if (r.Status == EncodeStatus.Encoded) bytes += r.Data.Length;
        }
        var kbps = bytes * 8 / (frames / (double)fps) / 1000;
        Assert.InRange(kbps, 200, 1600);
    }
}

public class PixelsTests
{
    [Fact]
    public void Nv12Deinterleaves()
    {
        const int w = 4, h = 2;
        var y = Enumerable.Range(0, w * h).Select(i => (byte)i).ToArray();
        byte[] uv = [10, 20, 11, 21];
        using var dst = new VideoFrame(w, h);
        Pixels.ToI420(new RawCameraFrame(RawPixelFormat.Nv12, w, h, y, w, uv, w, default, 0, 0), dst);
        Assert.Equal(y, dst.Y.ToArray());
        Assert.Equal([10, 11], dst.U.ToArray());
        Assert.Equal([20, 21], dst.V.ToArray());
    }

    [Fact]
    public void I420WithPaddedStridesCopies()
    {
        const int w = 3, h = 2;
        byte[] y = [1, 2, 3, 0, 4, 5, 6, 0];
        // Chroma of a 3-wide picture is 2 wide (rounded up).
        byte[] u = [7, 9, 0, 0];
        byte[] v = [8, 6, 0, 0];
        using var dst = new VideoFrame(w, h);
        Pixels.ToI420(new RawCameraFrame(RawPixelFormat.I420, w, h, y, 4, u, 4, v, 4, 0), dst);
        Assert.Equal([1, 2, 3, 4, 5, 6], dst.Y.ToArray());
        Assert.Equal([7, 9], dst.U.ToArray());
        Assert.Equal([8, 6], dst.V.ToArray());
    }

    [Fact]
    public void HalfScaleAveragesEachSquare()
    {
        using var src = new VideoFrame(4, 4);
        for (var i = 0; i < 16; i++) src.Y[i] = (byte)(i * 10);
        src.U.Fill(100);
        src.V.Fill(200);
        using var dst = new VideoFrame(2, 2);
        Pixels.Scale(src, dst);
        // (0+10+40+50)/4 = 25, (20+30+60+70)/4 = 45, ...
        Assert.Equal([25, 45, 105, 125], dst.Y.ToArray());
        Assert.Equal([100], dst.U.ToArray());
        Assert.Equal([200], dst.V.ToArray());
    }

    [Theory]
    [InlineData(1280, 720, 426, 240)]
    [InlineData(640, 360, 1280, 720)]
    [InlineData(640, 480, 480, 270)]
    public void AFlatPictureStaysFlatAtAnySize(int sw, int sh, int dw, int dh)
    {
        using var src = new VideoFrame(sw, sh);
        src.Y.Fill(90);
        src.U.Fill(60);
        src.V.Fill(30);
        using var dst = new VideoFrame(dw, dh);
        Pixels.Scale(src, dst);
        Assert.All(dst.Y.ToArray(), b => Assert.Equal(90, b));
        Assert.All(dst.U.ToArray(), b => Assert.Equal(60, b));
        Assert.All(dst.V.ToArray(), b => Assert.Equal(30, b));
    }

    [Fact]
    public void BgraOfBlackAndWhite()
    {
        using var f = new VideoFrame(2, 2);
        f.Y[0] = 16;
        f.Y[1] = 235;
        f.Y[2] = 16;
        f.Y[3] = 235;
        f.U.Fill(128);
        f.V.Fill(128);
        var bgra = new byte[16];
        f.ToBgra(bgra);
        Assert.Equal([0, 0, 0, 255, 255, 255, 255, 255], bgra[..8]);
    }

    [Fact]
    public void FramesComeFromThePoolAndGoBack()
    {
        var f = new VideoFrame(5, 3);
        Assert.Equal((5, 3, 3, 2, 15 + 2 * 3 * 2), (f.StrideY, f.Height, f.StrideUV, f.ChromaHeight, f.Length));
        f.Dispose();
        f.Dispose();
        Assert.True(f.IsDisposed);
        Assert.Throws<ObjectDisposedException>(() => f.Data.Length);
    }
}
