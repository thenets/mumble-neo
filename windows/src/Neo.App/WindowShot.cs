// "shot <path>" in test mode: a PNG of the app's own window, through
// PrintWindow(PW_RENDERFULLCONTENT), which also captures DirectComposition
// (WinUI) content and works for a window that is covered, unlike a capture
// of the screen. The pixels are encoded by WIC (Neo.Platform's codec).

using System.Runtime.InteropServices;
using Neo.Core;

namespace Neo.App;

public static partial class WindowShot
{
    /// <summary>The window's pixels as straight RGBA, or null when PrintWindow fails. Call on the UI thread.</summary>
    public static RgbaImage? Capture(nint hwnd) => Grab(hwnd, (dc, screen, r, w, h) => PrintWindow(hwnd, dc, PwRenderFullContent));

    /// <summary>
    /// The screen where the window is (its rectangle, BitBlt from the screen):
    /// unlike PrintWindow it shows what is composed on top of the window, such
    /// as a menu flyout drawn in a popup window of its own, but the window must
    /// be in front.
    /// </summary>
    public static RgbaImage? CaptureScreen(nint hwnd) =>
        Grab(hwnd, (dc, screen, r, w, h) => BitBlt(dc, 0, 0, w, h, screen, r.Left, r.Top, SrcCopy | CaptureBlt));

    private delegate bool Painter(nint dc, nint screen, Rect r, int w, int h);

    private static RgbaImage? Grab(nint hwnd, Painter paint)
    {
        if (!GetWindowRect(hwnd, out var r)) return null;
        int w = r.Right - r.Left, h = r.Bottom - r.Top;
        if (w < 1 || h < 1) return null;
        var screen = GetDC(0);
        var dc = CreateCompatibleDC(screen);
        var bmp = CreateCompatibleBitmap(screen, w, h);
        var old = SelectObject(dc, bmp);
        try
        {
            if (!paint(dc, screen, r, w, h)) return null;
            var info = new BitmapInfoHeader
            {
                Size = (uint)Marshal.SizeOf<BitmapInfoHeader>(),
                Width = w,
                Height = -h, // top-down
                Planes = 1,
                BitCount = 32,
            };
            var bgra = new byte[w * h * 4];
            SelectObject(dc, old);
            if (GetDIBits(dc, bmp, 0, (uint)h, bgra, ref info, 0) != h) return null;
            for (var i = 0; i < bgra.Length; i += 4)
            {
                (bgra[i], bgra[i + 2]) = (bgra[i + 2], bgra[i]);
                bgra[i + 3] = 255;
            }
            return new RgbaImage(w, h, bgra);
        }
        finally
        {
            SelectObject(dc, old);
            DeleteObject(bmp);
            DeleteDC(dc);
            ReleaseDC(0, screen);
        }
    }

    /// <summary>Encode as PNG into path; the PNG's size, or an error message.</summary>
    public static (bool Ok, string Detail) Save(RgbaImage image, string path)
    {
        var png = new Neo.Platform.Imaging.WicImageCodec().Encode(image, "image/png", null);
        if (png is null) return (false, "PNG encoding failed");
        if (Path.GetDirectoryName(Path.GetFullPath(path)) is { } dir) Directory.CreateDirectory(dir);
        File.WriteAllBytes(path, png);
        return (true, png.Length.ToString());
    }

    private const uint PwRenderFullContent = 2;
    private const uint SrcCopy = 0x00CC0020;
    private const uint CaptureBlt = 0x40000000;

    [DllImport("gdi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool BitBlt(nint dest, int x, int y, int w, int h, nint src, int sx, int sy, uint rop);

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BitmapInfoHeader
    {
        public uint Size;
        public int Width;
        public int Height;
        public ushort Planes;
        public ushort BitCount;
        public uint Compression;
        public uint SizeImage;
        public int XPelsPerMeter;
        public int YPelsPerMeter;
        public uint ClrUsed;
        public uint ClrImportant;
        // BITMAPINFO's bmiColors: unused for 32-bit BI_RGB, room for GetDIBits to write.
        public uint Colors0, Colors1, Colors2;
    }

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowRect(nint hwnd, out Rect rect);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PrintWindow(nint hwnd, nint hdc, uint flags);

    [DllImport("user32.dll")]
    private static extern nint GetDC(nint hwnd);

    [DllImport("user32.dll")]
    private static extern int ReleaseDC(nint hwnd, nint hdc);

    [DllImport("gdi32.dll")]
    private static extern nint CreateCompatibleDC(nint hdc);

    [DllImport("gdi32.dll")]
    private static extern nint CreateCompatibleBitmap(nint hdc, int w, int h);

    [DllImport("gdi32.dll")]
    private static extern nint SelectObject(nint hdc, nint obj);

    [DllImport("gdi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeleteObject(nint obj);

    [DllImport("gdi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeleteDC(nint hdc);

    [DllImport("gdi32.dll")]
    private static extern int GetDIBits(nint hdc, nint bmp, uint start, uint lines, [Out] byte[] bits, ref BitmapInfoHeader info, uint usage);
}
