// Picture plumbing for the send side: a raw capture (I420 or NV12, any
// strides) into an I420 VideoFrame, and an I420 frame scaled to a layer's
// size (libneo orders the top size and half of it; the capture is usually
// larger than either). Plain C#, fast enough for 720p at 30 fps on one core.

using Neo.Core;

namespace Neo.Video;

public static class Pixels
{
    /// <summary>Copy (I420) or deinterleave (NV12) a raw frame into dst (same size).</summary>
    public static void ToI420(in RawCameraFrame src, VideoFrame dst)
    {
        if (src.Width != dst.Width || src.Height != dst.Height) throw new ArgumentException("size mismatch", nameof(dst));
        if (src.Format == RawPixelFormat.I420)
        {
            dst.CopyFrom(src.Y, src.StrideY, src.U, src.StrideU, src.V, src.StrideV);
            return;
        }
        // NV12: Y as is, UV interleaved.
        var w = src.Width;
        var y = dst.Y;
        for (var r = 0; r < src.Height; r++) src.Y.Slice(r * src.StrideY, w).CopyTo(y.Slice(r * dst.StrideY, w));
        var cw = (w + 1) / 2;
        var u = dst.U;
        var v = dst.V;
        for (var r = 0; r < dst.ChromaHeight; r++)
        {
            var uv = src.U.Slice(r * src.StrideU, cw * 2);
            var ur = u.Slice(r * dst.StrideUV, cw);
            var vr = v.Slice(r * dst.StrideUV, cw);
            for (var c = 0; c < cw; c++)
            {
                ur[c] = uv[2 * c];
                vr[c] = uv[2 * c + 1];
            }
        }
    }

    /// <summary>Scale src into dst (any sizes): an area average when shrinking, bilinear when growing.</summary>
    public static void Scale(VideoFrame src, VideoFrame dst)
    {
        if (src.Width == dst.Width && src.Height == dst.Height)
        {
            src.Data.CopyTo(dst.Data);
            return;
        }
        ScalePlane(src.Y, src.StrideY, src.Width, src.Height, dst.Y, dst.StrideY, dst.Width, dst.Height);
        int scw = (src.Width + 1) / 2, dcw = (dst.Width + 1) / 2;
        ScalePlane(src.U, src.StrideUV, scw, src.ChromaHeight, dst.U, dst.StrideUV, dcw, dst.ChromaHeight);
        ScalePlane(src.V, src.StrideUV, scw, src.ChromaHeight, dst.V, dst.StrideUV, dcw, dst.ChromaHeight);
    }

    private static void ScalePlane(ReadOnlySpan<byte> src, int srcStride, int sw, int sh, Span<byte> dst, int dstStride, int dw, int dh)
    {
        if (dw * 2 == sw && dh * 2 == sh)
        {
            // The common simulcast case: exactly half, a 2x2 average.
            for (var r = 0; r < dh; r++)
            {
                var a = src.Slice(2 * r * srcStride, sw);
                var b = src.Slice((2 * r + 1) * srcStride, sw);
                var o = dst.Slice(r * dstStride, dw);
                for (var c = 0; c < dw; c++) o[c] = (byte)((a[2 * c] + a[2 * c + 1] + b[2 * c] + b[2 * c + 1] + 2) >> 2);
            }
            return;
        }
        if (dw <= sw && dh <= sh)
        {
            // Area average: each output pixel averages the source box it covers.
            for (var r = 0; r < dh; r++)
            {
                var y0 = (int)((long)r * sh / dh);
                var y1 = Math.Max(y0 + 1, (int)((long)(r + 1) * sh / dh));
                var o = dst.Slice(r * dstStride, dw);
                for (var c = 0; c < dw; c++)
                {
                    var x0 = (int)((long)c * sw / dw);
                    var x1 = Math.Max(x0 + 1, (int)((long)(c + 1) * sw / dw));
                    var sum = 0;
                    for (var yy = y0; yy < y1; yy++)
                    {
                        var line = src.Slice(yy * srcStride + x0, x1 - x0);
                        foreach (var p in line) sum += p;
                    }
                    var n = (y1 - y0) * (x1 - x0);
                    o[c] = (byte)((sum + n / 2) / n);
                }
            }
            return;
        }
        // Bilinear (growing, or a mix), 16.16 fixed point.
        for (var r = 0; r < dh; r++)
        {
            var fy = dh == 1 ? 0 : (long)r * ((sh - 1) << 16) / Math.Max(1, dh - 1);
            var y0 = (int)(fy >> 16);
            var y1 = Math.Min(sh - 1, y0 + 1);
            var wy = (int)(fy & 0xffff);
            var o = dst.Slice(r * dstStride, dw);
            for (var c = 0; c < dw; c++)
            {
                var fx = dw == 1 ? 0 : (long)c * ((sw - 1) << 16) / Math.Max(1, dw - 1);
                var x0 = (int)(fx >> 16);
                var x1 = Math.Min(sw - 1, x0 + 1);
                var wx = (int)(fx & 0xffff);
                var top = src[y0 * srcStride + x0] * (65536 - wx) + src[y0 * srcStride + x1] * wx;
                var bottom = src[y1 * srcStride + x0] * (65536 - wx) + src[y1 * srcStride + x1] * wx;
                var v = ((long)top * (65536 - wy) + (long)bottom * wy + (1L << 31)) >> 32;
                o[c] = (byte)v;
            }
        }
    }
}
