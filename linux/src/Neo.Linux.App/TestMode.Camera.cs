// Test mode's camera words the GTK window adds (TestModeCore.Camera.cs has
// the model's: camera on|off|frames|stats, cameras, ...):
//
//   camera-tiles          the grid as drawn: neotest camera-tile session=<n> self=0|1 x= y= width= height=
//                         picture=<WxH|-> mirrored=0|1 focused=0|1 (each), then neotest camera-tiles count=<n>
//                         grid=<WxH> visible=0|1
//   camera-shot <path>    a PNG of the camera grid alone: neotest shot path= width= height= bytes=
//   camera-menu           open the voice dock's camera menu (then shot draws it)

using System.Globalization;

namespace Neo.Linux.App;

public sealed partial class TestMode
{
    partial void RegisterCamera()
    {
        Command("camera-tiles", _ => SayCameraTiles());
        Command("camera-shot", path => CameraShot(path, 0));
        Command("camera-menu", _ =>
        {
            if (VoiceDock.Current is not { } dock)
            {
                Error("camera-menu: no voice dock");
                return;
            }
            dock.OpenCameraMenu();
            Say("camera-menu", ("open", "1"));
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
        Say("camera-tiles", ("count", n.ToString(inv)), ("grid", $"{w}x{h}"), ("visible", grid.Root.GetMapped() ? "1" : "0"));
    }

    private void CameraShot(string path, int attempt)
    {
        if (path.Length == 0)
        {
            Error("usage: camera-shot <path>");
            return;
        }
        if (CameraGridView.Current is not { } grid)
        {
            Error("camera-shot: no camera grid");
            return;
        }
        var (w, h, bytes, error) = WindowShot.SaveWidget(grid.Root, path);
        if (error == WindowShot.NothingDrawn && attempt < 20)
        {
            grid.Root.QueueDraw();
            AppServices.After(100, () => CameraShot(path, attempt + 1));
            return;
        }
        if (error is not null)
        {
            Error($"camera-shot: {error}");
            return;
        }
        var inv = CultureInfo.InvariantCulture;
        Say("shot", ("path", path), ("width", w.ToString(inv)), ("height", h.ToString(inv)), ("bytes", bytes.ToString(inv)));
    }
}
