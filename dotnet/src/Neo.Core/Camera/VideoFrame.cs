// A picture for drawing, and where the engine hands camera pictures to the
// shell. The live engine decodes received cameras (Neo.Video's VP9 decoder)
// and copies the local capture for the self preview; FakeEngine draws
// synthetic ones. The shells draw them (WinUI, GTK): that part is theirs.

using System.Buffers;

namespace Neo.Core;

/// <summary>
/// One I420 picture (8-bit 4:2:0: a full-size Y plane, then U and V at half
/// width and height, rounded up). Its planes come from a shared pool: the
/// receiver of a frame owns it and calls <see cref="Dispose"/> when done
/// drawing it (a frame never disposed only costs the pool a buffer).
/// </summary>
public sealed class VideoFrame : IDisposable
{
    private byte[]? _buffer;

    /// <summary>A frame of this size with pooled, uninitialised planes (tight strides).</summary>
    public VideoFrame(int width, int height)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(width);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(height);
        Width = width;
        Height = height;
        StrideY = width;
        StrideUV = (width + 1) / 2;
        ChromaHeight = (height + 1) / 2;
        Length = StrideY * height + 2 * StrideUV * ChromaHeight;
        _buffer = ArrayPool<byte>.Shared.Rent(Length);
    }

    public int Width { get; }
    public int Height { get; }
    public int StrideY { get; }

    /// <summary>The stride of U and V.</summary>
    public int StrideUV { get; }

    /// <summary>The rows of U and V.</summary>
    public int ChromaHeight { get; }

    /// <summary>Bytes in use: Y, then U, then V.</summary>
    public int Length { get; }

    /// <summary>Microseconds on the sender's media timeline (0 for a local or synthetic frame).</summary>
    public long TimestampUs { get; set; }

    /// <summary>Draw it mirrored (the local preview).</summary>
    public bool Mirrored { get; set; }

    /// <summary>The three planes, back to back.</summary>
    public Span<byte> Data => Buffer.AsSpan(0, Length);

    public Span<byte> Y => Buffer.AsSpan(0, StrideY * Height);
    public Span<byte> U => Buffer.AsSpan(StrideY * Height, StrideUV * ChromaHeight);
    public Span<byte> V => Buffer.AsSpan(StrideY * Height + StrideUV * ChromaHeight, StrideUV * ChromaHeight);

    private byte[] Buffer => _buffer ?? throw new ObjectDisposedException(nameof(VideoFrame));

    public bool IsDisposed => _buffer is null;

    /// <summary>Copy planes with any strides into this frame (sizes must match).</summary>
    public void CopyFrom(ReadOnlySpan<byte> y, int strideY, ReadOnlySpan<byte> u, int strideU, ReadOnlySpan<byte> v, int strideV)
    {
        CopyPlane(y, strideY, Y, StrideY, Width, Height);
        var cw = (Width + 1) / 2;
        CopyPlane(u, strideU, U, StrideUV, cw, ChromaHeight);
        CopyPlane(v, strideV, V, StrideUV, cw, ChromaHeight);
    }

    private static void CopyPlane(ReadOnlySpan<byte> src, int srcStride, Span<byte> dst, int dstStride, int width, int rows)
    {
        if (srcStride == dstStride && srcStride == width)
        {
            src[..(width * rows)].CopyTo(dst);
            return;
        }
        for (var r = 0; r < rows; r++) src.Slice(r * srcStride, width).CopyTo(dst.Slice(r * dstStride, width));
    }

    /// <summary>
    /// The picture as 32-bit BGRA (premultiplied, opaque), BT.601 limited
    /// range, for shells that draw bitmaps; dst holds Width*Height*4 bytes
    /// with rows of Width*4.
    /// </summary>
    public void ToBgra(Span<byte> dst)
    {
        if (dst.Length < Width * Height * 4) throw new ArgumentException("destination too small", nameof(dst));
        var y = Y;
        var u = U;
        var v = V;
        for (var row = 0; row < Height; row++)
        {
            var yr = row * StrideY;
            var cr = (row / 2) * StrideUV;
            var o = row * Width * 4;
            for (var col = 0; col < Width; col++)
            {
                var c = 298 * (y[yr + col] - 16);
                var d = u[cr + col / 2] - 128;
                var e = v[cr + col / 2] - 128;
                dst[o++] = Clamp((c + 516 * d + 128) >> 8);
                dst[o++] = Clamp((c - 100 * d - 208 * e + 128) >> 8);
                dst[o++] = Clamp((c + 409 * e + 128) >> 8);
                dst[o++] = 255;
            }
        }
    }

    private static byte Clamp(int x) => (byte)Math.Clamp(x, 0, 255);

    /// <summary>Returns the planes to the pool. Idempotent.</summary>
    public void Dispose()
    {
        var b = Interlocked.Exchange(ref _buffer, null);
        if (b is not null) ArrayPool<byte>.Shared.Return(b);
    }
}

/// <summary>
/// Where camera pictures go for drawing. Called from worker threads (one per
/// camera, never two at once for the same session): post to the UI thread.
/// The sink owns every frame it is given (Dispose it when drawn or skipped).
/// </summary>
public interface ICameraFrameSink
{
    /// <summary>A picture of session's camera to show now; session <see cref="CameraFrames.Self"/> is your own preview.</summary>
    void CameraFrame(uint session, VideoFrame frame);

    /// <summary>No picture of session's camera follows (it ended, or stopped being watched): clear its tile.</summary>
    void CameraEnded(uint session);
}

public static class CameraFrames
{
    /// <summary>The session the local preview is given under (no real session is 0).</summary>
    public const uint Self = 0;
}
