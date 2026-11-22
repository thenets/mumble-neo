// The pure parts of the Windows cameras (WindowsCameras.cs): which of a
// camera's formats to open for a preset, the user's sentence for what Media
// Foundation and MediaCapture answer, the capture time of a frame on
// MonoClock, a plane's length inside a locked buffer, the names the Settings
// list shows and the camera "System default" means. No WinRT: tested on any
// host (Neo.Platform.Tests CameraLogicTests).

using System.Globalization;

namespace Neo.Platform.Camera;

/// <summary>One format a camera's colour source offers (MediaFrameFormat): its subtype ("NV12", "MJPG"), size and frame rate.</summary>
public readonly record struct CameraFormat(string Subtype, int Width, int Height, double Fps);

public static class CameraLogic
{
    /// <summary>
    /// How cheap a subtype is to turn into NV12 (lower is better); null for
    /// one the frame reader is not asked to convert (compressed video streams,
    /// depth and infrared).
    /// </summary>
    public static int? SubtypeRank(string subtype) => subtype.Trim().ToUpperInvariant() switch
    {
        "NV12" => 0,
        "YUY2" or "YUYV" or "I420" or "IYUV" or "YV12" => 1,
        "MJPG" or "MJPEG" => 2,
        "RGB24" or "RGB32" or "ARGB32" or "BGRA8" => 3,
        "H264" or "H265" or "HEVC" or "D16" or "L8" or "L16" or "GRAY8" or "GRAY16" => null,
        _ => 4,
    };

    /// <summary>
    /// The format to open for a preset's capture (CameraQualities.Capture),
    /// as the Linux pipeline prefers: the preset's size at its rate (most USB
    /// cameras reach 720p30 only as MJPEG, so the rate matters more than the
    /// subtype), then that size at any rate, then the biggest format no larger
    /// than asked that keeps the rate, then the biggest no larger at all, then
    /// the smallest larger one. Ties go to the higher rate (up to the one
    /// asked), then the cheaper subtype. -1: nothing usable.
    /// </summary>
    public static int PickFormat(IReadOnlyList<CameraFormat> formats, int width, int height, int fps)
    {
        var best = -1;
        (int Tier, long Area, double Rate, int Rank) bestKey = default;
        for (var i = 0; i < formats.Count; i++)
        {
            var f = formats[i];
            if (f.Width <= 0 || f.Height <= 0 || SubtypeRank(f.Subtype) is not { } rank) continue;
            var reaches = f.Fps + 0.5 >= fps;
            var exact = f.Width == width && f.Height == height;
            var fits = f.Width <= width && f.Height <= height;
            var tier = exact && reaches ? 0 : exact ? 1 : fits && reaches ? 2 : fits ? 3 : 4;
            var area = (long)f.Width * f.Height;
            // Bigger is better while it fits; past the size asked, smaller is better.
            var key = (tier, tier == 4 ? -area : area, Math.Min(f.Fps, fps), -rank);
            if (best < 0 || Better(key, bestKey))
            {
                best = i;
                bestKey = key;
            }
        }
        return best;
    }

    private static bool Better((int Tier, long Area, double Rate, int Rank) a, (int Tier, long Area, double Rate, int Rank) b)
    {
        if (a.Tier != b.Tier) return a.Tier < b.Tier;
        if (a.Area != b.Area) return a.Area > b.Area;
        if (Math.Abs(a.Rate - b.Rate) > 1e-6) return a.Rate > b.Rate;
        return a.Rank > b.Rank;
    }

    /// <summary>A frame rate fraction as frames per second (0/x or x/0: fallback).</summary>
    public static double Fps(uint numerator, uint denominator, double fallback) =>
        numerator > 0 && denominator > 0 ? (double)numerator / denominator : fallback;

    // HRESULTs the camera path answers (winerror.h, mferror.h).
    public const int EAccessDenied = unchecked((int)0x80070005);
    public const int ESharingViolation = unchecked((int)0x80070020);
    public const int EFileNotFound = unchecked((int)0x80070002);
    public const int ENotFound = unchecked((int)0x80070490);
    public const int EDeviceNotConnected = unchecked((int)0x8007048F);
    public const int EDeviceRemoved = unchecked((int)0x80070651);
    public const int MfEHwMftFailedStartStreaming = unchecked((int)0xC00D3704);
    public const int MfEVideoRecordingDeviceInvalidated = unchecked((int)0xC00D3EA2);
    public const int MfEVideoRecordingDeviceInUse = unchecked((int)0xC00D3EA3);
    public const int MfEInvalidMediaType = unchecked((int)0xC00D36B4);
    public const int MfETopoCodecNotFound = unchecked((int)0xC00D5212);
    public const int MfEShutdown = unchecked((int)0xC00D3E85);

    public const string DeniedMessage =
        "Camera access is turned off. Allow it in Windows Settings > Privacy & security > Camera (“Let desktop apps access your camera”).";
    public const string InUseMessage = "The camera is in use by another app.";
    public const string NotConnectedMessage = "The camera is not connected.";
    public const string NoCameraMessage = "No camera was found on this computer.";
    public const string NoFormatMessage = "The camera offers no picture format this app can use.";

    /// <summary>What a camera error (an exception's HRESULT and message) means for the user.</summary>
    public static string UserMessage(int hresult, string? detail)
    {
        switch (hresult)
        {
            case EAccessDenied:
                return DeniedMessage;
            case ESharingViolation or MfEHwMftFailedStartStreaming or MfEVideoRecordingDeviceInUse:
                return InUseMessage;
            case EFileNotFound or ENotFound or EDeviceNotConnected or EDeviceRemoved or MfEVideoRecordingDeviceInvalidated or MfEShutdown:
                return NotConnectedMessage;
            case MfEInvalidMediaType or MfETopoCodecNotFound:
                return NoFormatMessage;
        }
        var d = (detail ?? "").ToLowerInvariant();
        if (d.Contains("access is denied") || d.Contains("privacy") || d.Contains("denied")) return DeniedMessage;
        if (d.Contains("in use") || d.Contains("being used by another")) return InUseMessage;
        if (d.Contains("not found") || d.Contains("not connected") || d.Contains("no longer available") || d.Contains("removed"))
            return NotConnectedMessage;
        var text = (detail ?? "").Trim();
        var code = "0x" + hresult.ToString("X8", CultureInfo.InvariantCulture);
        return text.Length == 0 ? $"The camera could not be started ({code})." : $"The camera could not be started ({text.TrimEnd('.')}, {code}).";
    }

    /// <summary>What MediaFrameReader.StartAsync's status (its enum name) means for the user; null for Success.</summary>
    public static string? StartStatusMessage(string status) => status switch
    {
        "Success" => null,
        "ExclusiveControlNotAvailable" => InUseMessage,
        "DeviceNotAvailable" => NotConnectedMessage,
        "OutputFormatNotSupported" => NoFormatMessage,
        _ => $"The camera could not be started ({status}).",
    };

    /// <summary>
    /// A frame's capture time on MonoClock: MediaFrameReference.SystemRelativeTime
    /// is QPC time in 100 ns units and MonoClock is QPC in nanoseconds, so it
    /// converts directly; one missing, or more than a second off now, is 0 ("now").
    /// </summary>
    public static ulong CaptureNs(long? ticks100Ns, ulong nowNs)
    {
        if (ticks100Ns is not { } t || t <= 0 || t > long.MaxValue / 100) return 0;
        var ns = (ulong)t * 100;
        var off = ns > nowNs ? ns - nowNs : nowNs - ns;
        return off > 1_000_000_000UL ? 0 : ns;
    }

    /// <summary>
    /// The bytes of a plane (start, stride, rows) that lie inside a locked
    /// buffer of capacity bytes: rows * stride, cut at the end of the buffer
    /// (the last row may stop at its width). 0 for a plane that is not there.
    /// </summary>
    public static int PlaneLength(int start, int stride, int rows, uint capacity)
    {
        if (start < 0 || stride <= 0 || rows <= 0 || start >= capacity) return 0;
        var want = (long)stride * rows;
        var left = (long)capacity - start;
        return (int)Math.Min(Math.Min(want, left), int.MaxValue);
    }

    /// <summary>Whether a plane of length bytes holds rows rows of width bytes stride apart.</summary>
    public static bool PlaneHolds(int length, int stride, int rows, int width) =>
        rows > 0 && width > 0 && stride >= width && (long)(rows - 1) * stride + width <= length;

    /// <summary>Names as the Settings list shows them: the same name twice gets " (2)", " (3)"; a blank one is "Camera".</summary>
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

    /// <summary>The camera "System default" opens: the first on the front panel (a laptop's own), else the first listed; -1 for none.</summary>
    public static int DefaultIndex(IReadOnlyList<bool> frontPanel)
    {
        for (var i = 0; i < frontPanel.Count; i++)
        {
            if (frontPanel[i]) return i;
        }
        return frontPanel.Count > 0 ? 0 : -1;
    }
}
