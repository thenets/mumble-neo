// StatusNotifierItem's IconPixmap is a(iiay): width, height, and ARGB32
// pixels in network byte order (A, R, G, B per pixel), not premultiplied.
// Neo.Core's RgbaImage is straight RGBA, so this only reorders. Pure.

using Neo.Core;

namespace Neo.Platform.Linux.Desktop;

public readonly record struct TrayPixmap(int Width, int Height, byte[] Argb)
{
    /// <summary>The icon from straight RGBA pixels.</summary>
    public static TrayPixmap FromRgba(RgbaImage image)
    {
        var n = image.Width * image.Height;
        if (image.Pixels.Length < n * 4) throw new ArgumentException("the image has fewer pixels than its size says", nameof(image));
        var argb = new byte[n * 4];
        var src = image.Pixels;
        for (var i = 0; i < n * 4; i += 4)
        {
            argb[i] = src[i + 3];
            argb[i + 1] = src[i];
            argb[i + 2] = src[i + 1];
            argb[i + 3] = src[i + 2];
        }
        return new TrayPixmap(image.Width, image.Height, argb);
    }
}
