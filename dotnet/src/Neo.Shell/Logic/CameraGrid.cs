// The camera grid and the camera badge as data (web/src/components/
// Camera.tsx): which tiles the grid shows (your own preview first, mirrored,
// then your channel's cameras by name), which one is enlarged, where each
// tile goes in the space the shell gives the grid, and what the camera mark
// beside a name says and does. The shells draw it (WinUI, GTK) and report
// each tile back (AppModel.ReportCameraTile) so the wanted set follows what
// is on screen. Pure: tested on any OS.

using Neo.Core;

namespace Neo.Shell;

/// <summary>One tile: your preview (Self, under CameraFrames.Self in the sink) or someone's camera.</summary>
public sealed record CameraGridTile(uint Session, string Name, bool Self, bool Live, CameraInfo? Camera)
{
    /// <summary>The session its pictures come under in ICameraFrameSink.</summary>
    public uint FrameSession => Self ? CameraFrames.Self : Session;
}

/// <summary>A tile's place in the grid, in the grid's own coordinates.</summary>
public readonly record struct CameraTileRect(double X, double Y, double Width, double Height);

public enum CameraBadgeAction { None, Show, Hide, Enlarge, Unfocus }

/// <summary>The camera mark beside a name: static (Action None, Tooltip says why) or a button.</summary>
public sealed record CameraBadge(CameraBadgeAction Action, string Label, string Tooltip, bool Pressed);

public static class CameraGrid
{
    /// <summary>The tiles' shape (16:9, as on the web).</summary>
    public const double Aspect = 16.0 / 9.0;

    /// <summary>The space between tiles, device-independent pixels.</summary>
    public const double Gap = 8;

    /// <summary>The share of the height an enlarged tile takes, the rest is the row of the others under it.</summary>
    public const double FocusShare = 0.78;

    /// <summary>The grid's tiles: your preview first (while your camera is starting or on), then the cameras the grid shows.</summary>
    public static List<CameraGridTile> Tiles(AppModel model)
    {
        var output = new List<CameraGridTile>();
        if (model.SelfUser is not { } me) return output;
        var own = model.OwnCamera;
        if (own is not OwnCamera.Idle) output.Add(new CameraGridTile(me.Session, me.Name, true, own is OwnCamera.Live, me.Camera));
        if (model.CameraSupport.Decode)
        {
            foreach (var u in model.GridCameras) output.Add(new CameraGridTile(u.Session, u.Name, false, true, u.Camera));
        }
        return output;
    }

    /// <summary>The enlarged tile's index, or null (a focus on a tile that is not shown counts as none).</summary>
    public static int? FocusIndex(IReadOnlyList<CameraGridTile> tiles, uint? focus)
    {
        if (focus is not { } f) return null;
        for (var i = 0; i < tiles.Count; i++)
        {
            if (tiles[i].Session == f) return i;
        }
        return null;
    }

    /// <summary>
    /// Where each of count tiles goes in a width x height area: the column
    /// count that makes the tiles biggest, centred; with focus, that tile
    /// across the top (FocusShare of the height) and the others in one row
    /// under it.
    /// </summary>
    public static List<CameraTileRect> Layout(int count, double width, double height, int? focus = null, double gap = Gap, double aspect = Aspect)
    {
        var output = new List<CameraTileRect>(Math.Max(0, count));
        if (count <= 0 || width <= 0 || height <= 0) return output;
        if (focus is { } f && f >= 0 && f < count && count > 1)
        {
            var bigH = (height - gap) * FocusShare;
            var big = Fit(width, bigH, aspect);
            var rowH = height - bigH - gap;
            var others = count - 1;
            var small = Grid(others, width, rowH, gap, aspect, rowsMax: 1);
            var bigRect = new CameraTileRect((width - big.W) / 2, (bigH - big.H) / 2, big.W, big.H);
            var j = 0;
            for (var i = 0; i < count; i++)
            {
                if (i == f)
                {
                    output.Add(bigRect);
                    continue;
                }
                var r = small[j++];
                output.Add(r with { Y = r.Y + bigH + gap });
            }
            return output;
        }
        return Grid(count, width, height, gap, aspect);
    }

    private static List<CameraTileRect> Grid(int count, double width, double height, double gap, double aspect, int rowsMax = int.MaxValue)
    {
        var output = new List<CameraTileRect>(count);
        if (count <= 0 || width <= 0 || height <= 0) return output;
        double bestW = -1, bestH = 0;
        var bestCols = count;
        for (var cols = 1; cols <= count; cols++)
        {
            var rows = (count + cols - 1) / cols;
            if (rows > rowsMax) continue;
            var cellW = (width - (cols - 1) * gap) / cols;
            var cellH = (height - (rows - 1) * gap) / rows;
            if (cellW <= 0 || cellH <= 0) continue;
            var (w, h) = Fit(cellW, cellH, aspect);
            if (w > bestW + 1e-9)
            {
                bestW = w;
                bestH = h;
                bestCols = cols;
            }
        }
        if (bestW <= 0) return Enumerable.Repeat(new CameraTileRect(0, 0, 0, 0), count).ToList();
        var nRows = (count + bestCols - 1) / bestCols;
        var gridH = nRows * bestH + (nRows - 1) * gap;
        var top = (height - gridH) / 2;
        for (var i = 0; i < count; i++)
        {
            var row = i / bestCols;
            // The last row may be short: centre it.
            var inRow = row == nRows - 1 ? count - row * bestCols : bestCols;
            var rowW = inRow * bestW + (inRow - 1) * gap;
            var left = (width - rowW) / 2;
            var col = i - row * bestCols;
            output.Add(new CameraTileRect(left + col * (bestW + gap), top + row * (bestH + gap), bestW, bestH));
        }
        return output;
    }

    private static (double W, double H) Fit(double w, double h, double aspect) =>
        w / h > aspect ? (h * aspect, h) : (w, w / aspect);

    /// <summary>The picture's place inside a tile: the whole picture, letterboxed (contain).</summary>
    public static CameraTileRect Contain(CameraTileRect tile, int pictureWidth, int pictureHeight)
    {
        if (pictureWidth <= 0 || pictureHeight <= 0 || tile.Width <= 0 || tile.Height <= 0) return tile;
        var (w, h) = Fit(tile.Width, tile.Height, (double)pictureWidth / pictureHeight);
        return new CameraTileRect(tile.X + (tile.Width - w) / 2, tile.Y + (tile.Height - h) / 2, w, h);
    }

    /// <summary>The camera mark beside a user's name (null: no camera).</summary>
    public static CameraBadge? Badge(AppModel model, User user)
    {
        if (user.Camera is not { } cam) return null;
        var what = $"Camera on ({Math.Min(cam.Width, cam.Height)}p, {cam.Framerate} fps)";
        var own = user.Session == model.State.Session;
        var sameChannel = model.SelfUser is { } me && me.Channel == user.Channel;
        var why = own ? "Your camera is on"
            : !sameChannel ? $"{what}. Join their channel to see it"
            : !model.CameraSupport.Decode ? $"{what}. This computer cannot show camera video"
            : null;
        if (why is not null) return new CameraBadge(CameraBadgeAction.None, own ? "Your camera is on" : $"{user.Name}’s camera is on", why, false);
        var autoShow = model.Settings.Settings.CameraAutoShow;
        var focused = model.CameraFocus == user.Session;
        var shown = model.CameraShown.Contains(user.Session);
        var (action, label) = autoShow
            ? focused ? (CameraBadgeAction.Unfocus, "Back to the camera grid") : (CameraBadgeAction.Enlarge, $"Enlarge {user.Name}’s camera")
            : shown ? (CameraBadgeAction.Hide, $"Hide {user.Name}’s camera") : (CameraBadgeAction.Show, $"Show {user.Name}’s camera");
        return new CameraBadge(action, label, $"{what}: {char.ToLowerInvariant(label[0])}{label[1..]}", autoShow ? focused : shown);
    }

    /// <summary>Do what a badge (or a click on a tile) says.</summary>
    public static void Act(AppModel model, uint session, CameraBadgeAction action)
    {
        switch (action)
        {
            case CameraBadgeAction.Show:
                model.SetCameraShown(session, true);
                break;
            case CameraBadgeAction.Hide:
                model.SetCameraShown(session, false);
                break;
            case CameraBadgeAction.Enlarge:
                model.FocusCamera(session);
                break;
            case CameraBadgeAction.Unfocus:
                model.FocusCamera(null);
                break;
        }
    }
}
