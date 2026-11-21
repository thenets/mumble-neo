// A camera picture (Neo.Core's I420 VideoFrame) as the bytes of a
// GdkMemoryTexture in B8G8R8A8_PREMULTIPLIED (opaque, so premultiplied is
// plain), BT.601 limited range as VideoFrame.ToBgra, mirrored on request
// (your own preview: GtkPicture cannot flip a paintable). And the camera
// grid's share of the chat column. Pure: tested on any OS.

using Neo.Core;

namespace Neo.Linux.App;

public static class CameraPixels
{
    /// <summary>Write frame into dst (Width*Height*4 bytes, rows of Width*4), mirrored left to right when asked.</summary>
    public static void ToBgra(VideoFrame frame, Span<byte> dst, bool mirror)
    {
        int w = frame.Width, h = frame.Height;
        if (dst.Length < w * h * 4) throw new ArgumentException("destination too small", nameof(dst));
        ReadOnlySpan<byte> y = frame.Y, u = frame.U, v = frame.V;
        for (var row = 0; row < h; row++)
        {
            var yr = y.Slice(row * frame.StrideY, w);
            var ur = u.Slice(row / 2 * frame.StrideUV);
            var vr = v.Slice(row / 2 * frame.StrideUV);
            var o = dst.Slice(row * w * 4, w * 4);
            for (var col = 0; col < w; col++)
            {
                var c = 298 * (yr[col] - 16);
                var d = ur[col / 2] - 128;
                var e = vr[col / 2] - 128;
                var i = (mirror ? w - 1 - col : col) * 4;
                o[i] = Clamp((c + 516 * d + 128) >> 8);
                o[i + 1] = Clamp((c - 100 * d - 208 * e + 128) >> 8);
                o[i + 2] = Clamp((c + 409 * e + 128) >> 8);
                o[i + 3] = 255;
            }
        }
    }

    private static byte Clamp(int x) => (byte)(x < 0 ? 0 : x > 255 ? 255 : x);

    /// <summary>The camera grid's height in a chat column of this height (as the Mac: 45%, 62% with a camera enlarged, at least 160).</summary>
    public static int GridHeight(int columnHeight, bool focused)
    {
        if (columnHeight <= 0) return 0;
        var want = (int)Math.Round(columnHeight * (focused ? 0.62 : 0.45));
        return Math.Min(Math.Max(160, want), Math.Max(0, columnHeight - 160));
    }
}
