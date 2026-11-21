// The pure parts of the Linux cameras (GstCameras.cs, V4l2Cameras.cs,
// CameraPortal.cs): device ids from what GStreamer's device providers say
// about a camera, the GStreamer pipeline a device id opens, the caps it
// prefers for a preset, user sentences for what GStreamer and V4L2 answer,
// the V4L2 pixel format to ask for, and the YUYV to I420 conversion. Tested
// on any host.

using System.Globalization;
using System.Text;

namespace Neo.Platform.Linux.Camera;

/// <summary>How a camera is reached: its id names the backend ("pw:", "v4l2:", "portal:").</summary>
public enum CameraRoute { PipeWire, V4l2, Portal }

/// <summary>A camera's id, parsed.</summary>
public readonly record struct CameraTarget(CameraRoute Route, string Value)
{
    public const string PipeWirePrefix = "pw:";
    public const string V4l2Prefix = "v4l2:";
    public const string PortalPrefix = "portal:";

    public override string ToString() => Route switch
    {
        CameraRoute.PipeWire => PipeWirePrefix + Value,
        CameraRoute.V4l2 => V4l2Prefix + Value,
        _ => PortalPrefix + Value,
    };

    /// <summary>An id as stored in the settings; null for "" (the default) or one this build cannot read.</summary>
    public static CameraTarget? Parse(string id)
    {
        if (id.StartsWith(PipeWirePrefix, StringComparison.Ordinal)) return new(CameraRoute.PipeWire, id[PipeWirePrefix.Length..]);
        if (id.StartsWith(V4l2Prefix, StringComparison.Ordinal)) return new(CameraRoute.V4l2, id[V4l2Prefix.Length..]);
        if (id.StartsWith(PortalPrefix, StringComparison.Ordinal)) return new(CameraRoute.Portal, id[PortalPrefix.Length..]);
        return null;
    }
}

public static class CameraLogic
{
    /// <summary>
    /// A GStreamer device as a camera id, from its GType name
    /// ("GstPipeWireDevice", "GstV4l2Device") and its properties: a PipeWire
    /// node by its serial (what pipewiresrc's target-object takes), else its
    /// node name; a V4L2 device by its /dev path. Null: a device this app
    /// cannot open.
    /// </summary>
    public static CameraTarget? DeviceTarget(string typeName, IReadOnlyDictionary<string, string> props, bool portal = false)
    {
        if (typeName.Contains("PipeWire", StringComparison.OrdinalIgnoreCase))
        {
            var target = First(props, "object.serial", "node.name", "object.id");
            return target is null ? null : new CameraTarget(portal ? CameraRoute.Portal : CameraRoute.PipeWire, target);
        }
        if (typeName.Contains("V4l2", StringComparison.OrdinalIgnoreCase))
        {
            var path = First(props, "device.path", "api.v4l2.path", "object.path");
            if (path is null) return null;
            if (path.StartsWith("v4l2:", StringComparison.Ordinal)) path = path[5..];
            return path.StartsWith("/dev/", StringComparison.Ordinal) ? new CameraTarget(CameraRoute.V4l2, path) : null;
        }
        return null;
    }

    private static string? First(IReadOnlyDictionary<string, string> props, params string[] keys)
    {
        foreach (var k in keys)
        {
            if (props.TryGetValue(k, out var v) && v.Length > 0) return v;
        }
        return null;
    }

    /// <summary>The /dev path a device stands for (a PipeWire node over V4L2 says it too), or null.</summary>
    public static string? V4l2Path(IReadOnlyDictionary<string, string> props)
    {
        var p = First(props, "api.v4l2.path", "device.path", "object.path");
        if (p is not null && p.StartsWith("v4l2:", StringComparison.Ordinal)) p = p[5..];
        return p is not null && p.StartsWith("/dev/", StringComparison.Ordinal) ? p : null;
    }

    /// <summary>
    /// One entry per camera: a V4L2 device that a PipeWire node already
    /// stands for is dropped (PipeWire shares the camera; v4l2src would hold
    /// it alone), and the same id twice is kept once.
    /// </summary>
    public static List<(CameraTarget Target, string Name)> Dedupe(IReadOnlyList<(CameraTarget Target, string Name, string? V4l2Path)> found)
    {
        var viaPipeWire = found.Where(f => f.Target.Route != CameraRoute.V4l2 && f.V4l2Path is not null).Select(f => f.V4l2Path!).ToHashSet(StringComparer.Ordinal);
        var output = new List<(CameraTarget, string)>();
        var ids = new HashSet<CameraTarget>();
        foreach (var f in found)
        {
            if (f.Target.Route == CameraRoute.V4l2 && viaPipeWire.Contains(f.Target.Value)) continue;
            if (ids.Add(f.Target)) output.Add((f.Target, f.Name));
        }
        return output;
    }

    /// <summary>Names as the Settings list shows them: the same name twice gets " (2)", " (3)".</summary>
    public static List<string> UniqueNames(IReadOnlyList<string> names)
    {
        var seen = new Dictionary<string, int>(StringComparer.Ordinal);
        var output = new List<string>(names.Count);
        foreach (var raw in names)
        {
            var n = string.IsNullOrWhiteSpace(raw) ? "Camera" : raw.Trim();
            var count = seen.TryGetValue(n, out var c) ? c + 1 : 1;
            seen[n] = count;
            output.Add(count == 1 ? n : $"{n} ({count})");
        }
        return output;
    }

    /// <summary>A value quoted for gst_parse_launch (a property value with spaces, quotes or '!').</summary>
    public static string Quote(string value)
    {
        var sb = new StringBuilder("\"");
        foreach (var c in value)
        {
            if (c is '"' or '\\') sb.Append('\\');
            sb.Append(c);
        }
        return sb.Append('"').ToString();
    }

    /// <summary>The source element of a pipeline: the portal's PipeWire remote (fd), a PipeWire node, a V4L2 device.</summary>
    public static string SourceElement(CameraTarget? target, int portalFd = -1)
    {
        var inv = CultureInfo.InvariantCulture;
        if (portalFd >= 0)
        {
            var fd = $"pipewiresrc fd={portalFd.ToString(inv)}";
            return target is { Route: CameraRoute.Portal or CameraRoute.PipeWire } t && t.Value.Length > 0 ? $"{fd} target-object={Quote(t.Value)}" : fd;
        }
        return target switch
        {
            { Route: CameraRoute.V4l2 } t => $"v4l2src device={Quote(t.Value)}",
            { Route: CameraRoute.PipeWire or CameraRoute.Portal } t when t.Value.Length > 0 => $"pipewiresrc target-object={Quote(t.Value)}",
            _ => "pipewiresrc",
        };
    }

    /// <summary>
    /// The caps a capture prefers, best first: the preset's size and rate raw,
    /// then as MJPEG (most USB cameras send 720p30 only that way), then that
    /// size at any rate, then anything no bigger, then anything at all.
    /// </summary>
    public static string PreferredCaps(int width, int height, int fps)
    {
        var inv = CultureInfo.InvariantCulture;
        string w = width.ToString(inv), h = height.ToString(inv), f = fps.ToString(inv);
        return string.Join(";",
            $"video/x-raw,width={w},height={h},framerate={f}/1",
            $"image/jpeg,width={w},height={h},framerate={f}/1",
            $"video/x-raw,width={w},height={h}",
            $"image/jpeg,width={w},height={h}",
            $"video/x-raw,width=[1,{w}],height=[1,{h}]",
            $"image/jpeg,width=[1,{w}],height=[1,{h}]",
            "video/x-raw",
            "image/jpeg");
    }

    /// <summary>The whole capture pipeline: source, preferred caps, decode (MJPEG), convert to I420, the app sink.</summary>
    public static string Pipeline(string source, int width, int height, int fps) =>
        $"{source} ! capsfilter caps={Quote(PreferredCaps(width, height, fps))} ! decodebin ! videoconvert ! video/x-raw,format=I420 ! " +
        $"appsink name={SinkName} max-buffers=2 drop=true sync=false emit-signals=false";

    public const string SinkName = "neosink";

    /// <summary>What a camera error from GStreamer, V4L2 or the portal means for the user.</summary>
    public static string UserMessage(string detail)
    {
        var d = detail.ToLowerInvariant();
        if (d.Contains("busy") || d.Contains("ebusy") || d.Contains("in use"))
            return "The camera is in use by another app.";
        if (d.Contains("permission") || d.Contains("not authorized") || d.Contains("eacces") || d.Contains("denied"))
            return "Camera access was denied. Allow it in your system's privacy settings.";
        if (d.Contains("no element") || d.Contains("no such element"))
            return "Camera support is incomplete on this system (a GStreamer plugin is missing: pipewire, v4l2 or jpeg).";
        if (d.Contains("not-negotiated") || d.Contains("not negotiated") || d.Contains("no common format"))
            return "The camera offers no picture format this app can use.";
        if (d.Contains("cannot identify device") || d.Contains("no such file") || d.Contains("enodev") || d.Contains("target not found")
            || d.Contains("no device") || d.Contains("not found"))
            return "The camera is not connected.";
        return $"The camera could not be started ({detail.Trim()}).";
    }

    /// <summary>A V4L2 fourcc as text ("YUYV").</summary>
    public static string FourCc(uint code) =>
        new([(char)(code & 0xff), (char)((code >> 8) & 0xff), (char)((code >> 16) & 0xff), (char)((code >> 24) & 0xff)]);

    public static uint FourCc(string s) => (uint)(s[0] | s[1] << 8 | s[2] << 16 | s[3] << 24);

    public static readonly uint Nv12 = FourCc("NV12");
    public static readonly uint Yu12 = FourCc("YU12");
    public static readonly uint Yuyv = FourCc("YUYV");

    /// <summary>The V4L2 pixel format to ask for among those a device lists: NV12, then I420 (YU12), then YUYV (converted); null for none (MJPEG only).</summary>
    public static uint? PickV4l2Format(IReadOnlyCollection<uint> offered)
    {
        foreach (var f in new[] { Nv12, Yu12, Yuyv })
        {
            if (offered.Contains(f)) return f;
        }
        return null;
    }

    /// <summary>/dev/video* in numeric order (video2 before video10).</summary>
    public static List<string> SortVideoNodes(IEnumerable<string> paths) =>
        paths.Where(p => Path.GetFileName(p).StartsWith("video", StringComparison.Ordinal))
            .Select(p => (p, n: int.TryParse(Path.GetFileName(p)[5..], NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n : int.MaxValue))
            .Where(x => x.n != int.MaxValue)
            .OrderBy(x => x.n)
            .Select(x => x.p)
            .ToList();

    /// <summary>A fixed-size C string field (V4L2's card and driver names).</summary>
    public static string CString(ReadOnlySpan<byte> field)
    {
        var end = field.IndexOf((byte)0);
        return Encoding.UTF8.GetString(end < 0 ? field : field[..end]).Trim();
    }

    /// <summary>
    /// Packed YUYV (Y0 U Y1 V per two pixels, rows stride bytes apart) into
    /// I420 planes; chroma is the average of each pair of rows (an odd last
    /// row is taken alone).
    /// </summary>
    public static void YuyvToI420(ReadOnlySpan<byte> src, int stride, int width, int height,
        Span<byte> y, int strideY, Span<byte> u, Span<byte> v, int strideUV)
    {
        var cw = (width + 1) / 2;
        for (var r = 0; r < height; r++)
        {
            var row = src.Slice(r * stride);
            var yr = y.Slice(r * strideY, width);
            for (var c = 0; c < width; c++) yr[c] = row[c * 2];
        }
        for (var cr = 0; cr < (height + 1) / 2; cr++)
        {
            var a = src.Slice(2 * cr * stride);
            var b = 2 * cr + 1 < height ? src.Slice((2 * cr + 1) * stride) : a;
            var ur = u.Slice(cr * strideUV, cw);
            var vr = v.Slice(cr * strideUV, cw);
            for (var c = 0; c < cw; c++)
            {
                // Each 4-byte group carries one U and one V for two pixels; an odd width's last group still exists in YUYV.
                var o = c * 4;
                ur[c] = (byte)((a[o + 1] + b[o + 1] + 1) >> 1);
                vr[c] = (byte)((a[o + 3] + b[o + 3] + 1) >> 1);
            }
        }
    }

    /// <summary>
    /// GStreamer's default I420 layout (gstvideoinfo.c, no GstVideoMeta): Y rows
    /// of width rounded up to 4, U and V rows of half the even width rounded
    /// up to 4, planes after an even number of rows.
    /// </summary>
    public static (int StrideY, int StrideUV, int OffsetU, int OffsetV, int Size) GstI420Layout(int width, int height)
    {
        static int Up2(int x) => (x + 1) & ~1;
        static int Up4(int x) => (x + 3) & ~3;
        var sy = Up4(width);
        var suv = Up4(Up2(width) / 2);
        var u = sy * Up2(height);
        var v = u + suv * (Up2(height) / 2);
        return (sy, suv, u, v, v + suv * (Up2(height) / 2));
    }

    /// <summary>A frame rate fraction to whole frames per second (0/1 or a bad one: fallback).</summary>
    public static int Fps(int num, int den, int fallback) => num > 0 && den > 0 ? Math.Max(1, (int)Math.Round((double)num / den)) : fallback;

    /// <summary>Whether this process runs inside a Flatpak (the camera then needs the portal).</summary>
    public static bool Sandboxed => File.Exists("/.flatpak-info");
}
