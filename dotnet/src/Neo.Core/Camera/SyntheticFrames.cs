// Synthetic camera pictures: a colour per seed, a diagonal gradient that
// moves with the tick and a bar that sweeps across, so motion (and a frozen
// picture) is easy to see. FakeEngine draws its cameras with it; Neo.Video's
// SyntheticCameraSource feeds it to the real encoder (test mode, the
// real-server tests) when there is no camera device.

namespace Neo.Core;

public static class SyntheticFrames
{
    /// <summary>A new frame of this size drawn for (seed, tick).</summary>
    public static VideoFrame Make(int width, int height, int seed, long tick)
    {
        var f = new VideoFrame(width, height);
        Draw(f, seed, tick);
        return f;
    }

    /// <summary>Draw (seed, tick) into an I420 frame.</summary>
    public static void Draw(VideoFrame f, int seed, long tick)
    {
        var y = f.Y;
        var w = f.Width;
        var h = f.Height;
        var shift = (int)(tick * 3 % 256);
        var bar = (int)(tick * 4 % Math.Max(1, w));
        var barWidth = Math.Max(2, w / 24);
        for (var row = 0; row < h; row++)
        {
            var line = y.Slice(row * f.StrideY, w);
            var rowPart = row * 128 / h;
            for (var col = 0; col < w; col++)
            {
                var v = 40 + (((col * 128 / w) + rowPart + shift) & 0x7f);
                if (col >= bar && col < bar + barWidth) v = 235;
                line[col] = (byte)v;
            }
        }
        // A flat colour per seed in the chroma planes.
        var hue = (uint)(seed * 2654435761u);
        var u = (byte)(64 + (hue >> 8) % 128);
        var vv = (byte)(64 + (hue >> 16) % 128);
        f.U.Fill(u);
        f.V.Fill(vv);
    }
}
