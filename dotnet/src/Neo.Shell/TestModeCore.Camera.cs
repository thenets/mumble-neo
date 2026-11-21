// Test mode's camera words, the AppModel part (there is no camera on the
// Mac yet, so the vocabulary is new; docs/windows.md and docs/linux.md list
// it). In test mode the camera is Neo.Video's synthetic test pattern
// (NEO_TEST_CAMERA, EngineFactory.Cameras), so a suite can turn a camera on
// in one client and count decoded pictures in another.
//
//   neotest camera phase=idle|starting|live share=<id|-> width=<n> height=<n> fps=<n> quality=<q> error=<why|->
//                                     your camera changed (and the answer to "camera state")
//   neotest camera-refused session=<n> message=<…>   the server refused to send a camera
//
//   camera on|off                     turn your camera on (Settings' device and quality) / off
//   camera state                      neotest camera …
//   camera quality auto|high|mid|low|verylow   "Camera quality" (a live camera follows it)
//   camera view auto|high|mid|low|verylow      "Incoming video quality"
//   camera device <id>|default        the camera to open
//   camera devices                    neotest camera-device id= name= (each), then neotest camera-devices count=<n>
//   camera autoshow on|off            "Show cameras automatically"
//   camera show|hide <name>           with autoshow off: show / hide someone's camera
//   camera focus <name>|off           enlarge a camera / back to the grid
//   camera tile <name> <w> <h> [scale] [hidden]   report a tile's size (as a drawn tile would)
//   cameras                           neotest cameras grid=<sessions|-> wanted=<sessions|-> focus=<n|-> blocker=<why|->
//                                     (the wanted set is flushed first, not debounced)
//   camera frames                     neotest camera-frames session=<n> frames=<n> width=<n> height=<n> luma=<0..255>
//                                     mirrored=0|1 (each camera
//                                     that had a picture; session 0 is your preview), then neotest camera-frames total=<n>
//   camera stats                      neotest camera-stats send_fps= send_kbps= step= layers=<WxH,…|-> view=<session:fps:WxH,…|->

using System.Globalization;
using Neo.Core;

namespace Neo.Shell;

public abstract partial class TestModeCore
{
    private void RegisterCameraCore()
    {
        EngineEvents += e =>
        {
            switch (e)
            {
                case EngineEvent.LocalCamera(var lc):
                    SayCamera(lc);
                    break;
                case EngineEvent.CameraWatchRefused r:
                    Say("camera-refused", ("session", r.Session.ToString(CultureInfo.InvariantCulture)), ("message", r.Message));
                    break;
            }
        };
        Command("camera", CameraCommand);
        Command("cameras", _ => SayCameras());
    }

    private void CameraCommand(string arg)
    {
        var a = arg.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var verb = a.Length > 0 ? a[0] : "state";
        var rest = a.Length > 1 ? string.Join(' ', a[1..]) : "";
        switch (verb)
        {
            case "on":
                if (_model.CameraBlocker is { } why)
                {
                    Error($"camera: {why}");
                    return;
                }
                _ = _model.StartCameraAsync();
                break;
            case "off":
                _model.StopCamera();
                break;
            case "state":
                SayCamera(_model.LocalCamera);
                break;
            case "quality" or "view":
                if (CameraQualities.FromRaw(rest) is not { } q)
                {
                    Error($"no camera quality {rest}");
                    return;
                }
                if (verb == "quality") _model.SetCameraQuality(q);
                else _model.SetCameraViewQuality(q);
                Say("camera-" + verb, ("value", q.RawValue()));
                break;
            case "device":
                _model.SetCameraDevice(rest is "default" or "" ? "" : rest);
                Say("camera-device", ("id", _model.Settings.Settings.CameraDeviceId.Length == 0 ? "default" : _model.Settings.Settings.CameraDeviceId));
                break;
            case "devices":
            {
                var list = _app.Live?.Camera?.Devices() ?? [];
                foreach (var d in list) Say("camera-device", ("id", d.Id), ("name", d.Name));
                Say("camera-devices", ("count", list.Count.ToString(CultureInfo.InvariantCulture)));
                break;
            }
            case "autoshow":
                _model.SetCameraAutoShow(rest != "off");
                Say("camera-autoshow", ("on", _model.Settings.Settings.CameraAutoShow ? "1" : "0"));
                break;
            case "show" or "hide":
                if (OtherUser(rest) is not { } u)
                {
                    Error($"no user named {rest}");
                    return;
                }
                _model.SetCameraShown(u.Session, verb == "show");
                break;
            case "focus":
                if (rest == "off")
                {
                    _model.FocusCamera(null);
                    return;
                }
                if (OtherUser(rest) is not { } f)
                {
                    Error($"no user named {rest}");
                    return;
                }
                _model.FocusCamera(f.Session);
                break;
            case "tile":
                CameraTileCommand(a);
                break;
            case "frames":
                SayCameraFrames();
                break;
            case "stats":
                SayCameraStats();
                break;
            default:
                Error($"usage: camera on|off|state|quality|view|device|devices|autoshow|show|hide|focus|tile|frames|stats (not {verb})");
                break;
        }
    }

    private void CameraTileCommand(string[] a)
    {
        // camera tile <name> <w> <h> [scale] [hidden]
        var inv = CultureInfo.InvariantCulture;
        if (a.Length < 4 || OtherUser(a[1]) is not { } u
            || !double.TryParse(a[2], NumberStyles.Float, inv, out var w) || !double.TryParse(a[3], NumberStyles.Float, inv, out var h))
        {
            Error("usage: camera tile <name> <w> <h> [scale] [hidden]");
            return;
        }
        var scale = a.Length > 4 && double.TryParse(a[4], NumberStyles.Float, inv, out var sc) ? sc : 1;
        var hidden = a.Contains("hidden");
        _model.ReportCameraTile(u.Session, new CameraTile(!hidden, w, h, scale));
    }

    private void SayCamera(LocalCameraState lc)
    {
        var inv = CultureInfo.InvariantCulture;
        switch (lc)
        {
            case LocalCameraState.Live l:
                Say("camera", ("phase", "live"), ("share", l.ShareId.ToString(inv)), ("width", l.Width.ToString(inv)),
                    ("height", l.Height.ToString(inv)), ("fps", l.Framerate.ToString(inv)), ("quality", l.Quality.RawValue()), ("error", "-"));
                break;
            case LocalCameraState.Idle i:
                Say("camera", ("phase", "idle"), ("share", "-"), ("error", i.Error ?? "-"));
                break;
            default:
                Say("camera", ("phase", "starting"), ("share", "-"), ("error", "-"));
                break;
        }
    }

    private void SayCameras()
    {
        _model.FlushCameraWatch();
        static string List(IEnumerable<uint> s)
        {
            var text = string.Join(",", s.Select(x => x.ToString(CultureInfo.InvariantCulture)));
            return text.Length == 0 ? "-" : text;
        }
        Say("cameras", ("grid", List(_model.GridCameras.Select(u => u.Session))), ("wanted", List(_model.WantedCameras.Select(w => w.Session))),
            ("focus", _model.CameraFocus?.ToString(CultureInfo.InvariantCulture) ?? "-"), ("blocker", _model.CameraBlocker ?? "-"));
    }

    private void SayCameraFrames()
    {
        var inv = CultureInfo.InvariantCulture;
        var all = _app.CameraFrames.AllCounters;
        foreach (var (s, c) in all.OrderBy(p => p.Key))
        {
            Say("camera-frames", ("session", s.ToString(inv)), ("frames", c.Frames.ToString(inv)), ("width", c.Width.ToString(inv)),
                ("height", c.Height.ToString(inv)), ("luma", c.Luma.ToString(inv)), ("mirrored", c.Mirrored ? "1" : "0"));
        }
        Say("camera-frames", ("total", all.Values.Sum(c => c.Frames).ToString(inv)));
    }

    private void SayCameraStats()
    {
        var inv = CultureInfo.InvariantCulture;
        var st = _model.CameraStats;
        var o = st?.Outgoing;
        var layers = o is null || o.Layers.IsEmpty ? "-" : string.Join(",", o.Layers.Select(l => $"{l.Width}x{l.Height}"));
        var view = st is null || st.Incoming.IsEmpty
            ? "-"
            : string.Join(",", st.Incoming.Values.OrderBy(v => v.Session).Select(v => $"{v.Session}:{v.Fps.ToString("F0", inv)}:{v.Width}x{v.Height}"));
        Say("camera-stats", ("send_fps", (o?.Fps ?? 0).ToString("F1", inv)), ("send_kbps", ((o?.Bitrate ?? 0) / 1000).ToString(inv)),
            ("step", o is null ? "-" : $"{o.Step}/{o.Steps}"), ("layers", layers), ("view", view));
    }
}
