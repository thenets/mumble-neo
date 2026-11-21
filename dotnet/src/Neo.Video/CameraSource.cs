// The camera seam a platform implements: list the devices, open one at a
// requested capture, and deliver raw frames (I420 or NV12, the formats
// Media Foundation, PipeWire / V4L2 and AVFoundation hand out cheaply) on
// any one thread at a time. Everything after the raw frame (conversion,
// scaling, preview, encoding, libneo) is shared: CameraSender.
//
// SyntheticCameraDevices is a device-less stand-in (a moving test pattern),
// for test mode and the real-server tests.

using Neo.Core;
using Neo.Native;

namespace Neo.Video;

public enum RawPixelFormat
{
    /// <summary>Y plane, then U and V planes at half size.</summary>
    I420,

    /// <summary>Y plane, then one interleaved UV plane at half size.</summary>
    Nv12,
}

/// <summary>
/// One captured frame, over the platform's buffers: valid only during
/// <see cref="ICameraFrameHandler.OnCameraFrame"/>. For NV12, U holds the
/// interleaved UV plane and V is empty.
/// </summary>
public readonly ref struct RawCameraFrame
{
    public RawCameraFrame(RawPixelFormat format, int width, int height, ReadOnlySpan<byte> y, int strideY,
        ReadOnlySpan<byte> u, int strideU, ReadOnlySpan<byte> v, int strideV, ulong captureMonoNs)
    {
        Format = format;
        Width = width;
        Height = height;
        Y = y;
        StrideY = strideY;
        U = u;
        StrideU = strideU;
        V = v;
        StrideV = strideV;
        CaptureMonoNs = captureMonoNs;
    }

    public RawPixelFormat Format { get; }
    public int Width { get; }
    public int Height { get; }
    public ReadOnlySpan<byte> Y { get; }
    public int StrideY { get; }
    public ReadOnlySpan<byte> U { get; }
    public int StrideU { get; }
    public ReadOnlySpan<byte> V { get; }
    public int StrideV { get; }

    /// <summary>When it was captured, on <see cref="MonoClock"/> (0: now).</summary>
    public ulong CaptureMonoNs { get; }

    /// <summary>An I420 VideoFrame wrapped as a raw frame.</summary>
    public static RawCameraFrame FromI420(VideoFrame f, ulong captureMonoNs = 0) =>
        new(RawPixelFormat.I420, f.Width, f.Height, f.Y, f.StrideY, f.U, f.StrideUV, f.V, f.StrideUV, captureMonoNs);
}

/// <summary>Where a camera source delivers its frames. Must not block for long (copy, then return).</summary>
public interface ICameraFrameHandler
{
    void OnCameraFrame(in RawCameraFrame frame);

    /// <summary>The device stopped by itself (unplugged, taken by another app); message for the user.</summary>
    void OnCameraLost(string message);
}

/// <summary>A camera device as the settings list it.</summary>
public sealed record CameraDeviceInfo(string Id, string Name);

/// <summary>An open camera, not yet (or no longer) delivering.</summary>
public interface ICameraSource : IDisposable
{
    string DeviceId { get; }

    /// <summary>What the device actually captures (it may differ from what was asked).</summary>
    int Width { get; }

    int Height { get; }
    int Fps { get; }

    /// <summary>Start delivering frames to handler (from the source's own thread).</summary>
    void Start(ICameraFrameHandler handler);

    /// <summary>Stop delivering; after it returns no frame is delivered. Idempotent.</summary>
    void Stop();
}

/// <summary>The platform's cameras (Windows: Media Foundation; Linux: PipeWire / V4L2).</summary>
public interface ICameraDevices
{
    /// <summary>The cameras present now.</summary>
    IReadOnlyList<CameraDeviceInfo> List();

    /// <summary>
    /// Open a camera ("" = the default) as close to width x height at fps as it
    /// goes. May block (permission prompts, device start-up): the bridge calls
    /// it off the UI thread. Throws <see cref="CameraException"/> with a message
    /// for the user (no camera, permission denied, in use).
    /// </summary>
    ICameraSource Open(string deviceId, int width, int height, int fps);
}

/// <summary>A synthetic camera: a moving test pattern at the asked size and rate.</summary>
public sealed class SyntheticCameraDevices : ICameraDevices
{
    public const string DeviceId = "synthetic";

    public IReadOnlyList<CameraDeviceInfo> List() => [new(DeviceId, "Test pattern")];

    public ICameraSource Open(string deviceId, int width, int height, int fps)
    {
        if (deviceId.Length > 0 && deviceId != DeviceId) throw new CameraException($"No camera named {deviceId}.");
        return new SyntheticCameraSource(width, height, fps);
    }
}

/// <summary>Delivers <see cref="SyntheticFrames"/> pictures on its own thread at its frame rate.</summary>
public sealed class SyntheticCameraSource : ICameraSource
{
    private readonly Lock _lock = new();
    private Thread? _thread;
    private volatile bool _running;

    public SyntheticCameraSource(int width, int height, int fps, int seed = 7)
    {
        Width = Math.Max(2, width);
        Height = Math.Max(2, height);
        Fps = Math.Clamp(fps, 1, 60);
        Seed = seed;
    }

    public string DeviceId => SyntheticCameraDevices.DeviceId;
    public int Width { get; }
    public int Height { get; }
    public int Fps { get; }
    public int Seed { get; }

    public void Start(ICameraFrameHandler handler)
    {
        ArgumentNullException.ThrowIfNull(handler);
        lock (_lock)
        {
            if (_thread is not null) return;
            _running = true;
            _thread = new Thread(() => Run(handler)) { IsBackground = true, Name = "neo-synthetic-camera" };
            _thread.Start();
        }
    }

    private void Run(ICameraFrameHandler handler)
    {
        using var frame = new VideoFrame(Width, Height);
        var period = TimeSpan.FromSeconds(1.0 / Fps);
        var start = System.Diagnostics.Stopwatch.GetTimestamp();
        for (long tick = 0; _running; tick++)
        {
            SyntheticFrames.Draw(frame, Seed, tick);
            try
            {
                handler.OnCameraFrame(RawCameraFrame.FromI420(frame, MonoClock.NowNs));
            }
            catch
            {
                // A handler's bug never stops the source.
            }
            var due = start + (long)((tick + 1) * period.TotalSeconds * System.Diagnostics.Stopwatch.Frequency);
            var wait = System.Diagnostics.Stopwatch.GetElapsedTime(System.Diagnostics.Stopwatch.GetTimestamp(), due);
            if (wait > TimeSpan.Zero) Thread.Sleep(wait);
        }
    }

    public void Stop()
    {
        Thread? t;
        lock (_lock)
        {
            t = _thread;
            _thread = null;
            _running = false;
        }
        if (t is not null && t != Thread.CurrentThread) t.Join();
    }

    public void Dispose() => Stop();
}
