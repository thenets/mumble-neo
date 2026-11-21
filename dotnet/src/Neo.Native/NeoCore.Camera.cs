using System.Diagnostics;
using Libneo.V1;

namespace Neo.Native;

// Camera video on INeoCore (docs/libneo.md, "Camera video"). The members
// have default bodies that answer as a core without camera-v1 would
// (NEO_ESTATE), so a scripted core that knows nothing of cameras still
// compiles; LibNeoClient implements them all.
public partial interface INeoCore
{
    /// <summary>
    /// Whether this core announces camera-v1: ClientConfig.camera was set and
    /// the camera callbacks are registered (LibNeoClient does it at creation).
    /// </summary>
    bool CameraEnabled => false;

    /// <summary>neo_camera_start: a CAMERA started (or stopped/REFUSED) event follows. Throws <see cref="LibNeoException"/>.</summary>
    void CameraStart(CameraStartOptions options) => throw new LibNeoException(LibNeo.EState);

    /// <summary>neo_camera_replace: another capture (device or size); a new share id, viewers keep watching.</summary>
    void CameraReplace(CameraStartOptions options) => throw new LibNeoException(LibNeo.EState);

    /// <summary>neo_camera_set_quality (the send preset) while on.</summary>
    void CameraSetQuality(CameraQuality quality) => throw new LibNeoException(LibNeo.EState);

    /// <summary>neo_camera_stop: never throws (NEO_OK also when off).</summary>
    void CameraStop() { }

    /// <summary>
    /// neo_camera_frame: the token (&gt; 0) when some layer encodes this frame,
    /// 0 to skip it, or a negative code (NEO_ESTATE: off). Never throws, never
    /// blocks; any thread, one at a time.
    /// </summary>
    long CameraFrame(ulong captureMonoNs, out CameraOrder order)
    {
        order = default;
        return LibNeo.EState;
    }

    /// <summary>neo_camera_submit: NEO_OK, NEO_EWAIT, NEO_EINVAL or NEO_ESTATE. Never throws.</summary>
    int CameraSubmit(uint token, int layer, byte flags, byte temporal, ReadOnlySpan<byte> data) => LibNeo.EState;

    /// <summary>neo_camera_watch: the whole wanted set. Throws <see cref="LibNeoException"/> (NEO_ESTATE when not connected with camera-v1).</summary>
    void CameraWatch(CameraWatchSet set) => throw new LibNeoException(LibNeo.EState);

    /// <summary>neo_camera_decoder_reset: NEO_OK or NEO_EINVAL (not watched). Never throws.</summary>
    int CameraDecoderReset(uint session) => LibNeo.EInval;

    /// <summary>Where on_camera_frame goes (null: dropped).</summary>
    void SetCameraReceiver(ICoreCameraReceiver? receiver) { }
}

/// <summary>One layer of a <see cref="CameraOrder"/> (neo_camera_layer_order).</summary>
public readonly record struct CameraLayerOrder(int Width, int Height, uint Bitrate, bool Encode, bool Keyframe, bool Paused);

/// <summary>
/// What neo_camera_frame decided for one captured frame (neo_camera_order),
/// copied out of the C struct.
/// </summary>
public readonly record struct CameraOrder(
    uint Token, uint ShareId, uint ConfigGen, int Fps, int TemporalLayers, int LayerCount, int EncodeCount,
    CameraLayerOrder Layer0, CameraLayerOrder Layer1)
{
    /// <summary>Layer i (0 or 1) of the <see cref="LayerCount"/> valid ones.</summary>
    public CameraLayerOrder Layer(int i) => i switch
    {
        0 => Layer0,
        1 => Layer1,
        _ => throw new ArgumentOutOfRangeException(nameof(i)),
    };

    internal static CameraOrder From(in NeoCameraOrder o) => new(
        o.Token, o.ShareId, o.ConfigGen, o.Fps, o.TemporalLayers, Math.Min((int)o.NLayers, LibNeo.CameraMaxLayers), o.Encode,
        LayerFrom(o.Layer0), LayerFrom(o.Layer1));

    private static CameraLayerOrder LayerFrom(in NeoCameraLayerOrder l) =>
        new(l.Width, l.Height, l.Bitrate, l.Encode != 0, l.Keyframe != 0, l.Paused != 0);
}

/// <summary>
/// One received camera frame or reset (neo_video_frame). A ref struct over
/// libneo's buffer: valid only during <see cref="ICoreCameraReceiver.CoreCameraFrame"/>.
/// </summary>
public readonly ref struct CoreVideoFrame
{
    public CoreVideoFrame(uint sender, uint shareId, int layer, bool keyframe, int temporal, bool reset, int width, int height,
        long timestampUs, ulong presentMonoNs, ReadOnlySpan<byte> data)
    {
        Sender = sender;
        ShareId = shareId;
        Layer = layer;
        Keyframe = keyframe;
        Temporal = temporal;
        Reset = reset;
        Width = width;
        Height = height;
        TimestampUs = timestampUs;
        PresentMonoNs = presentMonoNs;
        Data = data;
    }

    /// <summary>The sender's session id.</summary>
    public uint Sender { get; }

    public uint ShareId { get; }

    /// <summary>An index into CameraInfo.layers.</summary>
    public int Layer { get; }

    public bool Keyframe { get; }

    public int Temporal { get; }

    /// <summary>Flush this sender's decoder; the next frame is a keyframe. No data.</summary>
    public bool Reset { get; }

    /// <summary>The coded size of its layer.</summary>
    public int Width { get; }

    public int Height { get; }

    /// <summary>Monotonic per sender, microseconds.</summary>
    public long TimestampUs { get; }

    /// <summary>When to show it, on the <see cref="MonoClock"/> clock; 0: as soon as decoded.</summary>
    public ulong PresentMonoNs { get; }

    /// <summary>One VP9 frame (a superframe counts as one).</summary>
    public ReadOnlySpan<byte> Data { get; }
}

/// <summary>
/// Where on_camera_frame goes. Runs on one libneo thread per sender (in order
/// per sender, concurrently across senders): copy the frame and return at once
/// (frames that pile up in libneo are dropped a GOP at a time). Must not throw.
/// </summary>
public interface ICoreCameraReceiver
{
    void CoreCameraFrame(in CoreVideoFrame frame);
}

/// <summary>
/// libneo's monotonic clock (recv_mono_ns, capture_mono_ns, present_mono_ns):
/// QueryPerformanceCounter on Windows, CLOCK_MONOTONIC on Linux,
/// CLOCK_UPTIME_RAW on macOS, which is what <see cref="Stopwatch"/> reads on each.
/// </summary>
public static class MonoClock
{
    /// <summary>Now, in nanoseconds.</summary>
    public static ulong NowNs => (ulong)((UInt128)(ulong)Stopwatch.GetTimestamp() * 1_000_000_000UL / (ulong)Stopwatch.Frequency);
}
