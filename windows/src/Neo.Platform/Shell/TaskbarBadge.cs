// The unread count on the taskbar button: ITaskbarList3.SetOverlayIcon with
// a small icon drawn here (a red disc with the count in white, "9+" above
// nine), the Windows counterpart of the Mac's dock badge. Use it from the
// window's UI thread (an STA), after the taskbar button exists.
//
// BadgeIcon draws the pixels (pure, for the tests); TaskbarBadge turns them
// into an HICON and hands it to the taskbar, which keeps its own copy.

using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using Neo.Platform.Interop;

namespace Neo.Platform.Shell;

public static class BadgeIcon
{
    // 3x5 glyphs, one row per entry, bit 2 = the left column.
    private static readonly byte[][] Glyphs =
    [
        [7, 5, 5, 5, 7], [2, 6, 2, 2, 7], [7, 1, 7, 4, 7], [7, 1, 7, 1, 7], [5, 5, 7, 1, 1],
        [7, 4, 7, 1, 7], [7, 4, 7, 5, 7], [7, 1, 2, 2, 2], [7, 5, 7, 5, 7], [7, 5, 7, 1, 7],
    ];
    private static readonly byte[] Plus = [0, 2, 7, 2, 0];

    /// <summary>The text a count shows: "1" to "9", "9+" above.</summary>
    public static string Label(int count) => count > 9 ? "9+" : Math.Max(0, count).ToString(System.Globalization.CultureInfo.InvariantCulture);

    /// <summary>
    /// size x size pixels, premultiplied BGRA as little-endian uint
    /// (0xAARRGGBB), rows top to bottom: a red disc with the label in white.
    /// </summary>
    public static uint[] Render(int count, int size = 16)
    {
        var px = new uint[size * size];
        var r = size / 2.0;
        for (var y = 0; y < size; y++)
        {
            for (var x = 0; x < size; x++)
            {
                var d = Math.Sqrt((x + 0.5 - r) * (x + 0.5 - r) + (y + 0.5 - r) * (y + 0.5 - r));
                var a = Math.Clamp(r - d, 0, 1);
                if (a <= 0) continue;
                px[y * size + x] = Premultiplied(0xC4, 0x2B, 0x1C, a);
            }
        }
        var label = Label(count);
        var scale = Math.Max(1, size / 8);
        var glyphs = label.Select(c => c == '+' ? Plus : Glyphs[c - '0']).ToArray();
        var width = glyphs.Length * 3 * scale + (glyphs.Length - 1) * scale;
        var height = 5 * scale;
        var x0 = (size - width) / 2;
        var y0 = (size - height) / 2;
        for (var g = 0; g < glyphs.Length; g++)
        {
            var gx = x0 + g * 4 * scale;
            for (var row = 0; row < 5; row++)
            {
                for (var col = 0; col < 3; col++)
                {
                    if ((glyphs[g][row] & (4 >> col)) == 0) continue;
                    for (var sy = 0; sy < scale; sy++)
                    {
                        for (var sx = 0; sx < scale; sx++)
                        {
                            int x = gx + col * scale + sx, y = y0 + row * scale + sy;
                            if (x >= 0 && x < size && y >= 0 && y < size) px[y * size + x] = 0xFFFFFFFF;
                        }
                    }
                }
            }
        }
        return px;
    }

    private static uint Premultiplied(byte r, byte g, byte b, double a)
    {
        var aa = (uint)Math.Round(a * 255);
        uint P(byte c) => (uint)Math.Round(c * a);
        return (aa << 24) | (P(r) << 16) | (P(g) << 8) | P(b);
    }
}

[SupportedOSPlatform("windows")]
public sealed partial class TaskbarBadge : global::Neo.Shell.IBadge
{
    private readonly nint _hwnd;
    private ITaskbarList3? _taskbar;

    /// <summary>For a top-level window; create it on that window's (STA) thread.</summary>
    public TaskbarBadge(nint hwnd)
    {
        _hwnd = hwnd;
        ComUtil.EnsureInitialized();
        var hr = Win32.CoCreateInstance(Clsid.TaskbarList, 0, Win32.CLSCTX_INPROC_SERVER, typeof(ITaskbarList3).GUID, out var p);
        Marshal.ThrowExceptionForHR(hr);
        _taskbar = ComUtil.Wrap<ITaskbarList3>(p);
        Marshal.ThrowExceptionForHR(_taskbar.HrInit());
    }

    public int Count { get; private set; }

    /// <summary>
    /// Let Explorer's "TaskbarButtonCreated" through to a window of an elevated
    /// process (UIPI drops messages from a lower integrity level); returns the
    /// message's id, which the window waits for before the first SetCount.
    /// </summary>
    public static uint AllowTaskbarMessages(nint hwnd)
    {
        var msg = RegisterWindowMessageW("TaskbarButtonCreated");
        ChangeWindowMessageFilterEx(hwnd, msg, 1 /* MSGFLT_ALLOW */, 0);
        return msg;
    }

    [LibraryImport("user32.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial uint RegisterWindowMessageW(string name);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool ChangeWindowMessageFilterEx(nint hwnd, uint msg, uint action, nint filter);

    /// <summary>Show the count (0 removes the badge); returns the HRESULT of SetOverlayIcon.</summary>
    public int SetCount(int count)
    {
        if (_taskbar is null) throw new ObjectDisposedException(nameof(TaskbarBadge));
        Count = Math.Max(0, count);
        if (Count == 0) return _taskbar.SetOverlayIcon(_hwnd, 0, null);
        var dpi = GetDpiForWindow(_hwnd);
        var size = GetSystemMetricsForDpi(49 /* SM_CXSMICON */, dpi == 0 ? 96 : dpi);
        if (size <= 0) size = 16;
        var icon = CreateIcon(BadgeIcon.Render(Count, size), size);
        try
        {
            return _taskbar.SetOverlayIcon(_hwnd, icon, Count == 1 ? "1 unread message" : $"{BadgeIcon.Label(Count)} unread messages");
        }
        finally
        {
            DestroyIcon(icon);
        }
    }

    public void Dispose()
    {
        ComUtil.Release(_taskbar);
        _taskbar = null;
    }

    /// <summary>An HICON from premultiplied BGRA pixels (32-bit DIB with alpha; the mask is unused).</summary>
    public static unsafe nint CreateIcon(uint[] pixels, int size)
    {
        var bi = new BitmapInfoHeader
        {
            Size = (uint)sizeof(BitmapInfoHeader),
            Width = size,
            Height = -size, // top-down
            Planes = 1,
            BitCount = 32,
        };
        var color = CreateDIBSection(0, &bi, 0, out var bits, 0, 0);
        if (color == 0) throw new System.ComponentModel.Win32Exception(Marshal.GetLastPInvokeError(), "CreateDIBSection");
        var mask = CreateBitmap(size, size, 1, 1, 0);
        try
        {
            fixed (uint* src = pixels) Buffer.MemoryCopy(src, (void*)bits, (long)size * size * 4, (long)size * size * 4);
            var info = new IconInfo { Icon = 1, Mask = mask, Color = color };
            var icon = CreateIconIndirect(&info);
            if (icon == 0) throw new System.ComponentModel.Win32Exception(Marshal.GetLastPInvokeError(), "CreateIconIndirect");
            return icon;
        }
        finally
        {
            DeleteObject(color);
            DeleteObject(mask);
        }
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
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IconInfo
    {
        public int Icon;
        public uint XHotspot;
        public uint YHotspot;
        public nint Mask;
        public nint Color;
    }

    [LibraryImport("gdi32.dll", SetLastError = true)]
    private static unsafe partial nint CreateDIBSection(nint hdc, BitmapInfoHeader* bmi, uint usage, out nint bits, nint section, uint offset);

    [LibraryImport("gdi32.dll")]
    private static partial nint CreateBitmap(int width, int height, uint planes, uint bitCount, nint bits);

    [LibraryImport("gdi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool DeleteObject(nint obj);

    [LibraryImport("user32.dll", SetLastError = true)]
    private static unsafe partial nint CreateIconIndirect(IconInfo* info);

    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static partial bool DestroyIcon(nint icon);

    [LibraryImport("user32.dll")]
    private static partial uint GetDpiForWindow(nint hwnd);

    [LibraryImport("user32.dll")]
    private static partial int GetSystemMetricsForDpi(int index, uint dpi);
}
