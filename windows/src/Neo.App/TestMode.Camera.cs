// Test mode's camera words the WinUI window adds (TestModeCore.Camera.cs has
// the model's: camera on|off|frames|stats, cameras, ...), as the Linux app's:
//
//   camera-tiles          the grid as drawn: neotest camera-tile session=<n> self=0|1 x= y= width= height=
//                         picture=<WxH|-> mirrored=0|1 focused=0|1 (each), then neotest camera-tiles count=<n>
//                         grid=<WxH> visible=0|1
//   camera-shot <path>    a PNG of the camera grid alone (RenderTargetBitmap): neotest shot path= width= height= bytes=
//   camera-menu           open the voice dock's camera menu (then shot-screen draws it)

using System.Globalization;
using System.Runtime.InteropServices.WindowsRuntime;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Media.Imaging;
using Neo.Core;

namespace Neo.App;

public sealed partial class TestMode
{
    partial void RegisterCamera()
    {
        Command("camera-tiles", _ => SayCameraTiles());
        Command("camera-shot", CameraShot);
        Command("camera-menu", _ =>
        {
            if (VoiceDock.Current is not { } dock)
            {
                Error("camera-menu: no voice dock");
                return;
            }
            // A flyout of a window that is not in front light-dismisses: bring it forward first.
            SetForegroundWindow(_hwnd);
            dock.OpenCameraMenu();
            AppServices.After(300, () => Say("camera-menu", ("open", dock.MenuOpen ? "1" : "0")));
        });
    }

    private void SayCameraTiles()
    {
        var inv = CultureInfo.InvariantCulture;
        if (CameraGridView.Current is not { } grid)
        {
            Say("camera-tiles", ("count", "0"), ("grid", "0x0"), ("visible", "0"));
            return;
        }
        var n = 0;
        foreach (var (tile, r, pw, ph, mirrored, focused) in grid.Drawn())
        {
            n++;
            Say("camera-tile", ("session", tile.Session.ToString(inv)), ("self", tile.Self ? "1" : "0"),
                ("x", Math.Round(r.X).ToString(inv)), ("y", Math.Round(r.Y).ToString(inv)),
                ("width", Math.Round(r.Width).ToString(inv)), ("height", Math.Round(r.Height).ToString(inv)),
                ("picture", pw > 0 ? $"{pw}x{ph}" : "-"), ("mirrored", mirrored ? "1" : "0"), ("focused", focused ? "1" : "0"));
        }
        var (w, h) = grid.Size;
        var visible = grid.Root.Visibility == Visibility.Visible && w > 0 && h > 0;
        Say("camera-tiles", ("count", n.ToString(inv)), ("grid", $"{Math.Round(w).ToString(inv)}x{Math.Round(h).ToString(inv)}"),
            ("visible", visible ? "1" : "0"));
    }

    /// <summary>camera-shot &lt;path&gt;: the grid as XAML renders it (RenderTargetBitmap), straight RGBA through WIC; answered like shot.</summary>
    private async void CameraShot(string path)
    {
        if (path.Length == 0)
        {
            Error("usage: camera-shot <path>");
            return;
        }
        if (CameraGridView.Current is not { } grid || grid.Root.Visibility != Visibility.Visible || grid.Root.ActualWidth < 1)
        {
            Error("camera-shot: no camera grid on screen");
            return;
        }
        try
        {
            var rtb = new RenderTargetBitmap();
            await rtb.RenderAsync(grid.Root);
            var pixels = (await rtb.GetPixelsAsync()).ToArray();
            int w = rtb.PixelWidth, h = rtb.PixelHeight;
            if (w < 1 || h < 1 || pixels.Length < w * h * 4)
            {
                Error("camera-shot: nothing drawn");
                return;
            }
            var image = new RgbaImage(w, h, PremultipliedBgraToRgba(pixels, w * h));
            var line = await Task.Run(() =>
            {
                var (ok, detail) = WindowShot.Save(image, path);
                return ok ? NeoTest.Line("shot", ("path", path), ("width", w.ToString(CultureInfo.InvariantCulture)),
                        ("height", h.ToString(CultureInfo.InvariantCulture)), ("bytes", detail))
                    : NeoTest.Line("error", ("what", $"camera-shot: {detail}"));
            });
            _io.Say(line);
        }
        catch (Exception e)
        {
            Error($"camera-shot: {e.Message}");
        }
    }

    /// <summary>RenderTargetBitmap's premultiplied BGRA as straight RGBA (in place; the grid's gaps are transparent).</summary>
    private static byte[] PremultipliedBgraToRgba(byte[] px, int count)
    {
        for (var i = 0; i < count * 4; i += 4)
        {
            var a = px[i + 3];
            byte b = px[i], g = px[i + 1], r = px[i + 2];
            if (a is > 0 and < 255)
            {
                r = (byte)Math.Min(255, r * 255 / a);
                g = (byte)Math.Min(255, g * 255 / a);
                b = (byte)Math.Min(255, b * 255 / a);
            }
            px[i] = r;
            px[i + 1] = g;
            px[i + 2] = b;
        }
        return px;
    }
}
