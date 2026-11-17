// Neo.Core's RgbaImage (R G B A bytes, straight alpha) as the pixels of a
// Cairo ARGB32 image surface (a native-endian 32-bit word per pixel,
// premultiplied alpha: B G R A bytes on a little-endian machine), so the
// avatar editor can draw the working picture with Cairo. Pure: tested on any OS.

namespace Neo.Linux.App;

public static class CairoPixels
{
    /// <summary>Write rgba (width × height, tightly packed) into dest, rows stride bytes apart.</summary>
    public static void FromRgba(ReadOnlySpan<byte> rgba, int width, int height, Span<byte> dest, int stride)
    {
        if (rgba.Length < width * height * 4) throw new ArgumentException("pixel buffer size", nameof(rgba));
        if (stride < width * 4 || dest.Length < stride * (height - 1) + width * 4) throw new ArgumentException("surface size", nameof(dest));
        for (var y = 0; y < height; y++)
        {
            var src = rgba.Slice(y * width * 4, width * 4);
            var row = dest.Slice(y * stride, width * 4);
            for (var x = 0; x < width; x++)
            {
                int r = src[x * 4], g = src[x * 4 + 1], b = src[x * 4 + 2], a = src[x * 4 + 3];
                if (a < 255)
                {
                    r = (r * a + 127) / 255;
                    g = (g * a + 127) / 255;
                    b = (b * a + 127) / 255;
                }
                var word = (uint)(a << 24 | r << 16 | g << 8 | b);
                if (BitConverter.IsLittleEndian)
                {
                    row[x * 4] = (byte)word;
                    row[x * 4 + 1] = (byte)(word >> 8);
                    row[x * 4 + 2] = (byte)(word >> 16);
                    row[x * 4 + 3] = (byte)(word >> 24);
                }
                else
                {
                    row[x * 4] = (byte)(word >> 24);
                    row[x * 4 + 1] = (byte)(word >> 16);
                    row[x * 4 + 2] = (byte)(word >> 8);
                    row[x * 4 + 3] = (byte)word;
                }
            }
        }
    }
}
